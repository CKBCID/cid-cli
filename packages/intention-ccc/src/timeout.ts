import { ccc } from "@ckb-ccc/core";
import { getCommittedCreatingConfirmation } from "./creatingTx.js";
import { decodeIntentionCell, isCidIntentionLock, resolveTimeout } from "./query.js";
import type {
  CidConfig,
  IntentionCell,
  TimeoutReclaimResult,
} from "./types.js";
import {
  requireAllInputsLive,
  signerSkippingSpentCells,
} from "./liveSigner.js";
import {
  fromCkbScript,
  isStandardXUdt,
  occupiedCapacity,
} from "./utils.js";

/**
 * Options for timeout reclaim transaction.
 */
export interface TimeoutReclaimOptions {
  /** Optional fee rate in shannons per KB (default: `signer.client.getFeeRate()`) */
  feeRate?: bigint;
  /** Optional additional cell deps (e.g. for non-secp user locks).
   * If the user lock is not Secp256k1Blake160, provide its script dep here. */
  extraCellDeps?: ccc.CellDepLike[];
}

/** Fixed-size placeholder outpoint / header hash (always 32 bytes). */
const PLACEHOLDER_TX_HASH = ccc.hexFrom("0x" + "00".repeat(32));

const NO_USER_LOCK_CAPACITY_CELL_ERROR =
  "Timeout reclaim requires a live capacity cell locked by the Intention's User Lock " +
    "(the exact embedded lock, not only AnyoneCanPay). None was found.";

const INTENTION_NOT_LIVE_ERROR =
  "Intention is no longer live (outpoint not found as a live cell)";

/**
 * Build and send a timeout reclaim (timeout_burn) transaction.
 * This reclaims an Intention that has exceeded the timeout window.
 *
 * Protocol rules for timeout_burn:
 * - User Lock must appear in inputs (user signature required)
 * - No matching Process pair in the transaction
 * - Judge height - pack height >= the Process timeout (legacy default 10800)
 * - Exact capacity and token refund to User Lock
 *
 * @param signer - CCC Signer instance (must control the User Lock)
 * @param config - CID lock configuration
 * @param intentionCell - The Intention cell to reclaim
 * @param options - Optional configuration (feeRate, extraCellDeps)
 * @returns Transaction hash
 *
 * @example
 * ```typescript
 * // For secp256k1 user lock (default)
 * const result = await reclaimTimeout(signer, config, intentionCell);
 *
 * // With custom fee rate
 * const result = await reclaimTimeout(signer, config, intentionCell, { feeRate: 2000n });
 *
 * // For custom user lock, provide its cell dep
 * const result = await reclaimTimeout(signer, config, intentionCell, {
 *   extraCellDeps: [customLockDep]
 * });
 * console.log(`Timeout reclaim tx: ${result.txHash}`);
 * ```
 */
export async function reclaimTimeout(
  signer: ccc.Signer,
  config: CidConfig,
  intentionCell: IntentionCell,
  options?: TimeoutReclaimOptions,
): Promise<TimeoutReclaimResult> {
  const tx = await buildTimeoutReclaimTx(signer, config, intentionCell, options);
  return { txHash: await signer.sendTransaction(tx) };
}

/**
 * Prepare the same timeout_burn transaction as `reclaimTimeout` without signing
 * or broadcasting. The signer must control the embedded User Lock.
 * Provide the current `config.processStateOutPoint` for Process-defined timeouts.
 * Checks the live Intention and its confirmation height, then returns the exact
 * refund with the required headers, script dependencies and fee inputs.
 * Use `estimateTimeoutReclaimFee` for a quote before the timeout is reached.
 */
