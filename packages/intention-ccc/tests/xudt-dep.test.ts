import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ccc } from "@ckb-ccc/core";
import {
  buildCompletedIntentionTx,
  estimateIntentionCost,
  estimateTimeoutReclaimFee,
  reclaimTimeout,
  sendIntention,
} from "../src/index.js";
import type { CidConfig, IntentionCell } from "../src/types.js";
import {
  addMatchingXUdtCellDep,
  encodeXUdtAmountRaw,
  fromCkbScript,
  XUDT_CODE_HASH,
  XUDT_TESTNET_TYPE_HASH,
  xUdtCellSatisfiesScript,
} from "../src/utils.js";
import {
  FIXTURE_PROCESS_STATE_OUT_POINT,
  intentionOnChain,
  isProcessStateOutPoint,
  knownXUdtInfo,
  mockLiveProcessState,
} from "./reclaim-fixture.js";

const TESTNET_XUDT_OUTPOINT =
  "0xbf6fb538763efec2a70a6a3dcb7242787087e1030c4e7d86585bc63a9d337f5f";
const MAINNET_XUDT_OUTPOINT =
  "0xc07844ce21b38e4b071dd0e1ee3b0e27afd8d7532491327f39b786343f558ab7";

const mockConfig: CidConfig = {
  cidLock: {
    codeHash: "0xf3f8a56c2594030f99f05b09ff1b6a1b07e6e07ed04309c1c4e246561faad326",
    hashType: "type",
  },
  cidLockDep: {
    outPoint: {
      txHash: "0xaf8b5f1097dcbd4686156ffad14f68827d2423e1c8d187ba193627141aab98fb",
      index: 0,
    },
    depType: "code",
  },
  processStateOutPoint: FIXTURE_PROCESS_STATE_OUT_POINT,
};

const data1Type = ccc.Script.from({
  codeHash: XUDT_CODE_HASH,
  hashType: "data1",
  args: "0x" + "77".repeat(32),
});
const typeIdType = ccc.Script.from({
  codeHash: XUDT_TESTNET_TYPE_HASH,
  hashType: "type",
  args: "0xbf906d29291d84b5f274a4388e19ef1875dfcdc7179f4a6e6992732f28cdf3dc",
});

let testnetOwner: ReturnType<typeof ccc.ClientPublicTestnet.open>;
let mainnetOwner: ReturnType<typeof ccc.ClientPublicMainnet.open>;
let testnetXUdtCell: ccc.Cell;
let mainnetXUdtCell: ccc.Cell;
let testnetKnown: ccc.ScriptInfo;
let mainnetKnown: ccc.ScriptInfo;

function cidCodeCell(): ccc.Cell {
  return ccc.Cell.from({
    outPoint: mockConfig.cidLockDep.outPoint,
    cellOutput: {
      capacity: 90000_00000000n,
      lock: { ...mockConfig.cidLock, args: "0x" },
      type: {
        codeHash: "0x00000000000000000000000000000000000000000000000000545950455f4944",
        hashType: "type",
        args: "0xdfe0a1416c7373e8aaae5257445e940b6ff08e9cbc62ebca8541d28997370f25",
      },
    },
    outputData: "0x",
  });
}

function hasDep(tx: ccc.Transaction, txHash: string): boolean {
  return tx.cellDeps.some(
    (dep) => dep.outPoint.txHash.toLowerCase() === txHash.toLowerCase(),
  );
}

beforeAll(async () => {
  testnetOwner = ccc.ClientPublicTestnet.open();
  mainnetOwner = ccc.ClientPublicMainnet.open();
  testnetKnown = await testnetOwner.value.getKnownScript(ccc.KnownScript.XUdt);
  mainnetKnown = await mainnetOwner.value.getKnownScript(ccc.KnownScript.XUdt);
  const testnetDeps = await testnetOwner.value.getCellDeps(testnetKnown.cellDeps);
  const mainnetDeps = await mainnetOwner.value.getCellDeps(mainnetKnown.cellDeps);
  const liveTestnet = await testnetOwner.value.getCellLive(testnetDeps[0]!.outPoint, true);
  const liveMainnet = await mainnetOwner.value.getCellLive(mainnetDeps[0]!.outPoint, true);
  if (!liveTestnet || !liveMainnet) {
    throw new Error("Live official xUDT code cell missing");
  }
  testnetXUdtCell = liveTestnet;
  mainnetXUdtCell = liveMainnet;
}, 30_000);

