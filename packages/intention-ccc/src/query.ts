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
 * Find live Intention cells by Process type hash.
 *
 * @param client - CCC Client instance
 * @param config - CID lock configuration
 * @param processTypeHash - Process state cell TYPE_ID script hash (32 bytes hex)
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

  const cells: ccc.Cell[] = [];
  for await (const cell of client.findCellsByLock(intentionLock, null, true, "asc", limit)) {
    cells.push(cell);
  }
  return Promise.all(
    cells.map((cell) => decodeIntentionCell(client, cell)),
  );
}

/**
 * Find live Intention cells by user lock (embedded in Intention args).
 * This requires fetching all cells with the CID lock and filtering client-side.
 *
 * @param client - CCC Client instance
 * @param config - CID lock configuration
 * @param userLock - User lock script to match (refund destination)
 * @param limit - Maximum number of cells to scan (default: 1000)
 * @returns Array of decoded Intention cells belonging to the user
 */
export async function findIntentionsByUser(
  client: ccc.Client,
  config: CidConfig,
  userLock: ccc.ScriptLike,
  limit = 1000,
): Promise<IntentionCell[]> {
  const targetUserLock = ccc.Script.from(userLock);
  const targetUserLockHash = targetUserLock.hash();

  // Fetch all Intention cells (CID lock with any args)
  const intentionLock = ccc.Script.from({
    codeHash: config.cidLock.codeHash,
    hashType: config.cidLock.hashType,
    args: "0x", // No prefix filter
  });

  const cells: ccc.Cell[] = [];
  for await (const cell of client.findCellsByLock(intentionLock, null, true, "asc", limit)) {
    cells.push(cell);
  }
  const decoded = await Promise.all(
    cells.map((cell) => decodeIntentionCell(client, cell)),
  );

  // Filter by user lock hash
  return decoded.filter((intention) => {
    const embeddedUserLock = fromCkbScript(intention.userLock);
    return embeddedUserLock.hash() === targetUserLockHash;
  });
}

/**
 * Get a specific Intention cell by outpoint and decode it.
 *
 * @param client - CCC Client instance
 * @param txHash - Transaction hash
 * @param index - Output index
 * @returns Decoded Intention cell, or null if not found or spent
 */
export async function getIntention(
  client: ccc.Client,
  txHash: string,
  index: number,
): Promise<IntentionCell | null> {
  try {
    const cell = await client.getCellLive(
      { txHash, index },
      true, // withData
    );
    if (!cell) {
      return null;
    }
    return decodeIntentionCell(client, cell);
  } catch {
    return null;
  }
}

/**
 * Decode an Intention cell from a CCC Cell.
 */
async function decodeIntentionCell(
  client: ccc.Client,
  cell: ccc.Cell,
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

  // Determine status (live by default; spent status requires checking transaction history)
  let status: IntentionStatus = "live";
  let settlementHop: SettlementHop | undefined;
  let spentTxHash: string | undefined;

  // Try to get the cell's current status from the chain
  const outPoint = cell.outPoint;
  if (outPoint) {
    try {
      const liveCell = await client.getCellLive(outPoint, false);
      if (!liveCell) {
        status = "spent";
        // To determine settlement hop, we'd need to fetch the spending transaction
        // and analyze its structure (digest_ok, digest_incompatible, timeout_burn)
        // This is left as "unknown" for now; full analysis requires the spending tx
        settlementHop = "unknown";
      }
    } catch {
      status = "unknown";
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
 * Infer settlement hop from a spending transaction.
 * This is a heuristic based on the protocol rules:
 * - digest_ok: Process Type ID present in both inputs and outputs
 * - digest_incompatible: No matching Process pair, User Lock refund present, User Lock absent from inputs
 * - timeout_burn: User Lock in inputs, no matching Process pair
 */
function inferSettlementHop(
  tx: ccc.Transaction,
  userLock: { codeHash: Uint8Array | string; hashType: number; args: Uint8Array | string },
): SettlementHop {
  const userLockScript = fromCkbScript(userLock);
  const userLockHash = userLockScript.hash();

  // Check if User Lock appears in inputs
  const userLockInInputs = tx.inputs.some((input) => {
    // Note: inputs don't have full cell data here, so we can't check lock directly
    // This is a limitation of the current implementation
    return false; // Conservative: cannot determine without full input cell data
  });

  // Check if any output has the User Lock (refund)
  const userLockInOutputs = tx.outputs.some((output) => {
    return output.lock.hash() === userLockHash;
  });

  // Check for Process Type ID in both inputs and outputs (digest_ok)
  // This requires analyzing Type ID scripts, which is complex
  // For now, we use simple heuristics:
  if (userLockInOutputs && !userLockInInputs) {
    return "digest_incompatible"; // Refund without user signature
  }

  if (userLockInInputs && userLockInOutputs) {
    return "timeout_burn"; // User signed, refund to self
  }

  if (!userLockInOutputs) {
    return "digest_ok"; // No refund, likely executed by Process
  }

  return "unknown";
}

/**
 * Check if an Intention has reached timeout (can be reclaimed via timeout_burn).
 *
 * @param client - CCC Client instance
 * @param intentionCell - Decoded Intention cell
 * @returns True if timeout has been reached
 */
export async function isTimeoutReached(
  client: ccc.Client,
  intentionCell: IntentionCell,
): Promise<boolean> {
  if (!intentionCell.outPoint.txHash) {
    return false;
  }

  try {
    // Get the transaction that created the Intention
    const txWithStatus = await client.getTransaction(intentionCell.outPoint.txHash);
    if (!txWithStatus || !txWithStatus.blockNumber) {
      return false; // Transaction not confirmed
    }

    const packHeight = txWithStatus.blockNumber;
    const tipHeader = await client.getTipHeader();
    const judgeHeight = tipHeader.number;

    return judgeHeight - packHeight >= TIMEOUT_BLOCKS;
  } catch {
    return false;
  }
}
