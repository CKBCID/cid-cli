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
  let count = 0;
  for await (const cell of client.findCells(
    {
      script: intentionLock,
      scriptType: "lock",
      scriptSearchMode: "prefix", // Use prefix search, not exact
      withData: true,
    },
    "asc",
  )) {
    cells.push(cell);
    count++;
    if (count >= limit) {
      break;
    }
  }
  return Promise.all(
    cells.map((cell) => decodeIntentionCell(client, cell, "live")),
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
    args: "0x", // Empty args for prefix search
  });

  const cells: ccc.Cell[] = [];
  let scanned = 0;
  for await (const cell of client.findCells(
    {
      script: intentionLock,
      scriptType: "lock",
      scriptSearchMode: "prefix", // Prefix search to get all Intentions
      withData: true,
    },
    "asc",
  )) {
    cells.push(cell);
    scanned++;
    // Scan up to limit cells, but we'll filter them next
    if (scanned >= limit) {
      break;
    }
  }
  const decoded = await Promise.all(
    cells.map((cell) => decodeIntentionCell(client, cell, "live")),
  );

  // Filter by user lock hash and limit results
  return decoded
    .filter((intention) => {
      const embeddedUserLock = fromCkbScript(intention.userLock);
      return embeddedUserLock.hash() === targetUserLockHash;
    })
    .slice(0, limit);
}

/**
 * Get a specific Intention cell by outpoint and decode it.
 *
 * @param client - CCC Client instance
 * @param txHash - Transaction hash
 * @param index - Output index
 * @returns Decoded Intention cell with status, or null if not found
 */
export async function getIntention(
  client: ccc.Client,
  txHash: string,
  index: number,
): Promise<IntentionCell | null> {
  try {
    // First try to get as live cell
    const liveCell = await client.getCellLive({ txHash, index }, true);
    if (liveCell) {
      return decodeIntentionCell(client, liveCell, "live");
    }

    // Not live, so get from transaction history (spent)
    const txWithStatus = await client.getTransaction(txHash);
    if (!txWithStatus) {
      return null;
    }

    const output = txWithStatus.transaction.getOutput(index);
    if (!output) {
      return null;
    }

    const cell = ccc.Cell.from({
      ...output,
      outPoint: { txHash, index },
    });

    return decodeIntentionCell(client, cell, "spent");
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
  knownStatus?: IntentionStatus,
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
    // Find the spending transaction
    const spendingInfo = await findSpendingTransaction(client, outPoint);
    if (spendingInfo) {
      spentTxHash = spendingInfo.txHash;
      settlementHop = classifySettlementHop(
        spendingInfo.tx,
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
 * Find the transaction that spent a given outpoint.
 */
async function findSpendingTransaction(
  client: ccc.Client,
  outPoint: ccc.OutPoint,
): Promise<{ txHash: string; tx: ccc.Transaction } | null> {
  try {
    // Search for transactions that use this outpoint as input
    // This is expensive but necessary for accurate status
    const txWithStatus = await client.getTransaction(outPoint.txHash);
    if (!txWithStatus || !txWithStatus.blockNumber) {
      return null;
    }

    // Get recent transactions and check their inputs
    // Note: This is a simplified approach. A production implementation
    // would use indexer APIs to find spending transactions efficiently.
    const tipHeight = await client.getTip();
    const searchRange = 1000n; // Search last 1000 blocks
    const startBlock = txWithStatus.blockNumber;
    const endBlock = startBlock + searchRange > tipHeight ? tipHeight : startBlock + searchRange;

    // Try to find the spending tx by checking recent blocks
    // This is a best-effort approach given CCC's API limitations
    for (let height = startBlock + 1n; height <= endBlock; height++) {
      try {
        const block = await client.getBlockByNumber(height);
        if (block) {
          for (const tx of block.transactions) {
            for (const input of tx.inputs) {
              if (
                input.previousOutput?.txHash === outPoint.txHash &&
                input.previousOutput?.index === outPoint.index
              ) {
                return { txHash: tx.hash(), tx };
              }
            }
          }
        }
      } catch {
        // Block not found or error, continue
        continue;
      }
    }

    return null;
  } catch {
    return null;
  }
}

/**
 * Classify the settlement hop from a spending transaction structure.
 */
function classifySettlementHop(
  tx: ccc.Transaction,
  userLock: { codeHash: Uint8Array | string; hashType: number; args: Uint8Array | string },
  processTypeHash: Uint8Array,
): SettlementHop {
  const userLockScript = fromCkbScript(userLock);
  const userLockHash = userLockScript.hash();
  const processTypeHashHex = ccc.hexFrom(processTypeHash);

  // Check if User Lock appears in inputs (indicates timeout_burn or signed spend)
  let userLockInInputs = false;
  for (const input of tx.inputs) {
    // Note: inputs in CCC Transaction don't have full cell data
    // This is a limitation - we can't directly check input locks
    // A production implementation would fetch input cells
  }

  // Check if User Lock appears in outputs (refund)
  const userLockInOutputs = tx.outputs.some((output) => {
    return output.lock.hash() === userLockHash;
  });

  // Check for Process Type ID in both inputs and outputs (digest_ok indicator)
  let processInInputs = false;
  let processInOutputs = false;

  for (const input of tx.inputs) {
    // Would need to fetch input cell to check type script
    // Limitation: can't determine from transaction alone
  }

  for (const output of tx.outputs) {
    if (output.type) {
      const typeHash = output.type.hash();
      // TYPE_ID script hash matches if this is the Process state cell
      if (typeHash === processTypeHashHex) {
        processInOutputs = true;
      }
    }
  }

  // Classification heuristics based on available data:
  // - If User Lock in outputs but not in inputs: likely digest_incompatible (refund)
  // - If User Lock in both: likely timeout_burn
  // - If no User Lock in outputs: likely digest_ok
  if (userLockInOutputs && !userLockInInputs) {
    return "digest_incompatible";
  }

  if (userLockInInputs && userLockInOutputs) {
    return "timeout_burn";
  }

  if (!userLockInOutputs) {
    return "digest_ok";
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
