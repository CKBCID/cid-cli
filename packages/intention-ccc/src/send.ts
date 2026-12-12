import { ccc } from "@ckb-ccc/core";
import { createCidArgs, encodeCidArgs } from "@ckb-cid/intention";
import type {
  CidConfig,
  SendIntentionResult,
  XUdtAsset,
} from "./types.js";
import {
  requireAllInputsLive,
  signerSkippingSpentCells,
} from "./liveSigner.js";
import {
  assertXUdtAmount,
  decodeXUdtAmount,
  encodeXUdtAmount,
  isStandardXUdt,
  occupiedCapacity,
  toCccHex,
  toCkbScript,
  XUDT_AMOUNT_MAX,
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
    assertXUdtAmount(xUdt.amount);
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
 * Build the same completed Intention funding transaction that `sendIntention`
 * would sign and broadcast: outputs, CID/xUDT deps, UDT/capacity inputs, fee,
 * change, and signer preparation (including Secp256k1Blake160 cell deps /
 * witnesses via `completeFeeBy` → `prepareTransaction`).
 */
async function buildCompletedIntentionTx(
  signer: ccc.Signer,
  config: CidConfig,
  processTypeHash: string,
  payloadData: Uint8Array,
  intentionCapacity: bigint,
  xUdt?: XUdtAsset,
  feeRate?: bigint,
): Promise<ccc.Transaction> {
  const client = signer.client;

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

  // xUDT cell dep if needed
  if (xUdt) {
    await tx.addCellDepsOfKnownScripts(client, ccc.KnownScript.XUdt);
  }

  // Complete inputs / change / fee (prepareTransaction adds lock deps + witnesses).
  // Skip spent CCC-cache cells for both UDT and capacity collection.
  const fundingSigner = signerSkippingSpentCells(signer);
  if (xUdt) {
    const xUdtType = ccc.Script.from(xUdt.typeScript);
    await tx.completeInputsByUdt(fundingSigner, xUdtType, 0n);

    // CCC may collect more UDT cells than needed (e.g. max u128 + a small cell).
    // Drop surplus UDT inputs so change fits in 16-byte little-endian encoding.
    await trimUdtInputsForEncodableChange(tx, client, xUdtType);

    const inputsUdtBalance = await tx.getInputsUdtBalance(client, xUdtType);
    const outputsUdtBalance = tx.getOutputsUdtBalance(xUdtType);
    const udtBalanceDiff = inputsUdtBalance - outputsUdtBalance;

    if (udtBalanceDiff > 0n) {
      tx.addOutput(
        {
          lock: userLockScript,
          type: xUdtType,
        },
        ccc.numLeToBytes(udtBalanceDiff, 16),
      );
    }
  }
  await tx.completeInputsByCapacity(fundingSigner);
  await tx.completeFeeBy(fundingSigner, feeRate);

  await requireAllInputsLive(tx, client, "Intention send");

  return tx;
}

/**
 * After `completeInputsByUdt`, drop surplus typed inputs when the change would
 * exceed u128 (`2^128 - 1`) and therefore fail `numLeToBytes(..., 16)`. Keep a
 * covering subset so remaining inputs still fund the Intention amount and the
 * resulting change fits. Prefer subsets that retain CKB capacity for the
 * Intention output and fees (drop the removable surplus with the least capacity
 * first) — do not prefer a larger token balance over capacity. If no such
 * subset exists, leave inputs unchanged so the subsequent encode throws the
 * overflow error.
 */
async function trimUdtInputsForEncodableChange(
  tx: ccc.Transaction,
  client: ccc.Client,
  type: ccc.Script,
): Promise<void> {
  const needed = tx.getOutputsUdtBalance(type);
  const udtInputs: { index: number; amount: bigint; capacity: bigint }[] = [];
  for (let i = 0; i < tx.inputs.length; i++) {
    const cell = await tx.inputs[i]!.getCell(client);
    if (!cell.cellOutput.type?.eq(type)) {
      continue;
    }
    udtInputs.push({
      index: i,
      amount: decodeXUdtAmount(ccc.bytesFrom(cell.outputData ?? "0x")),
      capacity: ccc.numFrom(cell.cellOutput.capacity),
    });
  }

  let sum = udtInputs.reduce((acc, u) => acc + u.amount, 0n);
  if (sum < needed) {
    return;
  }
  if (sum - needed <= XUDT_AMOUNT_MAX) {
    return;
  }

  const remaining = [...udtInputs];
  const dropIndexes: number[] = [];
  while (sum - needed > XUDT_AMOUNT_MAX) {
    const removable = remaining.filter((u) => sum - u.amount >= needed);
    if (removable.length === 0) {
      // Cannot cover `needed` with change <= u128 — leave for encode to fail
      return;
    }
    // Drop least CKB capacity first so the kept subset can still fund capacity
    // and fees when no plain CKB cells are available. Tie-break by smaller token
    // amount (prefer keeping a large covering cell when capacity is equal).
    removable.sort((a, b) => {
      if (a.capacity !== b.capacity) {
        return a.capacity < b.capacity ? -1 : 1;
      }
      if (a.amount !== b.amount) {
        return a.amount < b.amount ? -1 : 1;
      }
      return 0;
    });
    const drop = removable[0]!;
    dropIndexes.push(drop.index);
    const idx = remaining.findIndex((u) => u.index === drop.index);
    remaining.splice(idx, 1);
    sum -= drop.amount;
  }

  // Remove from highest index so earlier indexes stay valid; leave witnesses alone
  // (fee path has not prepared witnesses yet; lock-group witness alignment is unchanged).
  dropIndexes.sort((a, b) => b - a);
  for (const i of dropIndexes) {
    tx.inputs.splice(i, 1);
  }
}

/**
 * Build and send a CID Intention cell transaction.
 *
 * @param signer - CCC Signer instance
 * @param config - CID lock configuration
 * @param processTypeHash - Script hash of the Process state cell's TYPE_ID type script (32 bytes hex)
 * @param payloadData - Opaque payload bytes (supplied by Process plugin)
 * @param intentionCapacity - Intention output capacity in shannons
 *   (CKB: must be strictly > occupied; xUDT: may equal occupied)
 * @param xUdt - Optional xUDT asset (type script + amount)
 * @param feeRate - Optional fee rate in shannons per KB (default: `signer.client.getFeeRate()`)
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
  const tx = await buildCompletedIntentionTx(
    signer,
    config,
    processTypeHash,
    payloadData,
    intentionCapacity,
    xUdt,
    feeRate,
  );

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
 * Estimate the CKB cost of sending an Intention (Intention capacity + miner fee).
 * Does not sign or send a transaction; useful for balance checks.
 *
 * Runs the same input collection and fee completion as `sendIntention`
 * (`completeInputsByUdt` / `completeInputsByCapacity` / `completeFeeBy`), including
 * the lock cell deps and witnesses that `prepareTransaction` adds (e.g.
 * Secp256k1Blake160). Returns `intentionCapacity + fee` — the net CKB spent once
 * change is returned to the signer — not the gross capacity of selected inputs
 * (a single large cell can make gross inputs far larger than the true cost).
 * When `feeRate` is omitted, uses `signer.client.getFeeRate()` (RPC errors propagate).
 *
 * @param signer - CCC Signer instance (its recommended lock is the User Lock)
 * @param config - CID lock configuration
 * @param processTypeHash - Script hash of the Process state cell's TYPE_ID type script
 * @param payloadData - Opaque payload bytes
 * @param intentionCapacity - Desired Intention output capacity in shannons
 *   (CKB: must be strictly > occupied; xUDT: must be >= occupied)
 * @param xUdt - Optional xUDT asset
 * @param feeRate - Optional fee rate in shannons per KB (default: the network fee
 *   rate from `signer.client.getFeeRate()`, same source as `estimateTimeoutReclaimFee`)
 * @returns Estimated net CKB cost: Intention capacity + transaction fee
 * @throws If the user lock is unsupported (data2), inputs are invalid,
 *   `intentionCapacity` violates the occupied-capacity rule, or the signer
 *   lacks sufficient live cells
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
  const tx = await buildCompletedIntentionTx(
    signer,
    config,
    processTypeHash,
    payloadData,
    intentionCapacity,
    xUdt,
    feeRate,
  );

  const fee = await tx.getFee(signer.client);
  return intentionCapacity + fee;
}
