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
  addMatchingXUdtCellDep,
  assertXUdtAmount,
  decodeXUdtAmount,
  encodeXUdtAmount,
  isStandardXUdt,
  occupiedCapacity,
  toCccHex,
  toCkbScript,
  XUDT_AMOUNT_MAX,
  DEFAULT_TESTNET_CID_LOCK,
  XUDT_CODE_HASH,
  XUDT_TESTNET_TYPE_HASH,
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
  // Fail closed before touching the signer for cheap, caller-controlled inputs.
  if (intentionCapacity < 0n || intentionCapacity > (1n << 64n) - 1n) {
    throw new RangeError(
      "intentionCapacity must fit in an unsigned 64-bit integer",
    );
  }
  if (!/^(?:0x)?[0-9a-f]{64}$/i.test(processTypeHash)) {
    throw new Error("processTypeHash must be 32 bytes of hex");
  }
  const processTypeHashBytes = ccc.bytesFrom(toCccHex(processTypeHash));
  if (processTypeHashBytes.every((byte) => byte === 0)) {
    throw new Error(
      "processTypeHash must not be all-zero; use the Process state TYPE_ID script hash",
    );
  }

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
        `xUDT Intention must use official xUDT code hash ${XUDT_CODE_HASH} with hash_type data1 or testnet ${XUDT_TESTNET_TYPE_HASH} with hash_type type`,
      );
    }
    // The public testnet CID migrated in place. TYPE_ID identifies the lock,
    // while its live code outpoint changes across releases.
    if (
      xudtScript.hashType === "type" &&
      intentionLock.codeHash.toLowerCase() ===
        DEFAULT_TESTNET_CID_LOCK.codeHash.toLowerCase()
    ) {
      const dep = config.cidLockDep;
      const code = dep.depType === "code"
        ? await signer.client.getCellLive(dep.outPoint, false)
        : undefined;
      if (code?.cellOutput.type?.hash() !== intentionLock.codeHash) {
        throw new Error("Testnet Type xUDT requires a live CID code Cell matching the configured TYPE_ID");
      }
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
 * Prepare the transaction used by `sendIntention` without signing or broadcasting.
 * Takes the same arguments, including the State TYPE_ID script hash, output
 * capacity in shannons and optional fee rate in shannons per KB.
 * The signer supplies the User Lock, live funding cells and witness placeholders.
 * Output 0 is the Intention. Change, dependencies and fees are already included.
 */
export async function buildCompletedIntentionTx(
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

  // xUDT cell dep if needed — attach the client's XUdt dep only when its live
  // code cell satisfies the token script (Data1 data hash or TYPE_ID type hash).
  if (xUdt) {
    await addMatchingXUdtCellDep(tx, client, xUdt.typeScript);
  }

  // Complete inputs / change / fee (prepareTransaction adds lock deps + witnesses).
  // Skip spent CCC-cache cells for both UDT and capacity collection.
  const fundingSigner = signerSkippingSpentCells(signer);
  let udtChangeIndex: number | undefined;
  if (xUdt) {
    const xUdtType = ccc.Script.from(xUdt.typeScript);
    await tx.completeInputsByUdt(fundingSigner, xUdtType, 0n);

    // Refine CCC's UDT selection: keep a small CCC-like subset when u128-valid
    // and fundable; expand with other live same-type cells only for capacity.
    await selectUdtInputsForSendableTx(
      tx,
      client,
      fundingSigner,
      xUdtType,
      userLockScript,
      intentionCapacity,
    );

    const inputsUdtBalance = await tx.getInputsUdtBalance(client, xUdtType);
    const outputsUdtBalance = tx.getOutputsUdtBalance(xUdtType);
    const udtBalanceDiff = inputsUdtBalance - outputsUdtBalance;

    if (udtBalanceDiff > 0n) {
      udtChangeIndex = tx.outputs.length;
      tx.addOutput(
        {
          lock: userLockScript,
          type: xUdtType,
        },
        // Non-wrapping u128 encode (rejects values that would silently wrap).
        encodeXUdtAmount(udtBalanceDiff),
      );
    }
  }
  await tx.completeInputsByCapacity(fundingSigner);
  if (udtChangeIndex === undefined) {
    await tx.completeFeeBy(fundingSigner, feeRate);
  } else {
    // Keep plain CKB change when possible, but the existing xUDT change can
    // hold residual CKB when it is too small for a separate cell. Try on a
    // clone because CCC's failed completion can mutate the selected inputs.
    const withPlainChange = tx.clone();
    const resolvedFeeRate = feeRate ?? (await client.getFeeRate());
    try {
      await withPlainChange.completeFeeBy(fundingSigner, resolvedFeeRate);
      tx.copy(withPlainChange);
    } catch (error) {
      if (
        !(error instanceof ccc.ErrorTransactionInsufficientCapacity) ||
        !error.isForChange
      ) {
        throw error;
      }
      await tx.completeFeeChangeToOutput(fundingSigner, udtChangeIndex, resolvedFeeRate);
    }
  }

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

function sumUdtAmounts(cells: UdtCandidate[]): bigint {
  return cells.reduce((acc, c) => acc + c.amount, 0n);
}

function sumUdtCapacities(cells: UdtCandidate[]): bigint {
  return cells.reduce((acc, c) => acc + c.capacity, 0n);
}

function isUdtAggregateValid(cells: UdtCandidate[], needed: bigint): boolean {
  const sum = sumUdtAmounts(cells);
  return sum >= needed && sum <= XUDT_AMOUNT_MAX;
}

/**
 * After `completeInputsByUdt`, refine live same-type xUDT inputs so that:
 * - the aggregate input sum (and change) stays within u128
 * - the subset stays small / CCC-like when that is fundable
 * - capacity-rich cells CCC skipped are added only when needed for capacity/fees
 *
 * Considers every live candidate (no first-N cutoff). Spent cached cells are
 * skipped via `fundingSigner.findCells`. If no u128-valid covering subset
 * exists, throws instead of building a script-rejected transaction.
 */
async function selectUdtInputsForSendableTx(
  tx: ccc.Transaction,
  client: ccc.Client,
  fundingSigner: ccc.Signer,
  type: ccc.Script,
  userLockScript: ccc.Script,
  intentionCapacity: bigint,
): Promise<void> {
  const needed = tx.getOutputsUdtBalance(type);
  const selected: UdtCandidate[] = [];
  const selectedKeys = new Set<string>();

  for (const input of tx.inputs) {
    const cell = await input.getCell(client);
    if (!cell.cellOutput.type?.eq(type)) {
      continue;
    }
    const key = udtOutPointKey(
      input.previousOutput.txHash,
      input.previousOutput.index,
    );
    selectedKeys.add(key);
    selected.push({
      cell,
      amount: decodeXUdtAmount(ccc.bytesFrom(cell.outputData ?? "0x")),
      capacity: ccc.numFrom(cell.cellOutput.capacity),
      key,
    });
  }

  const extras: UdtCandidate[] = [];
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
    if (selectedKeys.has(key)) {
      continue;
    }
    extras.push({
      cell,
      amount: decodeXUdtAmount(ccc.bytesFrom(cell.outputData ?? "0x")),
      capacity: ccc.numFrom(cell.cellOutput.capacity),
      key,
    });
  }

  const all = [...selected, ...extras];
  if (all.length === 0) {
    // No UDT inputs to refine (e.g. tests that stub completeInputsByUdt)
    return;
  }

  // Prefer CCC's selection when it already satisfies the u128 aggregate rule.
  // Otherwise search the full live set immediately — a pads-first CCC selection
  // often omits the only mixed cover, and searching that partial set alone must
  // not fail-closed before the full wallet is considered.
  let chosen: UdtCandidate[] | null = null;
  if (selected.length > 0 && isUdtAggregateValid(selected, needed)) {
    chosen = selected;
  } else {
    chosen = findSmallValidUdtSubset(all, needed, selectedKeys);
  }

  if (!chosen) {
    throw new Error(
      `Unable to select xUDT inputs that cover amount ${needed} while keeping ` +
        `the aggregate input sum within u128 (2^128 - 1). The production xUDT ` +
        `script rejects transactions whose input or output token totals overflow.`,
    );
  }

  const plainCkb = await sumPlainCkbCapacity(fundingSigner);
  // Occupied size of an xUDT change cell; included only for subsets with surplus.
  const udtChangeOccupied = occupiedCapacity(userLockScript, type, 16);
  // CCC completeFeeBy may also need a plain CKB change output under the user lock.
  const ckbChangeOccupied = occupiedCapacity(userLockScript, undefined, 0);

  if (
    !subsetCanFund(
      chosen,
      needed,
      intentionCapacity,
      udtChangeOccupied,
      ckbChangeOccupied,
      plainCkb,
    )
  ) {
    const upgraded = findCapacitySufficientUdtSubset(
      all,
      needed,
      intentionCapacity,
      udtChangeOccupied,
      ckbChangeOccupied,
      plainCkb,
      selectedKeys,
    );
    // If no candidate clears the change floor, let the real fee builder
    // check the original u128-valid subset. An exact miner-fee remainder
    // requires no change output at all.
    chosen = upgraded ?? chosen;
  } else {
    // Prefer a smaller cover, or an equally small fundable cover with more
    // capacity — CCC's first choice can be order-dependent among same-count
    // singles/pairs that differ only in capacity headroom.
    const better = findCapacitySufficientUdtSubset(
      all,
      needed,
      intentionCapacity,
      udtChangeOccupied,
      ckbChangeOccupied,
      plainCkb,
      selectedKeys,
    );
    if (
      better &&
      (better.length < chosen.length ||
        (better.length === chosen.length &&
          sumUdtCapacities(better) > sumUdtCapacities(chosen)))
    ) {
      chosen = better;
    }
  }

  await applyUdtInputSubset(tx, client, type, chosen);
}

async function sumPlainCkbCapacity(fundingSigner: ccc.Signer): Promise<bigint> {
  let total = 0n;
  for await (const cell of fundingSigner.findCells({
    scriptLenRange: [0, 1],
    outputDataLenRange: [0, 1],
  })) {
    if (cell.cellOutput.type) {
      continue;
    }
    total += ccc.numFrom(cell.cellOutput.capacity);
  }
  return total;
}

/**
 * Capacity needed from inputs for a specific UDT subset.
 *
 * CCC pays the fee from residual capacity above change occupied size. Do not
 * stack an extra fee pad on top of change occupied — that rejects wallets
 * whose surplus is only slightly above the change cell minimum (e.g. 43.5 CKB
 * when plain CKB change occupied is 43 CKB). For exact-amount covers, require
 * plain CKB change occupied; for token surplus, leftover capacity sits in the
 * xUDT change cell so only that occupied floor applies.
 */
function subsetFundingRequired(
  subset: UdtCandidate[],
  needed: bigint,
  intentionCapacity: bigint,
  udtChangeOccupied: bigint,
  ckbChangeOccupied: bigint,
): bigint {
  const changeFloor =
    sumUdtAmounts(subset) > needed ? udtChangeOccupied : ckbChangeOccupied;
  return intentionCapacity + changeFloor;
}

function subsetCanFund(
  subset: UdtCandidate[],
  needed: bigint,
  intentionCapacity: bigint,
  udtChangeOccupied: bigint,
  ckbChangeOccupied: bigint,
  plainCkb: bigint,
): boolean {
  return (
    sumUdtCapacities(subset) + plainCkb >=
    subsetFundingRequired(
      subset,
      needed,
      intentionCapacity,
      udtChangeOccupied,
      ckbChangeOccupied,
    )
  );
}

/**
 * Small covering subset with aggregate in `[needed, XUDT_AMOUNT_MAX]`.
 * Prefers fewest cells; among ties, CCC-selected cells and larger token amounts.
 * Scans all candidates — no first-N cutoff. Uses exhaustive search for wallet-
 * sized pools and DFS otherwise so 3+ covers are not missed by greedy traps.
 */
function findSmallValidUdtSubset(
  candidates: UdtCandidate[],
  needed: bigint,
  preferredKeys: Set<string>,
): UdtCandidate[] | null {
  if (candidates.length === 0) {
    return null;
  }

  const singles = candidates.filter(
    (c) => c.amount >= needed && c.amount <= XUDT_AMOUNT_MAX,
  );
  if (singles.length > 0) {
    return [pickPreferredUdtCell(singles, preferredKeys)];
  }

  // Pairs — O(n^2), fine for wallet-scale cell counts
  let bestPair: UdtCandidate[] | null = null;
  let bestPref = -1;
  let bestAmount = -1n;
  for (let i = 0; i < candidates.length; i++) {
    for (let j = i + 1; j < candidates.length; j++) {
      const a = candidates[i]!;
      const b = candidates[j]!;
      const sum = a.amount + b.amount;
      if (sum < needed || sum > XUDT_AMOUNT_MAX) {
        continue;
      }
      const pref =
        (preferredKeys.has(a.key) ? 1 : 0) + (preferredKeys.has(b.key) ? 1 : 0);
      if (
        !bestPair ||
        pref > bestPref ||
        (pref === bestPref && sum > bestAmount)
      ) {
        bestPair = [a, b];
        bestPref = pref;
        bestAmount = sum;
        if (pref === 2) {
          return bestPair;
        }
      }
    }
  }
  if (bestPair) {
    return bestPair;
  }

  return findMinCountValidCover(candidates, needed, preferredKeys);
}

function pickPreferredUdtCell(
  cells: UdtCandidate[],
  preferredKeys: Set<string>,
): UdtCandidate {
  const preferred = cells.filter((c) => preferredKeys.has(c.key));
  const pool = preferred.length > 0 ? preferred : cells;
  return pool.reduce((best, c) => {
    if (c.amount !== best.amount) {
      return c.amount > best.amount ? c : best;
    }
    if (c.capacity !== best.capacity) {
      return c.capacity > best.capacity ? c : best;
    }
    return best;
  });
}

/**
 * Among fundable singles, prefer higher capacity headroom (order-independent),
 * then CCC-selected keys, then less token surplus.
 */
function pickPreferredFundableUdtCell(
  cells: UdtCandidate[],
  preferredKeys: Set<string>,
): UdtCandidate {
  return cells.reduce((best, c) => {
    if (c.capacity !== best.capacity) {
      return c.capacity > best.capacity ? c : best;
    }
    const cPref = preferredKeys.has(c.key);
    const bestPref = preferredKeys.has(best.key);
    if (cPref !== bestPref) {
      return cPref ? c : best;
    }
    // Prefer less surplus when capacity ties (cheaper change / closer fit)
    if (c.amount !== best.amount) {
      return c.amount < best.amount ? c : best;
    }
    return best;
  });
}

type CoverScore = {
  subset: UdtCandidate[];
  count: number;
  pref: number;
  amount: bigint;
  capacity: bigint;
};

function scoreCover(
  subset: UdtCandidate[],
  preferredKeys: Set<string>,
): CoverScore {
  return {
    subset: subset.slice(),
    count: subset.length,
    pref: subset.reduce(
      (n, c) => n + (preferredKeys.has(c.key) ? 1 : 0),
      0,
    ),
    amount: sumUdtAmounts(subset),
    capacity: sumUdtCapacities(subset),
  };
}

function isBetterSmallCover(a: CoverScore, b: CoverScore): boolean {
  if (a.count !== b.count) {
    return a.count < b.count;
  }
  if (a.pref !== b.pref) {
    return a.pref > b.pref;
  }
  if (a.amount !== b.amount) {
    return a.amount > b.amount;
  }
  return a.capacity > b.capacity;
}

function isBetterFundableCover(a: CoverScore, b: CoverScore): boolean {
  if (a.count !== b.count) {
    return a.count < b.count;
  }
  // Capacity before CCC-selection preference — a low-cap cell that CCC picked
  // must not beat a higher-cap mixed/equal cover of the same size.
  if (a.capacity !== b.capacity) {
    return a.capacity > b.capacity;
  }
  if (a.pref !== b.pref) {
    return a.pref > b.pref;
  }
  return a.amount < b.amount;
}

/**
 * Cells that can appear in a multi-cell u128 cover (combine with at least one
 * other candidate without exceeding MAX). Near-MAX distractors that only work
 * alone are excluded from 3+ search — singles/pairs already handled them.
 */
function multiJoinableCandidates(candidates: UdtCandidate[]): UdtCandidate[] {
  return candidates.filter((c, i) => {
    for (let j = 0; j < candidates.length; j++) {
      if (i === j) {
        continue;
      }
      if (c.amount + candidates[j]!.amount <= XUDT_AMOUNT_MAX) {
        return true;
      }
    }
    return false;
  });
}

/** Soft visit budget for DFS; exceeded → fallback without claiming impossibility. */
const UDT_DFS_VISIT_BUDGET = 500_000;
/** Harder complete-phase budget when the soft DFS search is inconclusive. */
const UDT_DFS_COMPLETE_BUDGET = 5_000_000;

/**
 * Bounded cover for large equal-amount wallets: take the fewest cells of one
 * amount that cover `needed` within u128, preferring highest capacity when a
 * funding predicate is present (so low-cap majority cells do not hide a
 * fundable minority). O(n log n) — no combinatorial explosion.
 */
function coverUsingEqualAmountGroups(
  candidates: UdtCandidate[],
  needed: bigint,
  preferredKeys: Set<string>,
  predicate?: (subset: UdtCandidate[]) => boolean,
): UdtCandidate[] | null {
  const byAmount = new Map<string, UdtCandidate[]>();
  for (const c of candidates) {
    const key = c.amount.toString();
    const group = byAmount.get(key);
    if (group) {
      group.push(c);
    } else {
      byAmount.set(key, [c]);
    }
  }

  let best: CoverScore | null = null;
  for (const group of byAmount.values()) {
    const amount = group[0]!.amount;
    if (amount <= 0n) {
      continue;
    }
    let count = (needed + amount - 1n) / amount; // ceil(needed / amount)
    if (count < 1n) {
      count = 1n;
    }
    if (count * amount > XUDT_AMOUNT_MAX) {
      continue;
    }
    if (BigInt(group.length) < count) {
      continue;
    }

    const sorted = [...group].sort((a, b) => {
      if (predicate) {
        if (a.capacity !== b.capacity) {
          return a.capacity > b.capacity ? -1 : 1;
        }
      }
      const ap = preferredKeys.has(a.key) ? 1 : 0;
      const bp = preferredKeys.has(b.key) ? 1 : 0;
      if (ap !== bp) {
        return bp - ap;
      }
      if (a.capacity !== b.capacity) {
        return a.capacity > b.capacity ? -1 : 1;
      }
      return 0;
    });

    for (
      let n = Number(count);
      n <= sorted.length && amount * BigInt(n) <= XUDT_AMOUNT_MAX;
      n++
    ) {
      const subset = sorted.slice(0, n);
      const sum = amount * BigInt(n);
      if (sum < needed) {
        continue;
      }
      if (predicate && !predicate(subset)) {
        // Same amount: more cells add capacity; keep growing while under MAX.
        continue;
      }
      const score = scoreCover(subset, preferredKeys);
      if (
        !best ||
        (predicate
          ? isBetterFundableCover(score, best)
          : isBetterSmallCover(score, best))
      ) {
        best = score;
      }
      break; // minimum n for this amount that satisfies the predicate
    }
  }
  return best?.subset ?? null;
}

function considerCoverCandidate(
  best: CoverScore | null,
  subset: UdtCandidate[] | null,
  preferredKeys: Set<string>,
  predicate?: (subset: UdtCandidate[]) => boolean,
): CoverScore | null {
  if (!subset) {
    return best;
  }
  const score = scoreCover(subset, preferredKeys);
  if (
    !best ||
    (predicate
      ? isBetterFundableCover(score, best)
      : isBetterSmallCover(score, best))
  ) {
    return score;
  }
  return best;
}

/** Cap focused enumeration so large wallets stay fast and order-independent. */
const UDT_FOCUS_POOL_LIMIT = 64;
const UDT_FOCUS_PER_AMOUNT = 6;
const UDT_FIXED_SIZE_LIMITS: Record<3 | 4 | 5, number> = {
  3: 64,
  4: 48,
  5: 36,
};

function topByCapacity(cells: UdtCandidate[], limit: number): UdtCandidate[] {
  return [...cells]
    .sort((a, b) => {
      if (a.capacity !== b.capacity) {
        return a.capacity > b.capacity ? -1 : 1;
      }
      if (a.amount !== b.amount) {
        return a.amount > b.amount ? -1 : 1;
      }
      return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
    })
    .slice(0, limit);
}

/**
 * Order-independent focus set that preserves amount diversity.
 *
 * High-capacity pads must not displace lower-capacity cells of distinct
 * amounts: those can be the only valid small cover. Fill by round-robin across
 * amount groups (largest amounts first), then with global top capacity — never
 * by re-trimming the mixed set down to pure capacity rank.
 */
function buildFocusedSearchPool(
  pool: UdtCandidate[],
  limit: number = UDT_FOCUS_POOL_LIMIT,
): UdtCandidate[] {
  if (pool.length <= limit) {
    return topByCapacity(pool, pool.length);
  }

  const byAmount = new Map<string, UdtCandidate[]>();
  for (const c of pool) {
    const key = c.amount.toString();
    const group = byAmount.get(key);
    if (group) {
      group.push(c);
    } else {
      byAmount.set(key, [c]);
    }
  }

  // Prefer larger amounts — they form small covers; pads (amount 1) come last.
  const groups = [...byAmount.values()].sort((a, b) => {
    const aa = a[0]!.amount;
    const ba = b[0]!.amount;
    if (aa !== ba) {
      return aa > ba ? -1 : 1;
    }
    return 0;
  });

  const rankedGroups = groups.map((g) => topByCapacity(g, g.length));
  const selected = new Map<string, UdtCandidate>();

  for (let quota = 1; quota <= UDT_FOCUS_PER_AMOUNT; quota++) {
    for (const ranked of rankedGroups) {
      if (selected.size >= limit) {
        break;
      }
      const next = ranked[quota - 1];
      if (next) {
        selected.set(next.key, next);
      }
    }
    if (selected.size >= limit) {
      break;
    }
  }

  for (const c of topByCapacity(pool, pool.length)) {
    if (selected.size >= limit) {
      break;
    }
    selected.set(c.key, c);
  }

  return topByCapacity([...selected.values()], selected.size);
}

/**
 * All combinations of exactly `size` cells (3–5) with aggregate in
 * `[needed, MAX]` that pass `predicate`. Operates on an amount-preserving
 * focused pool so large wallets stay bounded and order-independent.
 */
function findFixedSizeCover(
  pool: UdtCandidate[],
  needed: bigint,
  preferredKeys: Set<string>,
  size: 3 | 4 | 5,
  predicate?: (subset: UdtCandidate[]) => boolean,
): UdtCandidate[] | null {
  const searchPool = buildFocusedSearchPool(
    pool,
    Math.min(pool.length, UDT_FIXED_SIZE_LIMITS[size]),
  );
  const n = searchPool.length;
  if (n < size) {
    return null;
  }
  const state: { best: CoverScore | null } = { best: null };

  const accept = (subset: UdtCandidate[]): void => {
    let sum = 0n;
    for (const c of subset) {
      sum += c.amount;
      if (sum > XUDT_AMOUNT_MAX) {
        return;
      }
    }
    if (sum < needed || sum > XUDT_AMOUNT_MAX) {
      return;
    }
    if (predicate && !predicate(subset)) {
      return;
    }
    state.best = considerCoverCandidate(
      state.best,
      subset,
      preferredKeys,
      predicate,
    );
  };

  const dfsSize = (start: number, chosen: UdtCandidate[], sum: bigint): void => {
    if (chosen.length === size) {
      // Copy — `chosen` is mutated by backtracking after we return.
      accept(chosen.slice());
      return;
    }
    for (let i = start; i < n; i++) {
      const c = searchPool[i]!;
      const next = sum + c.amount;
      if (next > XUDT_AMOUNT_MAX) {
        continue;
      }
      chosen.push(c);
      dfsSize(i + 1, chosen, next);
      chosen.pop();
    }
  };

  dfsSize(0, [], 0n);
  return state.best?.subset ?? null;
}

/** Visit budget for exact full-pool k-cover search (no exponential wallet scan). */
const UDT_EXACT_VISIT_BUDGET = 3_000_000;

function sortByAmountAsc(pool: UdtCandidate[]): UdtCandidate[] {
  return [...pool].sort((a, b) => {
    if (a.amount !== b.amount) {
      return a.amount < b.amount ? -1 : 1;
    }
    return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
  });
}

function sortByAmountDesc(pool: UdtCandidate[]): UdtCandidate[] {
  return [...pool].sort((a, b) => {
    if (a.amount !== b.amount) {
      return a.amount > b.amount ? -1 : 1;
    }
    return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
  });
}

/**
 * Exact fixed-size cover on `pool` with no focus trim.
 *
 * Any u128-valid cover contains at most one cell with amount > MAX/2. Among
 * cells ≤ MAX/2, a needed/3 high/low split keeps near-half distractors from
 * burying low-amount quads under descending DFS — but covers may use 0..k
 * cells above remNeeded/3 (three or more is common when needed ≪ MAX; the
 * old 2-high cap only holds near MAX where a third high overflows). Nested
 * calls with a >MAX/2 base use the same enumeration on the remainder.
 *
 * highCount runs max→0 with per-phase budget slices so an all-lows phase of
 * amount-valid but unfundable combinations cannot truncate before 3+ highs.
 *
 * An improvement pass (priorBestCount set) must not abort before a strictly
 * smaller cover is found or the search completes / hits the visit budget.
 */
function findExactSizeCover(
  pool: UdtCandidate[],
  needed: bigint,
  preferredKeys: Set<string>,
  size: 3 | 4 | 5,
  predicate?: (subset: UdtCandidate[]) => boolean,
  /**
   * Prior cover size when searching for a strictly smaller cover. Kept for
   * callers; improvement passes use the full visit budget and must not
   * early-exit until a smaller cover is found or the search completes.
   */
  priorBestCount?: number,
): { subset: UdtCandidate[] | null; exhausted: boolean } {
  void priorBestCount;
  const halfMax = XUDT_AMOUNT_MAX / 2n;
  const rest = pool.filter(
    (c) => c.amount <= halfMax && c.amount <= XUDT_AMOUNT_MAX,
  );
  const larges = pool.filter(
    (c) => c.amount > halfMax && c.amount <= XUDT_AMOUNT_MAX,
  );

  const state: { best: CoverScore | null } = { best: null };
  let visits = 0;
  let truncated = false;
  // Improvement passes still get the full budget: a tighter cap plus early
  // exit previously abandoned k=4 before reaching low-amount quads behind
  // near-half distractor roots.
  const visitBudget = UDT_EXACT_VISIT_BUDGET;
  const budgeted = (): boolean => {
    visits++;
    if (visits > visitBudget) {
      truncated = true;
      return false;
    }
    return true;
  };
  const accept = (subset: UdtCandidate[]): void => {
    let sum = 0n;
    for (const c of subset) {
      sum += c.amount;
      if (sum > XUDT_AMOUNT_MAX) {
        return;
      }
    }
    if (sum < needed || sum > XUDT_AMOUNT_MAX) {
      return;
    }
    if (predicate && !predicate(subset)) {
      return;
    }
    state.best = considerCoverCandidate(
      state.best,
      subset,
      preferredKeys,
      predicate,
    );
  };

  const exactOn = (
    cells: UdtCandidate[],
    k: number,
    base: UdtCandidate[],
  ): void => {
    if (k <= 0 || cells.length < k || truncated) {
      return;
    }
    const baseSum0 = base.reduce((a, c) => a + c.amount, 0n);
    if (k > 0) {
      // Feasibility prune: skip branches where even the k largest cells cannot
      // reach `needed` (near-half distractor + mid/ones often cannot).
      const top = sortByAmountDesc(cells);
      let maxExtra = 0n;
      for (let i = 0; i < k; i++) {
        maxExtra += top[i]!.amount;
      }
      if (baseSum0 + maxExtra < needed) {
        return;
      }
      if (baseSum0 > XUDT_AMOUNT_MAX) {
        return;
      }
    }
    if (k === 1) {
      for (const c of cells) {
        if (!budgeted()) {
          return;
        }
        accept([...base, c]);
      }
      return;
    }
    if (k === 2) {
      const s = sortByAmountAsc(cells);
      let L = 0;
      let R = s.length - 1;
      while (L < R) {
        if (!budgeted()) {
          return;
        }
        const sum = s[L]!.amount + s[R]!.amount;
        const total = base.reduce((a, c) => a + c.amount, 0n) + sum;
        if (total > XUDT_AMOUNT_MAX) {
          R--;
          continue;
        }
        if (total < needed) {
          L++;
          continue;
        }
        for (let r = R; r > L; r--) {
          if (!budgeted()) {
            return;
          }
          accept([...base, s[L]!, s[r]!]);
        }
        L++;
      }
      return;
    }
    if (k === 3) {
      const s = sortByAmountAsc(cells);
      const n = s.length;
      const baseSum = base.reduce((a, c) => a + c.amount, 0n);
      for (let i = 0; i < n - 2; i++) {
        let left = i + 1;
        let right = n - 1;
        while (left < right) {
          if (!budgeted()) {
            return;
          }
          const ai = s[i]!;
          const aL = s[left]!;
          if (baseSum + ai.amount + aL.amount + s[left + 1]!.amount > XUDT_AMOUNT_MAX) {
            break;
          }
          const sum =
            baseSum + ai.amount + aL.amount + s[right]!.amount;
          if (sum > XUDT_AMOUNT_MAX) {
            right--;
            continue;
          }
          if (sum < needed) {
            left++;
            continue;
          }
          for (let r = right; r > left; r--) {
            if (!budgeted()) {
              return;
            }
            accept([...base, ai, aL, s[r]!]);
          }
          left++;
        }
      }
      return;
    }

    // k=4+: split on remNeeded/3 so near-half distractors do not dominate
    // descending DFS. Enumerate 0..k highs — not a hard cap of 2 (that only
    // holds near MAX; ordinary needed can use three+ cells > remNeeded/3).
    //
    // Search highCount from max→0 (all-lows last) with per-phase budget
    // slices. Amount-valid but unfundable all-low combinations must not burn
    // the shared visit budget before 3+ high covers run — same for nested
    // exactOn(rest, k, [L]) when L > MAX/2.
    const baseSum = base.reduce((a, c) => a + c.amount, 0n);
    const remNeeded = needed - baseSum;
    if (remNeeded <= 0n) {
      return;
    }
    const thirdCap = remNeeded / 3n;
    const highs = sortByAmountAsc(
      cells.filter((c) => c.amount > thirdCap && c.amount <= XUDT_AMOUNT_MAX),
    );
    const lows = cells.filter((c) => c.amount <= thirdCap);
    // Capacity-rich lows first so a funding pad beats amount-only fillers.
    const lowsForPick = topByCapacity(lows, lows.length);

    let maxHighCount = 0;
    {
      let sum = 0n;
      for (const h of highs) {
        if (maxHighCount >= k) {
          break;
        }
        if (baseSum + sum + h.amount > XUDT_AMOUNT_MAX) {
          break;
        }
        sum += h.amount;
        maxHighCount++;
      }
    }

    const tickPhase = (
      phaseCap: number,
      phaseTruncated: { value: boolean },
    ): boolean => {
      visits++;
      if (visits > visitBudget) {
        truncated = true;
        phaseTruncated.value = true;
        return false;
      }
      if (visits > phaseCap) {
        phaseTruncated.value = true;
        return false;
      }
      return true;
    };

    const completeWithLows = (
      pick: number,
      prefix: UdtCandidate[],
      phaseCap: number,
      phaseTruncated: { value: boolean },
    ): void => {
      if (phaseTruncated.value || state.best) {
        return;
      }
      if (pick <= 0) {
        const prefixSum = prefix.reduce((a, c) => a + c.amount, 0n);
        if (prefixSum >= needed && prefixSum <= XUDT_AMOUNT_MAX) {
          accept(prefix);
        }
        return;
      }
      if (pick === 1) {
        for (const c of lowsForPick) {
          if (!tickPhase(phaseCap, phaseTruncated)) {
            return;
          }
          accept([...prefix, c]);
          if (state.best) {
            return;
          }
        }
        return;
      }
      if (pick === 2) {
        const s = sortByAmountAsc(lowsForPick);
        let L = 0;
        let R = s.length - 1;
        const pSum = prefix.reduce((a, c) => a + c.amount, 0n);
        while (L < R) {
          if (!tickPhase(phaseCap, phaseTruncated)) {
            return;
          }
          const total = pSum + s[L]!.amount + s[R]!.amount;
          if (total > XUDT_AMOUNT_MAX) {
            R--;
            continue;
          }
          if (total < needed) {
            L++;
            continue;
          }
          for (let r = R; r > L; r--) {
            if (!tickPhase(phaseCap, phaseTruncated)) {
              return;
            }
            accept([...prefix, s[L]!, s[r]!]);
            if (state.best) {
              return;
            }
          }
          L++;
        }
        return;
      }
      if (pick === 3) {
        const s = sortByAmountAsc(lowsForPick);
        const n = s.length;
        const pSum = prefix.reduce((a, c) => a + c.amount, 0n);
        for (let i = 0; i < n - 2; i++) {
          let left = i + 1;
          let right = n - 1;
          while (left < right) {
            if (!tickPhase(phaseCap, phaseTruncated)) {
              return;
            }
            const ai = s[i]!;
            const aL = s[left]!;
            if (
              pSum + ai.amount + aL.amount + s[left + 1]!.amount >
              XUDT_AMOUNT_MAX
            ) {
              break;
            }
            const sum = pSum + ai.amount + aL.amount + s[right]!.amount;
            if (sum > XUDT_AMOUNT_MAX) {
              right--;
              continue;
            }
            if (sum < needed) {
              left++;
              continue;
            }
            for (let r = right; r > left; r--) {
              if (!tickPhase(phaseCap, phaseTruncated)) {
                return;
              }
              accept([...prefix, ai, aL, s[r]!]);
              if (state.best) {
                return;
              }
            }
            left++;
          }
        }
        return;
      }
      // pick ≥ 4: lows only
      const s = sortByAmountDesc(lowsForPick);
      const n = s.length;
      const chosen: UdtCandidate[] = [];
      const dfs = (start: number, sum: bigint): boolean => {
        if (phaseTruncated.value || state.best) {
          return false;
        }
        if (chosen.length === pick) {
          accept([...prefix, ...chosen]);
          return true;
        }
        for (let i = start; i < n; i++) {
          if (!tickPhase(phaseCap, phaseTruncated)) {
            return false;
          }
          const c = s[i]!;
          const next = sum + c.amount;
          if (next > XUDT_AMOUNT_MAX) {
            continue;
          }
          const remain = pick - chosen.length - 1;
          if (remain > 0 && i + remain >= n) {
            break;
          }
          if (remain === 0 && next < needed) {
            continue;
          }
          if (remain > 0) {
            let maxExtra = 0n;
            for (let j = 1; j <= remain; j++) {
              maxExtra += s[i + j]!.amount;
            }
            if (next + maxExtra < needed) {
              continue;
            }
          }
          chosen.push(c);
          if (!dfs(i + 1, next)) {
            chosen.pop();
            return false;
          }
          chosen.pop();
          if (state.best) {
            return true;
          }
        }
        return true;
      };
      dfs(0, prefix.reduce((a, c) => a + c.amount, 0n));
    };

    for (let highCount = maxHighCount; highCount >= 0; highCount--) {
      if (state.best) {
        break;
      }
      if (visits >= visitBudget) {
        truncated = true;
        break;
      }
      const phasesLeft = highCount + 1;
      const remaining = visitBudget - visits;
      const phaseCap =
        visits + Math.max(100_000, Math.floor(remaining / phasesLeft));
      const phaseTruncated = { value: false };
      const highCombo: UdtCandidate[] = [];

      const walk = (start: number, picked: number, highSum: bigint): void => {
        if (phaseTruncated.value || state.best) {
          return;
        }
        if (picked === highCount) {
          const fromLows = k - highCount;
          if (lowsForPick.length >= fromLows) {
            completeWithLows(
              fromLows,
              [...base, ...highCombo],
              phaseCap,
              phaseTruncated,
            );
          }
          return;
        }
        for (let i = start; i < highs.length; i++) {
          if (phaseTruncated.value || state.best) {
            return;
          }
          const h = highs[i]!;
          const nextSum = highSum + h.amount;
          if (baseSum + nextSum > XUDT_AMOUNT_MAX) {
            continue;
          }
          highCombo.push(h);
          walk(i + 1, picked + 1, nextSum);
          highCombo.pop();
        }
      };
      walk(0, 0, 0n);

      // Soft phase cap must not stick as global truncation — later high
      // counts still need to run.
      if (visits <= visitBudget) {
        truncated = false;
      }
      if (state.best) {
        break;
      }
    }
  };

  // (1) covers with no cell > MAX/2.
  exactOn(rest, size, []);
  // (2) exactly one >MAX/2 cell + (size-1) from the rest.
  if (size >= 2) {
    for (const L of larges) {
      if (truncated) {
        break;
      }
      if (L.amount >= needed && L.amount <= XUDT_AMOUNT_MAX) {
        // Singleton already handled elsewhere; skip for k>=3.
        continue;
      }
      exactOn(rest, size - 1, [L]);
      if (state.best && visits > visitBudget / 5) {
        break;
      }
    }
  }

  return { subset: state.best?.subset ?? null, exhausted: !truncated };
}

/**
 * Cells that can still participate in covers larger than exact k=3..5.
 * Near-MAX/2 distractors are useful for tiny covers but starve size-6+ DFS;
 * amounts above needed/3 belong to exact k≤5 search.
 */
function buildMidAmountDfsPool(
  pool: UdtCandidate[],
  needed: bigint,
  limit: number = UDT_FOCUS_POOL_LIMIT,
): UdtCandidate[] {
  const cap = needed / 3n;
  const mid = pool.filter((c) => c.amount > 0n && c.amount <= cap);
  if (mid.length < 6) {
    return buildFocusedSearchPool(pool, limit);
  }
  return buildFocusedSearchPool(mid, Math.min(limit, mid.length));
}

/**
 * Run soft/hard DFS to improve `current`, preferring fewer cells (e.g. size 6
 * over a 120-cell equal-amount cover). Fixed-size k=3..5 cannot represent that.
 * Tries a mid-amount pool first so near-MAX/2 distractors cannot hide a mixed
 * 6-cell cover, then the provided search pool.
 */
function improveWithDfs(
  searchPool: UdtCandidate[],
  needed: bigint,
  preferredKeys: Set<string>,
  predicate: ((subset: UdtCandidate[]) => boolean) | undefined,
  current: CoverScore | null,
): { best: CoverScore | null; exhausted: boolean } {
  const run = (
    pool: UdtCandidate[],
    seed: CoverScore | null,
    budget: number,
  ) =>
    dfsMinCountValidCover(pool, needed, preferredKeys, predicate, budget, {
      descending: true,
      seedBest: seed,
    });

  let best = current;

  // Size 6+ path: search mid-amount cells before near-MAX/2 distractors.
  const midPool = buildMidAmountDfsPool(searchPool, needed);
  const midSoft = run(midPool, best, UDT_DFS_VISIT_BUDGET);
  if (midSoft.subset) {
    best = considerCoverCandidate(
      best,
      midSoft.subset,
      preferredKeys,
      predicate,
    );
  }
  if (
    (best && best.count <= 6 && (!current || best.count < current.count)) ||
    (best && best.count <= 5)
  ) {
    return { best, exhausted: midSoft.completed || best.count <= 5 };
  }

  const soft = run(searchPool, best, UDT_DFS_VISIT_BUDGET);
  if (soft.subset) {
    best = considerCoverCandidate(
      best,
      soft.subset,
      preferredKeys,
      predicate,
    );
  }
  // Soft finished, or we already shrank a large seed — do not burn the hard
  // budget re-searching the same pool.
  if (
    soft.completed ||
    (current && best && best.count < current.count) ||
    (best && best.count <= 5)
  ) {
    return {
      best,
      exhausted: soft.completed || !!(best && best.count <= 5),
    };
  }
  if (searchPool.length <= 24) {
    const ex = exhaustiveMinCountValidCover(
      searchPool,
      needed,
      preferredKeys,
      predicate,
    );
    return {
      best: considerCoverCandidate(best, ex, preferredKeys, predicate),
      exhausted: true,
    };
  }
  const hardMid = run(midPool, best, UDT_DFS_COMPLETE_BUDGET);
  if (hardMid.subset) {
    best = considerCoverCandidate(
      best,
      hardMid.subset,
      preferredKeys,
      predicate,
    );
  }
  if (best && (!current || best.count < current.count)) {
    return { best, exhausted: hardMid.completed };
  }
  const hard = run(searchPool, best, UDT_DFS_COMPLETE_BUDGET);
  if (hard.subset) {
    best = considerCoverCandidate(
      best,
      hard.subset,
      preferredKeys,
      predicate,
    );
  }
  return { best, exhausted: hard.completed };
}

/**
 * Exact covers on the full pool, interleaved with DFS for size 6+.
 *
 * Order: k=3 → mid-amount DFS (only when still >6 or missing) → k=4 → k=5 →
 * DFS again if needed. A mid-amount size-6 cover must not skip exact k=4/5:
 * a strictly smaller fundable cover may exist elsewhere in the live set.
 * k=4/5 before any DFS burned the budget on near-MAX/2 distractors and
 * skipped the only 6-cell mix.
 */
function searchExactThenDfs(
  pool: UdtCandidate[],
  needed: bigint,
  preferredKeys: Set<string>,
  predicate: ((subset: UdtCandidate[]) => boolean) | undefined,
  best: CoverScore | null,
): { best: CoverScore | null; exhausted: boolean } {
  let current = best;
  let exactExhausted = true;
  let dfsExhausted = true;

  const runExact = (k: 3 | 4 | 5): void => {
    // Only search for a strictly smaller cover than the current best.
    if (current && current.count <= k) {
      return;
    }
    const result = findExactSizeCover(
      pool,
      needed,
      preferredKeys,
      k,
      predicate,
      current?.count,
    );
    if (!result.exhausted) {
      exactExhausted = false;
    }
    current = considerCoverCandidate(
      current,
      result.subset,
      preferredKeys,
      predicate,
    );
  };

  runExact(3);
  if (current && current.count <= 3) {
    return { best: current, exhausted: exactExhausted };
  }

  // Size 7+ (or no cover yet): mid-amount DFS before expensive k=4/5.
  // When best is already 4–6, skip DFS and look for a strictly smaller exact
  // cover — a mid-amount size-6 must not hide a full-pool quad.
  if (!current || current.count > 6) {
    const dfs = improveWithDfs(
      pool,
      needed,
      preferredKeys,
      predicate,
      current,
    );
    dfsExhausted = dfs.exhausted;
    current = dfs.best;
  }

  runExact(4);
  if (current && current.count <= 4) {
    return { best: current, exhausted: exactExhausted && dfsExhausted };
  }

  runExact(5);
  if (current && current.count <= 5) {
    return { best: current, exhausted: exactExhausted && dfsExhausted };
  }

  if (current && current.count <= 6) {
    return { best: current, exhausted: exactExhausted && dfsExhausted };
  }

  const dfs = improveWithDfs(pool, needed, preferredKeys, predicate, current);
  return {
    best: dfs.best,
    exhausted: exactExhausted && dfsExhausted && dfs.exhausted,
  };
}

/**
 * Search fixed sizes 3–5 then DFS on `searchPool`. Do not return a large
 * equal-amount/focused cover before DFS — size 6+ mixed covers live there.
 */
function searchFixedThenDfs(
  searchPool: UdtCandidate[],
  needed: bigint,
  preferredKeys: Set<string>,
  predicate: ((subset: UdtCandidate[]) => boolean) | undefined,
  best: CoverScore | null,
): { best: CoverScore | null; exhausted: boolean } {
  let current = best;
  for (const k of [3, 4, 5] as const) {
    if (current && current.count < k) {
      continue;
    }
    // Large equal-amount seed: only try focused triples here; DFS finds size
    // 6+, and exact full-pool search handles 4–5 if a smaller cover exists.
    if (current && current.count > 5 && k > 3) {
      continue;
    }
    current = considerCoverCandidate(
      current,
      findFixedSizeCover(searchPool, needed, preferredKeys, k, predicate),
      preferredKeys,
      predicate,
    );
  }
  if (current && current.count <= 5) {
    return { best: current, exhausted: true };
  }
  return improveWithDfs(searchPool, needed, preferredKeys, predicate, current);
}

/**
 * Find a minimum-count u128-valid cover of 3+ cells.
 *
 * Equal-amount / focused covers are candidates only — a large cover must not
 * skip exact full-pool search that can find a smaller mix outside the focus.
 * DFS runs when the best cover still has more than 5 cells. Inconclusive
 * exact search must not reject a wallet that already has a valid cover.
 */
function findMinCountValidCover(
  candidates: UdtCandidate[],
  needed: bigint,
  preferredKeys: Set<string>,
  predicate?: (subset: UdtCandidate[]) => boolean,
): UdtCandidate[] | null {
  const pool = multiJoinableCandidates(candidates);
  if (pool.length < 3) {
    return null;
  }

  let best: CoverScore | null = null;
  best = considerCoverCandidate(
    best,
    coverUsingEqualAmountGroups(pool, needed, preferredKeys, predicate),
    preferredKeys,
    predicate,
  );

  if (pool.length <= 20) {
    best = considerCoverCandidate(
      best,
      exhaustiveMinCountValidCover(pool, needed, preferredKeys, predicate),
      preferredKeys,
      predicate,
    );
    return best?.subset ?? null;
  }

  const focused = buildFocusedSearchPool(pool);
  const primary = searchFixedThenDfs(
    focused,
    needed,
    preferredKeys,
    predicate,
    best,
  );
  best = primary.best;

  // Full-pool exact/DFS when missing a cover, or when a focused/mid cover of
  // size 4–6 might hide a strictly smaller fundable cover elsewhere (exact
  // k < best.count). Do not treat a size-6 mid-amount hit as final.
  const needsExact = !best || best.count > 3;
  if (needsExact) {
    const exact = searchExactThenDfs(
      pool,
      needed,
      preferredKeys,
      predicate,
      best,
    );
    best = exact.best;
    if (best) {
      return best.subset;
    }
    if (exact.exhausted) {
      return null;
    }
    // Full-pool search did not finish — honest bounded-search failure, not a
    // claim that no u128-valid cover exists.
    throw new Error(
      `xUDT input selection search exceeded bounds without finding a u128-valid ` +
        `cover for amount ${needed}; refusing to build a potentially invalid transaction.`,
    );
  }

  if (best) {
    return best.subset;
  }
  if (primary.exhausted) {
    return null;
  }
  throw new Error(
    `xUDT input selection search exceeded bounds without finding a u128-valid ` +
      `cover for amount ${needed}; refusing to build a potentially invalid transaction.`,
  );
}

function exhaustiveMinCountValidCover(
  candidates: UdtCandidate[],
  needed: bigint,
  preferredKeys: Set<string>,
  predicate?: (subset: UdtCandidate[]) => boolean,
): UdtCandidate[] | null {
  const n = candidates.length;
  let best: CoverScore | null = null;
  const limit = 1 << n;
  for (let mask = 1; mask < limit; mask++) {
    const subset: UdtCandidate[] = [];
    let sum = 0n;
    for (let i = 0; i < n; i++) {
      if ((mask & (1 << i)) === 0) {
        continue;
      }
      sum += candidates[i]!.amount;
      if (sum > XUDT_AMOUNT_MAX) {
        break;
      }
      subset.push(candidates[i]!);
    }
    if (sum < needed || sum > XUDT_AMOUNT_MAX) {
      continue;
    }
    if (predicate && !predicate(subset)) {
      continue;
    }
    const score = scoreCover(subset, preferredKeys);
    if (
      !best ||
      (predicate
        ? isBetterFundableCover(score, best)
        : isBetterSmallCover(score, best))
    ) {
      best = score;
    }
  }
  return best?.subset ?? null;
}

type DfsCoverResult = {
  subset: UdtCandidate[] | null;
  /** True when the walk finished within the visit budget (absence is proven). */
  completed: boolean;
};

/**
 * DFS over candidates. Default ascending amount so near-MAX cells are tried
 * later and cannot block a multi-small-cell cover. Pass `descending` +
 * `seedBest` when improving a large cover — large amounts first, only accept
 * strictly fewer cells than the seed.
 *
 * When `predicate` fails on an amount-covering subset, the search keeps adding
 * cells (a longer fundable superset may exist). It stops extending only after
 * the predicate succeeds, or when there is no predicate.
 */
function dfsMinCountValidCover(
  candidates: UdtCandidate[],
  needed: bigint,
  preferredKeys: Set<string>,
  predicate: ((subset: UdtCandidate[]) => boolean) | undefined,
  visitBudget: number,
  opts?: { descending?: boolean; seedBest?: CoverScore | null },
): DfsCoverResult {
  const order = opts?.descending
    ? sortByAmountDesc(candidates)
    : sortByAmountAsc(candidates);
  // Holder so closure assignments stay visible to TypeScript after DFS returns.
  const state: {
    best: CoverScore | null;
    visits: number;
    truncated: boolean;
    stop: boolean;
  } = {
    best: opts?.seedBest ?? null,
    visits: 0,
    truncated: false,
    stop: false,
  };
  const seedCount = opts?.seedBest?.count;
  const current: UdtCandidate[] = [];

  const dfs = (start: number, sum: bigint): void => {
    if (state.truncated || state.stop) {
      return;
    }
    state.visits++;
    if (state.visits > visitBudget) {
      state.truncated = true;
      return;
    }
    if (state.best && current.length >= state.best.count) {
      return;
    }
    // Improving a seed: never grow past seedCount-1.
    if (seedCount !== undefined && current.length >= seedCount) {
      return;
    }

    const amountCovered = sum >= needed && sum <= XUDT_AMOUNT_MAX;
    if (amountCovered) {
      const predOk = !predicate || predicate(current);
      if (predOk) {
        const score = scoreCover([...current], preferredKeys);
        if (
          !state.best ||
          (predicate
            ? isBetterFundableCover(score, state.best)
            : isBetterSmallCover(score, state.best))
        ) {
          state.best = score;
          // First improvement over a large seed is enough — do not spend the
          // rest of the budget hunting marginal ties among C(n,k) subsets.
          if (seedCount !== undefined && score.count < seedCount) {
            state.stop = true;
          }
        }
        // Predicate satisfied (or none): longer supersets have more cells and
        // cannot improve the minimum-count objective.
        return;
      }
      // Amount covered but capacity/funding predicate failed — keep extending
      // while the aggregate stays within u128.
    }

    for (let i = start; i < order.length; i++) {
      if (state.truncated || state.stop) {
        return;
      }
      const c = order[i]!;
      const next = sum + c.amount;
      if (next > XUDT_AMOUNT_MAX) {
        continue;
      }
      if (
        state.best &&
        current.length + 1 >= state.best.count &&
        next < needed
      ) {
        continue;
      }
      // Once we already have a best count, skip extensions that cannot beat it
      if (state.best && current.length >= state.best.count) {
        return;
      }
      if (
        seedCount !== undefined &&
        current.length + 1 >= seedCount &&
        next < needed
      ) {
        continue;
      }
      current.push(c);
      dfs(i + 1, next);
      current.pop();
    }
  };

  dfs(0, 0n);
  return {
    subset: state.best?.subset ?? null,
    completed: !state.truncated,
  };
}

/**
 * Valid covering subset that can fund Intention capacity + change cells + fees
 * (with available plain CKB). Prefers fewest cells; does not pull in every
 * covering cell when a smaller fundable subset exists.
 */
function findCapacitySufficientUdtSubset(
  candidates: UdtCandidate[],
  needed: bigint,
  intentionCapacity: bigint,
  udtChangeOccupied: bigint,
  ckbChangeOccupied: bigint,
  plainCkb: bigint,
  preferredKeys: Set<string>,
): UdtCandidate[] | null {
  const funds = (subset: UdtCandidate[]) =>
    subsetCanFund(
      subset,
      needed,
      intentionCapacity,
      udtChangeOccupied,
      ckbChangeOccupied,
      plainCkb,
    );

  // Proven impossible even with an exact (no xUDT-change) cover — avoid huge DFS.
  const totalCap = sumUdtCapacities(candidates);
  const requiredNoUdtChange = intentionCapacity + ckbChangeOccupied;
  if (totalCap + plainCkb < requiredNoUdtChange) {
    return null;
  }

  const singles = candidates.filter(
    (c) => c.amount >= needed && c.amount <= XUDT_AMOUNT_MAX && funds([c]),
  );
  if (singles.length > 0) {
    return [pickPreferredFundableUdtCell(singles, preferredKeys)];
  }

  let bestPair: CoverScore | null = null;
  for (let i = 0; i < candidates.length; i++) {
    for (let j = i + 1; j < candidates.length; j++) {
      const subset = [candidates[i]!, candidates[j]!];
      const sum = sumUdtAmounts(subset);
      if (sum < needed || sum > XUDT_AMOUNT_MAX || !funds(subset)) {
        continue;
      }
      const score = scoreCover(subset, preferredKeys);
      if (!bestPair || isBetterFundableCover(score, bestPair)) {
        bestPair = score;
      }
    }
  }
  if (bestPair) {
    return bestPair.subset;
  }

  return findMinCountValidCover(candidates, needed, preferredKeys, funds);
}

async function applyUdtInputSubset(
  tx: ccc.Transaction,
  client: ccc.Client,
  type: ccc.Script,
  chosen: UdtCandidate[],
): Promise<void> {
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
