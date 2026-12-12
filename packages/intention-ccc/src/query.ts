import { ccc } from "@ckb-ccc/core";
import { decodeCidArgs } from "@ckb-cid/intention";
import type {
  CidConfig,
  IntentionCell,
  IntentionStatus,
  SettlementHop,
} from "./types.js";
import {
  decodeXUdtAmount,
  fromCkbScript,
  isStandardXUdt,
  TIMEOUT_BLOCKS,
  toCccHex,
} from "./utils.js";

/**
 * Public JSON-RPC requestor when `client` is a CCC `ClientJsonRpc` (or a test
 * double exposing the same `requestor.request` surface). Used to read raw
 * `get_transaction` replies — CCC's transformer drops rejected/unknown txs with
 * a null body and `getTransaction` then falls back to a cached `"sent"`,
 * `"pending"`, or `"proposed"` record.
 */
function getPublicJsonRpcRequestor(
  client: ccc.Client,
): { request: (method: string, params: unknown[]) => Promise<unknown> } | undefined {
  const requestor = (client as ccc.ClientJsonRpc).requestor;
  if (requestor && typeof requestor.request === "function") {
    return requestor;
  }
  return undefined;
}

type CreatingTxResolution =
  | { outcome: "absent" }
  | { outcome: "non_collectable" }
  | {
      outcome: "present";
      status: "sent" | "pending" | "proposed" | "committed";
      response: ccc.ClientTransactionResponse;
    };

type RawTxStatusReply =
  | {
      transaction: unknown | null;
      tx_status?: { status?: string };
    }
  | null
  | undefined;

/**
 * Re-check node status when CCC may be serving a stale cached record
 * (`sent` / `pending` / `proposed` / `committed`). Trusts the raw reply only —
 * no third `getTransactionNoCache` lookup. Needed so a reorg/`unknown` or
 * reject with a null body is not hidden by a cached committed (or mempool) reply.
 */
async function recheckCachedTxStatus(
  client: ccc.Client,
  txHash: string,
  cached: ccc.ClientTransactionResponse,
): Promise<CreatingTxResolution | null> {
  const requestor = getPublicJsonRpcRequestor(client);
  if (!requestor) {
    return null;
  }

  const raw = (await requestor.request("get_transaction", [
    ccc.hexFrom(txHash),
  ])) as RawTxStatusReply;

  if (raw == null) {
    // No structured reply — keep the CCC-cached status
    return null;
  }

  const rawStatus = raw.tx_status?.status;
  if (rawStatus === "rejected" || rawStatus === "unknown") {
    return { outcome: "non_collectable" };
  }
  if (
    rawStatus === "pending" ||
    rawStatus === "proposed" ||
    rawStatus === "committed"
  ) {
    // Trust raw status; keep cached body (creating-tx outputs are immutable)
    return { outcome: "present", status: rawStatus, response: cached };
  }
  if (rawStatus === "sent") {
    return { outcome: "present", status: "sent", response: cached };
  }
  // Unrecognized raw status — treat as non-collectable
  return { outcome: "non_collectable" };
}

/**
 * Resolve the creating transaction for an Intention outpoint.
 *
 * When CCC reports `"sent"`, `"pending"`, `"proposed"`, or `"committed"`,
 * re-check via the public `client.requestor.request("get_transaction", …)` path
 * so a later node reply of
 * `{ transaction: null, tx_status.status: "rejected"|"unknown" }` is not hidden
 * by the cached record (mempool/send cache or a committed reply after a reorg).
 * Clients without a requestor keep using `getTransaction` only.
 */
async function resolveCreatingTransaction(
  client: ccc.Client,
  txHash: string,
): Promise<CreatingTxResolution> {
  const response = await client.getTransaction(txHash);

  if (
    response &&
    (response.status === "sent" ||
      response.status === "pending" ||
      response.status === "proposed" ||
      response.status === "committed")
  ) {
    const rechecked = await recheckCachedTxStatus(client, txHash, response);
    if (rechecked) {
      return rechecked;
    }
    // No requestor, or raw == null: keep CCC-cached status
  }

  if (!response) {
    return { outcome: "absent" };
  }
  if (
    response.status === "sent" ||
    response.status === "pending" ||
    response.status === "proposed" ||
    response.status === "committed"
  ) {
    return { outcome: "present", status: response.status, response };
  }
  // CCC "rejected" / "unknown" / other (including rejected with a retained body)
  return { outcome: "non_collectable" };
}