export async function buildTimeoutReclaimTx(
  signer: ccc.Signer,
  config: CidConfig,
  intentionCell: IntentionCell,
  options?: TimeoutReclaimOptions,
): Promise<ccc.Transaction> {
  const { feeRate, extraCellDeps } = options ?? {};
  const client = signer.client;

  // 1. Verify timeout has been reached using the same creating-tx resolution as
  // getIntention (raw re-check). Pack height comes from the current confirmation.
  if (!intentionCell.outPoint.txHash) {
    throw new Error("Intention cell has no outPoint");
  }

  const confirmation = await getCommittedCreatingConfirmation(
    client,
    intentionCell.outPoint.txHash,
  );
  if (confirmation === null) {
    throw new Error(
      "Intention creating transaction is not committed (missing, rejected, unknown, or unconfirmed after reorg)",
    );
  }
  const { packHeight, packBlockHash } = confirmation;

  const tipHeader = await client.getTipHeader();
  const judgeHeight = tipHeader.number;

  const checkTimeout = (blocks: bigint) => {
    if (judgeHeight - packHeight < blocks) {
      throw new Error(
        `Timeout not reached: judge=${judgeHeight}, pack=${packHeight}, need ${blocks} blocks`,
      );
    }
  };
  // Preserve the early rejection for legacy callers without fetching a live cell.
  if (!config.processStateOutPoint) {
    checkTimeout((await resolveTimeout(client, intentionCell, config)).blocks);
  }

  // 2. Resolve the live Intention (capacity/assets/UL) and verify signer control.
  // A stale/caller-constructed summary is not proof of ownership or refund shape.
  const liveIntention = await requireLiveIntentionCell(
    client,
    config,
    intentionCell,
  );
  const timeout = await resolveTimeout(client, liveIntention, config);
  checkTimeout(timeout.blocks);
  const userLock = await requireSignerControlsUserLock(signer, liveIntention);

  // 3-6. Build timeout reclaim transaction from the live cell
  const tx = await buildTimeoutReclaimSkeleton(
    client,
    config,
    liveIntention,
    extraCellDeps,
    timeout.dep,
  );

  // Pack header: block that currently confirms the Intention
  // Prefer raw tx_status.block_hash — CCC caches headers by height, so a
  // height-keyed lookup can return an orphaned pre-reorg header at the same
  // number. Fall back to getHeaderByNumberNoCache when the hash is unknown.
  if (packBlockHash) {
    tx.headerDeps.push(packBlockHash);
  } else {
    const packHeaderDep = await client.getHeaderByNumberNoCache(packHeight);
    if (!packHeaderDep) {
      throw new Error(`Pack header not found for block ${packHeight}`);
    }
    if (packHeaderDep.number !== packHeight) {
      throw new Error(`Pack header height does not match confirmation block ${packHeight}`);
    }
    tx.headerDeps.push(packHeaderDep.hash);
  }

  // Judge header: use the tip we already fetched (avoid height-keyed cache)
  if (!tipHeader.hash) {
    throw new Error(`Judge header hash missing for tip block ${judgeHeight}`);
  }
  tx.headerDeps.push(tipHeader.hash);

  await completeTimeoutReclaimFee(tx, signer, userLock, feeRate);
  return tx;
}

async function requireSignerControlsUserLock(
  signer: ccc.Signer,
  intentionCell: IntentionCell,
): Promise<ccc.Script> {
  const signerLock = await signer.getRecommendedAddressObj();
  const userLock = fromCkbScript(intentionCell.userLock);
  if (signerLock.script.hash() !== userLock.hash()) {
    throw new Error("Signer does not control the User Lock in this Intention");
  }
  return userLock;
}

/**
 * True if any transaction input is locked by `lock` (by script hash).
 */
async function transactionHasLockInput(
  tx: ccc.Transaction,
  client: ccc.Client,
  lock: ccc.Script,
): Promise<boolean> {
  const lockHash = lock.hash();
  for (const input of tx.inputs) {
    const cell = await input.getCell(client);
    if (cell.cellOutput.lock.hash() === lockHash) {
      return true;
    }
  }
  return false;
}

