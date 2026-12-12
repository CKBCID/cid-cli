import { ccc } from "@ckb-ccc/core";
import { createCidArgs, encodeCidArgs } from "@ckb-cid/intention";
import type {
  CidConfig,
  SendIntentionResult,
  XUdtAsset,
} from "./types.js";
import {
  encodeXUdtAmount,
  isStandardXUdt,
  occupiedCapacity,
  toCccHex,
  toCkbScript,
  XUDT_CODE_HASH,
} from "./utils.js";

/**
 * Build the Intention output lock/type/data for the signer's user lock and
 * validate the requested capacity against the occupied capacity.
 *
 * Shared by `sendIntention` and `estimateIntentionCost` so both apply exactly
 * the same user lock, xUDT checks, and capacity rules:
 * - CKB Intentions: capacity must be strictly greater than occupied
 * - xUDT Intentions: capacity may be exactly occupied
 */
async function buildValidatedIntentionOutput(
  signer: ccc.Signer,
  config: CidConfig,
  processTypeHash: string,
  payloadData: Uint8Array,
  intentionCapacity: bigint,
  xUdt?: XUdtAsset,
): Promise<{
  intentionLock: ccc.Script;
  intentionType: ccc.Script | undefined;
  intentionData: ccc.Hex;
  userLockScript: ccc.Script;
}> {
  // 1. Build Intention lock args from the signer's user lock
  const userLockAddress = await signer.getRecommendedAddressObj();
  const userLockScript = userLockAddress.script;

  // Protocol only supports data/type/data1 (hash_type 0/1/2) for user locks
  // See: protocol contracts utils.rs and calculator validate_intention_args
  if (userLockScript.hashType === "data2") {
    throw new Error(
      "User lock hash_type data2 is not supported by CID protocol. " +
      "Only data, type, and data1 are allowed. " +
      "A data2 user lock would create an Intention that can never be spent."
    );
  }

  const userLock = toCkbScript(userLockScript);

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

  // 2. Validate xUDT if present
  if (xUdt) {
    if (xUdt.amount === 0n) {
      throw new Error("xUDT Intention amount must be nonzero");
    }
    const xudtScript = ccc.Script.from(xUdt.typeScript);
    if (!isStandardXUdt(xudtScript)) {
      throw new Error(
        `xUDT Intention must use official xUDT code hash ${XUDT_CODE_HASH} with hash_type data1`,
      );
    }
  }

  // 3. Build Intention output and check capacity
  const intentionType = xUdt ? ccc.Script.from(xUdt.typeScript) : undefined;
  const intentionData = xUdt ? ccc.hexFrom(encodeXUdtAmount(xUdt.amount)) : "0x";

  const minCapacity = occupiedCapacity(
    intentionLock,
    intentionType,
    xUdt ? 16 : 0,
  );

  // CKB Intentions require capacity > occupied; xUDT may use exactly occupied
  if (xUdt) {
    if (intentionCapacity < minCapacity) {
      throw new Error(
        `intentionCapacity ${intentionCapacity} must be >= occupied ${minCapacity} for xUDT`,
      );
    }
  } else {
    if (intentionCapacity <= minCapacity) {
      throw new Error(
        `intentionCapacity ${intentionCapacity} must be strictly > occupied ${minCapacity} for CKB`,
      );
    }
  }

  return { intentionLock, intentionType, intentionData, userLockScript };
}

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

  // 1-3. Build and validate the Intention output (shared with estimateIntentionCost)
  const { intentionLock, intentionType, intentionData, userLockScript } =
    await buildValidatedIntentionOutput(
      signer,
      config,
      processTypeHash,
      payloadData,
      intentionCapacity,
      xUdt,
    );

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

  // 5. Add xUDT cell dep if needed
  if (xUdt) {
    await tx.addCellDepsOfKnownScripts(client, ccc.KnownScript.XUdt);
  }

  // 6. Complete the transaction (add inputs, change, witnesses)
  if (xUdt) {
    // Collect xUDT inputs
    await tx.completeInputsByUdt(signer, xUdt.typeScript, 0n);
    
    // Add UDT change output if needed (CCC doesn't add this automatically)
    const inputsUdtBalance = await tx.getInputsUdtBalance(client, xUdt.typeScript);
    const outputsUdtBalance = tx.getOutputsUdtBalance(xUdt.typeScript);
    const udtBalanceDiff = inputsUdtBalance - outputsUdtBalance;
    
    if (udtBalanceDiff > 0n) {
      // Add change output to payer lock
      const payerLock = userLockScript;
      tx.addOutput(
        {
          lock: payerLock,
          type: ccc.Script.from(xUdt.typeScript),
        },
        ccc.numLeToBytes(udtBalanceDiff, 16),
      );
    }
  }
  // Complete CKB capacity (will add more inputs if needed for capacity + fee)
  await tx.completeInputsByCapacity(signer);
  await tx.completeFeeBy(signer, feeRate);

  // 7. Sign and send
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
 * The occupied capacity is computed from the signer's user lock exactly as
 * `sendIntention` does (same helper), so the estimate accepts or rejects an
 * `intentionCapacity` exactly when `sendIntention` would for the same signer.
 *
 * @param signer - CCC Signer instance (its recommended lock is the User Lock)
 * @param config - CID lock configuration
 * @param processTypeHash - Process state cell TYPE_ID script hash
 * @param payloadData - Opaque payload bytes
 * @param intentionCapacity - Desired Intention output capacity in shannons
 *   (CKB: must be strictly > occupied; xUDT: must be >= occupied)
 * @param xUdt - Optional xUDT asset
 * @param feeRate - Optional fee rate in shannons per KB (default: the network fee
 *   rate from `signer.client.getFeeRate()`, same source as `estimateTimeoutReclaimFee`)
 * @returns Estimated total capacity needed (Intention + fee + change dust)
 * @throws If the user lock is unsupported (data2), inputs are invalid, or
 *   `intentionCapacity` violates the occupied-capacity rule
 */
export async function estimateIntentionCost(
  signer: ccc.Signer,
  config: CidConfig,
  processTypeHash: string,
  payloadData: Uint8Array,
  intentionCapacity: bigint,
  xUdt?: XUdtAsset,
  feeRate?: bigint,
): Promise<bigint> {
  // Same user lock, encoding, xUDT checks and capacity rules as sendIntention
  await buildValidatedIntentionOutput(
    signer,
    config,
    processTypeHash,
    payloadData,
    intentionCapacity,
    xUdt,
  );

  // Rough estimate: Intention + 2 inputs + 1 change + fee
  // Actual tx size ~600-800 bytes. When feeRate is omitted, use the network fee
  // rate from the signer's client (RPC errors propagate, no silent fallback).
  const rate = feeRate ?? (await signer.client.getFeeRate());
  const estimatedFee = (800n * rate) / 1000n;
  const changeDust = 6_100_000_000n; // ~61 CKB typical secp cell minimum

  return intentionCapacity + estimatedFee + changeDust;
}