afterAll(async () => {
  await testnetOwner.dispose();
  await mainnetOwner.dispose();
});

describe("official xUDT deployments", () => {
  it("exposes TYPE_ID on public testnet and Data1 on public mainnet", () => {
    expect(testnetKnown.codeHash.toLowerCase()).toBe(XUDT_TESTNET_TYPE_HASH);
    expect(testnetKnown.hashType).toBe("type");
    expect(mainnetKnown.codeHash.toLowerCase()).toBe(XUDT_CODE_HASH);
    expect(mainnetKnown.hashType).toBe("data1");
  });

  it("lets the live testnet xUDT cell satisfy both Data1 and TYPE_ID", () => {
    expect(testnetXUdtCell.outPoint.txHash.toLowerCase()).toBe(TESTNET_XUDT_OUTPOINT);
    expect(ccc.hashCkb(testnetXUdtCell.outputData).toLowerCase()).toBe(XUDT_CODE_HASH);
    expect(testnetXUdtCell.cellOutput.type?.hash().toLowerCase()).toBe(XUDT_TESTNET_TYPE_HASH);
    expect(xUdtCellSatisfiesScript(testnetXUdtCell, data1Type)).toBe(true);
    expect(xUdtCellSatisfiesScript(testnetXUdtCell, typeIdType)).toBe(true);
  });

  it("lets the live mainnet xUDT cell satisfy Data1 only", () => {
    expect(mainnetXUdtCell.outPoint.txHash.toLowerCase()).toBe(MAINNET_XUDT_OUTPOINT);
    expect(ccc.hashCkb(mainnetXUdtCell.outputData).toLowerCase()).toBe(XUDT_CODE_HASH);
    expect(mainnetXUdtCell.cellOutput.type).toBeUndefined();
    expect(xUdtCellSatisfiesScript(mainnetXUdtCell, data1Type)).toBe(true);
    expect(xUdtCellSatisfiesScript(mainnetXUdtCell, typeIdType)).toBe(false);
  });
});