/**
 * True when a cell matches CCC capacity collection: no type script and empty
 * output data. Reclaim refunds Intention capacity/data, so spending a User Lock
 * cell that holds application data would destroy that data.
 */
function isPureCapacityCell(cell: ccc.Cell): boolean {
  if (cell.cellOutput.type) {
    return false;
  }
  return ccc.bytesFrom(cell.outputData ?? "0x").length === 0;
}

/**
 * Confirm a pure-capacity User Lock candidate is still unspent via getCellLive.
 * CCC `findCellsByLock` yields the client cache first, so a spent fee cell can
 * otherwise be selected forever. RPC errors propagate.
 */
async function selectLivePureCapacityCell(
  client: ccc.Client,
  cell: ccc.Cell,
): Promise<ccc.Cell | null> {
  if (!isPureCapacityCell(cell)) {
    return null;
  }
  const live = await client.getCellLive(cell.outPoint, true);
  if (!live) {
    return null;
  }
  const candidate = live.cellOutput?.lock ? live : cell;
  if (!isPureCapacityCell(candidate)) {
    return null;
  }
  return candidate;
}

/**
 * Ensure the transaction includes a live pure-capacity input locked by the
 * exact embedded User Lock (not merely an AnyoneCanPay lock tied to the same
 * key, and not a typed or data-bearing cell — those would leave an unbalanced
 * type script or lose application data, because fee completion only collects
 * empty-data capacity cells).
 *
 * If a matching User Lock input is already present but spent, it is removed
 * before a live replacement is added so the reclaim never keeps a spent input.
 */
async function ensureEmbeddedUserLockInput(
  tx: ccc.Transaction,
  client: ccc.Client,
  userLock: ccc.Script,
): Promise<void> {
  const lockHash = userLock.hash();

  // Drop spent User Lock inputs (latent: a prior matching input can be stale).
  // Typed / data-bearing live User Lock inputs are left in place; we still look
  // for a pure-capacity live cell below when none of the remaining matches qualify.
  for (let i = tx.inputs.length - 1; i >= 0; i--) {
    const input = tx.inputs[i]!;
    const cell = await input.getCell(client);
    if (cell.cellOutput.lock.hash() !== lockHash) {
      continue;
    }
    const live = await client.getCellLive(input.previousOutput, true);
    if (!live) {
      // Remove only the input. Do not splice witnesses by input index: a lock
      // group's witness sits at the first input of that lock, not one-per-input.
      // prepareTransaction rebuilds lock witnesses later.
      tx.inputs.splice(i, 1);
    }
  }

  if (await transactionHasLockInput(tx, client, userLock)) {
    for (const input of tx.inputs) {
      const cell = await input.getCell(client);
      if (cell.cellOutput.lock.hash() !== lockHash) {
        continue;
      }
      if (await selectLivePureCapacityCell(client, cell)) {
        return;
      }
    }
    // Only typed/data User Lock inputs remain — keep looking for pure capacity
  }

  // Only live pure-capacity cells: reclaim fee path does not balance type scripts
  // or preserve data, and must not select spent CCC-cache entries.
  for await (const cell of client.findCellsByLock(userLock, null, true)) {
    if (tx.inputs.some((input) => input.previousOutput.eq(cell.outPoint))) {
      continue;
    }
    const live = await selectLivePureCapacityCell(client, cell);
    if (!live) {
      continue;
    }
    tx.addInput(live);
    return;
  }

  throw new Error(NO_USER_LOCK_CAPACITY_CELL_ERROR);
}

/**
 * Collect fee inputs / change the same way `reclaimTimeout` does after the
 * skeleton and header deps are in place.
 */
