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

  // 3. Build Intention output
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

  // Get a placeholder user lock for occupied capacity calculation
  // The actual user lock comes from signer in sendIntention, but for estimation
  // we use a typical secp256k1 lock structure (20-byte args)
  // This gives a reasonable estimate; actual may vary by a few CKB based on user lock size
  const placeholderUserLock = {
    codeHash: new Uint8Array(32).fill(0),
    hashType: 1 as const, // type
    args: new Uint8Array(20).fill(0), // Typical secp256k1 args size
  };

  // Build actual CID lock args using the real molecule encoding (same as sendIntention)
  const { createCidArgs, encodeCidArgs } = await import("@ckb-cid/intention");
  const cidArgs = createCidArgs({
    processTypeHash: processTypeHashBytes,
    userLock: placeholderUserLock,
    payloadData,
  });
  const lockArgsBytes = encodeCidArgs(cidArgs);

  const intentionLock = ccc.Script.from({
    codeHash: config.cidLock.codeHash,
    hashType: config.cidLock.hashType,
    args: ccc.hexFrom(lockArgsBytes),
  });

  const intentionType = xUdt ? ccc.Script.from(xUdt.typeScript) : undefined;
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

  // Rough estimate: Intention + 2 inputs + 1 change + fee
  // Actual tx size ~600-800 bytes, at 1000 shannons/KB = ~1000 shannons
  const rate = feeRate ?? 1000n;
  const estimatedFee = (800n * rate) / 1000n;
  const changeDust = 6_100_000_000n; // ~61 CKB typical secp cell minimum

  return intentionCapacity + estimatedFee + changeDust;
}
