import { describe, expect, it, vi } from "vitest";
import { ccc } from "@ckb-ccc/core";
import { reclaimTimeout, estimateTimeoutReclaimFee } from "../src/timeout.js";
import type { CidConfig, IntentionCell } from "../src/types.js";

// Mock config
const mockConfig: CidConfig = {
  cidLock: {
    codeHash: "0xf3f8a56c2594030f99f05b09ff1b6a1b07e6e07ed04309c1c4e246561faad326",
    hashType: "type",
  },
  cidLockDep: {
    outPoint: {
      txHash: "0x48ee645be85d43c1b531b43c857c2792ea275c471df58a51066e0adddf7a9e73",
      index: 0,
    },
    depType: "code",
  },
};

/** Shared helpers for reclaimTimeout mocks that need User Lock fee inputs. */
function userLockScriptFrom(intention: IntentionCell): ccc.Script {
  return ccc.Script.from({
    codeHash: intention.userLock.codeHash,
    hashType: intention.userLock.hashType === 0
      ? "data"
      : intention.userLock.hashType === 2
        ? "data1"
        : intention.userLock.hashType === 4
          ? "data2"
          : "type",
    args: ccc.hexFrom(intention.userLock.args),
  });
}

function makeUserLockCapacityCell(intention: IntentionCell): ccc.Cell {
  const lock = userLockScriptFrom(intention);
  return ccc.Cell.from({
    outPoint: { txHash: "0x" + "55".repeat(32), index: 0 },
    cellOutput: { capacity: 200_000_000_000n, lock },
    outputData: "0x",
  });
}

function attachReclaimCellMocks(
  client: Record<string, unknown>,
  intention: IntentionCell,
  opts?: { userLockCells?: ccc.Cell[] },
) {
  const userLock = userLockScriptFrom(intention);
  const cells = opts?.userLockCells ?? [makeUserLockCapacityCell(intention)];
  client.getCell = async (outPoint: { txHash: string; index: number | bigint }) => {
    const index = Number(outPoint.index);
    if (
      outPoint.txHash === intention.outPoint.txHash &&
      index === intention.outPoint.index
    ) {
      return ccc.Cell.from({
        outPoint: { txHash: outPoint.txHash, index },
        cellOutput: {
          capacity: intention.capacity,
          lock: ccc.Script.from({
            codeHash: mockConfig.cidLock.codeHash,
            hashType: mockConfig.cidLock.hashType,
            args: "0x" + "42".repeat(40),
          }),
        },
        outputData: "0x",
      });
    }
    const hit = cells.find(
      (c) => c.outPoint.txHash === outPoint.txHash && Number(c.outPoint.index) === index,
    );
    if (hit) return hit;
    throw new Error(`Cell not found: ${outPoint.txHash}#${index}`);
  };
  client.findCellsByLock = async function* (
    lock: ccc.ScriptLike,
    _type?: unknown,
    _withData?: boolean,
  ) {
    const target = ccc.Script.from(lock);
    if (target.hash() !== userLock.hash()) return;
    for (const cell of cells) {
      yield cell;
    }
  };
  return client;
}

