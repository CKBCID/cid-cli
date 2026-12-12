import { ccc } from "@ckb-ccc/core";
import type {
  CidConfig,
  IntentionCell,
  TimeoutReclaimResult,
} from "./types.js";
import {
  TIMEOUT_BLOCKS,
  fromCkbScript,
  isStandardXUdt,
  encodeXUdtAmountRaw,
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
 * - Judge height - pack height >= TIMEOUT_BLOCKS (10800)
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
  const { feeRate, extraCellDeps } = options ?? {};
  const client = signer.client;

  // 1. Verify timeout has been reached
  if (!intentionCell.outPoint.txHash) {
    throw new Error("Intention cell has no outPoint");
  }

  const txWithStatus = await client.getTransaction(intentionCell.outPoint.txHash);
  if (!txWithStatus || !txWithStatus.blockNumber) {
    throw new Error("Intention transaction not confirmed");
  }

  const packHeight = txWithStatus.blockNumber;
  const tipHeader = await client.getTipHeader();
  const judgeHeight = tipHeader.number;

  if (judgeHeight - packHeight < TIMEOUT_BLOCKS) {
    throw new Error(
      `Timeout not reached: judge=${judgeHeight}, pack=${packHeight}, need ${TIMEOUT_BLOCKS} blocks`,
    );
  }

  // 2. Verify signer controls the User Lock
  const userLock = await requireSignerControlsUserLock(signer, intentionCell);

  // 3-6. Build timeout reclaim transaction
  const tx = await buildTimeoutReclaimSkeleton(
    client,
    config,
    intentionCell,
    extraCellDeps,
  );

  // Add header deps for timeout verification
  // Pack header: block that confirmed the Intention (load_header(0, Source::GroupInput))
  const packHeaderDep = await client.getHeaderByNumber(packHeight);
  if (!packHeaderDep) {
    throw new Error(`Pack header not found for block ${packHeight}`);
  }
  tx.headerDeps.push(packHeaderDep.hash);

  // Judge header: newest header (max of header deps)
  const judgeHeaderDep = await client.getHeaderByNumber(judgeHeight);
  if (!judgeHeaderDep) {
    throw new Error(`Judge header not found for block ${judgeHeight}`);
  }
  tx.headerDeps.push(judgeHeaderDep.hash);

  await completeTimeoutReclaimFee(tx, signer, userLock, feeRate);

  // Sign and send
  const txHash = await signer.sendTransaction(tx);

  return {
    txHash,
  };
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
 * CCC `completeInputsByCapacity` / `completeFeeBy` collect via `signer.findCells`,
 * which yields the client cache first and does not check liveness. Skip spent
 * cells (User Lock, AnyoneCanPay, or any other) so fee completion cannot add them.
 * RPC errors from `getCellLive` propagate.
 */
function signerSkippingSpentCells(signer: ccc.Signer): ccc.Signer {
  const client = signer.client;
  return new Proxy(signer, {
    get(target, prop, receiver) {
      if (prop === "findCells") {
        return async function* (
          ...args: Parameters<ccc.Signer["findCells"]>
        ): AsyncGenerator<ccc.Cell> {
          for await (const cell of target.findCells(...args)) {
            const live = await client.getCellLive(cell.outPoint, true);
            if (!live) {
              continue;
            }
            yield live.cellOutput?.lock ? live : cell;
          }
        };
      }
      const value = Reflect.get(target, prop, receiver);
      if (typeof value === "function") {
        return (value as (...a: unknown[]) => unknown).bind(target);
      }
      return value;
    },
  });
}

/**
 * Confirm every transaction input is still live. Used after fee completion so a
 * spent cached cell that bypassed findCells filtering cannot remain. RPC errors
 * propagate.
 */
async function requireAllInputsLive(
  tx: ccc.Transaction,
  client: ccc.Client,
): Promise<void> {
  for (const input of tx.inputs) {
    const live = await client.getCellLive(input.previousOutput, true);
    if (!live) {
      throw new Error(
        `Timeout reclaim input is not live: ${input.previousOutput.txHash}#${Number(input.previousOutput.index)}. ` +
          "CCC may have selected a spent cell from the client cache.",
      );
    }
  }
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

  await requireAllInputsLive(tx, client);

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
 * Confirm the Intention outpoint is still unspent before building a reclaim.
 * Stale IntentionCell values would otherwise produce a fee quote / broadcast
 * that the node rejects. RPC errors from getCellLive propagate.
 */
async function requireLiveIntentionOutPoint(
  client: ccc.Client,
  intentionCell: IntentionCell,
): Promise<void> {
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
}

/**
 * Build the timeout reclaim transaction skeleton exactly as `reclaimTimeout`
 * builds it before completing fee inputs: Intention input, exact refund output
 * to the User Lock (with xUDT type/data when present), CID code cell dep,
 * xUDT dep (standard xUDT), the secp256k1 dep, and extra cell deps. Header deps
 * are added by the callers (real headers in `reclaimTimeout`, placeholders in
 * `estimateTimeoutReclaimFee`).
 */
/**
 * Exact refund cell data for timeout reclaim.
 * Prefer the original on-chain bytes so amount 0 (accepted by decode/getIntention)
 * round-trips without the create-time nonzero check on encodeXUdtAmount.
 */
function refundOutputData(intentionCell: IntentionCell): ccc.Hex {
  if (!intentionCell.xUdt) {
    return "0x";
  }
  const onChain = intentionCell.cell?.outputData;
  if (onChain && ccc.bytesFrom(onChain).length >= 16) {
    return onChain;
  }
  // Fallback when the decoded cell object lacks data (e.g. partial fixtures)
  return ccc.hexFrom(encodeXUdtAmountRaw(intentionCell.xUdt.amount));
}

async function buildTimeoutReclaimSkeleton(
  client: ccc.Client,
  config: CidConfig,
  intentionCell: IntentionCell,
  extraCellDeps?: ccc.CellDepLike[],
): Promise<ccc.Transaction> {
  await requireLiveIntentionOutPoint(client, intentionCell);

  const userLock = fromCkbScript(intentionCell.userLock);

  const tx = ccc.Transaction.from({
    inputs: [
      {
        previousOutput: {
          txHash: intentionCell.outPoint.txHash,
          index: intentionCell.outPoint.index,
        },
      },
    ],
    outputs: [
      {
        lock: userLock,
        type: intentionCell.xUdt ? intentionCell.xUdt.typeScript : undefined,
        capacity: intentionCell.capacity, // Exact refund
      },
    ],
    outputsData: [refundOutputData(intentionCell)],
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

  // xUDT dep if present
  if (intentionCell.xUdt && isStandardXUdt(intentionCell.xUdt.typeScript)) {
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
  const userLock = await requireSignerControlsUserLock(signer, intentionCell);

  const tx = await buildTimeoutReclaimSkeleton(
    client,
    config,
    intentionCell,
    extraCellDeps,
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
