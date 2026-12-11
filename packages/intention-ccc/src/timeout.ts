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

  // 3. Build timeout reclaim transaction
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

  // 4. Add CID code cell dep
  tx.cellDeps.push(
    ccc.CellDep.from({
      outPoint: {
        txHash: config.cidLockDep.outPoint.txHash,
        index: config.cidLockDep.outPoint.index,
      },
      depType: config.cidLockDep.depType,
    }),
  );

  // 5. Add header deps for timeout verification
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

  // 6. Add xUDT dep if present
  if (intentionCell.xUdt && isStandardXUdt(intentionCell.xUdt.typeScript)) {
    // Add xUDT code cell dep (required for xUDT validation)
    await tx.addCellDepsOfKnownScripts(client, ccc.KnownScript.XUdt);
  }

  // 7. Add fee inputs from signer (User Lock)
  // The refund output has exact capacity, so fee must come from additional inputs
  
  // Add Secp256k1Blake160 dep by default (most common user lock)
  await tx.addCellDepsOfKnownScripts(client, ccc.KnownScript.Secp256k1Blake160);
  
  // Add any extra cell deps provided by caller (e.g. for non-secp user locks)
  if (extraCellDeps) {
    tx.addCellDeps(...extraCellDeps);
  }
  
  await tx.completeInputsByCapacity(signer);
  await tx.completeFeeBy(signer, feeRate);

  // 8. Sign and send
  const txHash = await signer.sendTransaction(tx);

  return {
    txHash,
  };
}

/**
 * Estimate the fee needed for a timeout reclaim transaction.
 * Does not send a transaction; useful for balance checks.
 *
 * @param client - CCC Client instance
 * @param intentionCell - The Intention cell to reclaim
 * @param feeRate - Optional fee rate (default: network minimum)
 * @returns Estimated fee in shannons
 */
export async function estimateTimeoutReclaimFee(
  client: ccc.Client,
  intentionCell: IntentionCell,
  feeRate?: bigint,
): Promise<bigint> {
  // Rough estimate: 1 Intention input + 1 refund output + 1-2 fee inputs + 0-1 change
  // Typical tx size: ~400-600 bytes
  const rate = feeRate ?? 1000n;
  const estimatedSize = 500n; // bytes
  return (estimatedSize * rate) / 1000n;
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
