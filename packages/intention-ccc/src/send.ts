import { ccc } from "@ckb-ccc/core";
import { createCidArgs, encodeCidArgs } from "@ckb-cid/intention";
import type {
  CidConfig,
  SendIntentionResult,
  XUdtAsset,
} from "./types.js";
import {
  encodeXUdtAmount,
  occupiedCapacity,
  toCccHex,
  toCkbScript,
} from "./utils.js";

/**
 * Build and send a CID Intention cell transaction.
 *
 * @param signer - CCC Signer instance
 * @param config - CID lock configuration
 * @param processTypeHash - Process state cell TYPE_ID script hash (32 bytes hex)
 * @param payloadData - Opaque payload bytes (supplied by Process plugin)
 * @param intentionCapacity - Intention output capacity in shannons (must be > occupied)
 * @param xUdt - Optional xUDT asset (type script + amount)
 * @param feeRate - Optional fee rate in shannons per KB (default: use network minimum)
 * @returns Transaction hash and Intention output location
 *
 * @example
 * ```typescript
 * const result = await sendIntention(signer, config, processTypeHash, payloadData, 60_000_000_000n);
 * console.log(`Intention created at ${result.txHash}#${result.intentionOutPoint.index}`);
 * ```
 */
export async function sendIntention(
  signer: ccc.Signer,
  config: CidConfig,
  processTypeHash: string,
  payloadData: Uint8Array,
  intentionCapacity: bigint,
  xUdt?: XUdtAsset,
  feeRate?: bigint,
): Promise<SendIntentionResult> {
  const client = signer.client;

  // 1. Build Intention lock args
  const userLockScript = await signer.getRecommendedAddressObj();
  const userLock = toCkbScript(userLockScript.script);

  const processTypeHashBytes = ccc.bytesFrom(toCccHex(processTypeHash));
  if (processTypeHashBytes.length !== 32) {
    throw new Error("processTypeHash must be 32 bytes");
  }

  const cidArgs = createCidArgs({
    processTypeHash: processTypeHashBytes,
    userLock,
    payloadData,
  });
  const lockArgsBytes = encodeCidArgs(cidArgs);

  const intentionLock = ccc.Script.from({
    codeHash: config.cidLock.codeHash,
    hashType: config.cidLock.hashType,
    args: ccc.hexFrom(lockArgsBytes),
  });

  // 2. Build Intention output
  const intentionType = xUdt ? ccc.Script.from(xUdt.typeScript) : undefined;
  const intentionData = xUdt ? ccc.hexFrom(encodeXUdtAmount(xUdt.amount)) : "0x";

  const minCapacity = occupiedCapacity(
    intentionLock,
    intentionType,
    xUdt ? 16 : 0,
  );

  if (intentionCapacity <= minCapacity) {
    throw new Error(
      `intentionCapacity ${intentionCapacity} must be strictly greater than occupied ${minCapacity}`,
    );
  }

  const tx = ccc.Transaction.from({
    outputs: [
      {
        lock: intentionLock,
        type: intentionType,
        capacity: intentionCapacity,
      },
    ],
    outputsData: [intentionData],
  });

  // 3. Add CID code cell dep
  tx.cellDeps.push(
    ccc.CellDep.from({
      outPoint: {
        txHash: config.cidLockDep.outPoint.txHash,
        index: config.cidLockDep.outPoint.index,
      },
      depType: config.cidLockDep.depType,
    }),
  );

  // 4. Complete the transaction (add inputs, change, witnesses)
  if (xUdt) {
    // Collect xUDT inputs to cover the amount
    await tx.completeInputsByUdt(signer, xUdt.typeScript, xUdt.amount);
  }
  // Complete CKB capacity (will add more inputs if needed for capacity + fee)
  await tx.completeInputsByCapacity(signer);
  await tx.completeFeeBy(signer, feeRate);

  // 5. Sign and send
  const txHash = await signer.sendTransaction(tx);

  return {
    txHash,
    intentionOutPoint: {
      txHash,
      index: 0, // Intention is always the first output
    },
  };
}

/**
 * Estimate the total capacity needed for an Intention (output + fee).
 * Does not send a transaction; useful for balance checks.
 *
 * @param client - CCC Client instance
 * @param config - CID lock configuration
 * @param processTypeHash - Process state cell TYPE_ID script hash
 * @param payloadData - Opaque payload bytes
 * @param intentionCapacity - Desired Intention output capacity in shannons
 * @param xUdt - Optional xUDT asset
 * @param feeRate - Optional fee rate (default: network minimum)
 * @returns Estimated total capacity needed (Intention + fee + change dust)
 */
export async function estimateIntentionCost(
  client: ccc.Client,
  config: CidConfig,
  processTypeHash: string,
  payloadData: Uint8Array,
  intentionCapacity: bigint,
  xUdt?: XUdtAsset,
  feeRate?: bigint,
): Promise<bigint> {
  const processTypeHashBytes = ccc.bytesFrom(toCccHex(processTypeHash));
  if (processTypeHashBytes.length !== 32) {
    throw new Error("processTypeHash must be 32 bytes");
  }

  // Estimate lock args size (32 + molecule overhead, typically ~200 bytes total)
  const intentionLock = ccc.Script.from({
    codeHash: config.cidLock.codeHash,
    hashType: config.cidLock.hashType,
    args: ccc.hexFrom(new Uint8Array(32 + payloadData.length + 100)),
  });

  const intentionType = xUdt ? ccc.Script.from(xUdt.typeScript) : undefined;
  const minCapacity = occupiedCapacity(
    intentionLock,
    intentionType,
    xUdt ? 16 : 0,
  );

  if (intentionCapacity <= minCapacity) {
    throw new Error(
      `intentionCapacity ${intentionCapacity} must be > occupied ${minCapacity}`,
    );
  }

  // Rough estimate: Intention + 2 inputs + 1 change + fee
  // Actual tx size ~600-800 bytes, at 1000 shannons/KB = ~1000 shannons
  const rate = feeRate ?? 1000n;
  const estimatedFee = (800n * rate) / 1000n;
  const changeDust = 6_100_000_000n; // ~61 CKB typical secp cell minimum

  return intentionCapacity + estimatedFee + changeDust;
}