async function completeTimeoutReclaimFee(
  tx: ccc.Transaction,
  signer: ccc.Signer,
  userLock: ccc.Script,
  feeRate?: bigint,
): Promise<void> {
  const client = signer.client;

  // Ensure at least one fee input is locked by the exact embedded User Lock.
  // CCC's secp256k1 signer can also collect AnyoneCanPay cells for the same key;
  // timeout_burn requires the User Lock itself to appear in inputs.
  await ensureEmbeddedUserLockInput(tx, client, userLock);

  // Fee completion must not add spent cached cells (User Lock or AnyoneCanPay).
  const feeSigner = signerSkippingSpentCells(signer);
  await tx.completeInputsByCapacity(feeSigner);
  await tx.completeFeeBy(feeSigner, feeRate);

  await requireAllInputsLive(tx, client, "Timeout reclaim");

  // Re-check after coin selection (ACP-only selection must not strip the User Lock)
  if (!(await transactionHasLockInput(tx, client, userLock))) {
    throw new Error(
      "Timeout reclaim transaction has no input locked by the Intention's User Lock. " +
        "CCC may have selected only AnyoneCanPay (or other) cells for fees. " +
        "Ensure the signer has a live capacity cell at the exact embedded User Lock.",
    );
  }
}

/**
 * Confirm the Intention outpoint is still an unspent CID Intention for this
 * deployment, and re-decode it so refund capacity/assets come from chain —
 * not a stale caller-constructed summary. RPC errors from getCellLive propagate.
 */
async function requireLiveIntentionCell(
  client: ccc.Client,
  config: CidConfig,
  intentionCell: IntentionCell,
): Promise<IntentionCell> {
  const live = await client.getCellLive(
    {
      txHash: intentionCell.outPoint.txHash,
      index: intentionCell.outPoint.index,
    },
    true,
  );
  if (!live) {
    throw new Error(INTENTION_NOT_LIVE_ERROR);
  }
  if (!isCidIntentionLock(live.cellOutput.lock, config)) {
    throw new Error(
      "Outpoint is not a live Intention for the configured CID lock",
    );
  }
  if (live.outPoint) {
    // CCC normalizes OutPoint hashes to lowercase; IntentionCell.outPoint.txHash
    // is a plain string and may be uppercase from callers.
    const requested = ccc.OutPoint.from({
      txHash: intentionCell.outPoint.txHash,
      index: intentionCell.outPoint.index,
    });
    if (!live.outPoint.eq(requested)) {
      throw new Error(
        "Live Intention outpoint does not match the requested outpoint",
      );
    }
  }
  const decoded = await decodeIntentionCell(client, live, "live");
  // CID validates the asset before selecting a spend branch. A decodable live
  // cell isn't necessarily spendable by the configured CID script.
  if (decoded.userLock.hashType === 4) {
    throw new Error("CID does not support reclaiming a data2 embedded User Lock");
  }
  if (decoded.xUdt?.amount === 0n) {
    throw new Error("A zero-amount xUDT Intention cannot be reclaimed by CID");
  }
  if (
    !decoded.xUdt &&
    decoded.capacity <= occupiedCapacity(live.cellOutput.lock, undefined, 0)
  ) {
    throw new Error("CKB Intention capacity must exceed its occupied capacity to reclaim");
  }
  return decoded;
}

/**
 * Build the timeout reclaim transaction skeleton exactly as `reclaimTimeout`
 * builds it before completing fee inputs: Intention input, exact refund output
 * to the User Lock (with xUDT type/data when present), CID code cell dep,
 * xUDT dep (standard xUDT), the secp256k1 dep, and extra cell deps. Header deps
 * are added by the callers (real headers in `reclaimTimeout`, placeholders in
 * `estimateTimeoutReclaimFee`).
 */