describe("Data1 xUDT on a public testnet client", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  function createTestnetSigner(opts?: { capture?: { tx?: ccc.Transaction } }) {
    const userLock = ccc.Script.from({
      codeHash: "0x" + "11".repeat(32),
      hashType: "type",
      args: "0xaabb",
    });
    const funding = ccc.Cell.from({
      outPoint: { txHash: "0x" + "aa".repeat(32), index: 0 },
      cellOutput: { capacity: 10_000_000_000_000n, lock: userLock },
      outputData: "0x",
    });
    const udt = ccc.Cell.from({
      outPoint: { txHash: "0x" + "bb".repeat(32), index: 0 },
      cellOutput: { capacity: 300_00000000n, lock: userLock, type: data1Type },
      outputData: ccc.hexFrom(encodeXUdtAmountRaw(2_000_000n)),
    });

    const client = {
      addressPrefix: "ckt",
      async getFeeRate() {
        return 1000n;
      },
      getKnownScript: (script: ccc.KnownScript) =>
        testnetOwner.value.getKnownScript(script),
      getCellDeps: (...infos: Parameters<ccc.Client["getCellDeps"]>) =>
        testnetOwner.value.getCellDeps(...infos),
      async getCell(outPoint: ccc.OutPointLike) {
        const point = ccc.OutPoint.from(outPoint);
        if (point.eq(udt.outPoint)) return udt;
        if (point.eq(funding.outPoint)) return funding;
        return testnetOwner.value.getCell(point);
      },
      async getCellLive(outPoint: ccc.OutPointLike, withData?: boolean) {
        const point = ccc.OutPoint.from(outPoint);
        if (point.txHash.toLowerCase() === mockConfig.cidLockDep.outPoint.txHash) {
          return cidCodeCell();
        }
        if (point.eq(udt.outPoint)) return udt;
        if (point.eq(funding.outPoint)) return funding;
        return testnetOwner.value.getCellLive(point, withData ?? true);
      },
    } as unknown as ccc.Client;

    const signer = {
      client,
      async getRecommendedAddressObj() {
        return { script: userLock };
      },
      async getAddressObjs() {
        return [{ script: userLock }];
      },
      async *findCells(key?: { script?: ccc.ScriptLike; scriptType?: string }) {
        if (key?.scriptType === "type") {
          yield udt;
          return;
        }
        yield funding;
        yield udt;
      },
      async prepareTransaction(txLike: ccc.TransactionLike) {
        const tx = ccc.Transaction.from(txLike);
        while (tx.witnesses.length < tx.inputs.length) tx.witnesses.push("0x");
        return tx;
      },
      async sendTransaction(tx: ccc.Transaction) {
        if (opts?.capture) opts.capture.tx = tx;
        return "0x" + "aa".repeat(32);
      },
    } as unknown as ccc.Signer;

    return { signer, client };
  }

  it("attaches the live testnet xUDT dep for a Data1 token", async () => {
    const tx = ccc.Transaction.from({});
    await addMatchingXUdtCellDep(tx, testnetOwner.value, data1Type);
    expect(hasDep(tx, TESTNET_XUDT_OUTPOINT)).toBe(true);
  });

  it("sends a Data1 Intention and attaches the testnet xUDT dep", async () => {
    const capture: { tx?: ccc.Transaction } = {};
    const { signer } = createTestnetSigner({ capture });
    vi.spyOn(ccc.Transaction.prototype, "completeInputsByUdt").mockResolvedValue(1);
    vi.spyOn(ccc.Transaction.prototype, "getInputsUdtBalance").mockResolvedValue(1_000_000n);
    vi.spyOn(ccc.Transaction.prototype, "completeInputsByCapacity").mockResolvedValue(1);
    vi.spyOn(ccc.Transaction.prototype, "completeFeeBy").mockResolvedValue([1, false]);

    await sendIntention(
      signer,
      mockConfig,
      "0x" + "42".repeat(32),
      new Uint8Array([1, 2, 3, 4]),
      250_00000000n,
      { typeScript: data1Type, amount: 1_000_000n },
    );
    expect(capture.tx).toBeDefined();
    expect(hasDep(capture.tx!, TESTNET_XUDT_OUTPOINT)).toBe(true);
  });

  it("estimates a Data1 Intention fee on the testnet client", async () => {
    const { signer } = createTestnetSigner();
    vi.spyOn(ccc.Transaction.prototype, "completeInputsByUdt").mockResolvedValue(1);
    vi.spyOn(ccc.Transaction.prototype, "getInputsUdtBalance").mockResolvedValue(1_000_000n);
    vi.spyOn(ccc.Transaction.prototype, "completeInputsByCapacity").mockResolvedValue(1);
    vi.spyOn(ccc.Transaction.prototype, "completeFeeBy").mockResolvedValue([1, false]);
    vi.spyOn(ccc.Transaction.prototype, "getFee").mockImplementation(async function (this: ccc.Transaction) {
      expect(hasDep(this, TESTNET_XUDT_OUTPOINT)).toBe(true);
      return 1500n;
    });

    const cost = await estimateIntentionCost(
      signer,
      mockConfig,
      "0x" + "42".repeat(32),
      new Uint8Array([1, 2, 3, 4]),
      250_00000000n,
      { typeScript: data1Type, amount: 1_000_000n },
    );
    expect(cost).toBe(250_00000000n + 1500n);
  });

  it("builds a Data1 send tx whose unsigned assembly includes the testnet dep", async () => {
    const { signer } = createTestnetSigner();
    vi.spyOn(ccc.Transaction.prototype, "completeInputsByUdt").mockResolvedValue(1);
    vi.spyOn(ccc.Transaction.prototype, "getInputsUdtBalance").mockResolvedValue(1_000_000n);
    vi.spyOn(ccc.Transaction.prototype, "completeInputsByCapacity").mockResolvedValue(1);
    vi.spyOn(ccc.Transaction.prototype, "completeFeeBy").mockResolvedValue([1, false]);

    const tx = await buildCompletedIntentionTx(
      signer,
      mockConfig,
      "0x" + "42".repeat(32),
      new Uint8Array([1, 2, 3, 4]),
      250_00000000n,
      { typeScript: data1Type, amount: 1_000_000n },
    );
    expect(hasDep(tx, TESTNET_XUDT_OUTPOINT)).toBe(true);
  });
});

