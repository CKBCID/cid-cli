import { describe, expect, it, vi } from "vitest";
import { ccc } from "@ckb-ccc/core";
import { sendIntention } from "../src/send.js";
import { reclaimTimeout } from "../src/timeout.js";
import { XUDT_CODE_HASH } from "../src/utils.js";
import type { CidConfig, IntentionCell } from "../src/types.js";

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

/** Attach getCell / findCellsByLock so reclaimTimeout can ensure a User Lock fee input. */
function withUserLockFeeCells(
  client: Record<string, unknown>,
  intention: IntentionCell,
): Record<string, unknown> {
  const userLock = ccc.Script.from({
    codeHash: intention.userLock.codeHash,
    hashType: "type",
    args: ccc.hexFrom(intention.userLock.args),
  });
  const feeCell = ccc.Cell.from({
    outPoint: { txHash: "0x" + "55".repeat(32), index: 0 },
    cellOutput: { capacity: 200_000_000_000n, lock: userLock },
    outputData: "0x",
  });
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
    if (outPoint.txHash === feeCell.outPoint.txHash && index === Number(feeCell.outPoint.index)) {
      return feeCell;
    }
    return null;
  };
  client.findCellsByLock = async function* (lock: ccc.ScriptLike) {
    if (ccc.Script.from(lock).hash() === userLock.hash()) {
      yield feeCell;
    }
  };
  client.getCellLive = async (outPoint: { txHash: string; index: number | bigint }) => {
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
    if (outPoint.txHash === feeCell.outPoint.txHash && index === Number(feeCell.outPoint.index)) {
      return feeCell;
    }
    return undefined;
  };
  return client;
}

/**
 * Tests that exercise real sendIntention/reclaimTimeout transaction assembly
 * by mocking client/signer to simulate collected inputs and verifying outputs.
 */