async function buildTimeoutReclaimSkeleton(
  client: ccc.Client,
  config: CidConfig,
  liveIntention: IntentionCell,
  extraCellDeps?: ccc.CellDepLike[],
  stateDep?: ccc.CellDep,
): Promise<ccc.Transaction> {
  const userLock = fromCkbScript(liveIntention.userLock);

  const tx = ccc.Transaction.from({
    inputs: [
      {
        previousOutput: {
          txHash: liveIntention.outPoint.txHash,
          index: liveIntention.outPoint.index,
        },
      },
    ],
    outputs: [
      {
        lock: userLock,
        type: liveIntention.xUdt ? liveIntention.xUdt.typeScript : undefined,
        capacity: liveIntention.capacity, // Exact refund from live cell
      },
    ],
    outputsData: [liveIntention.cell.outputData],
  });

  // CID code cell dep
  tx.cellDeps.push(
    ccc.CellDep.from({
      outPoint: {
        txHash: config.cidLockDep.outPoint.txHash,
        index: config.cidLockDep.outPoint.index,
      },
      depType: config.cidLockDep.depType,
    }),
  );

  if (stateDep) tx.addCellDeps(stateDep);

  // xUDT dep if present
  if (liveIntention.xUdt && isStandardXUdt(liveIntention.xUdt.typeScript)) {
    await tx.addCellDepsOfKnownScripts(client, ccc.KnownScript.XUdt);
  }

  // Secp256k1Blake160 dep by default (most common user lock)
  await tx.addCellDepsOfKnownScripts(client, ccc.KnownScript.Secp256k1Blake160);

  // Extra cell deps provided by caller (e.g. for non-secp user locks)
  if (extraCellDeps) {
    tx.addCellDeps(...extraCellDeps);
  }

  return tx;
}

/**
 * Estimate the fee needed for a timeout reclaim transaction.
 * Does not sign or send a transaction; useful for balance checks.
 *
 * Runs the same fee-input collection as `reclaimTimeout` (`ensureEmbeddedUserLockInput`,
 * `completeInputsByCapacity`, `completeFeeBy` / `prepareTransaction`), so the quote
 * reflects the inputs and witnesses the reclaim would actually use — including
 * fragmented wallets and the Secp256k1Blake160 cell dep. Does not require the
 * timeout window to have elapsed (header deps use fixed-size placeholders).
 * `extraCellDeps` are included the same way as in `reclaimTimeout`.
 *
 * @param signer - CCC Signer that controls the Intention's User Lock
 * @param config - CID lock configuration (same as passed to `reclaimTimeout`)
 * @param intentionCell - The Intention cell to reclaim
 * @param feeRate - Optional fee rate in shannons per KB (default: `signer.client.getFeeRate()`)
 * @param extraCellDeps - Optional extra cell deps, same as `reclaimTimeout` options
 * @returns Estimated fee in shannons
 */
export async function estimateTimeoutReclaimFee(
  signer: ccc.Signer,
  config: CidConfig,
  intentionCell: IntentionCell,
  feeRate?: bigint,
  extraCellDeps?: ccc.CellDepLike[],
): Promise<bigint> {
  const client = signer.client;
  const liveIntention = await requireLiveIntentionCell(
    client,
    config,
    intentionCell,
  );
  const userLock = await requireSignerControlsUserLock(signer, liveIntention);

  const tx = await buildTimeoutReclaimSkeleton(
    client,
    config,
    liveIntention,
    extraCellDeps,
    (await resolveTimeout(client, liveIntention, config)).dep,
  );

  // Header deps are fixed-size; placeholders match real pack+judge hash length
  tx.headerDeps.push(PLACEHOLDER_TX_HASH, PLACEHOLDER_TX_HASH);

  await completeTimeoutReclaimFee(tx, signer, userLock, feeRate);

  return tx.getFee(client);
}

/**
 * Check if a signer can reclaim a specific Intention (controls the User Lock).
 *
 * @param signer - CCC Signer instance
 * @param intentionCell - The Intention cell to check
 * @returns True if the signer can reclaim this Intention
 */
export async function canReclaimTimeout(
  signer: ccc.Signer,
  intentionCell: IntentionCell,
): Promise<boolean> {
  const signerLock = await signer.getRecommendedAddressObj();
  const userLock = fromCkbScript(intentionCell.userLock);
  return signerLock.script.hash() === userLock.hash();
}