describe("reclaimTimeout header deps", () => {
  it("adds both pack and judge header deps", async () => {
    const packHeight = 1000n;
    const judgeHeight = 12000n; // 11000 blocks later (> 10800 timeout)

    const mockIntention: IntentionCell = {
      cell: {} as ccc.Cell,
      outPoint: {
        txHash: "0x" + "aa".repeat(32),
        index: 0,
      },
      processTypeHash: "0x" + "42".repeat(32),
      userLock: {
        codeHash: "0x" + "11".repeat(32),
        hashType: 1,
        args: new Uint8Array([0xaa, 0xbb]),
      },
      payload: new Uint8Array([1, 2, 3, 4]),
      capacity: 100_000_000_000n,
      status: "live",
    };

    const mockClient = attachReclaimCellMocks(
      {
        addressPrefix: "ckt",
        async getTransaction(txHash: string) {
          return {
            transaction: ccc.Transaction.from({}),
            status: "committed",
            blockNumber: packHeight,
          };
        },
        async getTipHeader() {
          return {
            number: judgeHeight,
            hash: "0x" + "ff".repeat(32),
          } as ccc.ClientBlockHeader;
        },
        async getHeaderByNumber(height: bigint) {
          if (height === packHeight) {
            return {
              number: packHeight,
              hash: "0x" + "aa".repeat(32),
            } as ccc.ClientBlockHeader;
          } else if (height === judgeHeight) {
            return {
              number: judgeHeight,
              hash: "0x" + "ff".repeat(32),
            } as ccc.ClientBlockHeader;
          }
          return undefined;
        },
        async getKnownScript() {
          return {
            cellDeps: [],
          };
        },
      },
      mockIntention,
    ) as unknown as ccc.Client;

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
        // Verify that both headers are added
        expect(tx.headerDeps.length).toBe(2);
        expect(tx.headerDeps[0]).toBe("0x" + "aa".repeat(32)); // Pack header
        expect(tx.headerDeps[1]).toBe("0x" + "ff".repeat(32)); // Judge header
        
        return "0x" + "bb".repeat(32);
      },
    } as unknown as ccc.Signer;

    // Mock transaction completion methods
    vi.spyOn(ccc.Transaction.prototype, "addCellDepsOfKnownScripts").mockResolvedValue();
    vi.spyOn(ccc.Transaction.prototype, "completeInputsByCapacity").mockResolvedValue();
    vi.spyOn(ccc.Transaction.prototype, "completeFeeBy").mockResolvedValue();

    const result = await reclaimTimeout(mockSigner, mockConfig, mockIntention);
    expect(result.txHash).toBe("0x" + "bb".repeat(32));
  });

  it("rejects timeout before TIMEOUT_BLOCKS", async () => {
    const packHeight = 1000n;
    const judgeHeight = 11000n; // Only 10000 blocks (< 10800 required)

    const mockIntention: IntentionCell = {
      cell: {} as ccc.Cell,
      outPoint: {
        txHash: "0x" + "aa".repeat(32),
        index: 0,
      },
      processTypeHash: "0x" + "42".repeat(32),
      userLock: {
        codeHash: "0x" + "11".repeat(32),
        hashType: 1,
        args: new Uint8Array([0xaa, 0xbb]),
      },
      payload: new Uint8Array([1, 2, 3, 4]),
      capacity: 100_000_000_000n,
      status: "live",
    };

    const mockClient = {
      addressPrefix: "ckt",
      async getTransaction() {
        return {
          blockNumber: packHeight,
        };
      },
      async getTipHeader() {
        return {
          number: judgeHeight,
        };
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
    } as unknown as ccc.Signer;

    await expect(
      reclaimTimeout(mockSigner, mockConfig, mockIntention),
    ).rejects.toThrow("Timeout not reached");
  });

  it("includes extraCellDeps in transaction", async () => {
    const packHeight = 1000n;
    const judgeHeight = 12000n;

    const mockIntention: IntentionCell = {
      cell: {} as ccc.Cell,
      outPoint: {
        txHash: "0x" + "aa".repeat(32),
        index: 0,
      },
      processTypeHash: "0x" + "42".repeat(32),
      userLock: {
        codeHash: "0x" + "11".repeat(32),
        hashType: 1,
        args: new Uint8Array([0xaa, 0xbb]),
      },
      payload: new Uint8Array([1, 2, 3, 4]),
      capacity: 100_000_000_000n,
      status: "live",
    };

    const customCellDep = {
      outPoint: {
        txHash: "0x" + "99".repeat(32),
        index: 5,
      },
      depType: "code" as const,
    };

    let capturedTx: ccc.Transaction | undefined;

    const mockClient = attachReclaimCellMocks(
      {
        addressPrefix: "ckt",
        async getTransaction(txHash: string) {
          return {
            transaction: ccc.Transaction.from({}),
            status: "committed",
            blockNumber: packHeight,
          };
        },
        async getTipHeader() {
          return {
            number: judgeHeight,
            hash: "0x" + "ff".repeat(32),
          } as ccc.ClientBlockHeader;
        },
        async getHeaderByNumber(height: bigint) {
          if (height === packHeight) {
            return {
              number: packHeight,
              hash: "0x" + "aa".repeat(32),
            } as ccc.ClientBlockHeader;
          } else if (height === judgeHeight) {
            return {
              number: judgeHeight,
              hash: "0x" + "ff".repeat(32),
            } as ccc.ClientBlockHeader;
          }
          return undefined;
        },
        async getCellLive() {
          return {
            cellOutput: {
              capacity: mockIntention.capacity,
              lock: ccc.Script.from({
                codeHash: "0x" + "11".repeat(32),
                hashType: "type",
                args: "0xaabb",
              }),
            },
            outputData: "0x",
          };
        },
        async getKnownScript() {
          return { cellDeps: [] };
        },
        async getCellDeps() {
          return [];
        },
      },
      mockIntention,
    ) as unknown as ccc.Client;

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
        capturedTx = tx;
        return "0x" + "aa".repeat(32);
      },
    } as unknown as ccc.Signer;

    vi.spyOn(ccc.Transaction.prototype, "addCellDepsOfKnownScripts").mockResolvedValue();
    vi.spyOn(ccc.Transaction.prototype, "completeInputsByCapacity").mockResolvedValue(0n);
    vi.spyOn(ccc.Transaction.prototype, "completeFeeBy").mockResolvedValue(0n);

    await reclaimTimeout(mockSigner, mockConfig, mockIntention, {
      extraCellDeps: [customCellDep],
    });

    expect(capturedTx).toBeDefined();
    expect(capturedTx!.cellDeps.length).toBeGreaterThan(0);
    
    // Check that custom cell dep is included
    const hasCustomDep = capturedTx!.cellDeps.some(
      (dep) =>
        dep.outPoint.txHash === customCellDep.outPoint.txHash &&
        Number(dep.outPoint.index) === customCellDep.outPoint.index
    );
    expect(hasCustomDep).toBe(true);
  });

  it("fails clearly when fee inputs would come only from another lock", async () => {
    const packHeight = 1000n;
    const judgeHeight = 12000n;

    const mockIntention: IntentionCell = {
      cell: {} as ccc.Cell,
      outPoint: {
        txHash: "0x" + "aa".repeat(32),
        index: 0,
      },
      processTypeHash: "0x" + "42".repeat(32),
      userLock: {
        codeHash: "0x" + "11".repeat(32),
        hashType: 1,
        args: new Uint8Array([0xaa, 0xbb]),
      },
      payload: new Uint8Array([1, 2, 3, 4]),
      capacity: 100_000_000_000n,
      status: "live",
    };

    // No live cells at the exact User Lock (only ACP/other locks available to the signer)
    const mockClient = attachReclaimCellMocks(
      {
        addressPrefix: "ckt",
        async getTransaction() {
          return {
            transaction: ccc.Transaction.from({}),
            status: "committed",
            blockNumber: packHeight,
          };
        },
        async getTipHeader() {
          return {
            number: judgeHeight,
            hash: "0x" + "ff".repeat(32),
          } as ccc.ClientBlockHeader;
        },
        async getHeaderByNumber(height: bigint) {
          return {
            number: height,
            hash: height === packHeight ? "0x" + "aa".repeat(32) : "0x" + "ff".repeat(32),
          } as ccc.ClientBlockHeader;
        },
        async getKnownScript() {
          return { cellDeps: [] };
        },
        async getCellDeps() {
          return [];
        },
      },
      mockIntention,
      { userLockCells: [] },
    ) as unknown as ccc.Client;

    const mockSigner = {
      client: mockClient,
      async getRecommendedAddressObj() {
        return { script: userLockScriptFrom(mockIntention) };
      },
    } as unknown as ccc.Signer;

    vi.spyOn(ccc.Transaction.prototype, "addCellDepsOfKnownScripts").mockResolvedValue();

    await expect(
      reclaimTimeout(mockSigner, mockConfig, mockIntention),
    ).rejects.toThrow(/exact embedded (User )?Lock|AnyoneCanPay/i);
  });
});