/**
 * Resolve discovery status for a cell yielded by `client.findCells`.
 *
 * CCC's client cache marks outputs of a just-sent transaction as usable before
 * the tx is committed (and may keep them after rejection). Match `getIntention`
 * for collectable cells:
 * - CCC `"sent"` / `"pending"` / `"proposed"` (after raw re-check) → IntentionStatus `"pending"`
 * - CCC `"committed"` (or no resolvable creating tx) → IntentionStatus `"live"`
 * - CCC / raw `"rejected"` / `"unknown"` / other → `null` (skip; `getIntention` returns null)
 *
 * Note: CCC creating-tx status `"unknown"` is not IntentionStatus `"unknown"`
 * (the latter is only used by `getIntention` for committed + indexer-lag spend checks).
 *
 * RPC errors from `getTransaction` / the public requestor propagate.
 */
async function resolveDiscoveryStatus(
  client: ccc.Client,
  cell: ccc.Cell,
): Promise<IntentionStatus | null> {
  const resolved = await resolveCreatingTransaction(client, cell.outPoint.txHash);
  if (resolved.outcome === "absent") {
    // Indexer/live path without a resolvable creating tx
    return "live";
  }
  if (resolved.outcome === "non_collectable") {
    return null;
  }
  if (
    resolved.status === "sent" ||
    resolved.status === "pending" ||
    resolved.status === "proposed"
  ) {
    return "pending";
  }
  return "live";
}

/**
 * For IntentionStatus `"live"`, confirm the outpoint is still unspent via
 * `getCellLive`. CCC `findCells` yields the client cache first, so a locally
 * cached output that was spent elsewhere can otherwise be reported as live.
 * Returns the live cell (prefer on-chain data) or `null` to skip. RPC errors
 * from `getCellLive` propagate — they are not treated as a missing cell.
 * Pending discoveries are returned unchanged (not yet chain-live).
 */
async function confirmDiscoveryCell(
  client: ccc.Client,
  cell: ccc.Cell,
  status: IntentionStatus,
): Promise<ccc.Cell | null> {
  if (status !== "live") {
    return cell;
  }
  const live = await client.getCellLive(cell.outPoint, true);
  if (!live) {
    return null;
  }
  // Prefer the on-chain cell when it includes a lock; otherwise keep the
  // findCells cell (callers/tests may return a bare confirmation object).
  if (live.cellOutput?.lock) {
    return live;
  }
  return cell;
}

/**
 * Find Intention cells by Process type hash.
 *
 * Status is resolved the same way as `getIntention` for collectable cells:
 * recently sent (still uncommitted) Intentions from the CCC client cache are
 * reported as IntentionStatus `"pending"`; CCC-`committed` collectable cells
 * are `"live"` only after `getCellLive` confirms the outpoint is still unspent
 * (CCC `findCells` can yield spent cache entries). Creating transactions with
 * CCC status `"rejected"`, `"unknown"`, or otherwise non-collectable are omitted,
 * matching `getIntention` returning null for those outpoints.
 *
 * @param client - CCC Client instance
 * @param config - CID lock configuration
 * @param processTypeHash - Script hash of the Process state cell's TYPE_ID type script (32 bytes hex)
 * @param limit - Maximum number of cells to return (default: 100)
 * @returns Array of decoded Intention cells
 *
 * @example
 * ```typescript
 * const intentions = await findIntentionsByProcess(client, config, processTypeHash);
 * for (const intention of intentions) {
 *   console.log(`Intention at ${intention.outPoint.txHash}#${intention.outPoint.index}`);
 *   console.log(`Capacity: ${intention.capacity}, Status: ${intention.status}`);
 * }
 * ```
 */