describe("Data1 reclaim on a public testnet client", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  function makeData1Intention(): IntentionCell {
    return {
      cell: {} as ccc.Cell,
      outPoint: { txHash: "0x" + "aa".repeat(32), index: 0 },
      processTypeHash: "0x" + "42".repeat(32),
      userLock: {
        codeHash: "0x" + "11".repeat(32),
        hashType: 1,
        args: new Uint8Array([0xaa, 0xbb]),
      },
      payload: new Uint8Array([1, 2, 3, 4]),
      capacity: 250_00000000n,
      xUdt: { typeScript: data1Type, amount: 1_000_000n },
      status: "live",
    };
  }

  function createReclaimSigner(intention: IntentionCell, capture?: { tx?: ccc.Transaction }) {
    const userLock = fromCkbScript(intention.userLock);
    const fee = ccc.Cell.from({
      outPoint: { txHash: "0x" + "55".repeat(32), index: 0 },
      cellOutput: { capacity: 200_000_000_000n, lock: userLock },
      outputData: "0x",
    });
    const onChain = intentionOnChain(mockConfig, intention);
    const packHeight = 1000n;
    const judgeHeight = 12000n;

    const client = {
      addressPrefix: "ckt",
      async getFeeRate() {
        return 1000n;
      },
      getKnownScript: (script: ccc.KnownScript) =>
        script === ccc.KnownScript.XUdt
          ? testnetOwner.value.getKnownScript(script)
          : Promise.resolve({ cellDeps: [] }),
      getCellDeps: (...infos: Parameters<ccc.Client["getCellDeps"]>) =>
        testnetOwner.value.getCellDeps(...infos),
      async getTransaction() {
        return {
          status: "committed",
          transaction: ccc.Transaction.from({}),
          blockNumber: packHeight,
        };
      },
      async getTipHeader() {
        return { number: judgeHeight, hash: "0x" + "ff".repeat(32) };
      },
      async getHeaderByNumberNoCache(height: bigint) {
        if (height === packHeight) {
          return { number: packHeight, hash: "0x" + "aa".repeat(32) };
        }
        return undefined;
      },
      async getCell(outPoint: { txHash: string; index: number | bigint }) {
        const index = Number(outPoint.index);
        if (outPoint.txHash === intention.outPoint.txHash && index === intention.outPoint.index) {
          return onChain;
        }
        if (outPoint.txHash === fee.outPoint.txHash && index === Number(fee.outPoint.index)) {
          return fee;
        }
        return testnetOwner.value.getCell(outPoint);
      },
      async getCellLive(outPoint: { txHash: string; index: number | bigint }, withData?: boolean) {
        if (isProcessStateOutPoint(outPoint)) {
          return mockLiveProcessState(intention.processTypeHash);
        }
        const index = Number(outPoint.index);
        if (outPoint.txHash === intention.outPoint.txHash && index === intention.outPoint.index) {
          return onChain;
        }
        if (outPoint.txHash === fee.outPoint.txHash && index === Number(fee.outPoint.index)) {
          return fee;
        }
        return testnetOwner.value.getCellLive(outPoint, withData ?? true);
      },
      async *findCellsByLock(lock: ccc.ScriptLike) {
        if (ccc.Script.from(lock).hash() === userLock.hash()) {
          yield fee;
        }
      },
    } as unknown as ccc.Client;

    const signer = {
      client,
      async getRecommendedAddressObj() {
        return { script: userLock };
      },
      async sendTransaction(tx: ccc.Transaction) {
        if (capture) capture.tx = tx;
        return "0x" + "bb".repeat(32);
      },
    } as unknown as ccc.Signer;

    return { signer, client };
  }

  it("reclaims a Data1 Intention and attaches the testnet xUDT dep", async () => {
    const intention = makeData1Intention();
    const capture: { tx?: ccc.Transaction } = {};
    const { signer } = createReclaimSigner(intention, capture);
    vi.spyOn(ccc.Transaction.prototype, "completeInputsByCapacity").mockResolvedValue(1);
    vi.spyOn(ccc.Transaction.prototype, "completeFeeBy").mockResolvedValue([1, false]);

    await reclaimTimeout(signer, { ...mockConfig, processStateOutPoint: FIXTURE_PROCESS_STATE_OUT_POINT }, intention);
    expect(capture.tx).toBeDefined();
    expect(hasDep(capture.tx!, TESTNET_XUDT_OUTPOINT)).toBe(true);
  });

  it("estimates Data1 reclaim fee with the testnet xUDT dep attached", async () => {
    const intention = makeData1Intention();
    const { signer } = createReclaimSigner(intention);
    vi.spyOn(ccc.Transaction.prototype, "completeInputsByCapacity").mockResolvedValue(1);
    vi.spyOn(ccc.Transaction.prototype, "completeFeeBy").mockResolvedValue([1, false]);
    vi.spyOn(ccc.Transaction.prototype, "getFee").mockImplementation(async function (this: ccc.Transaction) {
      expect(hasDep(this, TESTNET_XUDT_OUTPOINT)).toBe(true);
      return 1800n;
    });

    await expect(
      estimateTimeoutReclaimFee(
        signer,
        { ...mockConfig, processStateOutPoint: FIXTURE_PROCESS_STATE_OUT_POINT },
        intention,
      ),
    ).resolves.toBe(1800n);
  });
});

