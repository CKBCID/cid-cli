import { beforeEach, describe, expect, it, vi } from "vitest";
import { ccc } from "@ckb-ccc/core";
import { buildCompletedIntentionTx, sendIntention, estimateIntentionCost } from "../src/index.js";
import { signerSkippingSpentCells } from "../src/liveSigner.js";
import {
  DEFAULT_TESTNET_CID_LOCK,
  XUDT_AMOUNT_MAX,
  XUDT_CODE_HASH,
  XUDT_TESTNET_TYPE_HASH,
  occupiedCapacity,
  toCkbScript,
} from "../src/utils.js";
import type { CidConfig } from "../src/types.js";
import { knownXUdtInfo } from "./reclaim-fixture.js";

// Mock config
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
};

// Mock signer (completion methods mocked by tests)
function createMockSigner() {
  const mockClient = {
    addressPrefix: "ckt",
    async getFeeRate() {
      return 1000n;
    },
    async getKnownScript(script: ccc.KnownScript) {
      if (script === ccc.KnownScript.XUdt) {
        return knownXUdtInfo("data1");
      }
      return { cellDeps: [] };
    },
    async getCellDeps() {
      return [];
    },
  } as unknown as ccc.Client;

  const mockSigner = {
    client: mockClient,
    async getRecommendedAddressObj() {
      return {
        script: ccc.Script.from({
          codeHash: "0x" + "11".repeat(32),
          hashType: "type",
          args: "0xaabb",
        }),
      };
    },
    async sendTransaction(tx: ccc.Transaction) {
      return "0x" + "aa".repeat(32);
    },
  } as unknown as ccc.Signer;

  return mockSigner;
}

/** Signer with live capacity cells so estimateIntentionCost can run real CCC collection. */
function createFundingSigner(opts: {
  lockArgs?: string;
  feeRate?: bigint | Error;
  cellCapacities?: bigint[];
  cells?: ccc.Cell[];
  /** OutPoints that getCellLive reports as spent (cache stale). */
  spentOutPoints?: Set<string>;
  /** Extra cells for getCell/getCellLive that findCells may also yield. */
  findCellsYield?: ccc.Cell[];
}) {
  const lock = ccc.Script.from({
    codeHash: "0x" + "11".repeat(32),
    hashType: "type",
    args: opts.lockArgs ?? "0xaabb",
  });
  const caps = opts.cellCapacities ?? [10_000_000_000_000n];
  const cells =
    opts.cells ??
    caps.map((capacity, i) =>
      ccc.Cell.from({
        outPoint: { txHash: "0x" + (i + 1).toString(16).padStart(2, "0").repeat(32), index: 0 },
        cellOutput: { capacity, lock },
        outputData: "0x",
      }),
    );
  const findYield = opts.findCellsYield ?? cells;
  const spent = opts.spentOutPoints ?? new Set<string>();
  const outKey = (txHash: string, index: number | bigint) =>
    `${txHash}#${Number(index)}`;
  const knownCells = [...cells];
  for (const c of findYield) {
    if (!knownCells.some((k) => k.outPoint.txHash === c.outPoint.txHash && Number(k.outPoint.index) === Number(c.outPoint.index))) {
      knownCells.push(c);
    }
  }

  const getFeeRate = vi.fn(async () => {
    if (opts.feeRate instanceof Error) throw opts.feeRate;
    return opts.feeRate ?? 1000n;
  });

  const dep = (txHash: string, depType: "code" | "depGroup" = "depGroup") => ({
    cellDep: { outPoint: { txHash, index: 0 }, depType },
  });

  const client = {
    addressPrefix: "ckt",
    getFeeRate,
    async getKnownScript(script: ccc.KnownScript) {
      if (script === ccc.KnownScript.Secp256k1Blake160) {
        return { cellDeps: [dep("0x" + "71".repeat(32))] };
      }
      if (script === ccc.KnownScript.XUdt) {
        return knownXUdtInfo("data1");
      }
      return { cellDeps: [] };
    },
    async getCellDeps(...infos: unknown[]) {
      return infos.flat().map((i) => ccc.CellDep.from((i as { cellDep: ccc.CellDepLike }).cellDep));
    },
    async getCell(outPoint: { txHash: string; index: number | bigint }) {
      const index = Number(outPoint.index);
      return (
        knownCells.find(
          (c) => c.outPoint.txHash === outPoint.txHash && Number(c.outPoint.index) === index,
        ) ?? null
      );
    },
    async getCellLive(outPoint: { txHash: string; index: number | bigint }) {
      if (spent.has(outKey(outPoint.txHash, outPoint.index))) {
        return undefined;
      }
      const index = Number(outPoint.index);
      return (
        knownCells.find(
          (c) => c.outPoint.txHash === outPoint.txHash && Number(c.outPoint.index) === index,
        ) ?? undefined
      );
    },
  };

  const signer = {
    client,
    async getRecommendedAddressObj() {
      return { script: lock };
    },
    async getAddressObjs() {
      return [{ script: lock }];
    },
    async *findCells(filter?: {
      script?: ccc.ScriptLike;
      scriptLenRange?: [number | bigint, number | bigint];
      outputDataLenRange?: [number | bigint, number | bigint];
    }) {
      for (const cell of findYield) {
        if (filter?.script) {
          const want = ccc.Script.from(filter.script);
          if (!cell.cellOutput.type?.eq(want)) continue;
        }
        if (filter?.scriptLenRange) {
          const [lo, hi] = filter.scriptLenRange.map(Number);
          const len = cell.cellOutput.type?.occupiedSize ?? 0;
          if (len < lo || len >= hi) continue;
        }
        if (filter?.outputDataLenRange) {
          const [lo, hi] = filter.outputDataLenRange.map(Number);
          const len = ccc.bytesFrom(cell.outputData ?? "0x").length;
          if (len < lo || len >= hi) continue;
        }
        yield cell;
      }
    },
    async prepareTransaction(txLike: ccc.TransactionLike) {
      const tx = ccc.Transaction.from(txLike);
      await tx.addCellDepsOfKnownScripts(
        client as unknown as ccc.Client,
        ccc.KnownScript.Secp256k1Blake160,
      );
      while (tx.witnesses.length < tx.inputs.length) tx.witnesses.push("0x");
      const idx = await tx.findInputIndexByLock(lock, client as unknown as ccc.Client);
      if (idx !== undefined) {
        tx.setWitnessArgs(
          idx,
          ccc.WitnessArgs.from({ lock: ccc.hexFrom(new Uint8Array(65)) }),
        );
      }
      return tx;
    },
    async sendTransaction(txLike?: ccc.TransactionLike) {
      return "0x" + "aa".repeat(32);
    },
  } as unknown as ccc.Signer;

  return { signer, getFeeRate, lock, cells, client };
}

describe("sendIntention validation", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("prepares the same funded CKB transaction as sendIntention without signing or sending", async () => {
    const { signer, getFeeRate } = createFundingSigner({});
    const sign = vi.fn();
    Object.assign(signer, { signTransaction: sign });
    const send = vi.spyOn(signer, "sendTransaction");
    const args = [
      signer, mockConfig, "0x" + "42".repeat(32), new Uint8Array([1, 2]),
      300_00000000n, undefined, 2000n,
    ] as const;

    const tx = await buildCompletedIntentionTx(...args);
    expect(sign).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(getFeeRate).not.toHaveBeenCalled();
    expect(tx.inputs.length).toBeGreaterThan(0);
    expect(tx.outputs[0].capacity).toBe(300_00000000n);
    expect(await tx.getFee(signer.client)).toBeGreaterThan(0n);

    const result = await sendIntention(...args);
    expect(send).toHaveBeenCalledTimes(1);
    expect(ccc.Transaction.from(send.mock.calls[0][0]).toBytes()).toEqual(tx.toBytes());
    expect(result.intentionOutPoint).toEqual({ txHash: result.txHash, index: 0 });
  });

  it("rejects CKB Intention with capacity <= occupied", async () => {
    const signer = createMockSigner();
    const processTypeHash = "0x" + "42".repeat(32);
    const payload = new Uint8Array([1, 2, 3, 4]);

    // Calculate minimum capacity
    const intentionLock = ccc.Script.from({
      codeHash: mockConfig.cidLock.codeHash,
      hashType: mockConfig.cidLock.hashType,
      args: "0x" + "00".repeat(100), // Rough estimate
    });
    const minCapacity = occupiedCapacity(intentionLock, undefined, 0);

    await expect(
      sendIntention(signer, mockConfig, processTypeHash, payload, minCapacity),
    ).rejects.toThrow("must be strictly > occupied");

    await expect(
      sendIntention(signer, mockConfig, processTypeHash, payload, minCapacity - 1n),
    ).rejects.toThrow("must be strictly > occupied");
  });

  it("accepts xUDT Intention with capacity > occupied", async () => {
    const signer = createMockSigner();
    const processTypeHash = "0x" + "42".repeat(32);
    const payload = new Uint8Array([1, 2, 3, 4]);

    const xUdt = {
      typeScript: ccc.Script.from({
        codeHash: XUDT_CODE_HASH,
        hashType: "data1",
        args: "0x1234",
      }),
      amount: 1000000n,
    };

    // Mock CCC methods to avoid actual transaction
    vi.spyOn(ccc.Transaction.prototype, "addCellDepsOfKnownScripts").mockResolvedValue();
    vi.spyOn(ccc.Transaction.prototype, "completeInputsByUdt").mockResolvedValue();
    vi.spyOn(ccc.Transaction.prototype, "completeInputsByCapacity").mockResolvedValue();
    vi.spyOn(ccc.Transaction.prototype, "completeFeeBy").mockResolvedValue();

    // Use realistic capacity: occupied is ~212 CKB, so use 250 CKB to be safe
    const capacity = 250_00000000n;

    // Should not throw for xUDT with sufficient capacity
    await expect(
      sendIntention(signer, mockConfig, processTypeHash, payload, capacity, xUdt),
    ).resolves.toBeDefined();
  });

  it("accepts xUDT Intention with capacity exactly == occupied", async () => {
    const signer = createMockSigner();
    const processTypeHash = "0x" + "42".repeat(32);
    const payload = new Uint8Array([1, 2, 3, 4]);

    const xUdt = {
      typeScript: ccc.Script.from({
        codeHash: XUDT_CODE_HASH,
        hashType: "data1",
        args: "0x1234",
      }),
      amount: 1000000n,
    };

    // Calculate exact occupied capacity
    const userLock = await signer.getRecommendedAddressObj();
    const { createCidArgs, encodeCidArgs } = await import("@ckb-cid/intention");
    const cidArgs = createCidArgs({
      processTypeHash: ccc.bytesFrom(processTypeHash),
      userLock: toCkbScript(userLock.script),
      payloadData: payload,
    });
    const lockArgsBytes = encodeCidArgs(cidArgs);
    const intentionLock = ccc.Script.from({
      codeHash: mockConfig.cidLock.codeHash,
      hashType: mockConfig.cidLock.hashType,
      args: ccc.hexFrom(lockArgsBytes),
    });
    const intentionType = ccc.Script.from(xUdt.typeScript);
    const exactOccupied = occupiedCapacity(intentionLock, intentionType, 16);

    // Mock CCC methods to avoid actual transaction
    vi.spyOn(ccc.Transaction.prototype, "addCellDepsOfKnownScripts").mockResolvedValue();
    vi.spyOn(ccc.Transaction.prototype, "completeInputsByUdt").mockResolvedValue();
    vi.spyOn(ccc.Transaction.prototype, "completeInputsByCapacity").mockResolvedValue();
    vi.spyOn(ccc.Transaction.prototype, "completeFeeBy").mockResolvedValue();

    // xUDT allows capacity exactly == occupied
    await expect(
      sendIntention(signer, mockConfig, processTypeHash, payload, exactOccupied, xUdt),
    ).resolves.toBeDefined();
  });

  it("rejects CKB Intention with capacity exactly == occupied", async () => {
    const signer = createMockSigner();
    const processTypeHash = "0x" + "42".repeat(32);
    const payload = new Uint8Array([1, 2, 3, 4]);

    // Calculate exact occupied capacity
    const userLock = await signer.getRecommendedAddressObj();
    const { createCidArgs, encodeCidArgs } = await import("@ckb-cid/intention");
    const cidArgs = createCidArgs({
      processTypeHash: ccc.bytesFrom(processTypeHash),
      userLock: toCkbScript(userLock.script),
      payloadData: payload,
    });
    const lockArgsBytes = encodeCidArgs(cidArgs);
    const intentionLock = ccc.Script.from({
      codeHash: mockConfig.cidLock.codeHash,
      hashType: mockConfig.cidLock.hashType,
      args: ccc.hexFrom(lockArgsBytes),
    });
    const exactOccupied = occupiedCapacity(intentionLock, undefined, 0);

    // CKB requires capacity > occupied (strictly greater)
    await expect(
      sendIntention(signer, mockConfig, processTypeHash, payload, exactOccupied),
    ).rejects.toThrow("must be strictly > occupied");
  });

  it("estimate uses actual molecule encoding (not inflated with padding)", async () => {
    const { signer } = createFundingSigner({});
    const processTypeHash = "0x" + "42".repeat(32);
    const payload = new Uint8Array([1, 2, 3, 4]);

    // Verify estimate accepts a reasonable capacity (200 CKB) with real collection
    await expect(
      estimateIntentionCost(
        signer,
        mockConfig,
        processTypeHash,
        payload,
        200_00000000n,
      ),
    ).resolves.toBeDefined();

    // And verify it still validates minimum (rejects too-small capacity)
    await expect(
      estimateIntentionCost(
        signer,
        mockConfig,
        processTypeHash,
        payload,
        100_00000000n, // 100 CKB is definitely too small
      ),
    ).rejects.toThrow("must be strictly > occupied");
  });

  it("rejects xUDT with zero amount", async () => {
    const signer = createMockSigner();
    const processTypeHash = "0x" + "42".repeat(32);
    const payload = new Uint8Array([1, 2, 3, 4]);

    const xUdt = {
      typeScript: ccc.Script.from({
        codeHash: XUDT_CODE_HASH,
        hashType: "data1",
        args: "0x1234",
      }),
      amount: 0n, // Invalid: zero amount
    };

    await expect(
      sendIntention(signer, mockConfig, processTypeHash, payload, 10_000_000_000n, xUdt),
    ).rejects.toThrow("xUDT amount out of range");
  });

  it("rejects xUDT amounts outside the unsigned 128-bit range", async () => {
    const signer = createMockSigner();
    const processTypeHash = "0x" + "42".repeat(32);
    const payload = new Uint8Array([1, 2, 3, 4]);
    const typeScript = ccc.Script.from({
      codeHash: XUDT_CODE_HASH,
      hashType: "data1",
      args: "0x1234",
    });

    await expect(
      sendIntention(signer, mockConfig, processTypeHash, payload, 300_000_000_000n, {
        typeScript,
        amount: -1n,
      }),
    ).rejects.toThrow("xUDT amount out of range");

    await expect(
      sendIntention(signer, mockConfig, processTypeHash, payload, 300_000_000_000n, {
        typeScript,
        amount: (1n << 128n) + 1n,
      }),
    ).rejects.toThrow("xUDT amount out of range");

    await expect(
      estimateIntentionCost(signer, mockConfig, processTypeHash, payload, 300_000_000_000n, {
        typeScript,
        amount: 1n << 128n,
      }),
    ).rejects.toThrow("xUDT amount out of range");
  });

  it("rejects spent or mismatched CID code cells before funding Type xUDT", async () => {
    const xUdt = {
      typeScript: ccc.Script.from({
        codeHash: "0x25c29dc317811a6f6f3985a7a9ebc4838bd388d19d0feeecf0bcd60f6c0975bb",
        hashType: "type",
        args: "0xbf906d29291d84b5f274a4388e19ef1875dfcdc7179f4a6e6992732f28cdf3dc",
      }),
      amount: 123_456_789n,
    };
    for (const build of [sendIntention, estimateIntentionCost]) {
      const signer = createMockSigner();
      const run = () => build(signer, mockConfig, "0x" + "42".repeat(32), new Uint8Array(), 500_00000000n, xUdt);
      // v0.1.4's outpoint is spent after migration. The TYPE_ID stays the same.
      signer.client.getCellLive = vi.fn().mockResolvedValueOnce(undefined)
        .mockResolvedValueOnce({ cellOutput: { type: xUdt.typeScript } });
      await expect(run()).rejects.toThrow("live CID code Cell");
      await expect(run()).rejects.toThrow("live CID code Cell");
    }
  });

  it("runs the live TYPE_ID CID check when cidLock.codeHash is uppercase", async () => {
    const xUdt = {
      typeScript: ccc.Script.from({
        codeHash: XUDT_TESTNET_TYPE_HASH,
        hashType: "type",
        args: "0xbf906d29291d84b5f274a4388e19ef1875dfcdc7179f4a6e6992732f28cdf3dc",
      }),
      amount: 123_456_789n,
    };
    const uppercaseConfig: CidConfig = {
      ...mockConfig,
      cidLock: {
        ...mockConfig.cidLock,
        codeHash: DEFAULT_TESTNET_CID_LOCK.codeHash.toUpperCase().replace("0X", "0x"),
      },
    };
    const signer = createMockSigner();
    signer.client.getCellLive = vi.fn().mockResolvedValue(undefined);
    signer.client.getKnownScript = vi.fn(async (script: ccc.KnownScript) => {
      if (script === ccc.KnownScript.XUdt) {
        return knownXUdtInfo("type");
      }
      return { cellDeps: [] };
    });
    await expect(
      sendIntention(
        signer,
        uppercaseConfig,
        "0x" + "42".repeat(32),
        new Uint8Array(),
        500_00000000n,
        xUdt,
      ),
    ).rejects.toThrow("live CID code Cell");
    expect(signer.client.getCellLive).toHaveBeenCalled();
  });

  it("rejects Data1 xUDT when the client XUdt deployment is TYPE_ID", async () => {
    const signer = createMockSigner();
    signer.client.getKnownScript = vi.fn(async (script: ccc.KnownScript) => {
      if (script === ccc.KnownScript.XUdt) {
        return knownXUdtInfo("type");
      }
      return { cellDeps: [] };
    });
    const xUdt = {
      typeScript: ccc.Script.from({
        codeHash: XUDT_CODE_HASH,
        hashType: "data1",
        args: "0x1234",
      }),
      amount: 1000000n,
    };
    vi.spyOn(ccc.Transaction.prototype, "addCellDepsOfKnownScripts").mockResolvedValue();
    vi.spyOn(ccc.Transaction.prototype, "completeInputsByUdt").mockResolvedValue();
    vi.spyOn(ccc.Transaction.prototype, "completeInputsByCapacity").mockResolvedValue();
    vi.spyOn(ccc.Transaction.prototype, "completeFeeBy").mockResolvedValue();
    await expect(
      sendIntention(
        signer,
        mockConfig,
        "0x" + "42".repeat(32),
        new Uint8Array([1, 2, 3, 4]),
        250_00000000n,
        xUdt,
      ),
    ).rejects.toThrow("does not match this client's XUdt deployment");
  });

  it("rejects TYPE_ID xUDT when the client XUdt deployment is Data1", async () => {
    const signer = createMockSigner();
    const xUdt = {
      typeScript: ccc.Script.from({
        codeHash: XUDT_TESTNET_TYPE_HASH,
        hashType: "type",
        args: "0xbf906d29291d84b5f274a4388e19ef1875dfcdc7179f4a6e6992732f28cdf3dc",
      }),
      amount: 123_456_789n,
    };
    signer.client.getCellLive = vi.fn().mockResolvedValue({
      cellOutput: {
        type: {
          hash: () => DEFAULT_TESTNET_CID_LOCK.codeHash,
        },
      },
    });
    await expect(
      sendIntention(
        signer,
        mockConfig,
        "0x" + "42".repeat(32),
        new Uint8Array(),
        500_00000000n,
        xUdt,
      ),
    ).rejects.toThrow("does not match this client's XUdt deployment");
  });

  it("rejects xUDT with wrong code hash", async () => {
    const signer = createMockSigner();
    const processTypeHash = "0x" + "42".repeat(32);
    const payload = new Uint8Array([1, 2, 3, 4]);

    const xUdt = {
      typeScript: ccc.Script.from({
        codeHash: "0x" + "ff".repeat(32), // Wrong code hash
        hashType: "data1",
        args: "0x1234",
      }),
      amount: 1000000n,
    };

    await expect(
      sendIntention(signer, mockConfig, processTypeHash, payload, 10_000_000_000n, xUdt),
    ).rejects.toThrow("official xUDT code hash");
  });

  it("rejects xUDT with wrong hash type", async () => {
    const signer = createMockSigner();
    const processTypeHash = "0x" + "42".repeat(32);
    const payload = new Uint8Array([1, 2, 3, 4]);

    const xUdt = {
      typeScript: ccc.Script.from({
        codeHash: XUDT_CODE_HASH,
        hashType: "type", // Wrong: should be data1
        args: "0x1234",
      }),
      amount: 1000000n,
    };

    await expect(
      sendIntention(signer, mockConfig, processTypeHash, payload, 10_000_000_000n, xUdt),
    ).rejects.toThrow("official xUDT code hash");
  });

  it("validates process type hash length", async () => {
    const signer = createMockSigner();
    const shortHash = "0x" + "42".repeat(16); // Only 16 bytes
    const payload = new Uint8Array([1, 2, 3, 4]);

    await expect(
      sendIntention(signer, mockConfig, shortHash, payload, 100_000_000_000n),
    ).rejects.toThrow("must be 32 bytes");
  });
});

