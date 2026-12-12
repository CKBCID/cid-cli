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

/** Conservative fee headroom when judging whether a UDT subset can fund the tx. */
const UDT_FUNDING_FEE_PAD = 100_000_000n; // 1 CKB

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
  let chosen: UdtCandidate[] | null = null;
  if (selected.length > 0 && isUdtAggregateValid(selected, needed)) {
    chosen = selected;
  } else {
    chosen =
      findSmallValidUdtSubset(selected, needed, selectedKeys) ??
      findSmallValidUdtSubset(all, needed, selectedKeys);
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
  const changeOccupied = occupiedCapacity(userLockScript, type, 16);

  if (
    !subsetCanFund(
      chosen,
      needed,
      intentionCapacity,
      changeOccupied,
      plainCkb,
    )
  ) {
    const upgraded = findCapacitySufficientUdtSubset(
      all,
      needed,
      intentionCapacity,
      changeOccupied,
      plainCkb,
      selectedKeys,
    );
    if (upgraded) {
      chosen = upgraded;
    } else {
      // Do not fall through to completeInputsByCapacity: it can collect more
      // same-type xUDT cells and push the aggregate token sum over u128 while
      // mocked fee paths still appear to succeed.
      throw new Error(
        `Unable to select xUDT inputs that cover amount ${needed} within u128 ` +
          `(2^128 - 1) and provide enough CKB capacity for the Intention ` +
          `(including xUDT change occupied capacity and fees).`,
      );
    }
  } else {
    // CCC may keep a large equal-amount set (≥2 inputs) even when a smaller
    // mixed cover among all live cells is fundable — prefer the smaller set.
    const smaller = findCapacitySufficientUdtSubset(
      all,
      needed,
      intentionCapacity,
      changeOccupied,
      plainCkb,
      selectedKeys,
    );
    if (smaller && smaller.length < chosen.length) {
      chosen = smaller;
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

/** Capacity needed from inputs for a specific UDT subset (includes its change). */
function subsetFundingRequired(
  subset: UdtCandidate[],
  needed: bigint,
  intentionCapacity: bigint,
  changeOccupied: bigint,
): bigint {
  const change =
    sumUdtAmounts(subset) > needed ? changeOccupied : 0n;
  return intentionCapacity + change + UDT_FUNDING_FEE_PAD;
}

function subsetCanFund(
  subset: UdtCandidate[],
  needed: bigint,
  intentionCapacity: bigint,
  changeOccupied: bigint,
  plainCkb: bigint,
): boolean {
  return (
    sumUdtCapacities(subset) + plainCkb >=
    subsetFundingRequired(subset, needed, intentionCapacity, changeOccupied)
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

/** Among fundable cells, prefer preferred keys, then higher capacity headroom. */
function pickPreferredFundableUdtCell(
  cells: UdtCandidate[],
  preferredKeys: Set<string>,
): UdtCandidate {
  const preferred = cells.filter((c) => preferredKeys.has(c.key));
  const pool = preferred.length > 0 ? preferred : cells;
  return pool.reduce((best, c) => {
    if (c.capacity !== best.capacity) {
      return c.capacity > best.capacity ? c : best;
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

function sortByAmount(pool: UdtCandidate[]): UdtCandidate[] {
  return [...pool].sort((a, b) => {
    if (a.amount !== b.amount) {
      return a.amount < b.amount ? -1 : 1;
    }
    return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
  });
}

/**
 * Exact fixed-size cover on the given pool — no focus trim. Triples use O(n²)
 * two-pointers; quads/quints use nested loops with a visit budget so large
 * wallets stay bounded. Preferable to raising focus cutoffs: every candidate
 * remains eligible.
 */
function findExactSizeCover(
  pool: UdtCandidate[],
  needed: bigint,
  preferredKeys: Set<string>,
  size: 3 | 4 | 5,
  predicate?: (subset: UdtCandidate[]) => boolean,
): { subset: UdtCandidate[] | null; exhausted: boolean } {
  const n = pool.length;
  if (n < size) {
    return { subset: null, exhausted: true };
  }

  const state: { best: CoverScore | null } = { best: null };
  let visits = 0;
  const budgeted = (): boolean => {
    visits++;
    return visits <= UDT_EXACT_VISIT_BUDGET;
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

  if (size === 3) {
    const s = sortByAmount(pool);
    for (let i = 0; i < n - 2; i++) {
      let left = i + 1;
      let right = n - 1;
      while (left < right) {
        if (!budgeted()) {
          return { subset: state.best?.subset ?? null, exhausted: false };
        }
        const ai = s[i]!;
        const aL = s[left]!;
        const sumMin = ai.amount + aL.amount + s[left + 1]!.amount;
        if (sumMin > XUDT_AMOUNT_MAX) {
          break;
        }
        const aR = s[right]!;
        const sum = ai.amount + aL.amount + aR.amount;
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
            return { subset: state.best?.subset ?? null, exhausted: false };
          }
          const ar = s[r]!;
          const sum3 = ai.amount + aL.amount + ar.amount;
          if (sum3 < needed) {
            break;
          }
          if (sum3 > XUDT_AMOUNT_MAX) {
            continue;
          }
          accept([ai, aL, ar]);
        }
        left++;
      }
    }
    return { subset: state.best?.subset ?? null, exhausted: true };
  }

  // k=4,5: index combinations with amount pruning + visit budget (not C(n,k) over a trim).
  const s = sortByAmount(pool);
  const chosen: UdtCandidate[] = [];
  const dfs = (start: number, sum: bigint): boolean => {
    if (chosen.length === size) {
      accept(chosen.slice());
      return true;
    }
    for (let i = start; i < n; i++) {
      if (!budgeted()) {
        return false;
      }
      const c = s[i]!;
      const next = sum + c.amount;
      if (next > XUDT_AMOUNT_MAX) {
        break; // sorted ascending — further cells only grow the sum
      }
      const remain = size - chosen.length - 1;
      if (remain > 0 && i + remain >= n) {
        break;
      }
      if (remain > 0) {
        // Upper prune: smallest `remain` successors already overflow MAX.
        let minExtra = 0n;
        for (let j = 1; j <= remain; j++) {
          minExtra += s[i + j]!.amount;
        }
        if (next + minExtra > XUDT_AMOUNT_MAX) {
          break;
        }
      } else if (next < needed) {
        continue;
      }
      chosen.push(c);
      if (!dfs(i + 1, next)) {
        chosen.pop();
        return false;
      }
      chosen.pop();
    }
    return true;
  };

  const finished = dfs(0, 0n);
  return { subset: state.best?.subset ?? null, exhausted: finished };
}

/**
 * Exact k=3..5 covers on the full pool (no focus), then bounded DFS.
 * Used when a reduced focus pool finds nothing — remaining candidates must
 * still be considered before fail-closed.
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
  for (const k of [3, 4, 5] as const) {
    if (current && current.count < k) {
      continue;
    }
    const result = findExactSizeCover(
      pool,
      needed,
      preferredKeys,
      k,
      predicate,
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
  }
  if (current) {
    return { best: current, exhausted: exactExhausted };
  }
  if (!exactExhausted) {
    return { best: null, exhausted: false };
  }

  const soft = dfsMinCountValidCover(
    pool,
    needed,
    preferredKeys,
    predicate,
    UDT_DFS_VISIT_BUDGET,
  );
  if (soft.subset) {
    return {
      best: scoreCover(soft.subset, preferredKeys),
      exhausted: soft.completed,
    };
  }
  if (soft.completed) {
    return { best: null, exhausted: true };
  }
  if (pool.length <= 24) {
    const ex = exhaustiveMinCountValidCover(
      pool,
      needed,
      preferredKeys,
      predicate,
    );
    return {
      best: ex ? scoreCover(ex, preferredKeys) : null,
      exhausted: true,
    };
  }
  const hard = dfsMinCountValidCover(
    pool,
    needed,
    preferredKeys,
    predicate,
    UDT_DFS_COMPLETE_BUDGET,
  );
  if (hard.subset) {
    return {
      best: scoreCover(hard.subset, preferredKeys),
      exhausted: hard.completed,
    };
  }
  return { best: null, exhausted: hard.completed };
}

/**
 * Search fixed sizes 3–5 then bounded DFS on `searchPool`. Returns best cover,
 * or `{ subset: null, exhausted: true }` when the pool was fully explored with
 * no cover, or `{ subset: null, exhausted: false }` when the budget ran out.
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
    current = considerCoverCandidate(
      current,
      findFixedSizeCover(searchPool, needed, preferredKeys, k, predicate),
      preferredKeys,
      predicate,
    );
  }
  if (current) {
    return { best: current, exhausted: true };
  }

  const soft = dfsMinCountValidCover(
    searchPool,
    needed,
    preferredKeys,
    predicate,
    UDT_DFS_VISIT_BUDGET,
  );
  if (soft.subset) {
    return {
      best: scoreCover(soft.subset, preferredKeys),
      exhausted: soft.completed,
    };
  }
  if (soft.completed) {
    return { best: null, exhausted: true };
  }
  if (searchPool.length <= 24) {
    const ex = exhaustiveMinCountValidCover(
      searchPool,
      needed,
      preferredKeys,
      predicate,
    );
    return {
      best: ex ? scoreCover(ex, preferredKeys) : null,
      exhausted: true,
    };
  }
  const hard = dfsMinCountValidCover(
    searchPool,
    needed,
    preferredKeys,
    predicate,
    UDT_DFS_COMPLETE_BUDGET,
  );
  if (hard.subset) {
    return {
      best: scoreCover(hard.subset, preferredKeys),
      exhausted: hard.completed,
    };
  }
  return { best: null, exhausted: hard.completed };
}

/**
 * Find a minimum-count u128-valid cover of 3+ cells.
 *
 * Equal-amount groups are a candidate only — they must not hide a smaller or
 * same-size mixed cover. For n≤20, exhaustive search wins. For larger pools,
 * an amount-preserving focused fixed-size search (k=3..5) is the fast path.
 * If a reduced pool misses, exact full-pool k-cover search (O(n²) triples;
 * budgeted k=4,5) considers every remaining candidate before fail-closed —
 * raising focus cutoffs alone can always be exceeded by more distractors.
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

  // Search k even when best.count === k so same-size mixed covers are compared.
  // Skip only when we already have a strictly smaller cover.
  const focused = buildFocusedSearchPool(pool);
  const primary = searchFixedThenDfs(
    focused,
    needed,
    preferredKeys,
    predicate,
    best,
  );
  best = primary.best;
  if (best) {
    return best.subset;
  }

  // Reduced pool found nothing. Only treat that as impossible when it held
  // every candidate; otherwise search the full pool with exact bounded methods.
  if (primary.exhausted && focused.length >= pool.length) {
    return null;
  }

  const exact = searchExactThenDfs(
    pool,
    needed,
    preferredKeys,
    predicate,
    null,
  );
  if (exact.best) {
    return exact.best.subset;
  }
  if (exact.exhausted) {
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
 * DFS over candidates sorted by ascending amount so near-MAX cells are tried
 * later and cannot block a multi-small-cell cover.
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
): DfsCoverResult {
  const order = [...candidates].sort((a, b) =>
    a.amount < b.amount ? -1 : a.amount > b.amount ? 1 : 0,
  );
  // Holder so closure assignments stay visible to TypeScript after DFS returns.
  const state: {
    best: CoverScore | null;
    visits: number;
    truncated: boolean;
  } = { best: null, visits: 0, truncated: false };
  const current: UdtCandidate[] = [];

  const dfs = (start: number, sum: bigint): void => {
    if (state.truncated) {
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
        }
        // Predicate satisfied (or none): longer supersets have more cells and
        // cannot improve the minimum-count objective.
        return;
      }
      // Amount covered but capacity/funding predicate failed — keep extending
      // while the aggregate stays within u128.
    }

    for (let i = start; i < order.length; i++) {
      if (state.truncated) {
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
 * Valid covering subset that can fund Intention capacity + its own change + fees
 * (with available plain CKB). Prefers fewest cells; does not pull in every
 * covering cell when a smaller fundable subset exists.
 */
function findCapacitySufficientUdtSubset(
  candidates: UdtCandidate[],
  needed: bigint,
  intentionCapacity: bigint,
  changeOccupied: bigint,
  plainCkb: bigint,
  preferredKeys: Set<string>,
): UdtCandidate[] | null {
  const funds = (subset: UdtCandidate[]) =>
    subsetCanFund(
      subset,
      needed,
      intentionCapacity,
      changeOccupied,
      plainCkb,
    );

  // Proven impossible even with an exact (no-change) cover — avoid huge DFS.
  const totalCap = sumUdtCapacities(candidates);
  const requiredNoChange = intentionCapacity + UDT_FUNDING_FEE_PAD;
  if (totalCap + plainCkb < requiredNoChange) {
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