describe("Real transaction assembly", () => {
  describe("sendIntention xUDT change output", () => {
    it("creates UDT change output when inputs > outputs", async () => {
      let capturedTx: ccc.Transaction | undefined;
      
      const mockClient = {
        addressPrefix: "ckt",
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
          capturedTx = tx;
          return "0x" + "aa".repeat(32);
        },
      } as unknown as ccc.Signer;

      const xudtType = ccc.Script.from({
        codeHash: XUDT_CODE_HASH,
        hashType: "data1",
        args: "0x1234",
      });

      // Spy on transaction methods to simulate UDT collection
      vi.spyOn(ccc.Transaction.prototype, "addCellDepsOfKnownScripts").mockResolvedValue();
      vi.spyOn(ccc.Transaction.prototype, "completeInputsByUdt").mockResolvedValue(2); // Collected 2 cells
      vi.spyOn(ccc.Transaction.prototype, "getInputsUdtBalance").mockResolvedValue(2000000n); // Collected 2M
      vi.spyOn(ccc.Transaction.prototype, "completeInputsByCapacity").mockResolvedValue(1);
      vi.spyOn(ccc.Transaction.prototype, "completeFeeBy").mockResolvedValue();

      // Real getOutputsUdtBalance implementation
      const originalGetOutputsUdtBalance = ccc.Transaction.prototype.getOutputsUdtBalance;
      vi.spyOn(ccc.Transaction.prototype, "getOutputsUdtBalance").mockImplementation(function (this: ccc.Transaction, type: ccc.ScriptLike) {
        return originalGetOutputsUdtBalance.call(this, type);
      });

      const xUdt = {
        typeScript: xudtType,
        amount: 1000000n, // Need 1M
      };

      await sendIntention(
        mockSigner,
        mockConfig,
        "0x" + "42".repeat(32),
        new Uint8Array([1, 2, 3, 4]),
        250_00000000n,
        xUdt,
      );

      // Verify transaction was captured
      expect(capturedTx).toBeDefined();
      
      // Verify UDT outputs: should have Intention (1M) + change (1M)
      const udtOutputs = capturedTx!.outputs.filter((o) => 
        o.type && ccc.Script.from(o.type).eq(xudtType)
      );
      
      expect(udtOutputs.length).toBeGreaterThanOrEqual(2); // Intention + change
      
      // Verify total UDT amount in outputs equals inputs
      let totalOutputUdt = 0n;
      for (let i = 0; i < capturedTx!.outputs.length; i++) {
        const output = capturedTx!.outputs[i];
        if (output.type && ccc.Script.from(output.type).eq(xudtType)) {
          const data = ccc.bytesFrom(capturedTx!.outputsData[i]);
          let amount = 0n;
          for (let j = 0; j < 16 && j < data.length; j++) {
            amount |= BigInt(data[j]) << BigInt(j * 8);
          }
          totalOutputUdt += amount;
        }
      }
      
      expect(totalOutputUdt).toBe(2000000n); // Should match collected input
    });
  });

  describe("reclaimTimeout assembly", () => {
    it("adds pack and judge header deps", async () => {
      let capturedTx: ccc.Transaction | undefined;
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
        capacity: 250_00000000n,
        status: "live",
      };

      const mockClient = withUserLockFeeCells(
        {
          addressPrefix: "ckt",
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
          async getHeaderByNumber(height: bigint) {
            if (height === packHeight) {
              return { number: packHeight, hash: "0x" + "aa".repeat(32) };
            } else if (height === judgeHeight) {
              return { number: judgeHeight, hash: "0x" + "ff".repeat(32) };
            }
            return undefined;
          },
          async getHeaderByNumberNoCache(height: bigint) {
            if (height === packHeight) {
              return { number: packHeight, hash: "0x" + "aa".repeat(32) };
            }
            return undefined;
          },
          async getKnownScript() {
            return { cellDeps: [] };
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
          return "0x" + "bb".repeat(32);
        },
      } as unknown as ccc.Signer;

      vi.spyOn(ccc.Transaction.prototype, "addCellDepsOfKnownScripts").mockResolvedValue();
      vi.spyOn(ccc.Transaction.prototype, "completeInputsByCapacity").mockResolvedValue(1);
      vi.spyOn(ccc.Transaction.prototype, "completeFeeBy").mockResolvedValue();

      await reclaimTimeout(mockSigner, mockConfig, mockIntention);

      // Verify headers
      expect(capturedTx).toBeDefined();
      expect(capturedTx!.headerDeps.length).toBe(2);
      expect(capturedTx!.headerDeps[0]).toBe("0x" + "aa".repeat(32)); // Pack
      expect(capturedTx!.headerDeps[1]).toBe("0x" + "ff".repeat(32)); // Judge
      
      // Verify refund output to user lock
      expect(capturedTx!.outputs.length).toBeGreaterThanOrEqual(1);
      const refundOutput = capturedTx!.outputs[0];
      expect(refundOutput.capacity).toBe(250_00000000n); // Exact refund
    });

    it("creates xUDT refund with exact amount", async () => {
      let capturedTx: ccc.Transaction | undefined;
      const packHeight = 1000n;
      const judgeHeight = 12000n;
      const udtAmount = 1000000n;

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
        capacity: 250_00000000n,
        xUdt: {
          typeScript: ccc.Script.from({
            codeHash: XUDT_CODE_HASH,
            hashType: "data1",
            args: "0x1234",
          }),
          amount: udtAmount,
        },
        status: "live",
      };

      const mockClient = withUserLockFeeCells(
        {
          addressPrefix: "ckt",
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
          async getHeaderByNumber(height: bigint) {
            if (height === packHeight) {
              return { number: packHeight, hash: "0x" + "aa".repeat(32) };
            } else if (height === judgeHeight) {
              return { number: judgeHeight, hash: "0x" + "ff".repeat(32) };
            }
            return undefined;
          },
          async getHeaderByNumberNoCache(height: bigint) {
            if (height === packHeight) {
              return { number: packHeight, hash: "0x" + "aa".repeat(32) };
            }
            return undefined;
          },
          async getKnownScript() {
            return { cellDeps: [] };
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
          return "0x" + "bb".repeat(32);
        },
      } as unknown as ccc.Signer;

      vi.spyOn(ccc.Transaction.prototype, "addCellDepsOfKnownScripts").mockResolvedValue();
      vi.spyOn(ccc.Transaction.prototype, "completeInputsByCapacity").mockResolvedValue(1);
      vi.spyOn(ccc.Transaction.prototype, "completeFeeBy").mockResolvedValue();

      await reclaimTimeout(mockSigner, mockConfig, mockIntention);

      // Verify xUDT refund
      expect(capturedTx).toBeDefined();
      const refundData = capturedTx!.outputsData[0];
      const dataBytes = ccc.bytesFrom(refundData);
      
      let amount = 0n;
      for (let i = 0; i < 16 && i < dataBytes.length; i++) {
        amount |= BigInt(dataBytes[i]) << BigInt(i * 8);
      }
      
      expect(amount).toBe(udtAmount); // Exact UDT amount preserved
    });

    it("adds CID lock and xUDT cell deps", async () => {
      let capturedTx: ccc.Transaction | undefined;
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
        capacity: 250_00000000n,
        xUdt: {
          typeScript: ccc.Script.from({
            codeHash: XUDT_CODE_HASH,
            hashType: "data1",
            args: "0x1234",
          }),
          amount: 1000000n,
        },
        status: "live",
      };

      const mockClient = withUserLockFeeCells(
        {
          addressPrefix: "ckt",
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
          async getHeaderByNumber(height: bigint) {
            if (height === packHeight) {
              return { number: packHeight, hash: "0x" + "aa".repeat(32) };
            } else if (height === judgeHeight) {
              return { number: judgeHeight, hash: "0x" + "ff".repeat(32) };
            }
            return undefined;
          },
          async getHeaderByNumberNoCache(height: bigint) {
            if (height === packHeight) {
              return { number: packHeight, hash: "0x" + "aa".repeat(32) };
            }
            return undefined;
          },
          async getKnownScript() {
            return { cellDeps: [] };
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
          return "0x" + "bb".repeat(32);
        },
      } as unknown as ccc.Signer;

      const addCellDepsOfKnownScriptsCalls: ccc.KnownScript[] = [];
      vi.spyOn(ccc.Transaction.prototype, "addCellDepsOfKnownScripts").mockImplementation(
        async function (this: ccc.Transaction, _client: ccc.Client, ...scripts: ccc.KnownScript[]) {
          addCellDepsOfKnownScriptsCalls.push(...scripts);
        }
      );
      vi.spyOn(ccc.Transaction.prototype, "completeInputsByCapacity").mockResolvedValue(1);
      vi.spyOn(ccc.Transaction.prototype, "completeFeeBy").mockResolvedValue();

      await reclaimTimeout(mockSigner, mockConfig, mockIntention);

      // Verify cell deps include XUdt and Secp256k1Blake160
      expect(addCellDepsOfKnownScriptsCalls).toContain(ccc.KnownScript.XUdt);
      expect(addCellDepsOfKnownScriptsCalls).toContain(ccc.KnownScript.Secp256k1Blake160);
      
      // Verify CID lock dep is added
      expect(capturedTx).toBeDefined();
      expect(capturedTx!.cellDeps.length).toBeGreaterThanOrEqual(1);
    });
  });
});