export async function findIntentionsByProcess(
  client: ccc.Client,
  config: CidConfig,
  processTypeHash: string,
  limit = 100,
): Promise<IntentionCell[]> {
  if (limit <= 0) {
    return [];
  }

  const processTypeHashBytes = ccc.bytesFrom(toCccHex(processTypeHash));
  if (processTypeHashBytes.length !== 32) {
    throw new Error("processTypeHash must be 32 bytes");
  }

  // Search for cells with CID lock and args prefix matching process type hash
  const intentionLock = ccc.Script.from({
    codeHash: config.cidLock.codeHash,
    hashType: config.cidLock.hashType,
    args: ccc.hexFrom(processTypeHashBytes), // Prefix search
  });

  // Decode and collect valid cells until we have enough results
  const decoded: IntentionCell[] = [];
  for await (const cell of client.findCells(
    {
      script: intentionLock,
      scriptType: "lock",
      scriptSearchMode: "prefix", // Use prefix search, not exact
      withData: true,
    },
    "asc",
  )) {
    // Status / liveness lookup errors (RPC) propagate; only decode failures / rejects are skipped
    const status = await resolveDiscoveryStatus(client, cell);
    if (status === null) {
      continue;
    }
    const liveCell = await confirmDiscoveryCell(client, cell, status);
    if (!liveCell) {
      continue;
    }
    try {
      const intention = await decodeIntentionCell(client, liveCell, status);
      decoded.push(intention);
      
      // Stop once we have enough valid results
      if (decoded.length >= limit) {
        break;
      }
    } catch (error) {
      // Skip malformed cells (invalid CID entry molecule encoding)
      // decodeIntentionCell only throws on malformed data, not network errors
      // Network errors would propagate from findCells / getTransaction / getCellLive
      continue;
    }
  }
  return decoded;
}

/**
 * Find Intention cells by user lock (embedded in Intention args).
 * This requires fetching all cells with the CID lock and filtering client-side.
 *
 * Status matches `getIntention` for collectable cells (IntentionStatus `"live"`
 * or `"pending"`); non-collectable creating-tx CCC statuses are omitted — see
 * `findIntentionsByProcess`. Embedded User Lock is matched before `getCellLive`
 * so other users' cells do not trigger live checks.
 *
 * @param client - CCC Client instance
 * @param config - CID lock configuration
 * @param userLock - User lock script to match (refund destination)
 * @param limit - Maximum number of matching results to return (default: 1000)
 * @returns Array of decoded Intention cells belonging to the user
 */
export async function findIntentionsByUser(
  client: ccc.Client,
  config: CidConfig,
  userLock: ccc.ScriptLike,
  limit = 1000,
): Promise<IntentionCell[]> {
  if (limit <= 0) {
    return [];
  }

  const targetUserLock = ccc.Script.from(userLock);
  const targetUserLockHash = targetUserLock.hash();

  // Fetch all Intention cells (CID lock with any args)
  const intentionLock = ccc.Script.from({
    codeHash: config.cidLock.codeHash,
    hashType: config.cidLock.hashType,
    args: "0x", // Empty args for prefix search
  });

  const results: IntentionCell[] = [];
  
  // Continue scanning until we find enough matches (not just scan limit cells)
  for await (const cell of client.findCells(
    {
      script: intentionLock,
      scriptType: "lock",
      scriptSearchMode: "prefix", // Prefix search to get all Intentions
      withData: true,
    },
    "asc",
  )) {
    // Filter by embedded User Lock before status / getCellLive RPCs so other
    // users' cells do not cost an extra live check (or abort on their RPC errors).
    let belongsToUser = false;
    try {
      const preview = await decodeIntentionCell(client, cell, "live");
      const embeddedUserLock = fromCkbScript(preview.userLock);
      belongsToUser = embeddedUserLock.hash() === targetUserLockHash;
    } catch {
      // Skip malformed cells (invalid CID entry / unsupported hashType)
      continue;
    }
    if (!belongsToUser) {
      continue;
    }

    // Status / liveness lookup errors (RPC) propagate for the target user's cells
    const status = await resolveDiscoveryStatus(client, cell);
    if (status === null) {
      continue;
    }
    const liveCell = await confirmDiscoveryCell(client, cell, status);
    if (!liveCell) {
      continue;
    }
    let decoded: IntentionCell;
    try {
      decoded = await decodeIntentionCell(client, liveCell, status);
    } catch {
      // Skip if the live cell's args became undecodable
      continue;
    }

    results.push(decoded);

    // Stop once we have enough results (limit counts returned cells only)
    if (results.length >= limit) {
      break;
    }
  }

  return results;
}

/**
 * Whether a lock script is the configured CID Intention lock (code_hash + hash_type).
 * Args are Intention-specific and are not part of the identity check.
 */
export function isCidIntentionLock(
  lock: ccc.ScriptLike,
  config: CidConfig,
): boolean {
  const script = ccc.Script.from(lock);
  return (
    script.codeHash.toLowerCase() === config.cidLock.codeHash.toLowerCase() &&
    script.hashType === config.cidLock.hashType
  );
}