describe("estimateIntentionCost validation", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("respects xUDT capacity rules", async () => {
    const processTypeHash = "0x" + "42".repeat(32);
    const payload = new Uint8Array([1, 2, 3, 4]);

    const xUdt = {
      typeScript: ccc.Script.from({
        codeHash: XUDT_CODE_HASH,
        hashType: "data1",
        args: "0x1234",
      }),
      amount: 1000000n,
    };

    // Use realistic capacity: occupied is ~228 CKB, so use 250 CKB to be safe
    const capacity = 250_00000000n;

    // Mock UDT + capacity completion; estimate only needs validation to pass here
    vi.spyOn(ccc.Transaction.prototype, "addCellDepsOfKnownScripts").mockResolvedValue();
    vi.spyOn(ccc.Transaction.prototype, "completeInputsByUdt").mockResolvedValue();
    vi.spyOn(ccc.Transaction.prototype, "completeInputsByCapacity").mockResolvedValue(0n);
    vi.spyOn(ccc.Transaction.prototype, "completeFeeBy").mockResolvedValue([0, false]);
    vi.spyOn(ccc.Transaction.prototype, "getInputsUdtBalance").mockResolvedValue(1000000n);
    vi.spyOn(ccc.Transaction.prototype, "getFee").mockResolvedValue(1000n);

    await expect(
      estimateIntentionCost(createMockSigner(), mockConfig, processTypeHash, payload, capacity, xUdt),
    ).resolves.toBe(capacity + 1000n);
  });

  it("rejects user lock with data2 hash_type", async () => {
    const mockClient = {
      addressPrefix: "ckt",
    } as unknown as ccc.Client;

    // Create signer with data2 user lock
    const mockSignerWithData2 = {
      client: mockClient,
      async getRecommendedAddressObj() {
        return {
          script: ccc.Script.from({
            codeHash: "0x" + "11".repeat(32),
            hashType: "data2", // Invalid for CID protocol
            args: "0xaabb",
          }),
        };
      },
      async sendTransaction(_tx: ccc.Transaction) {
        return "0x" + "aa".repeat(32);
      },
    } as unknown as ccc.Signer;

    const processTypeHash = "0x" + "42".repeat(32);
    const payload = new Uint8Array([1, 2, 3]);
    const capacity = 100_00000000n;

    // Should reject data2 user lock
    await expect(
      sendIntention(mockSignerWithData2, mockConfig, processTypeHash, payload, capacity),
    ).rejects.toThrow(
      "User lock hash_type data2 is not supported by CID protocol"
    );
  });

  it("accepts user lock with data hash_type", async () => {
    const mockClient = {
      addressPrefix: "ckt",
    } as unknown as ccc.Client;

    const mockSignerWithData = {
      client: mockClient,
      async getRecommendedAddressObj() {
        return {
          script: ccc.Script.from({
            codeHash: "0x" + "11".repeat(32),
            hashType: "data", // Valid
            args: "0xaabb",
          }),
        };
      },
      async sendTransaction(_tx: ccc.Transaction) {
        return "0x" + "aa".repeat(32);
      },
    } as unknown as ccc.Signer;

    vi.spyOn(ccc.Transaction.prototype, "completeInputsByCapacity").mockResolvedValue(0n);
    vi.spyOn(ccc.Transaction.prototype, "completeFeeBy").mockResolvedValue(0n);

    const processTypeHash = "0x" + "42".repeat(32);
    const payload = new Uint8Array([1, 2, 3]);
    const capacity = 200_00000000n; // 200 CKB, well above occupied

    // Should accept data hash_type
    await expect(
      sendIntention(mockSignerWithData, mockConfig, processTypeHash, payload, capacity),
    ).resolves.toBeDefined();
  });

  it("accepts user lock with data1 hash_type", async () => {
    const mockClient = {
      addressPrefix: "ckt",
    } as unknown as ccc.Client;

    const mockSignerWithData1 = {
      client: mockClient,
      async getRecommendedAddressObj() {
        return {
          script: ccc.Script.from({
            codeHash: "0x" + "11".repeat(32),
            hashType: "data1", // Valid
            args: "0xaabb",
          }),
        };
      },
      async sendTransaction(_tx: ccc.Transaction) {
        return "0x" + "aa".repeat(32);
      },
    } as unknown as ccc.Signer;

    vi.spyOn(ccc.Transaction.prototype, "completeInputsByCapacity").mockResolvedValue(0n);
    vi.spyOn(ccc.Transaction.prototype, "completeFeeBy").mockResolvedValue(0n);

    const processTypeHash = "0x" + "42".repeat(32);
    const payload = new Uint8Array([1, 2, 3]);
    const capacity = 200_00000000n; // 200 CKB, well above occupied

    // Should accept data1 hash_type
    await expect(
      sendIntention(mockSignerWithData1, mockConfig, processTypeHash, payload, capacity),
    ).resolves.toBeDefined();
  });
});

describe("estimateIntentionCost boundary agrees with sendIntention", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  const processTypeHash = "0x" + "42".repeat(32);
  const payload = new Uint8Array([1, 2, 3, 4]);

  const xUdt = {
    typeScript: ccc.Script.from({
      codeHash: XUDT_CODE_HASH,
      hashType: "data1",
      args: "0x" + "77".repeat(32),
    }),
    amount: 1000000n,
  };

  function createSignerWithLockArgs(args: string) {
    const mockClient = {
      addressPrefix: "ckt",
      async getFeeRate() {
        return 1000n;
      },
      async getKnownScript(script: ccc.KnownScript) {
        if (script === ccc.KnownScript.XUdt) {
          return knownXUdtInfo("data1");
        }
        return { cellDeps: [] };
      },
      async getCellDeps() {
        return [];
      },
    } as unknown as ccc.Client;
    return {
      client: mockClient,
      async getRecommendedAddressObj() {
        return {
          script: ccc.Script.from({
            codeHash: "0x" + "11".repeat(32),
            hashType: "type",
            args,
          }),
        };
      },
      async sendTransaction(_tx: ccc.Transaction) {
        return "0x" + "aa".repeat(32);
      },
    } as unknown as ccc.Signer;
  }

  async function occupiedFor(
    signer: ccc.Signer,
    withXUdt: boolean,
  ): Promise<bigint> {
    const userLock = await signer.getRecommendedAddressObj();
    const { createCidArgs, encodeCidArgs } = await import("@ckb-cid/intention");
    const cidArgs = createCidArgs({
      processTypeHash: ccc.bytesFrom(processTypeHash),
      userLock: toCkbScript(userLock.script),
      payloadData: payload,
    });
    const intentionLock = ccc.Script.from({
      codeHash: mockConfig.cidLock.codeHash,
      hashType: mockConfig.cidLock.hashType,
      args: ccc.hexFrom(encodeCidArgs(cidArgs)),
    });
    return withXUdt
      ? occupiedCapacity(intentionLock, ccc.Script.from(xUdt.typeScript), 16)
      : occupiedCapacity(intentionLock, undefined, 0);
  }

  async function accepts(p: Promise<unknown>): Promise<boolean> {
    try {
      await p;
      return true;
    } catch (e) {
      if (e instanceof Error && e.message.includes("occupied")) return false;
      throw e;
    }
  }

  function mockCompletion() {
    vi.spyOn(ccc.Transaction.prototype, "addCellDepsOfKnownScripts").mockResolvedValue();
    vi.spyOn(ccc.Transaction.prototype, "completeInputsByUdt").mockResolvedValue();
    vi.spyOn(ccc.Transaction.prototype, "completeInputsByCapacity").mockResolvedValue(0n);
    vi.spyOn(ccc.Transaction.prototype, "completeFeeBy").mockResolvedValue([0, false]);
    vi.spyOn(ccc.Transaction.prototype, "getInputsUdtBalance").mockResolvedValue(1000000n);
    // Adaptive estimate returns intentionCapacity + fee after completion
    vi.spyOn(ccc.Transaction.prototype, "getFee").mockResolvedValue(0n);
  }

  // User locks whose args are not 20 bytes: shorter (2 bytes) and longer
  // (multisig-style 28 bytes), plus a standard 20-byte secp lock.
  const locks: Array<[string, string]> = [
    ["2-byte args", "0xaabb"],
    ["20-byte args (secp)", "0x" + "22".repeat(20)],
    ["28-byte args (multisig-style)", "0x" + "33".repeat(28)],
  ];

  for (const [label, args] of locks) {
    it(`CKB: estimate and send share the strictly->occupied floor (${label})`, async () => {
      mockCompletion();
      const signer = createSignerWithLockArgs(args);
      const occupied = await occupiedFor(signer, false);

      for (const capacity of [occupied - 1n, occupied, occupied + 1n, occupied + 2n]) {
        const est = await accepts(
          estimateIntentionCost(signer, mockConfig, processTypeHash, payload, capacity),
        );
        const send = await accepts(
          sendIntention(signer, mockConfig, processTypeHash, payload, capacity),
        );
        expect(est).toBe(send);
        expect(send).toBe(capacity > occupied);
      }
    });

    it(`xUDT: estimate and send share the >=occupied floor (${label})`, async () => {
      mockCompletion();
      const signer = createSignerWithLockArgs(args);
      const occupied = await occupiedFor(signer, true);

      for (const capacity of [occupied - 2n, occupied - 1n, occupied, occupied + 1n]) {
        const est = await accepts(
          estimateIntentionCost(signer, mockConfig, processTypeHash, payload, capacity, xUdt),
        );
        const send = await accepts(
          sendIntention(signer, mockConfig, processTypeHash, payload, capacity, xUdt),
        );
        expect(est).toBe(send);
        expect(send).toBe(capacity >= occupied);
      }
    });
  }

  it("occupied floor differs between short and long user locks", async () => {
    const shortLock = await occupiedFor(createSignerWithLockArgs("0xaabb"), false);
    const secpLock = await occupiedFor(createSignerWithLockArgs("0x" + "22".repeat(20)), false);
    const longLock = await occupiedFor(createSignerWithLockArgs("0x" + "33".repeat(28)), false);
    expect(shortLock).toBeLessThan(secpLock);
    expect(secpLock).toBeLessThan(longLock);

    // A capacity just above the short lock's floor is rejected for the long lock,
    // by both estimate and send.
    mockCompletion();
    const longSigner = createSignerWithLockArgs("0x" + "33".repeat(28));
    const capacity = shortLock + 1n;
    expect(
      await accepts(estimateIntentionCost(longSigner, mockConfig, processTypeHash, payload, capacity)),
    ).toBe(false);
    expect(
      await accepts(sendIntention(longSigner, mockConfig, processTypeHash, payload, capacity)),
    ).toBe(false);

    // A capacity at the long lock's occupied value is accepted by both for the short lock.
    const shortSigner = createSignerWithLockArgs("0xaabb");
    expect(
      await accepts(estimateIntentionCost(shortSigner, mockConfig, processTypeHash, payload, longLock)),
    ).toBe(true);
    expect(
      await accepts(sendIntention(shortSigner, mockConfig, processTypeHash, payload, longLock)),
    ).toBe(true);
  });

  it("estimate rejects data2 user lock like sendIntention", async () => {
    const mockClient = {
      addressPrefix: "ckt",
      async getFeeRate() {
        return 1000n;
      },
      async getKnownScript() {
        return { cellDeps: [] };
      },
      async getCellDeps() {
        return [];
      },
    } as unknown as ccc.Client;
    const signer = {
      client: mockClient,
      async getRecommendedAddressObj() {
        return {
          script: ccc.Script.from({
            codeHash: "0x" + "11".repeat(32),
            hashType: "data2",
            args: "0xaabb",
          }),
        };
      },
    } as unknown as ccc.Signer;
    await expect(
      estimateIntentionCost(signer, mockConfig, processTypeHash, payload, 500_00000000n),
    ).rejects.toThrow("User lock hash_type data2 is not supported");
  });
});

