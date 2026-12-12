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

    // Refine CCC's UDT selection: aggregate inputs/change must fit u128 (xUDT
    // script overflow checks), prefer CKB capacity, and consider other live
    // same-type cells CCC stopped before collecting.
    await selectUdtInputsForSendableTx(tx, client, fundingSigner, xUdtType);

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

type UdtCandidate = {
  cell: ccc.Cell;
  amount: bigint;
  capacity: bigint;
  key: string;
};

function udtOutPointKey(txHash: string, index: number | bigint): string {
  return `${txHash}#${Number(index)}`;
}

/**
 * After `completeInputsByUdt`, choose a subset of live same-type xUDT cells that:
 * - covers the Intention token amount
 * - keeps the aggregate input sum (and therefore change) within u128 — the
 *   production xUDT script rejects sums of `2^128`
 * - prefers CKB capacity so Intention capacity / fees can be funded when no
 *   plain CKB cells exist (also considers live cells CCC did not select)
 *
 * Spent cached cells are skipped via `fundingSigner.findCells`. If no valid
 * subset exists, throws a clear error instead of building a script-rejected tx.
 */
async function selectUdtInputsForSendableTx(
  tx: ccc.Transaction,
  client: ccc.Client,
  fundingSigner: ccc.Signer,
  type: ccc.Script,
): Promise<void> {
  const needed = tx.getOutputsUdtBalance(type);
  const byKey = new Map<string, UdtCandidate>();

  for (const input of tx.inputs) {
    const cell = await input.getCell(client);
    if (!cell.cellOutput.type?.eq(type)) {
      continue;
    }
    const key = udtOutPointKey(
      input.previousOutput.txHash,
      input.previousOutput.index,
    );
    byKey.set(key, {
      cell,
      amount: decodeXUdtAmount(ccc.bytesFrom(cell.outputData ?? "0x")),
      capacity: ccc.numFrom(cell.cellOutput.capacity),
      key,
    });
  }

  // Include other live same-type cells the signer controls (CCC often stops
  // after two covering inputs and never sees a later capacity-rich cell).
  const scriptSize = type.occupiedSize;
  for await (const cell of fundingSigner.findCells({
    script: type,
    scriptLenRange: [scriptSize, scriptSize + 1],
    outputDataLenRange: [16, ccc.numFrom("0xffffffff")],
  })) {
    if (!cell.cellOutput.type?.eq(type)) {
      continue;
    }
    const key = udtOutPointKey(cell.outPoint.txHash, cell.outPoint.index);
    if (byKey.has(key)) {
      continue;
    }
    byKey.set(key, {
      cell,
      amount: decodeXUdtAmount(ccc.bytesFrom(cell.outputData ?? "0x")),
      capacity: ccc.numFrom(cell.cellOutput.capacity),
      key,
    });
  }

  const candidates = [...byKey.values()];
  if (candidates.length === 0) {
    // No UDT inputs to refine (e.g. tests that stub completeInputsByUdt)
    return;
  }
  const chosen = pickBestUdtSubset(candidates, needed);
  if (!chosen) {
    throw new Error(
      `Unable to select xUDT inputs that cover amount ${needed} while keeping ` +
        `the aggregate input sum within u128 (2^128 - 1). The production xUDT ` +
        `script rejects transactions whose input or output token totals overflow.`,
    );
  }

  const stillNeeded = new Set(chosen.map((c) => c.key));
  const nextInputs: ccc.CellInput[] = [];
  for (const input of tx.inputs) {
    const cell = await input.getCell(client);
    if (!cell.cellOutput.type?.eq(type)) {
      nextInputs.push(input);
      continue;
    }
    const key = udtOutPointKey(
      input.previousOutput.txHash,
      input.previousOutput.index,
    );
    if (stillNeeded.has(key)) {
      nextInputs.push(input);
      stillNeeded.delete(key);
    }
    // Drop selected-but-not-chosen UDT inputs (leave witnesses alone — fee path
    // has not prepared them yet; lock-group alignment stays as-is).
  }

  // Append newly chosen cells CCC had not selected
  for (const c of chosen) {
    if (!stillNeeded.has(c.key)) {
      continue;
    }
    nextInputs.push(
      ccc.CellInput.from({
        previousOutput: c.cell.outPoint,
      }),
    );
  }

  tx.inputs.length = 0;
  tx.inputs.push(...nextInputs);
}

/**
 * Pick a covering subset with aggregate amount in `[needed, XUDT_AMOUNT_MAX]`,
 * maximizing total CKB capacity. Tie-break: fewer cells, then larger token sum
 * (prefer keeping a large covering cell when capacity is equal).
 */
function pickBestUdtSubset(
  candidates: UdtCandidate[],
  needed: bigint,
): UdtCandidate[] | null {
  const n = candidates.length;
  if (n === 0) {
    return null;
  }
  // Practical wallet UDT cell counts are small; cap enumeration for safety.
  const limitN = Math.min(n, 20);
  const pool = candidates.slice(0, limitN);

  let bestMask = 0;
  let bestCap = -1n;
  let bestCount = Number.POSITIVE_INFINITY;
  let bestAmount = -1n;
  let found = false;

  const limit = 1 << pool.length;
  for (let mask = 1; mask < limit; mask++) {
    let sum = 0n;
    let cap = 0n;
    let count = 0;
    for (let i = 0; i < pool.length; i++) {
      if ((mask & (1 << i)) === 0) {
        continue;
      }
      sum += pool[i]!.amount;
      if (sum > XUDT_AMOUNT_MAX) {
        break;
      }
      cap += pool[i]!.capacity;
      count++;
    }
    if (sum < needed || sum > XUDT_AMOUNT_MAX) {
      continue;
    }
    // change = sum - needed is necessarily <= XUDT_AMOUNT_MAX when sum is.
    if (
      !found ||
      cap > bestCap ||
      (cap === bestCap && count < bestCount) ||
      (cap === bestCap && count === bestCount && sum > bestAmount)
    ) {
      found = true;
      bestMask = mask;
      bestCap = cap;
      bestCount = count;
      bestAmount = sum;
    }
  }

  if (!found) {
    return null;
  }
  return pool.filter((_, i) => (bestMask & (1 << i)) !== 0);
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