/**
 * True when `index` is a valid CKB output index for CCC OutPoint serialization:
 * a non-negative integer that fits in a u32 (0 .. 2^32-1). Non-integers and
 * overflows throw from CCC (`RangeError` / `struct.index - number overflow`);
 * callers that want missing/invalid-index semantics should check this first.
 */
export function isValidOutputIndex(index: number): boolean {
  return Number.isInteger(index) && index >= 0 && index <= 0xffffffff;
}

/**
 * Get a specific Intention cell by outpoint and decode it.
 *
 * Distinguishes non-CID cells from malformed CID Intentions:
 * - Output not locked by the configured CID lock → returns `null` (not an Intention)
 * - Invalid output index (non-integer, negative, or u32 overflow) → returns `null`
 * - Creating tx CCC-rejected / unknown (including rejected/unknown with a null body
 *   that CCC would otherwise surface as a cached `"sent"` / `"pending"` /
 *   `"proposed"` / `"committed"` record) → returns `null`
 * - CID lock with malformed args → throws (recognized lock, invalid encoding)
 *
 * @param client - CCC Client instance
 * @param config - CID lock configuration (used to verify the cell's lock identity)
 * @param txHash - Transaction hash
 * @param index - Output index (must be a u32 integer; invalid indexes return null)
 * @returns Decoded Intention cell with status, or null if not found / not a CID Intention
 */
export async function getIntention(
  client: ccc.Client,
  config: CidConfig,
  txHash: string,
  index: number,
): Promise<IntentionCell | null> {
  // Reject indexes that CCC OutPoint serialization would throw on, so callers
  // get the documented null-for-invalid-index behavior instead of RangeError.
  if (!isValidOutputIndex(index)) {
    return null;
  }

  // First try to get as live cell
  const liveCell = await client.getCellLive({ txHash, index }, true);
  if (liveCell) {
    if (!isCidIntentionLock(liveCell.cellOutput.lock, config)) {
      return null;
    }
    return decodeIntentionCell(client, liveCell, "live");
  }

  // Not live — resolve creating-tx status (including stale cache vs raw node status)
  const resolved = await resolveCreatingTransaction(client, txHash);
  if (resolved.outcome !== "present") {
    return null;
  }

  const { status, response: txWithStatus } = resolved;

  // Check if the output index exists
  const output = txWithStatus.transaction.getOutput(index);
  if (!output) {
    return null;
  }

  // Non-CID locks are not Intentions (including pending/spent lookup paths)
  if (!isCidIntentionLock(output.cellOutput.lock, config)) {
    return null;
  }

  // If transaction is sent, pending, or proposed, cell is pending (not yet committed)
  // CCC waitTransaction treats "sent" like "pending"
  if (status === "sent" || status === "pending" || status === "proposed") {
    const cell = ccc.Cell.from({
      ...output,
      outPoint: { txHash, index },
    });
    return decodeIntentionCell(client, cell, "pending");
  }

  // Transaction is committed but the earlier getCellLive missed — the Intention may
  // have committed during this lookup. Re-check liveness before spent/unknown.
  if (status === "committed") {
    const nowLive = await client.getCellLive({ txHash, index }, true);
    if (nowLive) {
      if (!isCidIntentionLock(nowLive.cellOutput.lock, config)) {
        return null;
      }
      return decodeIntentionCell(client, nowLive, "live");
    }

    const cell = ccc.Cell.from({
      ...output,
      outPoint: { txHash, index },
    });

    // Still not live → spent OR indexer lag / reorg
    // Verify by finding a *committed* spending transaction (raw re-check).
    // If indexer/RPC fails, the error propagates to the caller
    const spendingInfo = await findSpendingTransaction(
      client,
      ccc.OutPoint.from({ txHash: txHash as `0x${string}`, index: BigInt(index) }),
      cell.cellOutput.lock,
    );

    if (spendingInfo) {
      // Found committed spending tx -> definitely spent
      // Pass spendingInfo to avoid double lookup in decodeIntentionCell
      return decodeIntentionCell(client, cell, "spent", spendingInfo);
    }

    // No committed spender — after a reorg the cell may be live again, or the
    // indexer may still lag. Prefer live when getCellLive confirms; else unknown.
    const againLive = await client.getCellLive({ txHash, index }, true);
    if (againLive) {
      if (!isCidIntentionLock(againLive.cellOutput.lock, config)) {
        return null;
      }
      return decodeIntentionCell(client, againLive, "live");
    }

    // Empty spend search / non-committed spender + still not live
    // Note: indexer/RPC errors throw and are NOT mapped to "unknown"
    return decodeIntentionCell(client, cell, "unknown");
  }

  return null;
}