describe("estimateIntentionCost adaptive collection", () => {
  const processTypeHash = "0x" + "42".repeat(32);
  const payload = new Uint8Array([1, 2, 3, 4]);
  const capacity = 250_00000000n;

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("uses the client network fee rate when feeRate is omitted", async () => {
    const { signer, getFeeRate } = createFundingSigner({ feeRate: 3000n });
    const omitted = await estimateIntentionCost(signer, mockConfig, processTypeHash, payload, capacity);
    expect(getFeeRate).toHaveBeenCalled();

    const explicit3000 = await estimateIntentionCost(
      signer, mockConfig, processTypeHash, payload, capacity, undefined, 3000n,
    );
    const explicit1000 = await estimateIntentionCost(
      createFundingSigner({ feeRate: 1000n }).signer,
      mockConfig, processTypeHash, payload, capacity, undefined, 1000n,
    );
    expect(omitted).toBe(explicit3000);
    // Higher fee rate collects at least as much (fee paid from inputs)
    expect(omitted).toBeGreaterThanOrEqual(explicit1000);
  });

  it("does not query the client fee rate when feeRate is given", async () => {
    const { signer, getFeeRate } = createFundingSigner({ feeRate: 3000n });
    await estimateIntentionCost(signer, mockConfig, processTypeHash, payload, capacity, undefined, 2000n);
    expect(getFeeRate).not.toHaveBeenCalled();
  });

  it("propagates client fee rate errors instead of falling back", async () => {
    const { signer } = createFundingSigner({ feeRate: new Error("RPC unavailable") });
    await expect(
      estimateIntentionCost(signer, mockConfig, processTypeHash, payload, capacity),
    ).rejects.toThrow("RPC unavailable");
  });

  it("scales with payload size (large payload increases collected capacity for fee)", async () => {
    const largeCapacity = 500_000_000_000n;
    const small = await estimateIntentionCost(
      createFundingSigner({}).signer,
      mockConfig, processTypeHash, new Uint8Array(4), largeCapacity, undefined, 1000n,
    );
    const large = await estimateIntentionCost(
      createFundingSigner({}).signer,
      mockConfig, processTypeHash, new Uint8Array(2000), largeCapacity, undefined, 1000n,
    );
    // Larger payload → larger tx → higher fee → more (or equal) input capacity collected
    expect(large).toBeGreaterThanOrEqual(small);
  });

  it("includes the Secp256k1Blake160 cell dep that prepareTransaction adds on send", async () => {
    const addDep = vi.spyOn(ccc.Transaction.prototype, "addCellDepsOfKnownScripts");
    await estimateIntentionCost(
      createFundingSigner({}).signer,
      mockConfig, processTypeHash, payload, capacity, undefined, 1000n,
    );
    // prepareTransaction path must request the secp dep (same as real send)
    expect(
      addDep.mock.calls.some((call) =>
        call.slice(1).flat().includes(ccc.KnownScript.Secp256k1Blake160),
      ),
    ).toBe(true);
  });

  it("succeeds when capacity is fragmented across multiple cells", async () => {
    const cost = await estimateIntentionCost(
      createFundingSigner({
        cellCapacities: [
          100_000_000_000n,
          100_000_000_000n,
          100_000_000_000n,
          100_000_000_000n,
        ],
      }).signer,
      mockConfig,
      processTypeHash,
      payload,
      capacity,
      undefined,
      1000n,
    );
    // Net cost is Intention + fee (not the sum of all input cells)
    expect(cost).toBeGreaterThan(capacity);
    expect(cost).toBeLessThan(400_000_000_000n);
  });

  it("reports net cost (Intention + fee), not gross input capacity of a large cell", async () => {
    const largeCell = 10_000_000_000_000n;
    const cost = await estimateIntentionCost(
      createFundingSigner({ cellCapacities: [largeCell] }).signer,
      mockConfig,
      processTypeHash,
      payload,
      capacity,
      undefined,
      1000n,
    );
    // Must not report the whole 100_000 CKB input as the "cost"
    expect(cost).toBeLessThan(largeCell);
    expect(cost).toBeGreaterThan(capacity);
    // Closely tracks intentionCapacity + fee (change is returned)
    expect(cost - capacity).toBeLessThan(1_000_000_000n); // fee << 10 CKB at rate 1000
  });

  it("skips a spent cached capacity cell and uses a live replacement for send and estimate", async () => {
    const lock = ccc.Script.from({
      codeHash: "0x" + "11".repeat(32),
      hashType: "type",
      args: "0xaabb",
    });
    const spentCached = ccc.Cell.from({
      outPoint: { txHash: "0x" + "e1".repeat(32), index: 0 },
      cellOutput: { capacity: 2000_0000_0000n, lock },
      outputData: "0x",
    });
    const liveReplacement = ccc.Cell.from({
      outPoint: { txHash: "0x" + "e2".repeat(32), index: 0 },
      cellOutput: { capacity: 2000_0000_0000n, lock },
      outputData: "0x",
    });

    const { signer, client } = createFundingSigner({
      cells: [liveReplacement],
      findCellsYield: [spentCached, liveReplacement],
      spentOutPoints: new Set([`${spentCached.outPoint.txHash}#0`]),
    });

    const estimate = await estimateIntentionCost(
      signer,
      mockConfig,
      processTypeHash,
      payload,
      capacity,
      undefined,
      1000n,
    );

    let builtTx: ccc.Transaction | undefined;
    const sendSigner = {
      ...signer,
      client,
      async sendTransaction(txLike: ccc.TransactionLike) {
        builtTx = ccc.Transaction.from(txLike);
        return "0x" + "aa".repeat(32);
      },
    } as unknown as ccc.Signer;

    await sendIntention(
      sendSigner,
      mockConfig,
      processTypeHash,
      payload,
      capacity,
      undefined,
      1000n,
    );

    expect(builtTx).toBeDefined();
    expect(
      builtTx!.inputs.some(
        (input) => input.previousOutput.txHash === spentCached.outPoint.txHash,
      ),
    ).toBe(false);
    expect(
      builtTx!.inputs.some(
        (input) => input.previousOutput.txHash === liveReplacement.outPoint.txHash,
      ),
    ).toBe(true);
    const fee = await builtTx!.getFee(client as unknown as ccc.Client);
    expect(estimate).toBe(capacity + fee);
  });

  it("skips a spent cached xUDT cell during UDT collection", async () => {
    const lock = ccc.Script.from({
      codeHash: "0x" + "11".repeat(32),
      hashType: "type",
      args: "0xaabb",
    });
    const xUdtType = ccc.Script.from({
      codeHash: XUDT_CODE_HASH,
      hashType: "data1",
      args: "0x" + "77".repeat(32),
    });
    const spentUdt = ccc.Cell.from({
      outPoint: { txHash: "0x" + "e3".repeat(32), index: 0 },
      cellOutput: { capacity: 200_0000_0000n, lock, type: xUdtType },
      outputData: ccc.hexFrom(ccc.numLeToBytes(5_000_000n, 16)),
    });
    const liveUdt = ccc.Cell.from({
      outPoint: { txHash: "0x" + "e4".repeat(32), index: 0 },
      cellOutput: { capacity: 200_0000_0000n, lock, type: xUdtType },
      outputData: ccc.hexFrom(ccc.numLeToBytes(5_000_000n, 16)),
    });
    const liveCap = ccc.Cell.from({
      outPoint: { txHash: "0x" + "e5".repeat(32), index: 0 },
      cellOutput: { capacity: 10_000_000_000_000n, lock },
      outputData: "0x",
    });

    const { signer, client } = createFundingSigner({
      cells: [liveUdt, liveCap],
      findCellsYield: [spentUdt, liveUdt, liveCap],
      spentOutPoints: new Set([`${spentUdt.outPoint.txHash}#0`]),
    });

    const xUdt = { typeScript: xUdtType, amount: 1_000_000n };
    let builtTx: ccc.Transaction | undefined;
    const sendSigner = {
      ...signer,
      client,
      async sendTransaction(txLike: ccc.TransactionLike) {
        builtTx = ccc.Transaction.from(txLike);
        return "0x" + "aa".repeat(32);
      },
    } as unknown as ccc.Signer;

    const estimate = await estimateIntentionCost(
      signer,
      mockConfig,
      processTypeHash,
      payload,
      capacity,
      xUdt,
      1000n,
    );
    await sendIntention(
      sendSigner,
      mockConfig,
      processTypeHash,
      payload,
      capacity,
      xUdt,
      1000n,
    );

    expect(builtTx).toBeDefined();
    expect(
      builtTx!.inputs.some(
        (input) => input.previousOutput.txHash === spentUdt.outPoint.txHash,
      ),
    ).toBe(false);
    expect(
      builtTx!.inputs.some(
        (input) => input.previousOutput.txHash === liveUdt.outPoint.txHash,
      ),
    ).toBe(true);
    expect(estimate).toBe(capacity + (await builtTx!.getFee(client as unknown as ccc.Client)));
  });

  it("propagates getCellLive RPC errors during funding collection", async () => {
    const { signer, client } = createFundingSigner({});
    (client as { getCellLive: unknown }).getCellLive = async () => {
      throw new Error("RPC get_live_cell failed during send");
    };

    await expect(
      estimateIntentionCost(signer, mockConfig, processTypeHash, payload, capacity, undefined, 1000n),
    ).rejects.toThrow(/RPC get_live_cell failed during send/);
  });

  it("works when the original signer's findCells / prepareTransaction are non-writable", async () => {
    const { signer } = createFundingSigner({});
    for (const key of ["findCells", "prepareTransaction", "getRecommendedAddressObj"] as const) {
      Object.defineProperty(signer, key, {
        value: (signer as Record<string, unknown>)[key],
        writable: false,
        configurable: false,
        enumerable: true,
      });
    }

    await expect(
      estimateIntentionCost(signer, mockConfig, processTypeHash, payload, capacity, undefined, 1000n),
    ).resolves.toBeGreaterThan(capacity);

    await expect(
      sendIntention(signer, mockConfig, processTypeHash, payload, capacity, undefined, 1000n),
    ).resolves.toMatchObject({
      txHash: expect.stringMatching(/^0x/),
      intentionOutPoint: { index: 0 },
    });
  });

  it("trims surplus xUDT inputs so change fits in u128 (max cell + small cell)", async () => {
    // CCC completeInputsByUdt can select [2^128-1, 2] for amount 1 → change 2^128
    // which overflows 16-byte encoding. Drop the surplus cell so change is 2^128-2.
    // Equal CKB capacity + plain CKB funding: keep the large token cell.
    const lock = ccc.Script.from({
      codeHash: "0x" + "11".repeat(32),
      hashType: "type",
      args: "0xaabb",
    });
    const xUdtType = ccc.Script.from({
      codeHash: XUDT_CODE_HASH,
      hashType: "data1",
      args: "0x" + "77".repeat(32),
    });
    const maxCell = ccc.Cell.from({
      outPoint: { txHash: "0x" + "f1".repeat(32), index: 0 },
      cellOutput: { capacity: 200_0000_0000n, lock, type: xUdtType },
      outputData: ccc.hexFrom(ccc.numLeToBytes(XUDT_AMOUNT_MAX, 16)),
    });
    const smallCell = ccc.Cell.from({
      outPoint: { txHash: "0x" + "f2".repeat(32), index: 0 },
      cellOutput: { capacity: 200_0000_0000n, lock, type: xUdtType },
      outputData: ccc.hexFrom(ccc.numLeToBytes(2n, 16)),
    });
    const liveCap = ccc.Cell.from({
      outPoint: { txHash: "0x" + "f3".repeat(32), index: 0 },
      cellOutput: { capacity: 10_000_000_000_000n, lock },
      outputData: "0x",
    });

    const { signer, client } = createFundingSigner({
      cells: [maxCell, smallCell, liveCap],
      findCellsYield: [maxCell, smallCell, liveCap],
    });

    const xUdt = { typeScript: xUdtType, amount: 1n };
    let builtTx: ccc.Transaction | undefined;
    const sendSigner = {
      ...signer,
      client,
      async sendTransaction(txLike: ccc.TransactionLike) {
        builtTx = ccc.Transaction.from(txLike);
        return "0x" + "aa".repeat(32);
      },
    } as unknown as ccc.Signer;

    const estimate = await estimateIntentionCost(
      signer,
      mockConfig,
      processTypeHash,
      payload,
      capacity,
      xUdt,
      1000n,
    );
    await expect(
      sendIntention(
        sendSigner,
        mockConfig,
        processTypeHash,
        payload,
        capacity,
        xUdt,
        1000n,
      ),
    ).resolves.toBeDefined();

    expect(builtTx).toBeDefined();
    expect(
      builtTx!.inputs.some(
        (input) => input.previousOutput.txHash === maxCell.outPoint.txHash,
      ),
    ).toBe(true);
    expect(
      builtTx!.inputs.some(
        (input) => input.previousOutput.txHash === smallCell.outPoint.txHash,
      ),
    ).toBe(false);
    // Change output amount must be encodable u128
    const changeOut = builtTx!.outputs.find((o) => o.type?.eq(xUdtType) && o.lock.eq(lock));
    expect(changeOut).toBeDefined();
    const changeIdx = builtTx!.outputs.indexOf(changeOut!);
    const changeAmount = ccc.udtBalanceFrom(builtTx!.outputsData[changeIdx]!);
    expect(changeAmount).toBe(XUDT_AMOUNT_MAX - 1n);
    expect(estimate).toBe(capacity + (await builtTx!.getFee(client as unknown as ccc.Client)));
  });

  it("trims surplus xUDT by dropping low-capacity cell so Intention capacity is covered", async () => {
    // BIG: max tokens / 200 CKB; SMALL: 2 tokens / 1000 CKB; no plain CKB.
    // Intention needs 300 CKB. Trim must keep SMALL (capacity), not BIG (tokens).
    const lock = ccc.Script.from({
      codeHash: "0x" + "11".repeat(32),
      hashType: "type",
      args: "0xaabb",
    });
    const xUdtType = ccc.Script.from({
      codeHash: XUDT_CODE_HASH,
      hashType: "data1",
      args: "0x" + "77".repeat(32),
    });
    const bigCell = ccc.Cell.from({
      outPoint: { txHash: "0x" + "b1".repeat(32), index: 0 },
      cellOutput: { capacity: 200_00000000n, lock, type: xUdtType },
      outputData: ccc.hexFrom(ccc.numLeToBytes(XUDT_AMOUNT_MAX, 16)),
    });
    const smallCell = ccc.Cell.from({
      outPoint: { txHash: "0x" + "b2".repeat(32), index: 0 },
      cellOutput: { capacity: 1000_00000000n, lock, type: xUdtType },
      outputData: ccc.hexFrom(ccc.numLeToBytes(2n, 16)),
    });
    const intentionCapacity = 300_00000000n;

    const { signer, client } = createFundingSigner({
      cells: [bigCell, smallCell],
      findCellsYield: [bigCell, smallCell],
    });

    const xUdt = { typeScript: xUdtType, amount: 1n };
    let builtTx: ccc.Transaction | undefined;
    const sendSigner = {
      ...signer,
      client,
      async sendTransaction(txLike: ccc.TransactionLike) {
        builtTx = ccc.Transaction.from(txLike);
        return "0x" + "aa".repeat(32);
      },
    } as unknown as ccc.Signer;

    const estimate = await estimateIntentionCost(
      signer,
      mockConfig,
      processTypeHash,
      payload,
      intentionCapacity,
      xUdt,
      1000n,
    );
    await expect(
      sendIntention(
        sendSigner,
        mockConfig,
        processTypeHash,
        payload,
        intentionCapacity,
        xUdt,
        1000n,
      ),
    ).resolves.toBeDefined();

    expect(builtTx).toBeDefined();
    expect(
      builtTx!.inputs.some(
        (input) => input.previousOutput.txHash === smallCell.outPoint.txHash,
      ),
    ).toBe(true);
    expect(
      builtTx!.inputs.some(
        (input) => input.previousOutput.txHash === bigCell.outPoint.txHash,
      ),
    ).toBe(false);
    const changeOut = builtTx!.outputs.find((o) => o.type?.eq(xUdtType) && o.lock.eq(lock));
    expect(changeOut).toBeDefined();
    const changeIdx = builtTx!.outputs.indexOf(changeOut!);
    expect(ccc.udtBalanceFrom(builtTx!.outputsData[changeIdx]!)).toBe(1n);
    expect(estimate).toBe(
      intentionCapacity + (await builtTx!.getFee(client as unknown as ccc.Client)),
    );
  });

  it("resolves delegated signer methods at access time after the funding adapter is created", async () => {
    const { signer } = createFundingSigner({});
    const funding = signerSkippingSpentCells(signer);
    let replacementCalls = 0;
    const originalPrepare = signer.prepareTransaction.bind(signer);
    (signer as { prepareTransaction: unknown }).prepareTransaction = async (
      txLike: ccc.TransactionLike,
    ) => {
      replacementCalls++;
      return originalPrepare(txLike);
    };

    // Access after replacement — must see the new implementation
    await funding.prepareTransaction(ccc.Transaction.from({ outputs: [] }));
    expect(replacementCalls).toBe(1);

    await estimateIntentionCost(
      signer,
      mockConfig,
      processTypeHash,
      payload,
      capacity,
      undefined,
      1000n,
    );
    expect(replacementCalls).toBeGreaterThanOrEqual(1);
  });

  it("keeps xUDT input aggregate within u128 (max cell + 1-token cell)", async () => {
    // MAX + 1 for amount 1 → change encodes as MAX, but input/output sums are
    // 2^128 and the production xUDT script rejects that overflow. Keep MAX only.
    const lock = ccc.Script.from({
      codeHash: "0x" + "11".repeat(32),
      hashType: "type",
      args: "0xaabb",
    });
    const xUdtType = ccc.Script.from({
      codeHash: XUDT_CODE_HASH,
      hashType: "data1",
      args: "0x" + "77".repeat(32),
    });
    const maxCell = ccc.Cell.from({
      outPoint: { txHash: "0x" + "a1".repeat(32), index: 0 },
      cellOutput: { capacity: 200_00000000n, lock, type: xUdtType },
      outputData: ccc.hexFrom(ccc.numLeToBytes(XUDT_AMOUNT_MAX, 16)),
    });
    const oneCell = ccc.Cell.from({
      outPoint: { txHash: "0x" + "a2".repeat(32), index: 0 },
      cellOutput: { capacity: 200_00000000n, lock, type: xUdtType },
      outputData: ccc.hexFrom(ccc.numLeToBytes(1n, 16)),
    });
    const liveCap = ccc.Cell.from({
      outPoint: { txHash: "0x" + "a3".repeat(32), index: 0 },
      cellOutput: { capacity: 10_000_000_000_000n, lock },
      outputData: "0x",
    });

    const { signer, client } = createFundingSigner({
      cells: [maxCell, oneCell, liveCap],
      findCellsYield: [maxCell, oneCell, liveCap],
    });

    const xUdt = { typeScript: xUdtType, amount: 1n };
    let builtTx: ccc.Transaction | undefined;
    const sendSigner = {
      ...signer,
      client,
      async sendTransaction(txLike: ccc.TransactionLike) {
        builtTx = ccc.Transaction.from(txLike);
        return "0x" + "aa".repeat(32);
      },
    } as unknown as ccc.Signer;

    const estimate = await estimateIntentionCost(
      signer,
      mockConfig,
      processTypeHash,
      payload,
      capacity,
      xUdt,
      1000n,
    );
    await expect(
      sendIntention(
        sendSigner,
        mockConfig,
        processTypeHash,
        payload,
        capacity,
        xUdt,
        1000n,
      ),
    ).resolves.toBeDefined();

    expect(builtTx).toBeDefined();
    expect(
      builtTx!.inputs.some((i) => i.previousOutput.txHash === maxCell.outPoint.txHash),
    ).toBe(true);
    expect(
      builtTx!.inputs.some((i) => i.previousOutput.txHash === oneCell.outPoint.txHash),
    ).toBe(false);
    const inputSum = await builtTx!.getInputsUdtBalance(
      client as unknown as ccc.Client,
      xUdtType,
    );
    expect(inputSum).toBe(XUDT_AMOUNT_MAX);
    expect(inputSum).toBeLessThanOrEqual(XUDT_AMOUNT_MAX);
    expect(builtTx!.getOutputsUdtBalance(xUdtType)).toBe(XUDT_AMOUNT_MAX);
    expect(estimate).toBe(capacity + (await builtTx!.getFee(client as unknown as ccc.Client)));
  });

  it("selects a later capacity-rich xUDT cell CCC did not collect", async () => {
    // CCC stops after A+B (prefers ≥2 inputs). A+B overflows u128; a small
    // valid subset from A/B cannot fund a 300 CKB Intention with no plain CKB.
    // C at 1000 CKB must be considered even though CCC never selected it.
    const lock = ccc.Script.from({
      codeHash: "0x" + "11".repeat(32),
      hashType: "type",
      args: "0xaabb",
    });
    const xUdtType = ccc.Script.from({
      codeHash: XUDT_CODE_HASH,
      hashType: "data1",
      args: "0x" + "77".repeat(32),
    });
    const cellA = ccc.Cell.from({
      outPoint: { txHash: "0x" + "c1".repeat(32), index: 0 },
      cellOutput: { capacity: 200_00000000n, lock, type: xUdtType },
      outputData: ccc.hexFrom(ccc.numLeToBytes(XUDT_AMOUNT_MAX, 16)),
    });
    const cellB = ccc.Cell.from({
      outPoint: { txHash: "0x" + "c2".repeat(32), index: 0 },
      cellOutput: { capacity: 220_00000000n, lock, type: xUdtType },
      outputData: ccc.hexFrom(ccc.numLeToBytes(2n, 16)),
    });
    const cellC = ccc.Cell.from({
      outPoint: { txHash: "0x" + "c3".repeat(32), index: 0 },
      cellOutput: { capacity: 1000_00000000n, lock, type: xUdtType },
      outputData: ccc.hexFrom(ccc.numLeToBytes(3n, 16)),
    });
    const intentionCapacity = 300_00000000n;

    const { signer, client } = createFundingSigner({
      cells: [cellA, cellB, cellC],
      findCellsYield: [cellA, cellB, cellC],
    });

    const xUdt = { typeScript: xUdtType, amount: 1n };
    let builtTx: ccc.Transaction | undefined;
    const sendSigner = {
      ...signer,
      client,
      async sendTransaction(txLike: ccc.TransactionLike) {
        builtTx = ccc.Transaction.from(txLike);
        return "0x" + "aa".repeat(32);
      },
    } as unknown as ccc.Signer;

    const estimate = await estimateIntentionCost(
      signer,
      mockConfig,
      processTypeHash,
      payload,
      intentionCapacity,
      xUdt,
      1000n,
    );
    await expect(
      sendIntention(
        sendSigner,
        mockConfig,
        processTypeHash,
        payload,
        intentionCapacity,
        xUdt,
        1000n,
      ),
    ).resolves.toBeDefined();

    expect(builtTx).toBeDefined();
    expect(
      builtTx!.inputs.some((i) => i.previousOutput.txHash === cellC.outPoint.txHash),
    ).toBe(true);
    expect(
      builtTx!.inputs.some((i) => i.previousOutput.txHash === cellA.outPoint.txHash),
    ).toBe(false);
    // Prefer a small capacity-sufficient subset (C alone), not every covering cell
    expect(
      builtTx!.inputs.filter((i) =>
        [cellA, cellB, cellC].some((c) => c.outPoint.txHash === i.previousOutput.txHash),
      ).length,
    ).toBe(1);
    const inputSum = await builtTx!.getInputsUdtBalance(
      client as unknown as ccc.Client,
      xUdtType,
    );
    expect(inputSum).toBeLessThanOrEqual(XUDT_AMOUNT_MAX);
    expect(estimate).toBe(
      intentionCapacity + (await builtTx!.getFee(client as unknown as ccc.Client)),
    );
  });

  it("accepts exact-amount xUDT surplus just above plain CKB change occupied", async () => {
    // No plain CKB. Change occupied for lock args 0xaabb is 43 CKB. CCC completes
    // when surplus is 43.5 CKB or 43 CKB + 1000 shannons; the selector must not
    // reject those by stacking a fee pad on top of change occupied.
    const lock = ccc.Script.from({
      codeHash: "0x" + "11".repeat(32),
      hashType: "type",
      args: "0xaabb",
    });
    const xUdtType = ccc.Script.from({
      codeHash: XUDT_CODE_HASH,
      hashType: "data1",
      args: "0x" + "77".repeat(32),
    });
    const needed = 100n;
    const intentionCapacity = 300_00000000n;
    const ckbChangeOccupied = occupiedCapacity(lock, undefined, 0);
    expect(ckbChangeOccupied).toBe(43_00000000n);

    for (const [label, surplus] of [
      ["43.5 CKB", 43_50000000n],
      ["43 CKB + 1000 shannons", 43_00000000n + 1000n],
    ] as const) {
      const cell = ccc.Cell.from({
        outPoint: {
          txHash: ("0x" + "b1".repeat(32)) as `0x${string}`,
          index: 0,
        },
        cellOutput: {
          capacity: intentionCapacity + surplus,
          lock,
          type: xUdtType,
        },
        outputData: ccc.hexFrom(ccc.numLeToBytes(needed, 16)),
      });
      const { signer, client } = createFundingSigner({
        cells: [cell],
        findCellsYield: [cell],
      });
      const xUdt = { typeScript: xUdtType, amount: needed };
      let builtTx: ccc.Transaction | undefined;
      const sendSigner = {
        ...signer,
        client,
        async sendTransaction(txLike: ccc.TransactionLike) {
          builtTx = ccc.Transaction.from(txLike);
          return "0x" + "aa".repeat(32);
        },
      } as unknown as ccc.Signer;

      await expect(
        estimateIntentionCost(
          signer,
          mockConfig,
          processTypeHash,
          payload,
          intentionCapacity,
          xUdt,
          1000n,
        ),
        label,
      ).resolves.toBeDefined();
      await expect(
        sendIntention(
          sendSigner,
          mockConfig,
          processTypeHash,
          payload,
          intentionCapacity,
          xUdt,
          1000n,
        ),
        label,
      ).resolves.toBeDefined();

      const changeCaps = builtTx!.outputs
        .filter(
          (o) =>
            !o.type &&
            o.lock.codeHash === lock.codeHash &&
            o.lock.args === lock.args,
        )
        .map((o) => ccc.numFrom(o.capacity));
      expect(changeCaps.length, label).toBeGreaterThanOrEqual(1);
      expect(changeCaps[0]!, label).toBeGreaterThanOrEqual(ckbChangeOccupied);
    }
  });

  it("accepts exact-amount xUDT when the remainder exactly pays the fee", async () => {
    const lock = ccc.Script.from({
      codeHash: "0x" + "11".repeat(32),
      hashType: "type",
      args: "0xaabb",
    });
    const type = ccc.Script.from({
      codeHash: XUDT_CODE_HASH,
      hashType: "data1",
      args: "0x" + "77".repeat(32),
    });
    const intentionCapacity = 300_00000000n;
    const input = ccc.Cell.from({
      outPoint: { txHash: "0x" + "b2".repeat(32), index: 0 },
      cellOutput: { lock, type, capacity: intentionCapacity + 100_00000000n },
      outputData: ccc.hexFrom(ccc.numLeToBytes(100n, 16)),
    });
    const { signer, client } = createFundingSigner({
      cells: [input],
      findCellsYield: [input],
    });
    const built: ccc.Transaction[] = [];
    const sendSigner = {
      ...signer,
      client,
      async sendTransaction(txLike: ccc.TransactionLike) {
        built.push(ccc.Transaction.from(txLike));
        return "0x" + "aa".repeat(32);
      },
    } as unknown as ccc.Signer;
    const args = [mockConfig, processTypeHash, payload, intentionCapacity,
      { typeScript: type, amount: 100n }, 1000n] as const;
    await sendIntention(sendSigner, ...args);
    expect(built[0]!.outputs).toHaveLength(2);
    const withoutChange = built[0]!.clone();
    withoutChange.outputs.pop();
    withoutChange.outputsData.pop();
    const fee = withoutChange.estimateFee(1000n);
    input.cellOutput.capacity = intentionCapacity + fee;

    await expect(estimateIntentionCost(signer, ...args)).resolves.toBe(intentionCapacity + fee);
    await sendIntention(sendSigner, ...args);
    expect(built[1]!.outputs).toHaveLength(1);
    expect(built[1]!.outputs[0]!.capacity).toBe(intentionCapacity);
  });

  it("returns residual CKB in xUDT change when a separate CKB output cannot fit", async () => {
    const lock = ccc.Script.from({
      codeHash: "0x" + "11".repeat(32),
      hashType: "type",
      args: "0xaabb",
    });
    const type = ccc.Script.from({
      codeHash: XUDT_CODE_HASH,
      hashType: "data1",
      args: "0x" + "77".repeat(32),
    });
    const intentionCapacity = 300_00000000n;
    const changeOccupied = occupiedCapacity(lock, type, 16);
    const input = ccc.Cell.from({
      outPoint: { txHash: "0x" + "b1".repeat(32), index: 0 },
      cellOutput: {
        lock,
        type,
        capacity: intentionCapacity + changeOccupied + 1_00000000n,
      },
      outputData: ccc.hexFrom(ccc.numLeToBytes(101n, 16)),
    });
    const { signer, client } = createFundingSigner({
      cells: [input],
      findCellsYield: [input],
    });
    let builtTx: ccc.Transaction | undefined;
    const sendSigner = {
      ...signer,
      client,
      async sendTransaction(txLike: ccc.TransactionLike) {
        builtTx = ccc.Transaction.from(txLike);
        return "0x" + "aa".repeat(32);
      },
    } as unknown as ccc.Signer;
    const args = [mockConfig, processTypeHash, payload, intentionCapacity,
      { typeScript: type, amount: 100n }, 1000n] as const;

    const estimate = await estimateIntentionCost(signer, ...args);
    await sendIntention(sendSigner, ...args);
    expect(builtTx!.inputs).toHaveLength(1);
    expect(builtTx!.outputs).toHaveLength(2);
    expect(builtTx!.outputs[0]!.capacity).toBe(intentionCapacity);
    expect(builtTx!.outputs[1]!.lock.eq(lock)).toBe(true);
    expect(builtTx!.outputs[1]!.capacity).toBeGreaterThan(changeOccupied);
    expect(builtTx!.outputsData[1]).toBe(ccc.hexFrom(ccc.numLeToBytes(1n, 16)));
    const fee = await builtTx!.getFee(client as unknown as ccc.Client);
    expect(fee).toBe(builtTx!.estimateFee(1000n));
    expect(estimate).toBe(intentionCapacity + fee);
  });

  it("rejects exact-amount xUDT surplus far below plain CKB change occupied", async () => {
    const lock = ccc.Script.from({
      codeHash: "0x" + "11".repeat(32),
      hashType: "type",
      args: "0xaabb",
    });
    const xUdtType = ccc.Script.from({
      codeHash: XUDT_CODE_HASH,
      hashType: "data1",
      args: "0x" + "77".repeat(32),
    });
    const needed = 100n;
    const intentionCapacity = 300_00000000n;
    const cell = ccc.Cell.from({
      outPoint: { txHash: ("0x" + "b2".repeat(32)) as `0x${string}`, index: 0 },
      cellOutput: {
        capacity: intentionCapacity + 2_00000000n,
        lock,
        type: xUdtType,
      },
      outputData: ccc.hexFrom(ccc.numLeToBytes(needed, 16)),
    });
    const { signer } = createFundingSigner({
      cells: [cell],
      findCellsYield: [cell],
    });
    const xUdt = { typeScript: xUdtType, amount: needed };
    await expect(
      estimateIntentionCost(
        signer,
        mockConfig,
        processTypeHash,
        payload,
        intentionCapacity,
        xUdt,
        1000n,
      ),
    ).rejects.toThrow(/Unable to select xUDT inputs|Insufficient CKB/);
  });

  it("prefers a same-count higher-capacity xUDT cell when CCC picks a low-cap peer first", async () => {
    // Two exact-amount singles, no plain CKB. CCC's order-dependent first pick
    // of the +2 CKB cell fails fee/change completion; the +100 CKB peer alone
    // succeeds. Selector must switch to the fundable same-count alternative.
    const lock = ccc.Script.from({
      codeHash: "0x" + "11".repeat(32),
      hashType: "type",
      args: "0xaabb",
    });
    const xUdtType = ccc.Script.from({
      codeHash: XUDT_CODE_HASH,
      hashType: "data1",
      args: "0x" + "77".repeat(32),
    });
    const needed = 100n;
    const intentionCapacity = 300_00000000n;
    const lowCap = ccc.Cell.from({
      outPoint: { txHash: ("0x" + "a1".repeat(32)) as `0x${string}`, index: 0 },
      cellOutput: {
        capacity: intentionCapacity + 2_00000000n,
        lock,
        type: xUdtType,
      },
      outputData: ccc.hexFrom(ccc.numLeToBytes(needed, 16)),
    });
    const highCap = ccc.Cell.from({
      outPoint: { txHash: ("0x" + "a2".repeat(32)) as `0x${string}`, index: 0 },
      cellOutput: {
        capacity: intentionCapacity + 100_00000000n,
        lock,
        type: xUdtType,
      },
      outputData: ccc.hexFrom(ccc.numLeToBytes(needed, 16)),
    });

    // High-cap alone succeeds.
    {
      const { signer, client } = createFundingSigner({
        cells: [highCap],
        findCellsYield: [highCap],
      });
      const xUdt = { typeScript: xUdtType, amount: needed };
      let builtTx: ccc.Transaction | undefined;
      const sendSigner = {
        ...signer,
        client,
        async sendTransaction(txLike: ccc.TransactionLike) {
          builtTx = ccc.Transaction.from(txLike);
          return "0x" + "aa".repeat(32);
        },
      } as unknown as ccc.Signer;
      await expect(
        estimateIntentionCost(
          signer,
          mockConfig,
          processTypeHash,
          payload,
          intentionCapacity,
          xUdt,
          1000n,
        ),
      ).resolves.toBeDefined();
      await expect(
        sendIntention(
          sendSigner,
          mockConfig,
          processTypeHash,
          payload,
          intentionCapacity,
          xUdt,
          1000n,
        ),
      ).resolves.toBeDefined();
      expect(
        builtTx!.inputs.some(
          (i) => i.previousOutput.txHash === highCap.outPoint.txHash,
        ),
      ).toBe(true);
    }

    // Low-cap first must still select the high-cap cell (not fail on change).
    for (const order of [
      [lowCap, highCap],
      [highCap, lowCap],
    ]) {
      const { signer, client } = createFundingSigner({
        cells: order,
        findCellsYield: order,
      });
      const xUdt = { typeScript: xUdtType, amount: needed };
      let builtTx: ccc.Transaction | undefined;
      const sendSigner = {
        ...signer,
        client,
        async sendTransaction(txLike: ccc.TransactionLike) {
          builtTx = ccc.Transaction.from(txLike);
          return "0x" + "aa".repeat(32);
        },
      } as unknown as ccc.Signer;
      await expect(
        estimateIntentionCost(
          signer,
          mockConfig,
          processTypeHash,
          payload,
          intentionCapacity,
          xUdt,
          1000n,
        ),
      ).resolves.toBeDefined();
      await expect(
        sendIntention(
          sendSigner,
          mockConfig,
          processTypeHash,
          payload,
          intentionCapacity,
          xUdt,
          1000n,
        ),
      ).resolves.toBeDefined();
      const udtInputs = builtTx!.inputs.filter((i) =>
        [lowCap, highCap].some(
          (c) => c.outPoint.txHash === i.previousOutput.txHash,
        ),
      );
      expect(udtInputs).toHaveLength(1);
      expect(udtInputs[0]!.previousOutput.txHash).toBe(highCap.outPoint.txHash);
    }
  });

  it("accepts processTypeHash with an uppercase 0X prefix", async () => {
    const { signer } = createFundingSigner({});
    const processTypeHash = "0X" + "42".repeat(32);
    await expect(
      estimateIntentionCost(
        signer,
        mockConfig,
        processTypeHash,
        payload,
        200_00000000n,
        undefined,
        1000n,
      ),
    ).resolves.toBeDefined();
  });

  it("does not take every covering xUDT cell when a small CCC-like subset is fundable", async () => {
    // Five identical 10-token / 200 CKB cells + large plain CKB. CCC selects ~2;
    // we must not expand to all 5 just to maximize capacity.
    const lock = ccc.Script.from({
      codeHash: "0x" + "11".repeat(32),
      hashType: "type",
      args: "0xaabb",
    });
    const xUdtType = ccc.Script.from({
      codeHash: XUDT_CODE_HASH,
      hashType: "data1",
      args: "0x" + "77".repeat(32),
    });
    const udtCells = Array.from({ length: 5 }, (_, i) =>
      ccc.Cell.from({
        outPoint: {
          txHash: "0x" + (i + 1).toString(16).padStart(2, "0").repeat(32),
          index: 0,
        },
        cellOutput: { capacity: 200_00000000n, lock, type: xUdtType },
        outputData: ccc.hexFrom(ccc.numLeToBytes(10n, 16)),
      }),
    );
    const liveCap = ccc.Cell.from({
      outPoint: { txHash: "0x" + "f0".repeat(32), index: 0 },
      cellOutput: { capacity: 10_000_000_000_000n, lock },
      outputData: "0x",
    });

    const { signer, client } = createFundingSigner({
      cells: [...udtCells, liveCap],
      findCellsYield: [...udtCells, liveCap],
    });

    const xUdt = { typeScript: xUdtType, amount: 1n };
    let builtTx: ccc.Transaction | undefined;
    const sendSigner = {
      ...signer,
      client,
      async sendTransaction(txLike: ccc.TransactionLike) {
        builtTx = ccc.Transaction.from(txLike);
        return "0x" + "aa".repeat(32);
      },
    } as unknown as ccc.Signer;

    const estimate = await estimateIntentionCost(
      signer,
      mockConfig,
      processTypeHash,
      payload,
      capacity,
      xUdt,
      1000n,
    );
    await expect(
      sendIntention(
        sendSigner,
        mockConfig,
        processTypeHash,
        payload,
        capacity,
        xUdt,
        1000n,
      ),
    ).resolves.toBeDefined();

    expect(builtTx).toBeDefined();
    const udtInputCount = builtTx!.inputs.filter((input) =>
      udtCells.some((c) => c.outPoint.txHash === input.previousOutput.txHash),
    ).length;
    expect(udtInputCount).toBeGreaterThanOrEqual(1);
    expect(udtInputCount).toBeLessThanOrEqual(2);
    expect(udtInputCount).toBeLessThan(5);
    expect(estimate).toBe(capacity + (await builtTx!.getFee(client as unknown as ccc.Client)));
  });

  it("considers xUDT candidates beyond the first 20 when selecting a covering cell", async () => {
    // 20 cells each hold MAX-10 (none alone covers needed MAX-1; any two overflow).
    // The 21st holds exactly MAX-1 and must still be selectable.
    const lock = ccc.Script.from({
      codeHash: "0x" + "11".repeat(32),
      hashType: "type",
      args: "0xaabb",
    });
    const xUdtType = ccc.Script.from({
      codeHash: XUDT_CODE_HASH,
      hashType: "data1",
      args: "0x" + "77".repeat(32),
    });
    const needed = XUDT_AMOUNT_MAX - 1n;
    const tooSmall = XUDT_AMOUNT_MAX - 10n;
    const earlyCells = Array.from({ length: 20 }, (_, i) =>
      ccc.Cell.from({
        outPoint: {
          txHash: "0x" + (i + 1).toString(16).padStart(2, "0").repeat(32),
          index: 0,
        },
        cellOutput: { capacity: 200_00000000n, lock, type: xUdtType },
        outputData: ccc.hexFrom(ccc.numLeToBytes(tooSmall, 16)),
      }),
    );
    const coveringCell = ccc.Cell.from({
      outPoint: { txHash: "0x" + "ff".repeat(32), index: 0 },
      cellOutput: { capacity: 500_00000000n, lock, type: xUdtType },
      outputData: ccc.hexFrom(ccc.numLeToBytes(needed, 16)),
    });
    const liveCap = ccc.Cell.from({
      outPoint: { txHash: "0x" + "ee".repeat(32), index: 0 },
      cellOutput: { capacity: 10_000_000_000_000n, lock },
      outputData: "0x",
    });

    const { signer, client } = createFundingSigner({
      cells: [...earlyCells, coveringCell, liveCap],
      findCellsYield: [...earlyCells, coveringCell, liveCap],
    });

    const xUdt = { typeScript: xUdtType, amount: needed };
    let builtTx: ccc.Transaction | undefined;
    const sendSigner = {
      ...signer,
      client,
      async sendTransaction(txLike: ccc.TransactionLike) {
        builtTx = ccc.Transaction.from(txLike);
        return "0x" + "aa".repeat(32);
      },
    } as unknown as ccc.Signer;

    const estimate = await estimateIntentionCost(
      signer,
      mockConfig,
      processTypeHash,
      payload,
      capacity,
      xUdt,
      1000n,
    );
    await expect(
      sendIntention(
        sendSigner,
        mockConfig,
        processTypeHash,
        payload,
        capacity,
        xUdt,
        1000n,
      ),
    ).resolves.toBeDefined();

    expect(builtTx).toBeDefined();
    expect(
      builtTx!.inputs.some(
        (i) => i.previousOutput.txHash === coveringCell.outPoint.txHash,
      ),
    ).toBe(true);
    const inputSum = await builtTx!.getInputsUdtBalance(
      client as unknown as ccc.Client,
      xUdtType,
    );
    expect(inputSum).toBe(needed);
    expect(inputSum).toBeLessThanOrEqual(XUDT_AMOUNT_MAX);
    expect(estimate).toBe(capacity + (await builtTx!.getFee(client as unknown as ccc.Client)));
  });

  it("finds a 3-cell u128 cover when a near-MAX cell would trap greedy selection", async () => {
    // needed = MAX-2; L = MAX-5 blocks greedy; three S = ceil(needed/3) cover with 3S = MAX.
    const lock = ccc.Script.from({
      codeHash: "0x" + "11".repeat(32),
      hashType: "type",
      args: "0xaabb",
    });
    const xUdtType = ccc.Script.from({
      codeHash: XUDT_CODE_HASH,
      hashType: "data1",
      args: "0x" + "77".repeat(32),
    });
    const needed = XUDT_AMOUNT_MAX - 2n;
    const large = XUDT_AMOUNT_MAX - 5n;
    const small = (needed + 3n - 1n) / 3n; // ceil(needed/3); 3*small == MAX
    expect(small * 3n).toBe(XUDT_AMOUNT_MAX);
    expect(small * 2n < needed).toBe(true);
    expect(large + small > XUDT_AMOUNT_MAX).toBe(true);

    const largeCell = ccc.Cell.from({
      outPoint: { txHash: "0x" + "11".repeat(32), index: 0 },
      cellOutput: { capacity: 200_00000000n, lock, type: xUdtType },
      outputData: ccc.hexFrom(ccc.numLeToBytes(large, 16)),
    });
    const smallCells = [2, 3, 4].map((n) =>
      ccc.Cell.from({
        outPoint: {
          txHash: "0x" + n.toString(16).padStart(2, "0").repeat(32),
          index: 0,
        },
        cellOutput: { capacity: 200_00000000n, lock, type: xUdtType },
        outputData: ccc.hexFrom(ccc.numLeToBytes(small, 16)),
      }),
    );
    const liveCap = ccc.Cell.from({
      outPoint: { txHash: "0x" + "f0".repeat(32), index: 0 },
      cellOutput: { capacity: 10_000_000_000_000n, lock },
      outputData: "0x",
    });

    const { signer, client } = createFundingSigner({
      cells: [largeCell, ...smallCells, liveCap],
      findCellsYield: [largeCell, ...smallCells, liveCap],
    });

    const xUdt = { typeScript: xUdtType, amount: needed };
    let builtTx: ccc.Transaction | undefined;
    const sendSigner = {
      ...signer,
      client,
      async sendTransaction(txLike: ccc.TransactionLike) {
        builtTx = ccc.Transaction.from(txLike);
        return "0x" + "aa".repeat(32);
      },
    } as unknown as ccc.Signer;

    const estimate = await estimateIntentionCost(
      signer,
      mockConfig,
      processTypeHash,
      payload,
      capacity,
      xUdt,
      1000n,
    );
    await expect(
      sendIntention(
        sendSigner,
        mockConfig,
        processTypeHash,
        payload,
        capacity,
        xUdt,
        1000n,
      ),
    ).resolves.toBeDefined();

    expect(builtTx).toBeDefined();
    expect(
      builtTx!.inputs.some((i) => i.previousOutput.txHash === largeCell.outPoint.txHash),
    ).toBe(false);
    for (const s of smallCells) {
      expect(
        builtTx!.inputs.some((i) => i.previousOutput.txHash === s.outPoint.txHash),
      ).toBe(true);
    }
    const inputSum = await builtTx!.getInputsUdtBalance(
      client as unknown as ccc.Client,
      xUdtType,
    );
    expect(inputSum).toBe(XUDT_AMOUNT_MAX);
    expect(inputSum).toBeLessThanOrEqual(XUDT_AMOUNT_MAX);
    expect(estimate).toBe(capacity + (await builtTx!.getFee(client as unknown as ccc.Client)));
  });

  it("capacity upgrade accounts for the upgraded subset's xUDT change occupied", async () => {
    // Exact cell A cannot fund. C barely meets an underestimated no-change
    // minimum but needs a change output; D has enough for Intention + change.
    const lock = ccc.Script.from({
      codeHash: "0x" + "11".repeat(32),
      hashType: "type",
      args: "0xaabb",
    });
    const xUdtType = ccc.Script.from({
      codeHash: XUDT_CODE_HASH,
      hashType: "data1",
      args: "0x" + "77".repeat(32),
    });
    const cellA = ccc.Cell.from({
      outPoint: { txHash: "0x" + "a1".repeat(32), index: 0 },
      cellOutput: { capacity: 200_00000000n, lock, type: xUdtType },
      outputData: ccc.hexFrom(ccc.numLeToBytes(1n, 16)),
    });
    const cellC = ccc.Cell.from({
      outPoint: { txHash: "0x" + "c1".repeat(32), index: 0 },
      cellOutput: { capacity: 301_00000000n, lock, type: xUdtType },
      outputData: ccc.hexFrom(ccc.numLeToBytes(100n, 16)),
    });
    const cellD = ccc.Cell.from({
      outPoint: { txHash: "0x" + "d1".repeat(32), index: 0 },
      cellOutput: { capacity: 500_00000000n, lock, type: xUdtType },
      outputData: ccc.hexFrom(ccc.numLeToBytes(50n, 16)),
    });
    const intentionCapacity = 300_00000000n;

    const { signer, client } = createFundingSigner({
      cells: [cellA, cellC, cellD],
      findCellsYield: [cellA, cellC, cellD],
    });

    const xUdt = { typeScript: xUdtType, amount: 1n };
    let builtTx: ccc.Transaction | undefined;
    const sendSigner = {
      ...signer,
      client,
      async sendTransaction(txLike: ccc.TransactionLike) {
        builtTx = ccc.Transaction.from(txLike);
        return "0x" + "aa".repeat(32);
      },
    } as unknown as ccc.Signer;

    const estimate = await estimateIntentionCost(
      signer,
      mockConfig,
      processTypeHash,
      payload,
      intentionCapacity,
      xUdt,
      1000n,
    );
    await expect(
      sendIntention(
        sendSigner,
        mockConfig,
        processTypeHash,
        payload,
        intentionCapacity,
        xUdt,
        1000n,
      ),
    ).resolves.toBeDefined();

    expect(builtTx).toBeDefined();
    expect(
      builtTx!.inputs.some((i) => i.previousOutput.txHash === cellD.outPoint.txHash),
    ).toBe(true);
    expect(
      builtTx!.inputs.some((i) => i.previousOutput.txHash === cellC.outPoint.txHash),
    ).toBe(false);
    expect(
      builtTx!.inputs.some((i) => i.previousOutput.txHash === cellA.outPoint.txHash),
    ).toBe(false);
    const changeOut = builtTx!.outputs.find((o) => o.type?.eq(xUdtType) && o.lock.eq(lock));
    expect(changeOut).toBeDefined();
    expect(estimate).toBe(
      intentionCapacity + (await builtTx!.getFee(client as unknown as ccc.Client)),
    );
  });

  it("DFS capacity search extends past amount-only covers when n > 20", async () => {
    // Mixed-amount fundable triple {50,30,20} with high capacity. Eighteen
    // joinable amount-15 / low-cap distractors keep multiJoinable pool > 20 so
    // DFS runs (equal-amount groups alone cannot form this cover).
    const lock = ccc.Script.from({
      codeHash: "0x" + "11".repeat(32),
      hashType: "type",
      args: "0xaabb",
    });
    const xUdtType = ccc.Script.from({
      codeHash: XUDT_CODE_HASH,
      hashType: "data1",
      args: "0x" + "77".repeat(32),
    });
    const cell50 = ccc.Cell.from({
      outPoint: { txHash: "0x" + "01".repeat(32), index: 0 },
      cellOutput: { capacity: 4000_00000000n, lock, type: xUdtType },
      outputData: ccc.hexFrom(ccc.numLeToBytes(50n, 16)),
    });
    const cell30 = ccc.Cell.from({
      outPoint: { txHash: "0x" + "02".repeat(32), index: 0 },
      cellOutput: { capacity: 4000_00000000n, lock, type: xUdtType },
      outputData: ccc.hexFrom(ccc.numLeToBytes(30n, 16)),
    });
    const cell20 = ccc.Cell.from({
      outPoint: { txHash: "0x" + "03".repeat(32), index: 0 },
      cellOutput: { capacity: 4000_00000000n, lock, type: xUdtType },
      outputData: ccc.hexFrom(ccc.numLeToBytes(20n, 16)),
    });
    const distractors = Array.from({ length: 18 }, (_, i) =>
      ccc.Cell.from({
        outPoint: {
          txHash: "0x" + (i + 5).toString(16).padStart(2, "0").repeat(32),
          index: 0,
        },
        cellOutput: { capacity: 150_00000000n, lock, type: xUdtType },
        outputData: ccc.hexFrom(ccc.numLeToBytes(15n, 16)),
      }),
    );
    // High enough that distractors (18*150 CKB) cannot fund, but the triple can.
    const intentionCapacity = 10_000_00000000n;
    const allCells = [cell50, cell30, cell20, ...distractors];
    expect(allCells.length).toBe(21);

    const { signer, client } = createFundingSigner({
      cells: allCells,
      findCellsYield: allCells,
    });

    const xUdt = { typeScript: xUdtType, amount: 100n };
    let builtTx: ccc.Transaction | undefined;
    const sendSigner = {
      ...signer,
      client,
      async sendTransaction(txLike: ccc.TransactionLike) {
        builtTx = ccc.Transaction.from(txLike);
        return "0x" + "aa".repeat(32);
      },
    } as unknown as ccc.Signer;

    const estimate = await estimateIntentionCost(
      signer,
      mockConfig,
      processTypeHash,
      payload,
      intentionCapacity,
      xUdt,
      1000n,
    );
    await expect(
      sendIntention(
        sendSigner,
        mockConfig,
        processTypeHash,
        payload,
        intentionCapacity,
        xUdt,
        1000n,
      ),
    ).resolves.toBeDefined();

    expect(builtTx).toBeDefined();
    for (const u of [cell50, cell30, cell20]) {
      expect(
        builtTx!.inputs.some((i) => i.previousOutput.txHash === u.outPoint.txHash),
      ).toBe(true);
    }
    expect(
      builtTx!.inputs.some((i) =>
        distractors.some((d) => d.outPoint.txHash === i.previousOutput.txHash),
      ),
    ).toBe(false);
    const inputSum = await builtTx!.getInputsUdtBalance(
      client as unknown as ccc.Client,
      xUdtType,
    );
    expect(inputSum).toBeLessThanOrEqual(XUDT_AMOUNT_MAX);
    expect(estimate).toBe(
      intentionCapacity + (await builtTx!.getFee(client as unknown as ccc.Client)),
    );
  });

  it("selects a fundable equal-amount triple among hundreds of low-cap peers", async () => {
    // 320 low-cap + 3 high-cap cells of amount MAX/3; needed = MAX. Soft/hard
    // combinatorial DFS would truncate; equal-amount selection must pick the
    // high-cap triple (or fail closed — never return an overflowing input sum).
    const lock = ccc.Script.from({
      codeHash: "0x" + "11".repeat(32),
      hashType: "type",
      args: "0xaabb",
    });
    const xUdtType = ccc.Script.from({
      codeHash: XUDT_CODE_HASH,
      hashType: "data1",
      args: "0x" + "77".repeat(32),
    });
    const third = XUDT_AMOUNT_MAX / 3n;
    expect(third * 3n).toBe(XUDT_AMOUNT_MAX);
    const lowCells = Array.from({ length: 320 }, (_, i) => {
      const hex = (i + 1).toString(16).padStart(3, "0");
      return ccc.Cell.from({
        outPoint: {
          txHash: ("0x" + hex.repeat(22)).slice(0, 66) as `0x${string}`,
          index: 0,
        },
        cellOutput: { capacity: 200_00000000n, lock, type: xUdtType },
        outputData: ccc.hexFrom(ccc.numLeToBytes(third, 16)),
      });
    });
    const highCells = [0, 1, 2].map((i) =>
      ccc.Cell.from({
        outPoint: {
          txHash: ("0x" + "f" + i.toString(16) + "0".repeat(62)) as `0x${string}`,
          index: 0,
        },
        cellOutput: { capacity: 5_000_00000000n, lock, type: xUdtType },
        outputData: ccc.hexFrom(ccc.numLeToBytes(third, 16)),
      }),
    );
    const intentionCapacity = 10_000_00000000n;
    const allCells = [...lowCells, ...highCells];

    const { signer, client } = createFundingSigner({
      cells: allCells,
      findCellsYield: allCells,
    });

    const xUdt = { typeScript: xUdtType, amount: XUDT_AMOUNT_MAX };
    let builtTx: ccc.Transaction | undefined;
    const sendSigner = {
      ...signer,
      client,
      async sendTransaction(txLike: ccc.TransactionLike) {
        builtTx = ccc.Transaction.from(txLike);
        return "0x" + "aa".repeat(32);
      },
    } as unknown as ccc.Signer;

    const started = Date.now();
    const estimate = await estimateIntentionCost(
      signer,
      mockConfig,
      processTypeHash,
      payload,
      intentionCapacity,
      xUdt,
      1000n,
    );
    await expect(
      sendIntention(
        sendSigner,
        mockConfig,
        processTypeHash,
        payload,
        intentionCapacity,
        xUdt,
        1000n,
      ),
    ).resolves.toBeDefined();
    expect(Date.now() - started).toBeLessThan(2000);

    expect(builtTx).toBeDefined();
    const inputSum = await builtTx!.getInputsUdtBalance(
      client as unknown as ccc.Client,
      xUdtType,
    );
    expect(inputSum).toBe(XUDT_AMOUNT_MAX);
    expect(inputSum).toBeLessThanOrEqual(XUDT_AMOUNT_MAX);
    expect(builtTx!.inputs.length).toBe(3);
    for (const h of highCells) {
      expect(
        builtTx!.inputs.some((i) => i.previousOutput.txHash === h.outPoint.txHash),
      ).toBe(true);
    }
    expect(
      builtTx!.inputs.filter((i) =>
        lowCells.some((c) => c.outPoint.txHash === i.previousOutput.txHash),
      ).length,
    ).toBe(0);
    expect(estimate).toBe(
      intentionCapacity + (await builtTx!.getFee(client as unknown as ccc.Client)),
    );
  });

  it("finds a mixed fundable triple regardless of distractor order", async () => {
    // 200 low-cap MAX/5 cells + mixed MAX/2, MAX/3, remainder at high cap.
    // Distractors-first previously exhausted DFS and rejected a valid wallet.
    const lock = ccc.Script.from({
      codeHash: "0x" + "11".repeat(32),
      hashType: "type",
      args: "0xaabb",
    });
    const xUdtType = ccc.Script.from({
      codeHash: XUDT_CODE_HASH,
      hashType: "data1",
      args: "0x" + "77".repeat(32),
    });
    const fifth = XUDT_AMOUNT_MAX / 5n;
    const half = XUDT_AMOUNT_MAX / 2n;
    const third = XUDT_AMOUNT_MAX / 3n;
    const remainder = XUDT_AMOUNT_MAX - half - third;
    expect(fifth * 5n).toBeLessThanOrEqual(XUDT_AMOUNT_MAX);
    expect(half + third + remainder).toBe(XUDT_AMOUNT_MAX);

    const distractors = Array.from({ length: 200 }, (_, i) => {
      const hex = (i + 1).toString(16).padStart(3, "0");
      return ccc.Cell.from({
        outPoint: {
          txHash: ("0x" + hex.repeat(22)).slice(0, 66) as `0x${string}`,
          index: 0,
        },
        cellOutput: { capacity: 200_00000000n, lock, type: xUdtType },
        outputData: ccc.hexFrom(ccc.numLeToBytes(fifth, 16)),
      });
    });
    const mixed = [
      { amount: half, tag: "a" },
      { amount: third, tag: "b" },
      { amount: remainder, tag: "c" },
    ].map(({ amount, tag }) =>
      ccc.Cell.from({
        outPoint: {
          txHash: ("0x" + tag + "0".repeat(63)).slice(0, 66) as `0x${string}`,
          index: 0,
        },
        cellOutput: { capacity: 6000_00000000n, lock, type: xUdtType },
        outputData: ccc.hexFrom(ccc.numLeToBytes(amount, 16)),
      }),
    );
    const intentionCapacity = 14_000_00000000n;
    const orders = [
      [...mixed, ...distractors],
      [...distractors, ...mixed],
    ];

    for (const allCells of orders) {
      const { signer, client } = createFundingSigner({
        cells: allCells,
        findCellsYield: allCells,
      });
      const xUdt = { typeScript: xUdtType, amount: XUDT_AMOUNT_MAX };
      let builtTx: ccc.Transaction | undefined;
      const sendSigner = {
        ...signer,
        client,
        async sendTransaction(txLike: ccc.TransactionLike) {
          builtTx = ccc.Transaction.from(txLike);
          return "0x" + "aa".repeat(32);
        },
      } as unknown as ccc.Signer;

      const started = Date.now();
      const estimate = await estimateIntentionCost(
        signer,
        mockConfig,
        processTypeHash,
        payload,
        intentionCapacity,
        xUdt,
        1000n,
      );
      await expect(
        sendIntention(
          sendSigner,
          mockConfig,
          processTypeHash,
          payload,
          intentionCapacity,
          xUdt,
          1000n,
        ),
      ).resolves.toBeDefined();
      expect(Date.now() - started).toBeLessThan(5000);

      expect(builtTx).toBeDefined();
      expect(builtTx!.inputs.length).toBe(3);
      for (const m of mixed) {
        expect(
          builtTx!.inputs.some((i) => i.previousOutput.txHash === m.outPoint.txHash),
        ).toBe(true);
      }
      const inputSum = await builtTx!.getInputsUdtBalance(
        client as unknown as ccc.Client,
        xUdtType,
      );
      expect(inputSum).toBe(XUDT_AMOUNT_MAX);
      expect(estimate).toBe(
        intentionCapacity + (await builtTx!.getFee(client as unknown as ccc.Client)),
      );
    }
  });

  it("finds a mixed MAX triple when 128 larger distinct distractors fill the focus", async () => {
    // Distractors with distinct amounts in (MAX/2, MAX) outrank the mixed triple
    // in amount-first focus. Focus(64) and expand(128) both omit the triple when
    // there are ≥128 distractors — exact full-pool search must still find it.
    const lock = ccc.Script.from({
      codeHash: "0x" + "11".repeat(32),
      hashType: "type",
      args: "0xaabb",
    });
    const xUdtType = ccc.Script.from({
      codeHash: XUDT_CODE_HASH,
      hashType: "data1",
      args: "0x" + "77".repeat(32),
    });
    const half = XUDT_AMOUNT_MAX / 2n;
    const third = XUDT_AMOUNT_MAX / 3n;
    const remainder = XUDT_AMOUNT_MAX - half - third;
    expect(half + third + remainder).toBe(XUDT_AMOUNT_MAX);

    const mixed = [
      { amount: half, tag: "a" },
      { amount: third, tag: "b" },
      { amount: remainder, tag: "c" },
    ].map(({ amount, tag }) =>
      ccc.Cell.from({
        outPoint: {
          txHash: ("0x" + tag + "0".repeat(63)).slice(0, 66) as `0x${string}`,
          index: 0,
        },
        cellOutput: { capacity: 6000_00000000n, lock, type: xUdtType },
        outputData: ccc.hexFrom(ccc.numLeToBytes(amount, 16)),
      }),
    );

    // Mixed alone funds needed = MAX.
    {
      const { signer, client } = createFundingSigner({
        cells: mixed,
        findCellsYield: mixed,
      });
      const xUdt = { typeScript: xUdtType, amount: XUDT_AMOUNT_MAX };
      let builtTx: ccc.Transaction | undefined;
      const sendSigner = {
        ...signer,
        client,
        async sendTransaction(txLike: ccc.TransactionLike) {
          builtTx = ccc.Transaction.from(txLike);
          return "0x" + "aa".repeat(32);
        },
      } as unknown as ccc.Signer;
      const intentionCapacity = 14_000_00000000n;
      await expect(
        estimateIntentionCost(
          signer,
          mockConfig,
          processTypeHash,
          payload,
          intentionCapacity,
          xUdt,
          1000n,
        ),
      ).resolves.toBeTypeOf("bigint");
      await expect(
        sendIntention(
          sendSigner,
          mockConfig,
          processTypeHash,
          payload,
          intentionCapacity,
          xUdt,
          1000n,
        ),
      ).resolves.toBeDefined();
      expect(builtTx!.inputs).toHaveLength(3);
    }

    const distractors = Array.from({ length: 128 }, (_, i) => {
      const hex = (i + 1).toString(16).padStart(3, "0");
      return ccc.Cell.from({
        outPoint: {
          txHash: ("0x" + hex.repeat(22)).slice(0, 66) as `0x${string}`,
          index: 0,
        },
        cellOutput: { capacity: 200_00000000n, lock, type: xUdtType },
        // Distinct amounts just above MAX/2 so they outrank mixed in focus order
        // but any two exceed u128 when summed.
        outputData: ccc.hexFrom(ccc.numLeToBytes(half + BigInt(i + 1), 16)),
      });
    });
    const intentionCapacity = 14_000_00000000n;

    for (const allCells of [
      [...mixed, ...distractors],
      [...distractors, ...mixed],
    ]) {
      const { signer, client } = createFundingSigner({
        cells: allCells,
        findCellsYield: allCells,
      });
      const xUdt = { typeScript: xUdtType, amount: XUDT_AMOUNT_MAX };
      let builtTx: ccc.Transaction | undefined;
      const sendSigner = {
        ...signer,
        client,
        async sendTransaction(txLike: ccc.TransactionLike) {
          builtTx = ccc.Transaction.from(txLike);
          return "0x" + "aa".repeat(32);
        },
      } as unknown as ccc.Signer;

      const started = Date.now();
      const estimate = await estimateIntentionCost(
        signer,
        mockConfig,
        processTypeHash,
        payload,
        intentionCapacity,
        xUdt,
        1000n,
      );
      await expect(
        sendIntention(
          sendSigner,
          mockConfig,
          processTypeHash,
          payload,
          intentionCapacity,
          xUdt,
          1000n,
        ),
      ).resolves.toBeDefined();
      expect(Date.now() - started).toBeLessThan(5000);

      expect(builtTx).toBeDefined();
      const udtInputs = builtTx!.inputs.filter((i) =>
        allCells.some((c) => c.outPoint.txHash === i.previousOutput.txHash),
      );
      expect(udtInputs.length).toBe(3);
      for (const m of mixed) {
        expect(
          udtInputs.some((i) => i.previousOutput.txHash === m.outPoint.txHash),
        ).toBe(true);
      }
      const inputSum = await builtTx!.getInputsUdtBalance(
        client as unknown as ccc.Client,
        xUdtType,
      );
      expect(inputSum).toBe(XUDT_AMOUNT_MAX);
      expect(estimate).toBe(
        intentionCapacity +
          (await builtTx!.getFee(client as unknown as ccc.Client)),
      );
    }
  });

  it("prefers a mixed triple outside the focus over a larger equal-amount cover", async () => {
    // Equal MAX/17 × 20 is fundable inside the focus; the mixed triple is among
    // 128 larger distractors and must still win via exact full-pool search.
    const lock = ccc.Script.from({
      codeHash: "0x" + "11".repeat(32),
      hashType: "type",
      args: "0xaabb",
    });
    const xUdtType = ccc.Script.from({
      codeHash: XUDT_CODE_HASH,
      hashType: "data1",
      args: "0x" + "77".repeat(32),
    });
    const chunk = XUDT_AMOUNT_MAX / 17n;
    const half = XUDT_AMOUNT_MAX / 2n;
    const third = XUDT_AMOUNT_MAX / 3n;
    const remainder = XUDT_AMOUNT_MAX - half - third;
    expect(chunk * 17n).toBeLessThanOrEqual(XUDT_AMOUNT_MAX);
    expect(half + third + remainder).toBe(XUDT_AMOUNT_MAX);

    const equalCells = Array.from({ length: 20 }, (_, i) =>
      ccc.Cell.from({
        outPoint: {
          txHash: "0x" + (i + 1).toString(16).padStart(2, "0").repeat(32),
          index: 0,
        },
        cellOutput: { capacity: 6000_00000000n, lock, type: xUdtType },
        outputData: ccc.hexFrom(ccc.numLeToBytes(chunk, 16)),
      }),
    );
    const mixed = [
      { amount: half, tag: "a" },
      { amount: third, tag: "b" },
      { amount: remainder, tag: "c" },
    ].map(({ amount, tag }) =>
      ccc.Cell.from({
        outPoint: {
          txHash: ("0x" + tag + "0".repeat(63)).slice(0, 66) as `0x${string}`,
          index: 0,
        },
        cellOutput: { capacity: 6000_00000000n, lock, type: xUdtType },
        outputData: ccc.hexFrom(ccc.numLeToBytes(amount, 16)),
      }),
    );
    const distractors = Array.from({ length: 128 }, (_, i) => {
      const hex = (i + 1).toString(16).padStart(3, "0");
      return ccc.Cell.from({
        outPoint: {
          txHash: ("0x" + hex.repeat(22)).slice(0, 66) as `0x${string}`,
          index: 0,
        },
        cellOutput: { capacity: 200_00000000n, lock, type: xUdtType },
        outputData: ccc.hexFrom(ccc.numLeToBytes(half + BigInt(i + 1), 16)),
      });
    });
    const intentionCapacity = 14_000_00000000n;
    const allCells = [...equalCells, ...mixed, ...distractors];
    const { signer, client } = createFundingSigner({
      cells: allCells,
      findCellsYield: allCells,
    });
    const xUdt = { typeScript: xUdtType, amount: XUDT_AMOUNT_MAX };
    let builtTx: ccc.Transaction | undefined;
    const sendSigner = {
      ...signer,
      client,
      async sendTransaction(txLike: ccc.TransactionLike) {
        builtTx = ccc.Transaction.from(txLike);
        return "0x" + "aa".repeat(32);
      },
    } as unknown as ccc.Signer;

    const estimate = await estimateIntentionCost(
      signer,
      mockConfig,
      processTypeHash,
      payload,
      intentionCapacity,
      xUdt,
      1000n,
    );
    await expect(
      sendIntention(
        sendSigner,
        mockConfig,
        processTypeHash,
        payload,
        intentionCapacity,
        xUdt,
        1000n,
      ),
    ).resolves.toBeDefined();

    expect(builtTx).toBeDefined();
    const udtInputs = builtTx!.inputs.filter((i) =>
      allCells.some((c) => c.outPoint.txHash === i.previousOutput.txHash),
    );
    expect(udtInputs.length).toBe(3);
    for (const m of mixed) {
      expect(
        udtInputs.some((i) => i.previousOutput.txHash === m.outPoint.txHash),
      ).toBe(true);
    }
    expect(estimate).toBe(
      intentionCapacity +
        (await builtTx!.getFee(client as unknown as ccc.Client)),
    );
  });

  it("prefers a 6-cell mixed cover over a large equal-amount pad set", async () => {
    // Focused k=3..5 cannot represent size 6; DFS must still beat 120× amount-1.
    const lock = ccc.Script.from({
      codeHash: "0x" + "11".repeat(32),
      hashType: "type",
      args: "0xaabb",
    });
    const xUdtType = ccc.Script.from({
      codeHash: XUDT_CODE_HASH,
      hashType: "data1",
      args: "0x" + "77".repeat(32),
    });
    const mixedAmounts = [21n, 22n, 23n, 24n, 25n, 5n];
    expect(mixedAmounts.reduce((a, b) => a + b, 0n)).toBe(120n);
    const mixed = mixedAmounts.map((amount, i) =>
      ccc.Cell.from({
        outPoint: {
          txHash: ("0x" + (10 + i).toString(16).padStart(2, "0") + "f".repeat(62)).slice(
            0,
            66,
          ) as `0x${string}`,
          index: 0,
        },
        cellOutput: { capacity: 5000_00000000n, lock, type: xUdtType },
        outputData: ccc.hexFrom(ccc.numLeToBytes(amount, 16)),
      }),
    );
    const pads = Array.from({ length: 250 }, (_, i) => {
      const hex = (i + 1).toString(16).padStart(3, "0");
      return ccc.Cell.from({
        outPoint: {
          txHash: ("0x" + hex.repeat(22)).slice(0, 66) as `0x${string}`,
          index: 0,
        },
        cellOutput: { capacity: 144_00000000n, lock, type: xUdtType },
        outputData: ccc.hexFrom(ccc.numLeToBytes(1n, 16)),
      });
    });
    const plainCkb = ccc.Cell.from({
      outPoint: {
        txHash: ("0x" + "ee" + "0".repeat(62)).slice(0, 66) as `0x${string}`,
        index: 0,
      },
      cellOutput: { capacity: 30_000_00000000n, lock },
      outputData: "0x",
    });
    const intentionCapacity = 20_000_00000000n;

    // Mixed alone succeeds with 6 inputs.
    {
      const { signer, client } = createFundingSigner({
        cells: mixed,
        findCellsYield: mixed,
      });
      const xUdt = { typeScript: xUdtType, amount: 120n };
      let builtTx: ccc.Transaction | undefined;
      const sendSigner = {
        ...signer,
        client,
        async sendTransaction(txLike: ccc.TransactionLike) {
          builtTx = ccc.Transaction.from(txLike);
          return "0x" + "aa".repeat(32);
        },
      } as unknown as ccc.Signer;
      await expect(
        estimateIntentionCost(
          signer,
          mockConfig,
          processTypeHash,
          payload,
          intentionCapacity,
          xUdt,
          1000n,
        ),
      ).resolves.toBeTypeOf("bigint");
      await expect(
        sendIntention(
          sendSigner,
          mockConfig,
          processTypeHash,
          payload,
          intentionCapacity,
          xUdt,
          1000n,
        ),
      ).resolves.toBeDefined();
      expect(builtTx!.inputs).toHaveLength(6);
    }

    const allCells = [...mixed, ...pads, plainCkb];
    const { signer, client } = createFundingSigner({
      cells: allCells,
      findCellsYield: allCells,
    });
    const xUdt = { typeScript: xUdtType, amount: 120n };
    let builtTx: ccc.Transaction | undefined;
    const sendSigner = {
      ...signer,
      client,
      async sendTransaction(txLike: ccc.TransactionLike) {
        builtTx = ccc.Transaction.from(txLike);
        return "0x" + "aa".repeat(32);
      },
    } as unknown as ccc.Signer;

    const estimate = await estimateIntentionCost(
      signer,
      mockConfig,
      processTypeHash,
      payload,
      intentionCapacity,
      xUdt,
      1000n,
    );
    await expect(
      sendIntention(
        sendSigner,
        mockConfig,
        processTypeHash,
        payload,
        intentionCapacity,
        xUdt,
        1000n,
      ),
    ).resolves.toBeDefined();

    expect(builtTx).toBeDefined();
    const udtInputs = builtTx!.inputs.filter((i) =>
      [...mixed, ...pads].some(
        (c) => c.outPoint.txHash === i.previousOutput.txHash,
      ),
    );
    expect(udtInputs.length).toBe(6);
    for (const m of mixed) {
      expect(
        udtInputs.some((i) => i.previousOutput.txHash === m.outPoint.txHash),
      ).toBe(true);
    }
    expect(estimate).toBe(
      intentionCapacity +
        (await builtTx!.getFee(client as unknown as ccc.Client)),
    );
  });

  it("finds a 6-cell MAX cover when high-cap distractors dominate either order", async () => {
    // Exact k=3..5 cannot represent size 6. Near-MAX/2 high-cap distractors
    // filled the focus pool and starved full-pool DFS; distractor-first then
    // rejected a fundable wallet as a false u128 impossibility.
    const lock = ccc.Script.from({
      codeHash: "0x" + "11".repeat(32),
      hashType: "type",
      args: "0xaabb",
    });
    const xUdtType = ccc.Script.from({
      codeHash: XUDT_CODE_HASH,
      hashType: "data1",
      args: "0x" + "77".repeat(32),
    });
    const a = XUDT_AMOUNT_MAX / 7n;
    const mixedAmounts = [a, a + 1n, a + 2n, a + 3n, a + 4n, XUDT_AMOUNT_MAX - (5n * a + 10n)];
    expect(mixedAmounts.reduce((s, x) => s + x, 0n)).toBe(XUDT_AMOUNT_MAX);
    for (const amount of mixedAmounts) {
      expect(amount <= XUDT_AMOUNT_MAX / 2n).toBe(true);
    }

    const mixed = mixedAmounts.map((amount, i) =>
      ccc.Cell.from({
        outPoint: {
          txHash: ("0x" +
            "c" +
            i.toString(16) +
            "0".repeat(62)).slice(0, 66) as `0x${string}`,
          index: 0,
        },
        cellOutput: { capacity: 2000_00000000n, lock, type: xUdtType },
        outputData: ccc.hexFrom(ccc.numLeToBytes(amount, 16)),
      }),
    );
    const half = XUDT_AMOUNT_MAX / 2n;
    const distractors = Array.from({ length: 300 }, (_, i) => {
      const hex = (i + 1).toString(16).padStart(3, "0");
      return ccc.Cell.from({
        outPoint: {
          txHash: ("0x" + hex.repeat(22)).slice(0, 66) as `0x${string}`,
          index: 0,
        },
        cellOutput: { capacity: 20_000_00000000n, lock, type: xUdtType },
        outputData: ccc.hexFrom(
          ccc.numLeToBytes(half - 10n - BigInt(i), 16),
        ),
      });
    });
    const ones = Array.from({ length: 400 }, (_, i) => {
      const hex = (i + 400).toString(16).padStart(3, "0");
      return ccc.Cell.from({
        outPoint: {
          txHash: ("0x" + hex.repeat(22)).slice(0, 66) as `0x${string}`,
          index: 0,
        },
        cellOutput: { capacity: 15_000_00000000n, lock, type: xUdtType },
        outputData: ccc.hexFrom(ccc.numLeToBytes(1n, 16)),
      });
    });
    const plainCkb = ccc.Cell.from({
      outPoint: {
        txHash: ("0x" + "ee" + "0".repeat(62)).slice(0, 66) as `0x${string}`,
        index: 0,
      },
      cellOutput: { capacity: 30_000_00000000n, lock },
      outputData: "0x",
    });
    const intentionCapacity = 14_000_00000000n;

    // Mixed alone (+ plain CKB) succeeds with 6 inputs.
    {
      const cells = [...mixed, plainCkb];
      const { signer, client } = createFundingSigner({
        cells,
        findCellsYield: cells,
      });
      const xUdt = { typeScript: xUdtType, amount: XUDT_AMOUNT_MAX };
      let builtTx: ccc.Transaction | undefined;
      const sendSigner = {
        ...signer,
        client,
        async sendTransaction(txLike: ccc.TransactionLike) {
          builtTx = ccc.Transaction.from(txLike);
          return "0x" + "aa".repeat(32);
        },
      } as unknown as ccc.Signer;
      await expect(
        sendIntention(
          sendSigner,
          mockConfig,
          processTypeHash,
          payload,
          intentionCapacity,
          xUdt,
          1000n,
        ),
      ).resolves.toBeDefined();
      expect(
        builtTx!.inputs.filter((i) =>
          mixed.some((m) => m.outPoint.txHash === i.previousOutput.txHash),
        ),
      ).toHaveLength(6);
    }

    for (const allCells of [
      [...mixed, ...distractors, ...ones, plainCkb],
      [...distractors, ...ones, ...mixed, plainCkb],
      [...ones, ...distractors, ...mixed, plainCkb],
    ]) {
      const { signer, client } = createFundingSigner({
        cells: allCells,
        findCellsYield: allCells,
      });
      const xUdt = { typeScript: xUdtType, amount: XUDT_AMOUNT_MAX };
      let builtTx: ccc.Transaction | undefined;
      const sendSigner = {
        ...signer,
        client,
        async sendTransaction(txLike: ccc.TransactionLike) {
          builtTx = ccc.Transaction.from(txLike);
          return "0x" + "aa".repeat(32);
        },
      } as unknown as ccc.Signer;

      const started = Date.now();
      const estimate = await estimateIntentionCost(
        signer,
        mockConfig,
        processTypeHash,
        payload,
        intentionCapacity,
        xUdt,
        1000n,
      );
      await expect(
        sendIntention(
          sendSigner,
          mockConfig,
          processTypeHash,
          payload,
          intentionCapacity,
          xUdt,
          1000n,
        ),
      ).resolves.toBeDefined();
      expect(Date.now() - started).toBeLessThan(5000);

      const udtInputs = builtTx!.inputs.filter((i) =>
        [...mixed, ...distractors, ...ones].some(
          (c) => c.outPoint.txHash === i.previousOutput.txHash,
        ),
      );
      expect(udtInputs.length).toBe(6);
      for (const m of mixed) {
        expect(
          udtInputs.some((i) => i.previousOutput.txHash === m.outPoint.txHash),
        ).toBe(true);
      }
      const inputSum = await builtTx!.getInputsUdtBalance(
        client as unknown as ccc.Client,
        xUdtType,
      );
      expect(inputSum).toBe(XUDT_AMOUNT_MAX);
      expect(estimate).toBe(
        intentionCapacity +
          (await builtTx!.getFee(client as unknown as ccc.Client)),
      );
    }
  });

  it("prefers a 4-cell quad over a 6-cell mid-amount cover in either order", async () => {
    // Mid-amount DFS can find the size-6 mix first; that must not skip full-pool
    // exact k=4 that selects the strictly smaller fundable quad. Distractor-first
    // previously returned 5 of the six + 1 quad cell.
    const lock = ccc.Script.from({
      codeHash: "0x" + "11".repeat(32),
      hashType: "type",
      args: "0xaabb",
    });
    const xUdtType = ccc.Script.from({
      codeHash: XUDT_CODE_HASH,
      hashType: "data1",
      args: "0x" + "77".repeat(32),
    });
    const half = XUDT_AMOUNT_MAX / 2n;
    const third = XUDT_AMOUNT_MAX / 3n;
    const seventh = XUDT_AMOUNT_MAX / 7n;
    const remQuad = XUDT_AMOUNT_MAX - half - third - seventh;
    expect(half + third + seventh + remQuad).toBe(XUDT_AMOUNT_MAX);

    const quad = [half, third, seventh, remQuad].map((amount, i) =>
      ccc.Cell.from({
        outPoint: {
          txHash: ("0x" +
            "a" +
            i.toString(16) +
            "0".repeat(62)).slice(0, 66) as `0x${string}`,
          index: 0,
        },
        cellOutput: { capacity: 6000_00000000n, lock, type: xUdtType },
        outputData: ccc.hexFrom(ccc.numLeToBytes(amount, 16)),
      }),
    );

    const a = XUDT_AMOUNT_MAX / 7n;
    const sixAmounts = [
      a,
      a + 1n,
      a + 2n,
      a + 3n,
      a + 4n,
      XUDT_AMOUNT_MAX - (5n * a + 10n),
    ];
    expect(sixAmounts.reduce((s, x) => s + x, 0n)).toBe(XUDT_AMOUNT_MAX);
    const six = sixAmounts.map((amount, i) =>
      ccc.Cell.from({
        outPoint: {
          txHash: ("0x" +
            "b" +
            i.toString(16) +
            "0".repeat(62)).slice(0, 66) as `0x${string}`,
          index: 0,
        },
        cellOutput: { capacity: 2000_00000000n, lock, type: xUdtType },
        outputData: ccc.hexFrom(ccc.numLeToBytes(amount, 16)),
      }),
    );

    const distractors = Array.from({ length: 48 }, (_, i) => {
      const hex = (i + 1).toString(16).padStart(3, "0");
      return ccc.Cell.from({
        outPoint: {
          txHash: ("0x" + hex.repeat(22)).slice(0, 66) as `0x${string}`,
          index: 0,
        },
        cellOutput: { capacity: 20_000_00000000n, lock, type: xUdtType },
        outputData: ccc.hexFrom(
          ccc.numLeToBytes(half - 10n - BigInt(i), 16),
        ),
      });
    });
    const plainCkb = ccc.Cell.from({
      outPoint: {
        txHash: ("0x" + "ee" + "0".repeat(62)).slice(0, 66) as `0x${string}`,
        index: 0,
      },
      cellOutput: { capacity: 30_000_00000000n, lock },
      outputData: "0x",
    });
    const intentionCapacity = 14_000_00000000n;

    for (const allCells of [
      [...distractors, ...six, ...quad, plainCkb],
      [...distractors, ...quad, ...six, plainCkb],
      [...quad, ...six, ...distractors, plainCkb],
      [...six, ...quad, plainCkb],
    ]) {
      const { signer, client } = createFundingSigner({
        cells: allCells,
        findCellsYield: allCells,
      });
      const xUdt = { typeScript: xUdtType, amount: XUDT_AMOUNT_MAX };
      let builtTx: ccc.Transaction | undefined;
      const sendSigner = {
        ...signer,
        client,
        async sendTransaction(txLike: ccc.TransactionLike) {
          builtTx = ccc.Transaction.from(txLike);
          return "0x" + "aa".repeat(32);
        },
      } as unknown as ccc.Signer;

      const started = Date.now();
      const estimate = await estimateIntentionCost(
        signer,
        mockConfig,
        processTypeHash,
        payload,
        intentionCapacity,
        xUdt,
        1000n,
      );
      await expect(
        sendIntention(
          sendSigner,
          mockConfig,
          processTypeHash,
          payload,
          intentionCapacity,
          xUdt,
          1000n,
        ),
      ).resolves.toBeDefined();
      expect(Date.now() - started).toBeLessThan(5000);

      const udtInputs = builtTx!.inputs.filter((i) =>
        [...quad, ...six, ...distractors].some(
          (c) => c.outPoint.txHash === i.previousOutput.txHash,
        ),
      );
      expect(udtInputs.length).toBe(4);
      for (const q of quad) {
        expect(
          udtInputs.some((i) => i.previousOutput.txHash === q.outPoint.txHash),
        ).toBe(true);
      }
      for (const s of six) {
        expect(
          udtInputs.some((i) => i.previousOutput.txHash === s.outPoint.txHash),
        ).toBe(false);
      }
      const inputSum = await builtTx!.getInputsUdtBalance(
        client as unknown as ccc.Client,
        xUdtType,
      );
      expect(inputSum).toBe(XUDT_AMOUNT_MAX);
      expect(estimate).toBe(
        intentionCapacity +
          (await builtTx!.getFee(client as unknown as ccc.Client)),
      );
    }
  });

  it("prefers a low-amount 4-cell quad over a 6-cell mid cover in either order", async () => {
    // All quad cells are below MAX/2, so descending exact k=4 previously burned
    // its improvement-pass budget on near-half distractor roots and early-exited
    // without finding the quad — leaving the mid-amount size-6 cover.
    const lock = ccc.Script.from({
      codeHash: "0x" + "11".repeat(32),
      hashType: "type",
      args: "0xaabb",
    });
    const xUdtType = ccc.Script.from({
      codeHash: XUDT_CODE_HASH,
      hashType: "data1",
      args: "0x" + "77".repeat(32),
    });
    const thirdPlus = XUDT_AMOUNT_MAX / 3n + 100n;
    const fifth = XUDT_AMOUNT_MAX / 5n;
    const remQuad = XUDT_AMOUNT_MAX - thirdPlus - fifth - fifth;
    expect(thirdPlus + fifth + fifth + remQuad).toBe(XUDT_AMOUNT_MAX);
    for (const amount of [thirdPlus, fifth, fifth, remQuad]) {
      expect(amount < XUDT_AMOUNT_MAX / 2n).toBe(true);
    }

    const quad = [thirdPlus, fifth, fifth, remQuad].map((amount, i) =>
      ccc.Cell.from({
        outPoint: {
          txHash: ("0x" +
            "c" +
            i.toString(16) +
            "0".repeat(62)).slice(0, 66) as `0x${string}`,
          index: 0,
        },
        cellOutput: { capacity: 6000_00000000n, lock, type: xUdtType },
        outputData: ccc.hexFrom(ccc.numLeToBytes(amount, 16)),
      }),
    );

    const a = XUDT_AMOUNT_MAX / 7n;
    const sixAmounts = [
      a,
      a + 1n,
      a + 2n,
      a + 3n,
      a + 4n,
      XUDT_AMOUNT_MAX - (5n * a + 10n),
    ];
    expect(sixAmounts.reduce((s, x) => s + x, 0n)).toBe(XUDT_AMOUNT_MAX);
    const six = sixAmounts.map((amount, i) =>
      ccc.Cell.from({
        outPoint: {
          txHash: ("0x" +
            "d" +
            i.toString(16) +
            "0".repeat(62)).slice(0, 66) as `0x${string}`,
          index: 0,
        },
        cellOutput: { capacity: 2000_00000000n, lock, type: xUdtType },
        outputData: ccc.hexFrom(ccc.numLeToBytes(amount, 16)),
      }),
    );

    const half = XUDT_AMOUNT_MAX / 2n;
    const distractors = Array.from({ length: 80 }, (_, i) => {
      const hex = (i + 1).toString(16).padStart(3, "0");
      return ccc.Cell.from({
        outPoint: {
          txHash: ("0x" + hex.repeat(22)).slice(0, 66) as `0x${string}`,
          index: 0,
        },
        cellOutput: { capacity: 20_000_00000000n, lock, type: xUdtType },
        outputData: ccc.hexFrom(
          ccc.numLeToBytes(half - 10n - BigInt(i), 16),
        ),
      });
    });
    const plainCkb = ccc.Cell.from({
      outPoint: {
        txHash: ("0x" + "ee" + "0".repeat(62)).slice(0, 66) as `0x${string}`,
        index: 0,
      },
      cellOutput: { capacity: 30_000_00000000n, lock },
      outputData: "0x",
    });
    const intentionCapacity = 14_000_00000000n;

    // Quad alone (+ plain CKB) succeeds with 4 inputs.
    {
      const cells = [...quad, plainCkb];
      const { signer, client } = createFundingSigner({
        cells,
        findCellsYield: cells,
      });
      const xUdt = { typeScript: xUdtType, amount: XUDT_AMOUNT_MAX };
      let builtTx: ccc.Transaction | undefined;
      const sendSigner = {
        ...signer,
        client,
        async sendTransaction(txLike: ccc.TransactionLike) {
          builtTx = ccc.Transaction.from(txLike);
          return "0x" + "aa".repeat(32);
        },
      } as unknown as ccc.Signer;
      await expect(
        sendIntention(
          sendSigner,
          mockConfig,
          processTypeHash,
          payload,
          intentionCapacity,
          xUdt,
          1000n,
        ),
      ).resolves.toBeDefined();
      expect(
        builtTx!.inputs.filter((i) =>
          quad.some((q) => q.outPoint.txHash === i.previousOutput.txHash),
        ),
      ).toHaveLength(4);
    }

    for (const allCells of [
      [...quad, ...six, ...distractors, plainCkb],
      [...distractors, ...six, ...quad, plainCkb],
      [...distractors, ...quad, ...six, plainCkb],
      [...six, ...quad, ...distractors, plainCkb],
    ]) {
      const { signer, client } = createFundingSigner({
        cells: allCells,
        findCellsYield: allCells,
      });
      const xUdt = { typeScript: xUdtType, amount: XUDT_AMOUNT_MAX };
      let builtTx: ccc.Transaction | undefined;
      const sendSigner = {
        ...signer,
        client,
        async sendTransaction(txLike: ccc.TransactionLike) {
          builtTx = ccc.Transaction.from(txLike);
          return "0x" + "aa".repeat(32);
        },
      } as unknown as ccc.Signer;

      const started = Date.now();
      const estimate = await estimateIntentionCost(
        signer,
        mockConfig,
        processTypeHash,
        payload,
        intentionCapacity,
        xUdt,
        1000n,
      );
      await expect(
        sendIntention(
          sendSigner,
          mockConfig,
          processTypeHash,
          payload,
          intentionCapacity,
          xUdt,
          1000n,
        ),
      ).resolves.toBeDefined();
      expect(Date.now() - started).toBeLessThan(5000);

      const udtInputs = builtTx!.inputs.filter((i) =>
        [...quad, ...six, ...distractors].some(
          (c) => c.outPoint.txHash === i.previousOutput.txHash,
        ),
      );
      expect(udtInputs.length).toBe(4);
      for (const q of quad) {
        expect(
          udtInputs.some((i) => i.previousOutput.txHash === q.outPoint.txHash),
        ).toBe(true);
      }
      for (const s of six) {
        expect(
          udtInputs.some((i) => i.previousOutput.txHash === s.outPoint.txHash),
        ).toBe(false);
      }
      const inputSum = await builtTx!.getInputsUdtBalance(
        client as unknown as ccc.Client,
        xUdtType,
      );
      expect(inputSum).toBe(XUDT_AMOUNT_MAX);
      expect(estimate).toBe(
        intentionCapacity +
          (await builtTx!.getFee(client as unknown as ccc.Client)),
      );
    }
  });

  it("finds a 4-cell cover with three cells above needed/3 for ordinary amounts", async () => {
    // needed/3 high/low split must allow 3+ highs when needed ≪ MAX. Three
    // 33334 cells are each > 100000/3; with an amount-1 pad they form the only
    // size-4 cover. A hard 2-high cap previously fell through to 22 inputs.
    const lock = ccc.Script.from({
      codeHash: "0x" + "11".repeat(32),
      hashType: "type",
      args: "0xaabb",
    });
    const xUdtType = ccc.Script.from({
      codeHash: XUDT_CODE_HASH,
      hashType: "data1",
      args: "0x" + "77".repeat(32),
    });
    const needed = 100000n;
    const highAmount = 33334n;
    expect(highAmount > needed / 3n).toBe(true);
    expect(3n * highAmount + 1n).toBeGreaterThanOrEqual(needed);

    const highs = [0, 1, 2].map((i) =>
      ccc.Cell.from({
        outPoint: {
          txHash: ("0x" +
            "e" +
            i.toString(16) +
            "0".repeat(62)).slice(0, 66) as `0x${string}`,
          index: 0,
        },
        cellOutput: { capacity: 500_00000000n, lock, type: xUdtType },
        outputData: ccc.hexFrom(ccc.numLeToBytes(highAmount, 16)),
      }),
    );
    const pad = ccc.Cell.from({
      outPoint: {
        txHash: ("0x" + "f0" + "0".repeat(62)).slice(0, 66) as `0x${string}`,
        index: 0,
      },
      cellOutput: { capacity: 20_000_00000000n, lock, type: xUdtType },
      outputData: ccc.hexFrom(ccc.numLeToBytes(1n, 16)),
    });
    const equals = Array.from({ length: 40 }, (_, i) => {
      const hex = (i + 1).toString(16).padStart(3, "0");
      return ccc.Cell.from({
        outPoint: {
          txHash: ("0x" + hex.repeat(22)).slice(0, 66) as `0x${string}`,
          index: 0,
        },
        cellOutput: { capacity: 400_00000000n, lock, type: xUdtType },
        outputData: ccc.hexFrom(ccc.numLeToBytes(10000n, 16)),
      });
    });
    const plainCkb = ccc.Cell.from({
      outPoint: {
        txHash: ("0x" + "ee" + "0".repeat(62)).slice(0, 66) as `0x${string}`,
        index: 0,
      },
      cellOutput: { capacity: 3000_00000000n, lock },
      outputData: "0x",
    });
    const intentionCapacity = 14_000_00000000n;
    const smallCover = [...highs, pad];

    // Highs + pad alone still uses 4 inputs.
    {
      const cells = [...smallCover, plainCkb];
      const { signer, client } = createFundingSigner({
        cells,
        findCellsYield: cells,
      });
      const xUdt = { typeScript: xUdtType, amount: needed };
      let builtTx: ccc.Transaction | undefined;
      const sendSigner = {
        ...signer,
        client,
        async sendTransaction(txLike: ccc.TransactionLike) {
          builtTx = ccc.Transaction.from(txLike);
          return "0x" + "aa".repeat(32);
        },
      } as unknown as ccc.Signer;
      await expect(
        sendIntention(
          sendSigner,
          mockConfig,
          processTypeHash,
          payload,
          intentionCapacity,
          xUdt,
          1000n,
        ),
      ).resolves.toBeDefined();
      expect(
        builtTx!.inputs.filter((i) =>
          smallCover.some((c) => c.outPoint.txHash === i.previousOutput.txHash),
        ),
      ).toHaveLength(4);
    }

    for (const allCells of [
      [...highs, pad, ...equals, plainCkb],
      [...equals, ...highs, pad, plainCkb],
      [...equals, pad, ...highs, plainCkb],
    ]) {
      const { signer, client } = createFundingSigner({
        cells: allCells,
        findCellsYield: allCells,
      });
      const xUdt = { typeScript: xUdtType, amount: needed };
      let builtTx: ccc.Transaction | undefined;
      const sendSigner = {
        ...signer,
        client,
        async sendTransaction(txLike: ccc.TransactionLike) {
          builtTx = ccc.Transaction.from(txLike);
          return "0x" + "aa".repeat(32);
        },
      } as unknown as ccc.Signer;

      const started = Date.now();
      const estimate = await estimateIntentionCost(
        signer,
        mockConfig,
        processTypeHash,
        payload,
        intentionCapacity,
        xUdt,
        1000n,
      );
      await expect(
        sendIntention(
          sendSigner,
          mockConfig,
          processTypeHash,
          payload,
          intentionCapacity,
          xUdt,
          1000n,
        ),
      ).resolves.toBeDefined();
      expect(Date.now() - started).toBeLessThan(5000);

      const udtInputs = builtTx!.inputs.filter((i) =>
        [...highs, pad, ...equals].some(
          (c) => c.outPoint.txHash === i.previousOutput.txHash,
        ),
      );
      expect(udtInputs.length).toBe(4);
      for (const h of highs) {
        expect(
          udtInputs.some((i) => i.previousOutput.txHash === h.outPoint.txHash),
        ).toBe(true);
      }
      expect(
        udtInputs.some((i) => i.previousOutput.txHash === pad.outPoint.txHash),
      ).toBe(true);
      const inputSum = await builtTx!.getInputsUdtBalance(
        client as unknown as ccc.Client,
        xUdtType,
      );
      expect(inputSum).toBeGreaterThanOrEqual(needed);
      expect(inputSum).toBeLessThanOrEqual(XUDT_AMOUNT_MAX);
      expect(estimate).toBe(
        intentionCapacity +
          (await builtTx!.getFee(client as unknown as ccc.Client)),
      );
    }
  });

  it("finds 3-high+pad cover when many amount-valid lows would burn the budget", async () => {
    // 100 lows of 30000 are each ≤ needed/3 and form amount-valid size-4
    // covers that fail the funding predicate. highCount=0 first previously
    // exhausted the visit budget so highCount=3 never ran, leaving a size-5
    // pad+lows cover. 80 lows still passed; 100 must also select highs+pad.
    const lock = ccc.Script.from({
      codeHash: "0x" + "11".repeat(32),
      hashType: "type",
      args: "0xaabb",
    });
    const xUdtType = ccc.Script.from({
      codeHash: XUDT_CODE_HASH,
      hashType: "data1",
      args: "0x" + "77".repeat(32),
    });
    const needed = 100000n;
    const highAmount = 33334n;
    expect(highAmount > needed / 3n).toBe(true);
    expect(30000n <= needed / 3n).toBe(true);

    const highs = [0, 1, 2].map((i) =>
      ccc.Cell.from({
        outPoint: {
          txHash: ("0x" +
            "a" +
            i.toString(16) +
            "0".repeat(62)).slice(0, 66) as `0x${string}`,
          index: 0,
        },
        cellOutput: { capacity: 500_00000000n, lock, type: xUdtType },
        outputData: ccc.hexFrom(ccc.numLeToBytes(highAmount, 16)),
      }),
    );
    const pad = ccc.Cell.from({
      outPoint: {
        txHash: ("0x" + "b0" + "0".repeat(62)).slice(0, 66) as `0x${string}`,
        index: 0,
      },
      cellOutput: { capacity: 20_000_00000000n, lock, type: xUdtType },
      outputData: ccc.hexFrom(ccc.numLeToBytes(1n, 16)),
    });
    const lows = Array.from({ length: 100 }, (_, i) => {
      const hex = (i + 1).toString(16).padStart(3, "0");
      return ccc.Cell.from({
        outPoint: {
          txHash: ("0x" + hex.repeat(22)).slice(0, 66) as `0x${string}`,
          index: 0,
        },
        cellOutput: { capacity: 400_00000000n, lock, type: xUdtType },
        outputData: ccc.hexFrom(ccc.numLeToBytes(30000n, 16)),
      });
    });
    const plainCkb = ccc.Cell.from({
      outPoint: {
        txHash: ("0x" + "ee" + "0".repeat(62)).slice(0, 66) as `0x${string}`,
        index: 0,
      },
      cellOutput: { capacity: 3000_00000000n, lock },
      outputData: "0x",
    });
    const intentionCapacity = 14_000_00000000n;

    for (const allCells of [
      [...lows, ...highs, pad, plainCkb],
      [...highs, pad, ...lows, plainCkb],
    ]) {
      const { signer, client } = createFundingSigner({
        cells: allCells,
        findCellsYield: allCells,
      });
      const xUdt = { typeScript: xUdtType, amount: needed };
      let builtTx: ccc.Transaction | undefined;
      const sendSigner = {
        ...signer,
        client,
        async sendTransaction(txLike: ccc.TransactionLike) {
          builtTx = ccc.Transaction.from(txLike);
          return "0x" + "aa".repeat(32);
        },
      } as unknown as ccc.Signer;

      const started = Date.now();
      const estimate = await estimateIntentionCost(
        signer,
        mockConfig,
        processTypeHash,
        payload,
        intentionCapacity,
        xUdt,
        1000n,
      );
      await expect(
        sendIntention(
          sendSigner,
          mockConfig,
          processTypeHash,
          payload,
          intentionCapacity,
          xUdt,
          1000n,
        ),
      ).resolves.toBeDefined();
      expect(Date.now() - started).toBeLessThan(5000);

      const udtInputs = builtTx!.inputs.filter((i) =>
        [...highs, pad, ...lows].some(
          (c) => c.outPoint.txHash === i.previousOutput.txHash,
        ),
      );
      expect(udtInputs.length).toBe(4);
      for (const h of highs) {
        expect(
          udtInputs.some((i) => i.previousOutput.txHash === h.outPoint.txHash),
        ).toBe(true);
      }
      expect(
        udtInputs.some((i) => i.previousOutput.txHash === pad.outPoint.txHash),
      ).toBe(true);
      for (const low of lows) {
        expect(
          udtInputs.some(
            (i) => i.previousOutput.txHash === low.outPoint.txHash,
          ),
        ).toBe(false);
      }
      const inputSum = await builtTx!.getInputsUdtBalance(
        client as unknown as ccc.Client,
        xUdtType,
      );
      expect(inputSum).toBeGreaterThanOrEqual(needed);
      expect(inputSum).toBeLessThanOrEqual(XUDT_AMOUNT_MAX);
      expect(estimate).toBe(
        intentionCapacity +
          (await builtTx!.getFee(client as unknown as ccc.Client)),
      );
    }
  });

  it("finds a 4-cell MAX cover in both cell orders for both quad shapes", async () => {
    // Pads-first previously let CCC select only pads+distractors; an inconclusive
    // search on that partial set threw before the full pool (with the mixed
    // quad) was considered. Both orders and both shapes must succeed.
    const lock = ccc.Script.from({
      codeHash: "0x" + "11".repeat(32),
      hashType: "type",
      args: "0xaabb",
    });
    const xUdtType = ccc.Script.from({
      codeHash: XUDT_CODE_HASH,
      hashType: "data1",
      args: "0x" + "77".repeat(32),
    });
    const half = XUDT_AMOUNT_MAX / 2n;
    const third = XUDT_AMOUNT_MAX / 3n;
    const seventh = XUDT_AMOUNT_MAX / 7n;
    const remA = XUDT_AMOUNT_MAX - half - third - seventh;
    const remB = XUDT_AMOUNT_MAX - half - third;
    expect(half + third + seventh + remA).toBe(XUDT_AMOUNT_MAX);
    expect(half - 10n + third + remB + 10n).toBe(XUDT_AMOUNT_MAX);

    const mkMixed = (
      amounts: bigint[],
      tagPrefix: string,
    ): ccc.Cell[] =>
      amounts.map((amount, i) =>
        ccc.Cell.from({
          outPoint: {
            txHash: ("0x" +
              tagPrefix +
              i.toString(16) +
              "0".repeat(62)).slice(0, 66) as `0x${string}`,
            index: 0,
          },
          cellOutput: { capacity: 6000_00000000n, lock, type: xUdtType },
          outputData: ccc.hexFrom(ccc.numLeToBytes(amount, 16)),
        }),
      );

    const quadA = mkMixed([half, third, seventh, remA], "a");
    const quadB = mkMixed([half - 10n, third, remB, 10n], "b");
    const distractors = Array.from({ length: 200 }, (_, i) => {
      const hex = (i + 1).toString(16).padStart(3, "0");
      return ccc.Cell.from({
        outPoint: {
          txHash: ("0x" + hex.repeat(22)).slice(0, 66) as `0x${string}`,
          index: 0,
        },
        cellOutput: { capacity: 200_00000000n, lock, type: xUdtType },
        outputData: ccc.hexFrom(ccc.numLeToBytes(half + BigInt(i + 1), 16)),
      });
    });
    const pads = Array.from({ length: 500 }, (_, i) => {
      const hex = (i + 300).toString(16).padStart(3, "0");
      return ccc.Cell.from({
        outPoint: {
          txHash: ("0x" + hex.repeat(22)).slice(0, 66) as `0x${string}`,
          index: 0,
        },
        cellOutput: { capacity: 144_00000000n, lock, type: xUdtType },
        outputData: ccc.hexFrom(ccc.numLeToBytes(1n, 16)),
      });
    });
    const intentionCapacity = 14_000_00000000n;

    for (const mixed of [quadA, quadB]) {
      for (const allCells of [
        [...mixed, ...distractors, ...pads],
        [...pads, ...distractors, ...mixed],
      ]) {
        const { signer, client } = createFundingSigner({
          cells: allCells,
          findCellsYield: allCells,
        });
        const xUdt = { typeScript: xUdtType, amount: XUDT_AMOUNT_MAX };
        let builtTx: ccc.Transaction | undefined;
        const sendSigner = {
          ...signer,
          client,
          async sendTransaction(txLike: ccc.TransactionLike) {
            builtTx = ccc.Transaction.from(txLike);
            return "0x" + "aa".repeat(32);
          },
        } as unknown as ccc.Signer;

        const started = Date.now();
        const estimate = await estimateIntentionCost(
          signer,
          mockConfig,
          processTypeHash,
          payload,
          intentionCapacity,
          xUdt,
          1000n,
        );
        await expect(
          sendIntention(
            sendSigner,
            mockConfig,
            processTypeHash,
            payload,
            intentionCapacity,
            xUdt,
            1000n,
          ),
        ).resolves.toBeDefined();
        expect(Date.now() - started).toBeLessThan(5000);

        expect(builtTx).toBeDefined();
        const udtInputs = builtTx!.inputs.filter((i) =>
          allCells.some((c) => c.outPoint.txHash === i.previousOutput.txHash),
        );
        expect(udtInputs.length).toBe(4);
        for (const m of mixed) {
          expect(
            udtInputs.some(
              (i) => i.previousOutput.txHash === m.outPoint.txHash,
            ),
          ).toBe(true);
        }
        const inputSum = await builtTx!.getInputsUdtBalance(
          client as unknown as ccc.Client,
          xUdtType,
        );
        expect(inputSum).toBe(XUDT_AMOUNT_MAX);
        expect(estimate).toBe(
          intentionCapacity +
            (await builtTx!.getFee(client as unknown as ccc.Client)),
        );
      }
    }
  });

  it("prefers a smaller mixed cover over a larger equal-amount cover", async () => {
    // 12× amount-10 would cover needed=100, but mixed {40,35,25} is smaller.
    const lock = ccc.Script.from({
      codeHash: "0x" + "11".repeat(32),
      hashType: "type",
      args: "0xaabb",
    });
    const xUdtType = ccc.Script.from({
      codeHash: XUDT_CODE_HASH,
      hashType: "data1",
      args: "0x" + "77".repeat(32),
    });
    const equalCells = Array.from({ length: 12 }, (_, i) =>
      ccc.Cell.from({
        outPoint: {
          txHash: "0x" + (i + 1).toString(16).padStart(2, "0").repeat(32),
          index: 0,
        },
        cellOutput: { capacity: 2000_00000000n, lock, type: xUdtType },
        outputData: ccc.hexFrom(ccc.numLeToBytes(10n, 16)),
      }),
    );
    const mixed = [
      { amount: 40n, id: "a0" },
      { amount: 35n, id: "b0" },
      { amount: 25n, id: "c0" },
    ].map(({ amount, id }) =>
      ccc.Cell.from({
        outPoint: {
          txHash: ("0x" + id + "0".repeat(62)).slice(0, 66) as `0x${string}`,
          index: 0,
        },
        cellOutput: { capacity: 2000_00000000n, lock, type: xUdtType },
        outputData: ccc.hexFrom(ccc.numLeToBytes(amount, 16)),
      }),
    );
    const intentionCapacity = 500_00000000n;
    const { signer, client } = createFundingSigner({
      cells: [...equalCells, ...mixed],
      findCellsYield: [...equalCells, ...mixed],
    });
    const xUdt = { typeScript: xUdtType, amount: 100n };
    let builtTx: ccc.Transaction | undefined;
    const sendSigner = {
      ...signer,
      client,
      async sendTransaction(txLike: ccc.TransactionLike) {
        builtTx = ccc.Transaction.from(txLike);
        return "0x" + "aa".repeat(32);
      },
    } as unknown as ccc.Signer;

    const estimate = await estimateIntentionCost(
      signer,
      mockConfig,
      processTypeHash,
      payload,
      intentionCapacity,
      xUdt,
      1000n,
    );
    await expect(
      sendIntention(
        sendSigner,
        mockConfig,
        processTypeHash,
        payload,
        intentionCapacity,
        xUdt,
        1000n,
      ),
    ).resolves.toBeDefined();

    expect(builtTx).toBeDefined();
    const udtInputs = builtTx!.inputs.filter((i) =>
      [...equalCells, ...mixed].some((c) => c.outPoint.txHash === i.previousOutput.txHash),
    );
    expect(udtInputs.length).toBe(3);
    for (const m of mixed) {
      expect(
        udtInputs.some((i) => i.previousOutput.txHash === m.outPoint.txHash),
      ).toBe(true);
    }
    expect(
      udtInputs.some((i) =>
        equalCells.some((c) => c.outPoint.txHash === i.previousOutput.txHash),
      ),
    ).toBe(false);
    expect(estimate).toBe(
      intentionCapacity + (await builtTx!.getFee(client as unknown as ccc.Client)),
    );
  });

  it("selects a 4-cell mixed cover instead of a bloated pad set, both orders", async () => {
    // Minimum cover is 4 mixed cells; 200 amount-1 pads must not yield a huge
    // order-dependent fundable superset when they appear first.
    const lock = ccc.Script.from({
      codeHash: "0x" + "11".repeat(32),
      hashType: "type",
      args: "0xaabb",
    });
    const xUdtType = ccc.Script.from({
      codeHash: XUDT_CODE_HASH,
      hashType: "data1",
      args: "0x" + "77".repeat(32),
    });
    const mixed = [
      { amount: 40n, id: "a0" },
      { amount: 30n, id: "b0" },
      { amount: 20n, id: "c0" },
      { amount: 10n, id: "d0" },
    ].map(({ amount, id }) =>
      ccc.Cell.from({
        outPoint: {
          txHash: ("0x" + id + "0".repeat(62)).slice(0, 66) as `0x${string}`,
          index: 0,
        },
        cellOutput: { capacity: 50_000_00000000n, lock, type: xUdtType },
        outputData: ccc.hexFrom(ccc.numLeToBytes(amount, 16)),
      }),
    );
    const pads = Array.from({ length: 200 }, (_, i) => {
      const hex = (i + 1).toString(16).padStart(3, "0");
      return ccc.Cell.from({
        outPoint: {
          txHash: ("0x" + hex.repeat(22)).slice(0, 66) as `0x${string}`,
          index: 0,
        },
        cellOutput: { capacity: 144_00000000n, lock, type: xUdtType },
        outputData: ccc.hexFrom(ccc.numLeToBytes(1n, 16)),
      });
    });
    const intentionCapacity = 99_900_00000000n;
    for (const allCells of [
      [...mixed, ...pads],
      [...pads, ...mixed],
    ]) {
      const { signer, client } = createFundingSigner({
        cells: allCells,
        findCellsYield: allCells,
      });
      const xUdt = { typeScript: xUdtType, amount: 100n };
      let builtTx: ccc.Transaction | undefined;
      const sendSigner = {
        ...signer,
        client,
        async sendTransaction(txLike: ccc.TransactionLike) {
          builtTx = ccc.Transaction.from(txLike);
          return "0x" + "aa".repeat(32);
        },
      } as unknown as ccc.Signer;

      const estimate = await estimateIntentionCost(
        signer,
        mockConfig,
        processTypeHash,
        payload,
        intentionCapacity,
        xUdt,
        1000n,
      );
      await expect(
        sendIntention(
          sendSigner,
          mockConfig,
          processTypeHash,
          payload,
          intentionCapacity,
          xUdt,
          1000n,
        ),
      ).resolves.toBeDefined();

      expect(builtTx).toBeDefined();
      const udtInputs = builtTx!.inputs.filter((i) =>
        allCells.some((c) => c.outPoint.txHash === i.previousOutput.txHash),
      );
      expect(udtInputs.length).toBe(4);
      for (const m of mixed) {
        expect(
          udtInputs.some((i) => i.previousOutput.txHash === m.outPoint.txHash),
        ).toBe(true);
      }
      const inputSum = await builtTx!.getInputsUdtBalance(
        client as unknown as ccc.Client,
        xUdtType,
      );
      expect(inputSum).toBe(100n);
      expect(estimate).toBe(
        intentionCapacity + (await builtTx!.getFee(client as unknown as ccc.Client)),
      );
    }
  });

  it("keeps lower-capacity mixed covers when higher-capacity pads fill the focus pool", async () => {
    // 4 mixed @ 500 CKB are the only token cover for needed=100. 80 amount-1
    // pads @ 1000 CKB have more CKB but only 80 tokens — they must not displace
    // the mixed cells from the focused pool and cause a false rejection.
    const lock = ccc.Script.from({
      codeHash: "0x" + "11".repeat(32),
      hashType: "type",
      args: "0xaabb",
    });
    const xUdtType = ccc.Script.from({
      codeHash: XUDT_CODE_HASH,
      hashType: "data1",
      args: "0x" + "77".repeat(32),
    });
    const mixed = [
      { amount: 40n, id: "a1" },
      { amount: 30n, id: "b1" },
      { amount: 20n, id: "c1" },
      { amount: 10n, id: "d1" },
    ].map(({ amount, id }) =>
      ccc.Cell.from({
        outPoint: {
          txHash: ("0x" + id + "0".repeat(62)).slice(0, 66) as `0x${string}`,
          index: 0,
        },
        cellOutput: { capacity: 500_00000000n, lock, type: xUdtType },
        outputData: ccc.hexFrom(ccc.numLeToBytes(amount, 16)),
      }),
    );
    const pads = Array.from({ length: 80 }, (_, i) => {
      const hex = (i + 1).toString(16).padStart(3, "0");
      return ccc.Cell.from({
        outPoint: {
          txHash: ("0x" + hex.repeat(22)).slice(0, 66) as `0x${string}`,
          index: 0,
        },
        cellOutput: { capacity: 1000_00000000n, lock, type: xUdtType },
        outputData: ccc.hexFrom(ccc.numLeToBytes(1n, 16)),
      });
    });
    const intentionCapacity = 1500_00000000n;

    // Mixed alone still funds.
    {
      const { signer, client } = createFundingSigner({
        cells: mixed,
        findCellsYield: mixed,
      });
      const xUdt = { typeScript: xUdtType, amount: 100n };
      let builtTx: ccc.Transaction | undefined;
      const sendSigner = {
        ...signer,
        client,
        async sendTransaction(txLike: ccc.TransactionLike) {
          builtTx = ccc.Transaction.from(txLike);
          return "0x" + "aa".repeat(32);
        },
      } as unknown as ccc.Signer;
      await expect(
        estimateIntentionCost(
          signer,
          mockConfig,
          processTypeHash,
          payload,
          intentionCapacity,
          xUdt,
          1000n,
        ),
      ).resolves.toBeTypeOf("bigint");
      await expect(
        sendIntention(
          sendSigner,
          mockConfig,
          processTypeHash,
          payload,
          intentionCapacity,
          xUdt,
          1000n,
        ),
      ).resolves.toBeDefined();
      expect(builtTx!.inputs).toHaveLength(4);
    }

    for (const allCells of [
      [...mixed, ...pads],
      [...pads, ...mixed],
    ]) {
      const { signer, client } = createFundingSigner({
        cells: allCells,
        findCellsYield: allCells,
      });
      const xUdt = { typeScript: xUdtType, amount: 100n };
      let builtTx: ccc.Transaction | undefined;
      const sendSigner = {
        ...signer,
        client,
        async sendTransaction(txLike: ccc.TransactionLike) {
          builtTx = ccc.Transaction.from(txLike);
          return "0x" + "aa".repeat(32);
        },
      } as unknown as ccc.Signer;

      const estimate = await estimateIntentionCost(
        signer,
        mockConfig,
        processTypeHash,
        payload,
        intentionCapacity,
        xUdt,
        1000n,
      );
      await expect(
        sendIntention(
          sendSigner,
          mockConfig,
          processTypeHash,
          payload,
          intentionCapacity,
          xUdt,
          1000n,
        ),
      ).resolves.toBeDefined();

      expect(builtTx).toBeDefined();
      const udtInputs = builtTx!.inputs.filter((i) =>
        allCells.some((c) => c.outPoint.txHash === i.previousOutput.txHash),
      );
      expect(udtInputs.length).toBe(4);
      for (const m of mixed) {
        expect(
          udtInputs.some((i) => i.previousOutput.txHash === m.outPoint.txHash),
        ).toBe(true);
      }
      const inputSum = await builtTx!.getInputsUdtBalance(
        client as unknown as ccc.Client,
        xUdtType,
      );
      expect(inputSum).toBe(100n);
      expect(estimate).toBe(
        intentionCapacity +
          (await builtTx!.getFee(client as unknown as ccc.Client)),
      );
    }
  });

  it("prefers 4- and 5-cell mixed covers over larger equal-amount covers", async () => {
    const lock = ccc.Script.from({
      codeHash: "0x" + "11".repeat(32),
      hashType: "type",
      args: "0xaabb",
    });
    const xUdtType = ccc.Script.from({
      codeHash: XUDT_CODE_HASH,
      hashType: "data1",
      args: "0x" + "77".repeat(32),
    });
    const intentionCapacity = 500_00000000n;

    const run = async (
      equalAmount: bigint,
      equalCount: number,
      mixedAmounts: bigint[],
      padCount: number,
    ) => {
      const equalCells = Array.from({ length: equalCount }, (_, i) =>
        ccc.Cell.from({
          outPoint: {
            txHash: "0x" + (i + 1).toString(16).padStart(2, "0").repeat(32),
            index: 0,
          },
          cellOutput: { capacity: 2000_00000000n, lock, type: xUdtType },
          outputData: ccc.hexFrom(ccc.numLeToBytes(equalAmount, 16)),
        }),
      );
      const mixed = mixedAmounts.map((amount, i) =>
        ccc.Cell.from({
          outPoint: {
            txHash: ("0x" + (10 + i).toString(16).padStart(2, "0") + "f".repeat(62)).slice(
              0,
              66,
            ) as `0x${string}`,
            index: 0,
          },
          cellOutput: { capacity: 2000_00000000n, lock, type: xUdtType },
          outputData: ccc.hexFrom(ccc.numLeToBytes(amount, 16)),
        }),
      );
      const pads = Array.from({ length: padCount }, (_, i) => {
        const hex = (i + 50).toString(16).padStart(3, "0");
        return ccc.Cell.from({
          outPoint: {
            txHash: ("0x" + hex.repeat(22)).slice(0, 66) as `0x${string}`,
            index: 0,
          },
          cellOutput: { capacity: 144_00000000n, lock, type: xUdtType },
          outputData: ccc.hexFrom(ccc.numLeToBytes(1n, 16)),
        });
      });
      const allOrders = [
        [...equalCells, ...mixed, ...pads],
        [...pads, ...mixed, ...equalCells],
      ];
      for (const allCells of allOrders) {
        const { signer, client } = createFundingSigner({
          cells: allCells,
          findCellsYield: allCells,
        });
        const xUdt = { typeScript: xUdtType, amount: 100n };
        let builtTx: ccc.Transaction | undefined;
        const sendSigner = {
          ...signer,
          client,
          async sendTransaction(txLike: ccc.TransactionLike) {
            builtTx = ccc.Transaction.from(txLike);
            return "0x" + "aa".repeat(32);
          },
        } as unknown as ccc.Signer;

        const estimate = await estimateIntentionCost(
          signer,
          mockConfig,
          processTypeHash,
          payload,
          intentionCapacity,
          xUdt,
          1000n,
        );
        await sendIntention(
          sendSigner,
          mockConfig,
          processTypeHash,
          payload,
          intentionCapacity,
          xUdt,
          1000n,
        );
        expect(builtTx).toBeDefined();
        const udtInputs = builtTx!.inputs.filter((i) =>
          allCells.some((c) => c.outPoint.txHash === i.previousOutput.txHash),
        );
        // Prefer any cover of size |mixed| over the larger equal-amount cover.
        expect(udtInputs.length).toBe(mixed.length);
        expect(udtInputs.length).toBeLessThan(equalCount);
        const needed = 100n;
        const inputSum = udtInputs.reduce((s, i) => {
          const cell = allCells.find(
            (c) => c.outPoint.txHash === i.previousOutput.txHash,
          )!;
          return s + ccc.numFromBytes(cell.outputData);
        }, 0n);
        expect(inputSum >= needed).toBe(true);
        expect(estimate).toBe(
          intentionCapacity +
            (await builtTx!.getFee(client as unknown as ccc.Client)),
        );
      }
    };

    // 5×20 equal vs 4 mixed; n = 5+4+45 = 54 > 48
    await run(20n, 5, [41n, 29n, 19n, 11n], 45);
    // 10×10 equal vs 5 mixed
    await run(10n, 10, [30n, 25n, 20n, 15n, 10n], 30);
  });

  it("compares same-size mixed triples with equal-amount triples when n > 20", async () => {
    // Equal 30×3 is fundable; mixed 50+30+20 must still be considered (same count).
    const lock = ccc.Script.from({
      codeHash: "0x" + "11".repeat(32),
      hashType: "type",
      args: "0xaabb",
    });
    const xUdtType = ccc.Script.from({
      codeHash: XUDT_CODE_HASH,
      hashType: "data1",
      args: "0x" + "77".repeat(32),
    });
    const equalCells = [0, 1, 2].map((i) =>
      ccc.Cell.from({
        outPoint: {
          txHash: "0x" + (i + 1).toString(16).padStart(2, "0").repeat(32),
          index: 0,
        },
        cellOutput: { capacity: 2000_00000000n, lock, type: xUdtType },
        outputData: ccc.hexFrom(ccc.numLeToBytes(30n, 16)),
      }),
    );
    const mixed = [
      { amount: 50n, id: "aa" },
      { amount: 30n, id: "bb" },
      { amount: 20n, id: "cc" },
    ].map(({ amount, id }) =>
      ccc.Cell.from({
        outPoint: {
          txHash: ("0x" + id + "0".repeat(62)).slice(0, 66) as `0x${string}`,
          index: 0,
        },
        cellOutput: { capacity: 2000_00000000n, lock, type: xUdtType },
        outputData: ccc.hexFrom(ccc.numLeToBytes(amount, 16)),
      }),
    );
    const pads = Array.from({ length: 25 }, (_, i) => {
      const hex = (i + 20).toString(16).padStart(3, "0");
      return ccc.Cell.from({
        outPoint: {
          txHash: ("0x" + hex.repeat(22)).slice(0, 66) as `0x${string}`,
          index: 0,
        },
        cellOutput: { capacity: 144_00000000n, lock, type: xUdtType },
        outputData: ccc.hexFrom(ccc.numLeToBytes(1n, 16)),
      });
    });
    const intentionCapacity = 500_00000000n;
    for (const allCells of [
      [...equalCells, ...mixed, ...pads],
      [...pads, ...mixed, ...equalCells],
    ]) {
      const { signer, client } = createFundingSigner({
        cells: allCells,
        findCellsYield: allCells,
      });
      const xUdt = { typeScript: xUdtType, amount: 90n };
      let builtTx: ccc.Transaction | undefined;
      const sendSigner = {
        ...signer,
        client,
        async sendTransaction(txLike: ccc.TransactionLike) {
          builtTx = ccc.Transaction.from(txLike);
          return "0x" + "aa".repeat(32);
        },
      } as unknown as ccc.Signer;

      const estimate = await estimateIntentionCost(
        signer,
        mockConfig,
        processTypeHash,
        payload,
        intentionCapacity,
        xUdt,
        1000n,
      );
      await sendIntention(
        sendSigner,
        mockConfig,
        processTypeHash,
        payload,
        intentionCapacity,
        xUdt,
        1000n,
      );
      expect(builtTx).toBeDefined();
      const udtInputs = builtTx!.inputs.filter((i) =>
        allCells.some((c) => c.outPoint.txHash === i.previousOutput.txHash),
      );
      expect(udtInputs.length).toBe(3);
      const gotHashes = udtInputs.map((i) => i.previousOutput.txHash).sort();
      const equalHashes = equalCells.map((e) => e.outPoint.txHash).sort();
      const mixedHashes = mixed.map((m) => m.outPoint.txHash).sort();
      // Same-size comparison ran: either exact equal (preferred: less surplus)
      // or the mixed triple — never a bloated pad set.
      const isEqual = JSON.stringify(gotHashes) === JSON.stringify(equalHashes);
      const isMixed = JSON.stringify(gotHashes) === JSON.stringify(mixedHashes);
      expect(isEqual || isMixed).toBe(true);
      expect(estimate).toBe(
        intentionCapacity +
          (await builtTx!.getFee(client as unknown as ccc.Client)),
      );
    }
  });

  it("bounds search time when capacity funding is proven impossible", async () => {
    // 25 amount-1 cells can cover needed=20, but total CKB cannot fund the
    // Intention — must fail quickly without exploring tens of millions of nodes.
    // Note: CCC raises tiny capacities to occupied minimum (~124 CKB for xUDT).
    const lock = ccc.Script.from({
      codeHash: "0x" + "11".repeat(32),
      hashType: "type",
      args: "0xaabb",
    });
    const xUdtType = ccc.Script.from({
      codeHash: XUDT_CODE_HASH,
      hashType: "data1",
      args: "0x" + "77".repeat(32),
    });
    const cells = Array.from({ length: 25 }, (_, i) =>
      ccc.Cell.from({
        outPoint: {
          txHash: "0x" + (i + 1).toString(16).padStart(2, "0").repeat(32),
          index: 0,
        },
        cellOutput: { capacity: 144_00000000n, lock, type: xUdtType },
        outputData: ccc.hexFrom(ccc.numLeToBytes(1n, 16)),
      }),
    );
    // Far above 25 * ~144 CKB so total UDT capacity cannot fund even without change.
    const intentionCapacity = 50_000_00000000n;

    const { signer } = createFundingSigner({
      cells,
      findCellsYield: cells,
    });
    const xUdt = { typeScript: xUdtType, amount: 20n };

    const started = Date.now();
    await expect(
      estimateIntentionCost(
        signer,
        mockConfig,
        processTypeHash,
        payload,
        intentionCapacity,
        xUdt,
        1000n,
      ),
    ).rejects.toThrow();
    await expect(
      sendIntention(
        signer,
        mockConfig,
        processTypeHash,
        payload,
        intentionCapacity,
        xUdt,
        1000n,
      ),
    ).rejects.toThrow();
    expect(Date.now() - started).toBeLessThan(500);
  });

  it("binds getter-returned methods to the original signer for fee completion", async () => {
    const lock = ccc.Script.from({
      codeHash: "0x" + "11".repeat(32),
      hashType: "type",
      args: "0xaabb",
    });
    const liveCap = ccc.Cell.from({
      outPoint: { txHash: "0x" + "e1".repeat(32), index: 0 },
      cellOutput: { capacity: 10_000_000_000_000n, lock },
      outputData: "0x",
    });
    const { client } = createFundingSigner({
      cells: [liveCap],
      findCellsYield: [liveCap],
    });

    class SignerWithGetterMethod {
      #tag = "send-getter";
      client = client;
      get prepareTransaction() {
        // Return an unbound method that requires the original receiver
        return this.doPrepare;
      }
      async doPrepare(txLike: ccc.TransactionLike) {
        expect(this.#tag).toBe("send-getter");
        const tx = ccc.Transaction.from(txLike);
        await tx.addCellDepsOfKnownScripts(
          this.client as unknown as ccc.Client,
          ccc.KnownScript.Secp256k1Blake160,
        );
        while (tx.witnesses.length < tx.inputs.length) tx.witnesses.push("0x");
        const idx = await tx.findInputIndexByLock(
          lock,
          this.client as unknown as ccc.Client,
        );
        if (idx !== undefined) {
          tx.setWitnessArgs(
            idx,
            ccc.WitnessArgs.from({ lock: ccc.hexFrom(new Uint8Array(65)) }),
          );
        }
        return tx;
      }
      async getRecommendedAddressObj() {
        return { script: lock };
      }
      async getAddressObjs() {
        return [{ script: lock }];
      }
      async *findCells(filter?: {
        script?: ccc.ScriptLike;
        scriptLenRange?: [number | bigint, number | bigint];
        outputDataLenRange?: [number | bigint, number | bigint];
      }) {
        if (filter?.script) return;
        if (filter?.scriptLenRange) {
          const [lo, hi] = filter.scriptLenRange.map(Number);
          const len = liveCap.cellOutput.type?.occupiedSize ?? 0;
          if (len < lo || len >= hi) return;
        }
        yield liveCap;
      }
      async sendTransaction() {
        return "0x" + "ee".repeat(32);
      }
    }

    const signer = new SignerWithGetterMethod() as unknown as ccc.Signer;
    const funding = signerSkippingSpentCells(signer);
    // Adapter must bind getter-returned function to the original signer
    await funding.prepareTransaction(ccc.Transaction.from({ outputs: [] }));

    await expect(
      estimateIntentionCost(
        signer,
        mockConfig,
        processTypeHash,
        payload,
        capacity,
        undefined,
        1000n,
      ),
    ).resolves.toBeGreaterThan(0n);
    await expect(
      sendIntention(
        signer,
        mockConfig,
        processTypeHash,
        payload,
        capacity,
        undefined,
        1000n,
      ),
    ).resolves.toMatchObject({ txHash: expect.stringMatching(/^0x/) });
  });
});
