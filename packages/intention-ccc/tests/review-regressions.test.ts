import { afterEach, describe, expect, it, vi } from "vitest";
import { ccc } from "@ckb-ccc/core";
import {
  estimateIntentionCost,
  findIntentionsByProcess,
  findIntentionsByUser,
  getIntention,
  isTimeoutReached,
  reclaimTimeout,
  sendIntention,
} from "../src/index.js";
import { findSpendingTransaction } from "../src/query.js";
import type { CidConfig, IntentionCell } from "../src/types.js";
import {
  DEFAULT_TESTNET_CID_LOCK,
  decodeXUdtAmount,
  encodeXUdtAmount,
  fromCkbScript,
} from "../src/utils.js";
import {
  addMockFeeInput,
  feeCell,
  FIXTURE_PROCESS_STATE_OUT_POINT,
  intentionOnChain,
  isProcessStateOutPoint,
  mockLiveProcessState,
} from "./reclaim-fixture.js";

const hash = (byte: string) => `0x${byte.repeat(32)}` as const;
const config: CidConfig = {
  cidLock: DEFAULT_TESTNET_CID_LOCK,
  cidLockDep: { outPoint: { txHash: hash("22"), index: 0 }, depType: "code" },
  processStateOutPoint: FIXTURE_PROCESS_STATE_OUT_POINT,
};
const intention: IntentionCell = {
  cell: {} as ccc.Cell,
  outPoint: { txHash: hash("aa"), index: 0 },
  processTypeHash: hash("42"),
  userLock: { codeHash: hash("11"), hashType: 1, args: new Uint8Array(20) },
  capacity: 250_00000000n,
  payload: new Uint8Array([1]),
  status: "live",
};
const userLock = fromCkbScript(intention.userLock);

afterEach(() => vi.restoreAllMocks());

