import { ccc } from "@ckb-ccc/core";
import type {
  CidConfig,
  IntentionCell,
  TimeoutReclaimResult,
} from "./types.js";
import { TIMEOUT_BLOCKS, fromCkbScript, isStandardXUdt, encodeXUdtAmount } from "./utils.js";

/**
 * Options for timeout reclaim transaction.
 */
export interface TimeoutReclaimOptions {
  /** Optional fee rate in shannons per KB (default: network minimum) */
  feeRate?: bigint;
  /** Optional additional cell deps (e.g. for non-secp user locks).
   * If the user lock is not Secp256k1Blake160, provide its script dep here. */
  extraCellDeps?: ccc.CellDepLike[];
}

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
  const signerLock = await signer.getRecommendedAddressObj();
  const userLock = fromCkbScript(intentionCell.userLock);
  if (signerLock.script.hash() !== userLock.hash()) {
    throw new Error("Signer does not control the User Lock in this Intention");
  }

  // 3-6. Build timeout reclaim transaction (shared skeleton with estimateTimeoutReclaimFee)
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

  // 7. Add fee inputs from signer (User Lock)
  // The refund output has exact capacity, so fee must come from additional inputs
  await tx.completeInputsByCapacity(signer);
  await tx.completeFeeBy(signer, feeRate);

  // 8. Sign and send
  const txHash = await signer.sendTransaction(tx);

  return {
    txHash,
  };
}

/** Length of a secp256k1_blake160 signature placed in the lock witness. */
const SECP256K1_SIGNATURE_LENGTH = 65;

/** Fixed-size placeholder outpoint tx hash (outpoints are always 36 bytes). */
const PLACEHOLDER_TX_HASH = ccc.hexFrom("0x" + "00".repeat(32));

/**
 * Build the timeout reclaim transaction skeleton exactly as `reclaimTimeout`
 * builds it before completing fee inputs: Intention input, exact refund output
 * to the User Lock (with xUDT type/data when present), CID code cell dep,
 * xUDT dep (standard xUDT), the secp256k1 dep, and extra cell deps. Header deps
 * are added by the callers (real headers in `reclaimTimeout`).
 */
async function buildTimeoutReclaimSkeleton(
  client: ccc.Client,
  config: CidConfig,
  intentionCell: IntentionCell,
  extraCellDeps?: ccc.CellDepLike[],
): Promise<ccc.Transaction> {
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
    outputsData: [
      intentionCell.xUdt
        ? ccc.hexFrom(encodeXUdtAmount(intentionCell.xUdt.amount))
        : "0x",
    ],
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
 * Does not send a transaction; useful for balance checks.
 *
 * The size is computed from the reclaim transaction shape that `reclaimTimeout`
 * builds, using the actual Intention cell: the User Lock
 * (including its args size) on the refund output, and the xUDT type script and
 * 16-byte amount data when present. On top of that skeleton it assumes the
 * typical completion by CCC: one fee input locked by the User Lock, one change
 * output locked by the User Lock, and a secp256k1-sized (65-byte) lock witness
 * for the User Lock input group.
 * More fee inputs, larger custom lock witnesses, or `extraCellDeps` make the real fee slightly higher.
 *
 * @param client - CCC Client instance (used to resolve known script cell deps
 *   and, when `feeRate` is omitted, the network fee rate)
 * @param config - CID lock configuration (same as passed to `reclaimTimeout`)
 * @param intentionCell - The Intention cell to reclaim
 * @param feeRate - Optional fee rate in shannons per KB (default: network fee rate)
 * @param extraCellDeps - Optional extra cell deps, same as `reclaimTimeout` options
 * @returns Estimated fee in shannons
 */
export async function estimateTimeoutReclaimFee(
  client: ccc.Client,
  config: CidConfig,
  intentionCell: IntentionCell,
  feeRate?: bigint,
  extraCellDeps?: ccc.CellDepLike[],
): Promise<bigint> {
  const tx = await buildTimeoutReclaimSkeleton(
    client,
    config,
    intentionCell,
    extraCellDeps,
  );

  // Header deps: pack + judge (header hashes are fixed-size)
  tx.headerDeps.push(PLACEHOLDER_TX_HASH, PLACEHOLDER_TX_HASH);
  const userLock = fromCkbScript(intentionCell.userLock);

  // Assumed fee input locked by the User Lock
  tx.inputs.push(
    ccc.CellInput.from({
      previousOutput: { txHash: PLACEHOLDER_TX_HASH, index: 1 },
    }),
  );
  // Assumed change output locked by the User Lock
  tx.addOutput({ lock: userLock, capacity: userLock.occupiedSize });

  // Witnesses: at least one per input. The Intention input (CID lock) needs no
  // signature witness; the User Lock input group carries a secp256k1 witness.
  while (tx.witnesses.length < tx.inputs.length) {
    tx.witnesses.push("0x");
  }
  tx.setWitnessArgs(
    1,
    ccc.WitnessArgs.from({
      lock: ccc.hexFrom(new Uint8Array(SECP256K1_SIGNATURE_LENGTH)),
    }),
  );

  const rate = feeRate ?? (await client.getFeeRate());
  return tx.estimateFee(rate);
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