/**
 * Decode an Intention cell from a CCC Cell.
 * 
 * @param client - CCC client
 * @param cell - The Intention cell
 * @param knownStatus - Known status (live/pending/spent/unknown)
 * @param spendingInfo - Already-fetched spending transaction info (avoids double lookup)
 */
async function decodeIntentionCell(
  client: ccc.Client,
  cell: ccc.Cell,
  knownStatus?: IntentionStatus,
  spendingInfo?: { txHash: string; tx: ccc.Transaction } | null,
): Promise<IntentionCell> {
  const lockArgs = ccc.bytesFrom(cell.cellOutput.lock.args);
  const decoded = decodeCidArgs(lockArgs);

  const capacity = cell.cellOutput.capacity;
  let xUdt: IntentionCell["xUdt"];

  if (cell.cellOutput.type) {
    const typeScript = cell.cellOutput.type;
    if (isStandardXUdt(typeScript)) {
      const dataBytes = ccc.bytesFrom(cell.outputData ?? "0x");
      const amount = decodeXUdtAmount(dataBytes);
      xUdt = {
        typeScript,
        amount,
      };
    }
  }

  // Determine status and settlement hop
  let status: IntentionStatus = knownStatus ?? "live";
  let settlementHop: SettlementHop | undefined;
  let spentTxHash: string | undefined;

  const outPoint = cell.outPoint;
  if (outPoint && status === "spent") {
    // Use provided spendingInfo if available, otherwise look it up
    // (spendingInfo should always be provided when status is "spent" to avoid double lookup)
    const spending = spendingInfo !== undefined
      ? spendingInfo
      : await findSpendingTransaction(client, outPoint, cell.cellOutput.lock);
    
    if (spending) {
      spentTxHash = spending.txHash;
      settlementHop = await classifySettlementHop(
        client,
        spending.tx,
        decoded.entry.userLock,
        decoded.processTypeHash,
      );
    } else {
      settlementHop = "unknown";
    }
  }

  return {
    cell,
    outPoint: outPoint
      ? { txHash: outPoint.txHash, index: Number(outPoint.index) }
      : { txHash: "", index: 0 },
    processTypeHash: ccc.hexFrom(decoded.processTypeHash),
    userLock: {
      codeHash: ccc.hexFrom(decoded.entry.userLock.codeHash),
      hashType: decoded.entry.userLock.hashType,
      args: decoded.entry.userLock.args,
    },
    payload: decoded.entry.payload.data,
    capacity,
    xUdt,
    status,
    settlementHop,
    spentTxHash,
  };
}

/**
 * Find the transaction that spent a given outpoint using CCC indexer.
 *
 * Only returns a spender that is still CCC-/node-`committed` after the same
 * raw requestor re-check used for creating transactions. A reorg can leave the
 * indexer listing a spend while the node reports the spender as `unknown` /
 * `rejected` (and CCC may still cache a committed body) — those must not be
 * treated as confirmed spends.
 *
 * @returns The spending transaction if found and still committed, null otherwise
 * @throws Error if indexer/RPC lookup fails (network errors, etc.)
 */
export async function findSpendingTransaction(
  client: ccc.Client,
  outPoint: ccc.OutPoint,
  intentionLock: ccc.Script,
): Promise<{ txHash: string; tx: ccc.Transaction } | null> {
  // Use CCC's findTransactions to search for txs that have this cell as input
  // Search for transactions with the Intention lock in inputs
  const iterator = client.findTransactions(
    {
      script: intentionLock,
      scriptType: "lock",
      scriptSearchMode: "exact",
      filter: {
        blockRange: ["0x0", "0xffffffffffffffff"],
      },
    },
    "asc",
  );

  // Check each transaction to see if it spends our specific outpoint
  for await (const txInfo of iterator) {
    // Resolve status the same way as creating txs (raw re-check when cached)
    const resolved = await resolveCreatingTransaction(client, txInfo.txHash);
    if (resolved.outcome !== "present" || resolved.status !== "committed") {
      // Pending / proposed / rejected / unknown / absent — not a confirmed spend
      continue;
    }

    const tx = resolved.response.transaction;
    for (const input of tx.inputs) {
      if (
        input.previousOutput?.txHash === outPoint.txHash &&
        Number(input.previousOutput?.index) === Number(outPoint.index)
      ) {
        return { txHash: txInfo.txHash, tx };
      }
    }
  }

  // Not found (empty result) or no committed spender - this is not an error
  return null;
}