describe("estimateTimeoutReclaimFee", () => {
  function makeIntention(opts: {
    userLockArgs: Uint8Array;
    payload?: Uint8Array;
    xUdtArgs?: string;
  }): IntentionCell {
    return {
      cell: {} as ccc.Cell,
      outPoint: { txHash: "0x" + "aa".repeat(32), index: 0 },
      processTypeHash: "0x" + "42".repeat(32),
      userLock: {
        codeHash: "0x" + "11".repeat(32),
        hashType: 1,
        args: opts.userLockArgs,
      },
      payload: opts.payload ?? new Uint8Array([1, 2, 3, 4]),
      capacity: 300_000_000_000n,
      xUdt: opts.xUdtArgs
        ? {
            typeScript: ccc.Script.from({
              codeHash: "0x50bd8d6680b8b9cf98b73f3c08faf8b2a21914311954118ad6609be6e78a1b95",
              hashType: "data1",
              args: opts.xUdtArgs,
            }),
            amount: 1000n,
          }
        : undefined,
      status: "live",
    };
  }

  const dep = (txHash: string, depType: "code" | "depGroup" = "depGroup") => ({
    cellDep: { outPoint: { txHash, index: 0 }, depType },
  });

  function makeClient(feeRate = 1000n) {
    return {
      addressPrefix: "ckt",
      async getKnownScript(script: ccc.KnownScript) {
        if (script === ccc.KnownScript.Secp256k1Blake160) {
          return { cellDeps: [dep("0x" + "71".repeat(32))] };
        }
        if (script === ccc.KnownScript.XUdt) {
          return { cellDeps: [dep("0x" + "72".repeat(32), "code")] };
        }
        return { cellDeps: [] };
      },
      async getCellDeps(...infos: unknown[]) {
        return infos.flat().map((i) => ccc.CellDep.from((i as { cellDep: ccc.CellDepLike }).cellDep));
      },
      async getFeeRate() {
        return feeRate;
      },
    } as unknown as ccc.Client;
  }

  it("changes with the User Lock args size of the Intention cell", async () => {
    const client = makeClient();
    const shortLock = makeIntention({ userLockArgs: new Uint8Array(20) });
    const longLock = makeIntention({ userLockArgs: new Uint8Array(28) });

    const shortFee = await estimateTimeoutReclaimFee(client, mockConfig, shortLock, 1000n);
    const longFee = await estimateTimeoutReclaimFee(client, mockConfig, longLock, 1000n);

    // Refund output + assumed change output each carry the user lock: +8 args bytes x 2 outputs
    expect(longFee - shortFee).toBe(16n);
  });

  it("changes with xUDT type script / data of the Intention cell", async () => {
    const client = makeClient();
    const ckb = makeIntention({ userLockArgs: new Uint8Array(20) });
    const xudt = makeIntention({ userLockArgs: new Uint8Array(20), xUdtArgs: "0x" + "55".repeat(32) });
    const xudtLongType = makeIntention({
      userLockArgs: new Uint8Array(20),
      xUdtArgs: "0x" + "55".repeat(64),
    });

    const ckbFee = await estimateTimeoutReclaimFee(client, mockConfig, ckb, 1000n);
    const xudtFee = await estimateTimeoutReclaimFee(client, mockConfig, xudt, 1000n);
    const xudtLongFee = await estimateTimeoutReclaimFee(client, mockConfig, xudtLongType, 1000n);

    expect(xudtFee).toBeGreaterThan(ckbFee);
    // Longer xUDT args on the refund output type script
    expect(xudtLongFee - xudtFee).toBe(32n);
  });

  it("does not depend on payload size (payload is not part of the reclaim tx)", async () => {
    const client = makeClient();
    const a = makeIntention({ userLockArgs: new Uint8Array(20), payload: new Uint8Array(4) });
    const b = makeIntention({ userLockArgs: new Uint8Array(20), payload: new Uint8Array(400) });
    expect(await estimateTimeoutReclaimFee(client, mockConfig, a, 1000n)).toBe(
      await estimateTimeoutReclaimFee(client, mockConfig, b, 1000n),
    );
  });

  it("scales with fee rate and uses the client fee rate when omitted", async () => {
    const intention = makeIntention({ userLockArgs: new Uint8Array(20) });
    const base = await estimateTimeoutReclaimFee(makeClient(1000n), mockConfig, intention, 1000n);
    const doubled = await estimateTimeoutReclaimFee(makeClient(1000n), mockConfig, intention, 2000n);
    expect(doubled).toBe(base * 2n);
    const fromClient = await estimateTimeoutReclaimFee(makeClient(3000n), mockConfig, intention);
    expect(fromClient).toBe(base * 3n);
  });

  it("includes extraCellDeps in the estimated size", async () => {
    const client = makeClient();
    const intention = makeIntention({ userLockArgs: new Uint8Array(20) });
    const base = await estimateTimeoutReclaimFee(client, mockConfig, intention, 1000n);
    const withDep = await estimateTimeoutReclaimFee(client, mockConfig, intention, 1000n, [
      { outPoint: { txHash: "0x" + "99".repeat(32), index: 0 }, depType: "code" },
    ]);
    expect(withDep - base).toBe(37n); // CellDep: 32-byte tx hash + 4-byte index + 1-byte dep type
  });

  it("matches the serialized size of the transaction reclaimTimeout builds (plus assumed completion)", async () => {
    const packHeight = 1000n;
    const judgeHeight = 12000n;
    const intention = makeIntention({ userLockArgs: new Uint8Array(28) });
    let captured: ccc.Transaction | undefined;

    const client = attachReclaimCellMocks(
      {
        ...(makeClient() as unknown as Record<string, unknown>),
        async getTransaction() {
          return { transaction: ccc.Transaction.from({}), status: "committed", blockNumber: packHeight };
        },
        async getTipHeader() {
          return { number: judgeHeight, hash: "0x" + "ff".repeat(32) } as ccc.ClientBlockHeader;
        },
        async getHeaderByNumber(height: bigint) {
          return {
            number: height,
            hash: height === packHeight ? "0x" + "aa".repeat(32) : "0x" + "ff".repeat(32),
          } as ccc.ClientBlockHeader;
        },
      },
      intention,
    ) as unknown as ccc.Client;

    const signer = {
      client,
      async getRecommendedAddressObj() {
        return {
          script: ccc.Script.from({
            codeHash: "0x" + "11".repeat(32),
            hashType: "type",
            args: "0x" + "00".repeat(28),
          }),
        };
      },
      async sendTransaction(tx: ccc.Transaction) {
        captured = tx;
        return "0x" + "bb".repeat(32);
      },
    } as unknown as ccc.Signer;

    vi.spyOn(ccc.Transaction.prototype, "completeInputsByCapacity").mockResolvedValue(0n);
    vi.spyOn(ccc.Transaction.prototype, "completeFeeBy").mockResolvedValue([0, false]);

    await reclaimTimeout(signer, mockConfig, intention);
    expect(captured).toBeDefined();

    // Rebuild the assumed conservative completion on top of what reclaimTimeout built
    const tx = captured!.clone();
    const userLock = tx.outputs[0].lock;
    // Drop any User Lock fee input ensureEmbeddedUserLockInput added so the
    // skeleton matches the offline estimate (Intention input only).
    tx.inputs.splice(1);
    tx.witnesses.splice(0);
    for (let i = 0; i < 3; i++) {
      tx.inputs.push(
        ccc.CellInput.from({ previousOutput: { txHash: "0x" + "00".repeat(32), index: i + 1 } }),
      );
    }
    tx.addOutput({ lock: userLock, capacity: userLock.occupiedSize });
    while (tx.witnesses.length < tx.inputs.length) tx.witnesses.push("0x");
    tx.setWitnessArgs(1, ccc.WitnessArgs.from({ lock: ccc.hexFrom(new Uint8Array(65)) }));

    const estimate = await estimateTimeoutReclaimFee(client, mockConfig, intention, 1000n);
    expect(estimate).toBe(tx.estimateFee(1000n));
  });

  it("assumes multiple fee inputs so fragmented wallets are not under-quoted", async () => {
    const client = makeClient();
    const intention = makeIntention({ userLockArgs: new Uint8Array(20) });
    const multiInputFee = await estimateTimeoutReclaimFee(client, mockConfig, intention, 1000n);

    // Reconstruct a 1-fee-input estimate of the same skeleton and confirm we quote more
    const userLock = ccc.Script.from({
      codeHash: "0x" + "11".repeat(32),
      hashType: "type",
      args: "0x" + "00".repeat(20),
    });
    const oneFeeInputTx = await (async () => {
      const tx = ccc.Transaction.from({
        inputs: [{ previousOutput: { txHash: intention.outPoint.txHash, index: 0 } }],
        outputs: [{ lock: userLock, capacity: intention.capacity }],
        outputsData: ["0x"],
      });
      tx.cellDeps.push(
        ccc.CellDep.from({
          outPoint: mockConfig.cidLockDep.outPoint,
          depType: mockConfig.cidLockDep.depType,
        }),
      );
      await tx.addCellDepsOfKnownScripts(client, ccc.KnownScript.Secp256k1Blake160);
      tx.headerDeps.push("0x" + "00".repeat(32), "0x" + "00".repeat(32));
      tx.inputs.push(
        ccc.CellInput.from({ previousOutput: { txHash: "0x" + "00".repeat(32), index: 1 } }),
      );
      tx.addOutput({ lock: userLock, capacity: userLock.occupiedSize });
      while (tx.witnesses.length < tx.inputs.length) tx.witnesses.push("0x");
      tx.setWitnessArgs(1, ccc.WitnessArgs.from({ lock: ccc.hexFrom(new Uint8Array(65)) }));
      return tx;
    })();

    expect(multiInputFee).toBeGreaterThan(oneFeeInputTx.estimateFee(1000n));
  });
});