describe("review regressions (assets / confirmed reclaims)", () => {
  it("rejects signed or overflowing amounts instead of wrapping them", () => {
    const max = (1n << 128n) - 1n;
    expect(decodeXUdtAmount(encodeXUdtAmount(max))).toBe(max);
    expect(() => encodeXUdtAmount(-1n)).toThrow();
    expect(() => encodeXUdtAmount(max + 2n)).toThrow();
  });

  it.each([sendIntention, estimateIntentionCost])(
    "blocks an all-zero Process / oversized capacity before involving the signer",
    async (fn) => {
      const recommended = vi.fn();
      const signer = {
        client: {},
        getRecommendedAddressObj: recommended,
      } as unknown as ccc.Signer;
      await expect(
        fn(signer, config, hash("00"), intention.payload, intention.capacity),
      ).rejects.toThrow(/all-zero/);
      await expect(
        fn(
          signer,
          config,
          intention.processTypeHash,
          intention.payload,
          1n << 64n,
        ),
      ).rejects.toThrow(/64-bit/);
      expect(recommended).not.toHaveBeenCalled();
    },
  );

  it("treats a lookalike lock as non-CID unless that deployment config is used", async () => {
    const custom = {
      ...config,
      cidLock: { ...config.cidLock, codeHash: hash("ee") },
    };
    const cell = intentionOnChain(custom, intention);
    const client = {
      getCellLive: vi.fn().mockResolvedValue(cell),
    } as unknown as ccc.Client;
    // Default deployment does not match the lookalike lock.
    await expect(
      getIntention(client, config, intention.outPoint.txHash, 0),
    ).resolves.toBeNull();
    await expect(
      getIntention(client, custom, intention.outPoint.txHash, 0),
    ).resolves.toMatchObject({
      status: "live",
      processTypeHash: intention.processTypeHash,
    });
  });

  it("does not report an unsupported token as a CKB-only Intention", async () => {
    const cell = intentionOnChain(config, intention);
    cell.cellOutput.type = ccc.Script.from({
      codeHash: hash("ee"),
      hashType: "type",
      args: "0x",
    });
    const client = {
      getCellLive: vi.fn().mockResolvedValue(cell),
    } as unknown as ccc.Client;
    await expect(
      getIntention(client, config, intention.outPoint.txHash, 0),
    ).rejects.toThrow("Unsupported Intention asset");
  });

  it("rejects nonempty data on a CKB-only Intention", async () => {
    const cell = intentionOnChain(config, intention);
    cell.outputData = "0xabcd";
    const client = {
      getCellLive: vi.fn().mockResolvedValue(cell),
    } as unknown as ccc.Client;
    await expect(
      getIntention(client, config, intention.outPoint.txHash, 0),
    ).rejects.toThrow("CKB Intention data must be empty");
  });

  it("does not scan the indexer for a result limit of zero", async () => {
    const findCells = vi.fn();
    const client = { findCells } as unknown as ccc.Client;
    await expect(
      findIntentionsByUser(client, config, userLock, 0),
    ).resolves.toEqual([]);
    await expect(
      findIntentionsByProcess(client, config, intention.processTypeHash, 0),
    ).resolves.toEqual([]);
    expect(findCells).not.toHaveBeenCalled();
  });

  it("does not treat an indexed but no longer committed spender as a receipt", async () => {
    const getTransaction = vi.fn().mockResolvedValue({
      status: "pending",
      transaction: ccc.Transaction.from({
        inputs: [{ previousOutput: intention.outPoint }],
      }),
    });
    const client = {
      getTransaction,
      async *findTransactions() {
        yield { txHash: hash("cc"), isInput: false };
        yield { txHash: hash("bb"), isInput: true };
      },
    } as unknown as ccc.Client;
    await expect(
      findSpendingTransaction(
        client,
        ccc.OutPoint.from(intention.outPoint),
        intentionOnChain(config, intention).cellOutput.lock,
      ),
    ).resolves.toBeNull();
    // Output-only indexer hit must be skipped; only the input hit is queried.
    expect(getTransaction.mock.calls).toEqual([[hash("bb")]]);
  });

  function reclaimFixture(liveCapacity = intention.capacity) {
    const pack = { number: 1000n, hash: hash("33") };
    const tip = { number: 11800n, hash: hash("44") };
    const live = intentionOnChain(config, {
      ...intention,
      capacity: liveCapacity,
    });
    const fee = feeCell(intention, { txHash: hash("ee"), index: 0 });
    const scripts = new ccc.ClientPublicTestnet();
    const client = {
      addressPrefix: "ckt",
      getKnownScript: scripts.getKnownScript.bind(scripts),
      async getCellDeps(
        ...deps: (ccc.CellDepInfoLike | ccc.CellDepInfoLike[])[]
      ) {
        return deps.flat().map((info) => ccc.CellDep.from(info.cellDep));
      },
      getTransaction: vi.fn().mockResolvedValue({
        status: "committed",
        blockNumber: pack.number,
        // No blockHash → reclaim uses getHeaderByNumberNoCache (later pack rule).
      }),
      getTipHeader: vi.fn().mockResolvedValue(tip),
      getHeaderByNumber: vi.fn(async (n: bigint) =>
        n === pack.number ? pack : tip,
      ),
      getHeaderByNumberNoCache: vi.fn(async (n: bigint) =>
        n === pack.number ? pack : tip,
      ),
      getCellLive: vi.fn(async (outPoint: ccc.OutPointLike) => {
        if (isProcessStateOutPoint(ccc.OutPoint.from(outPoint))) {
          return mockLiveProcessState(intention.processTypeHash);
        }
        return live;
      }),
      getCell: vi.fn(async (outPoint: ccc.OutPointLike) => {
        const point = ccc.OutPoint.from(outPoint);
        if (point.eq(ccc.OutPoint.from(intention.outPoint))) {
          return live;
        }
        return fee;
      }),
      async *findCellsByLock(lock: ccc.ScriptLike) {
        if (ccc.Script.from(lock).hash() === userLock.hash()) {
          yield fee;
        }
      },
      async getFeeRate() {
        return 1000n;
      },
    };
    const sendTransaction = vi.fn().mockResolvedValue(hash("bb"));
    const signer = {
      client,
      getRecommendedAddressObj: async () => ({ script: userLock }),
      sendTransaction,
    } as unknown as ccc.Signer;
    vi.spyOn(
      ccc.Transaction.prototype,
      "addCellDepsOfKnownScripts",
    ).mockResolvedValue();
    vi.spyOn(
      ccc.Transaction.prototype,
      "completeInputsByCapacity",
    ).mockResolvedValue(0);
    vi.spyOn(
      ccc.Transaction.prototype,
      "completeFeeBy",
    ).mockImplementation(function (this: ccc.Transaction) {
      return addMockFeeInput.call(this);
    });
    return { client, signer, sendTransaction, live };
  }

  it("rechecks liveness and never sends for a spent Intention", async () => {
    const { client, signer, sendTransaction } = reclaimFixture();
    client.getCellLive.mockImplementation(async (outPoint: ccc.OutPointLike) => {
      if (isProcessStateOutPoint(ccc.OutPoint.from(outPoint))) {
        return mockLiveProcessState(intention.processTypeHash);
      }
      return undefined;
    });
    await expect(reclaimTimeout(signer, config, intention)).rejects.toThrow(
      /no longer live|not a live Intention/i,
    );
    expect(sendTransaction).not.toHaveBeenCalled();
  });

  it("takes the exact refund capacity from the live input at the timeout boundary", async () => {
    const liveCapacity = intention.capacity;
    const { signer, sendTransaction } = reclaimFixture(liveCapacity);
    await reclaimTimeout(signer, config, {
      ...intention,
      capacity: liveCapacity - 1n,
    });
    expect(sendTransaction.mock.calls[0][0].outputs[0].capacity).toBe(
      liveCapacity,
    );
  });

  it("accepts an uppercase caller outPoint.txHash when the live cell is lowercase", async () => {
    // CCC normalizes OutPoint hashes; IntentionCell.outPoint.txHash may be uppercase.
    const uppercaseHash = ("0x" + "AA".repeat(32)) as `0x${string}`;
    const lowercaseHash = ("0x" + "aa".repeat(32)) as `0x${string}`;
    const upperIntention: IntentionCell = {
      ...intention,
      outPoint: { txHash: uppercaseHash, index: 0 },
    };
    const { client, signer, sendTransaction } = reclaimFixture();
    const liveLower = intentionOnChain(config, {
      ...intention,
      outPoint: { txHash: lowercaseHash, index: 0 },
    });
    client.getCellLive.mockImplementation(async (outPoint: ccc.OutPointLike) => {
      if (isProcessStateOutPoint(ccc.OutPoint.from(outPoint))) {
        return mockLiveProcessState(intention.processTypeHash);
      }
      return liveLower;
    });
    client.getCell.mockImplementation(async (outPoint: ccc.OutPointLike) => {
      const point = ccc.OutPoint.from(outPoint);
      if (point.txHash.toLowerCase() === lowercaseHash) {
        return liveLower;
      }
      return feeCell(upperIntention, outPoint);
    });
    await expect(
      reclaimTimeout(signer, config, upperIntention),
    ).resolves.toBeDefined();
    expect(sendTransaction).toHaveBeenCalled();

    // Genuinely different outpoint is still rejected.
    const otherLive = intentionOnChain(config, {
      ...intention,
      outPoint: { txHash: hash("bb"), index: 0 },
    });
    client.getCellLive.mockImplementation(async (outPoint: ccc.OutPointLike) => {
      if (isProcessStateOutPoint(ccc.OutPoint.from(outPoint))) {
        return mockLiveProcessState(intention.processTypeHash);
      }
      return otherLive;
    });
    await expect(
      reclaimTimeout(signer, config, upperIntention),
    ).rejects.toThrow(/outpoint does not match/i);
  });

  it("rejects a pending creation height for timeout checks", async () => {
    const { client, sendTransaction } = reclaimFixture();
    client.getTransaction.mockResolvedValue({
      status: "pending",
      blockNumber: 1000n,
    });
    await expect(
      isTimeoutReached(client as unknown as ccc.Client, intention, config),
    ).resolves.toBe(false);
    expect(sendTransaction).not.toHaveBeenCalled();
  });
});