/**
 * Classify the settlement hop from a spending transaction structure.
 * Per protocol hop table:
 * - digest_ok: Process Type ID in both inputs and outputs (matching pair)
 * - digest_incompatible: No Process pair, refund to User Lock, User Lock absent from inputs
 * - timeout_burn: User Lock in inputs, no Process pair, refund to User Lock
 * - unknown: Spending transaction structure matches none of the above patterns (fallback)
 * 
 * @throws Error if RPC lookup fails (network errors, etc.)
 */
export async function classifySettlementHop(
  client: ccc.Client,
  tx: ccc.Transaction,
  userLock: { codeHash: Uint8Array | string; hashType: number; args: Uint8Array | string },
  processTypeHash: Uint8Array,
): Promise<SettlementHop> {
  const userLockScript = fromCkbScript(userLock);
  const userLockHash = userLockScript.hash();
  const processTypeHashHex = ccc.hexFrom(processTypeHash);

  // Fetch input cells to check locks and types
  // Note: CCC's getCell throws on missing/unresolvable cells rather than returning null
  let userLockInInputs = false;
  let processInInputs = false;

  for (const input of tx.inputs) {
    // getCell throws on network errors or missing cells - let them propagate
    const cell = await input.getCell(client);
    
    // Check if input has User Lock
    if (cell.cellOutput.lock.hash() === userLockHash) {
      userLockInInputs = true;
    }
    
    // Check if input has Process state cell (TYPE_ID type script whose hash = processTypeHash)
    // Per protocol: processTypeHash is the script hash of the Process TYPE_ID type script
    if (cell.cellOutput.type) {
      const typeScriptHash = cell.cellOutput.type.hash();
      if (typeScriptHash === processTypeHashHex) {
        processInInputs = true;
      }
    }
  }

  // Check outputs for User Lock refund and Process Type ID
  let userLockInOutputs = false;
  let processInOutputs = false;

  for (const output of tx.outputs) {
    if (output.lock.hash() === userLockHash) {
      userLockInOutputs = true;
    }
    
    if (output.type) {
      const typeScriptHash = output.type.hash();
      if (typeScriptHash === processTypeHashHex) {
        processInOutputs = true;
      }
    }
  }

  // Classify per protocol hop table:
  // 1. digest_ok: Process Type ID in BOTH inputs and outputs (matching pair)
  const processMatched = processInInputs && processInOutputs;
  if (processMatched) {
    return "digest_ok";
  }

  // For non-digest_ok paths (refund or timeout), Process must NOT be paired
  // Per root.rs: digest_ok requires Process in both; otherwise refund/timeout paths apply

  // 2. digest_incompatible: No Process pair, refund to User Lock, User Lock ABSENT from inputs
  if (!processMatched && userLockInOutputs && !userLockInInputs) {
    return "digest_incompatible";
  }

  // 3. timeout_burn: User Lock in inputs, no Process pair, refund to User Lock
  if (!processMatched && userLockInInputs && userLockInOutputs) {
    return "timeout_burn";
  }

  return "unknown";
}


/**
 * Check if an Intention has reached timeout (can be reclaimed via timeout_burn).
 *
 * @param client - CCC Client instance
 * @param intentionCell - Decoded Intention cell
 * @returns true if timeout reached, false if not yet reached or transaction not confirmed
 * @throws Error if RPC lookup fails (network errors, etc.)
 */
export async function isTimeoutReached(
  client: ccc.Client,
  intentionCell: IntentionCell,
): Promise<boolean> {
  if (!intentionCell.outPoint.txHash) {
    return false;
  }

  // Get the transaction that created the Intention
  // RPC errors propagate to the caller
  const txWithStatus = await client.getTransaction(intentionCell.outPoint.txHash);
  if (!txWithStatus || !txWithStatus.blockNumber) {
    return false; // Transaction not confirmed
  }

  const packHeight = txWithStatus.blockNumber;
  const tipHeader = await client.getTipHeader();
  const judgeHeight = tipHeader.number;

  return judgeHeight - packHeight >= TIMEOUT_BLOCKS;
}