describe("mismatched xUDT deployments", () => {
  it("rejects TYPE_ID xUDT on a public mainnet client", async () => {
    const tx = ccc.Transaction.from({});
    await expect(
      addMatchingXUdtCellDep(tx, mainnetOwner.value, typeIdType),
    ).rejects.toThrow("is not satisfied by this client's XUdt deployment");
    expect(tx.cellDeps).toHaveLength(0);
  });

  it("still attaches the mainnet Data1 dep for a Data1 token", async () => {
    const tx = ccc.Transaction.from({});
    await addMatchingXUdtCellDep(tx, mainnetOwner.value, data1Type);
    expect(hasDep(tx, MAINNET_XUDT_OUTPOINT)).toBe(true);
  });

  it("still attaches the testnet dep for a TYPE_ID token", async () => {
    const tx = ccc.Transaction.from({});
    await addMatchingXUdtCellDep(tx, testnetOwner.value, typeIdType);
    expect(hasDep(tx, TESTNET_XUDT_OUTPOINT)).toBe(true);
  });

  it("rejects a TYPE_ID token against a Data1-only mock cell", async () => {
    const known = knownXUdtInfo("data1");
    const client = {
      async getKnownScript() {
        return known;
      },
      async getCellDeps() {
        return known.cellDeps.map((info) => ccc.CellDep.from(info.cellDep));
      },
      async getCellLive() {
        return ccc.Cell.from({
          outPoint: known.cellDeps[0]!.cellDep.outPoint,
          cellOutput: {
            capacity: 1000_00000000n,
            lock: { codeHash: "0x" + "11".repeat(32), hashType: "type", args: "0x" },
          },
          outputData: "0x",
        });
      },
    } as unknown as ccc.Client;
    const tx = ccc.Transaction.from({});
    await expect(addMatchingXUdtCellDep(tx, client, typeIdType)).rejects.toThrow(
      "is not satisfied by this client's XUdt deployment",
    );
  });
});
