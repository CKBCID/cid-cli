import { describe, expect, it, vi } from "vitest";
import { ccc } from "@ckb-ccc/core";
import { decodeIntentionCell, isTimeoutReached } from "../src/query.js";
import {
  buildCompletedIntentionTx,
  buildTimeoutReclaimTx,
  estimateTimeoutReclaimFee,
  reclaimTimeout,
  sendIntention,
} from "../src/index.js";
import { XUDT_CODE_HASH, fromCkbScript } from "../src/utils.js";
import type { CidConfig, IntentionCell } from "../src/types.js";
import {
  feeCell as makeFeeCell,
  FIXTURE_PROCESS_STATE_OUT_POINT,
  intentionOnChain,
  isProcessStateOutPoint,
  knownXUdtInfo,
  mockLiveProcessState,
} from "./reclaim-fixture.js";

const testnetCode = "0x25c29dc317811a6f6f3985a7a9ebc4838bd388d19d0feeecf0bcd60f6c0975bb";
const assets = [
  { symbol: "Data1", script: ccc.Script.from({ codeHash: XUDT_CODE_HASH, hashType: "data1", args: "0x1234" }) },
  ...[
    ["DOSOPEOPLE", "0xbf906d29291d84b5f274a4388e19ef1875dfcdc7179f4a6e6992732f28cdf3dc", "0xc4949ac9b3b322e1b35e87848e8013f69818d7a487bf0e135fc8cb94ba01d9d4"],
    ["STT", "0xa64698de85da2d94cad8853f32e085a53f6bb8e30d1da91ffb9f6d052f132585", "0xd7532c00fd0928bd9c9132e16d827de036d38148319bc2bf47447eb70d39037f"],
    ["BTTT", "0x7f4417b26f803ed049dc1d8cff0d244bad45852fc20ce9282317461f7adcf68d", "0x4836629b460364887cfe2286e8b02b4a8c7f4ad8e5643faea9de89f49449cb6c"],
    ["ABC", "0xc8dad273c2551fcabe9a9a2840daa7a2d858b7b591f1a666596a8e2571da0d7a", "0xc6c701cc09545cff87294c900f8a8d5e5ca02ab4ab6fa407c3338042df03ec0a"],
  ].map(([symbol, args, hash]) => ({
    symbol,
    hash,
    script: ccc.Script.from({ codeHash: testnetCode, hashType: "type", args }),
  })),
];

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

/** Attach getCell / findCellsByLock so reclaimTimeout can ensure a User Lock fee input. */
function withUserLockFeeCells(
  client: Record<string, unknown>,
  intention: IntentionCell,
): Record<string, unknown> {
  const userLock = fromCkbScript(intention.userLock);
  const fee = makeFeeCell(intention, { txHash: "0x" + "55".repeat(32), index: 0 });
  const onChain = intentionOnChain(mockConfig, intention);
  client.getCell = async (outPoint: { txHash: string; index: number | bigint }) => {
    const index = Number(outPoint.index);
    if (
      outPoint.txHash === intention.outPoint.txHash &&
      index === intention.outPoint.index
    ) {
      return onChain;
    }
    if (outPoint.txHash === fee.outPoint.txHash && index === Number(fee.outPoint.index)) {
      return fee;
    }
    return null;
  };
  client.findCellsByLock = async function* (lock: ccc.ScriptLike) {
    if (ccc.Script.from(lock).hash() === userLock.hash()) {
      yield fee;
    }
  };
  client.getCellLive = async (outPoint: { txHash: string; index: number | bigint }) => {
    if (isProcessStateOutPoint(outPoint)) {
      return mockLiveProcessState(intention.processTypeHash);
    }
    const index = Number(outPoint.index);
    if (
      outPoint.txHash === intention.outPoint.txHash &&
      index === intention.outPoint.index
    ) {
      return onChain;
    }
    if (outPoint.txHash === fee.outPoint.txHash && index === Number(fee.outPoint.index)) {
      return fee;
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
    it.each(assets)("sends, decodes and returns change for $symbol", async (asset) => {
      let capturedTx: ccc.Transaction | undefined;
      
      const mockClient = {
        addressPrefix: "ckt",
        async getCellLive(point: ccc.OutPointLike) {
          const outPoint = ccc.OutPoint.from(point);
          expect(outPoint.txHash).toBe("0xaf8b5f1097dcbd4686156ffad14f68827d2423e1c8d187ba193627141aab98fb");
          expect(outPoint.index).toBe(0n);
          return ccc.Cell.from({
            outPoint,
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
        },
        async getFeeRate() {
          return 1000n;
        },
        async getKnownScript(script: ccc.KnownScript) {
          if (script === ccc.KnownScript.XUdt) {
            return knownXUdtInfo(asset.script.hashType === "type" ? "type" : "data1");
          }
          return { cellDeps: [] };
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
          capturedTx = tx;
          return "0x" + "aa".repeat(32);
        },
      } as unknown as ccc.Signer;

      const xudtType = asset.script;
      if ("hash" in asset) expect(xudtType.hash()).toBe(asset.hash);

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

      const args = [
        mockSigner,
        mockConfig,
        "0xaa550aa78a4fc20d91beccf43069edbe0cd487188996e6c9c224fc7798796c16",
        new Uint8Array([1, 2, 3, 4]),
        250_00000000n,
        xUdt,
      ] as const;
      const unsigned = await buildCompletedIntentionTx(...args);
      expect(capturedTx).toBeUndefined();
      await sendIntention(...args);
      expect(capturedTx!.toBytes()).toEqual(unsigned.toBytes());
      
      const live = ccc.Cell.from({
        cellOutput: capturedTx!.outputs[0],
        outputData: capturedTx!.outputsData[0],
        outPoint: { txHash: "0x" + "aa".repeat(32), index: 0 },
      });
      const decoded = await decodeIntentionCell(mockClient, live, "live");
      expect(decoded.xUdt?.typeScript.eq(xudtType)).toBe(true);
      expect(decoded.xUdt?.amount).toBe(xUdt.amount);
      expect(decoded.processTypeHash).toBe("0xaa550aa78a4fc20d91beccf43069edbe0cd487188996e6c9c224fc7798796c16");
      expect(capturedTx!.cellDeps[0].outPoint.txHash).toBe(mockConfig.cidLockDep.outPoint.txHash);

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

    it.each(assets)("returns the exact $symbol script and amount on timeout", async ({ script }) => {
      let capturedTx: ccc.Transaction | undefined;
      const packHeight = 1000n;
      const typed = script.hashType === "type";
      let judgeHeight = typed ? packHeight + 24n : 12000n;
      const stateType = ccc.Script.from({
        codeHash: "0x00000000000000000000000000000000000000000000000000545950455f4944",
        hashType: "type",
        args: "0x" + "12".repeat(32),
      });
      const state = ccc.Cell.from({
        outPoint: { txHash: "0x" + "cd".repeat(32), index: 1 },
        cellOutput: { capacity: 900_00000000n, lock: { ...mockConfig.cidLock, args: "0x" }, type: stateType },
        outputData: "0x10000000080000001900000000000000", // timeout_blocks = 25
      });
      const config = { ...mockConfig, processStateOutPoint: state.outPoint };
      const udtAmount = 123_456_789n;

      const mockIntention: IntentionCell = {
        cell: {} as ccc.Cell,
        outPoint: {
          txHash: "0x" + "aa".repeat(32),
          index: 0,
        },
        processTypeHash: stateType.hash(),
        userLock: {
          codeHash: "0x" + "11".repeat(32),
          hashType: 1,
          args: new Uint8Array([0xaa, 0xbb]),
        },
        payload: new Uint8Array([1, 2, 3, 4]),
        capacity: 250_00000000n,
        xUdt: {
          typeScript: script,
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
          async getKnownScript(known: ccc.KnownScript) {
            if (known === ccc.KnownScript.XUdt) {
              return knownXUdtInfo(typed ? "type" : "data1");
            }
            return { cellDeps: [] };
          },
        },
        mockIntention,
      ) as unknown as ccc.Client;

      {
        const live = mockClient.getCellLive.bind(mockClient);
        mockClient.getCellLive = async (point, ...args) =>
          state.outPoint.eq(ccc.OutPoint.from(point)) ? state : live(point, ...args);
      }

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

      {
        const { processStateOutPoint: _, ...withoutState } = mockConfig;
        await expect(reclaimTimeout(mockSigner, withoutState, mockIntention)).rejects.toThrow("processStateOutPoint");
      }
      if (typed) {
        const unrelated = { ...mockIntention, processTypeHash: "0x" + "44".repeat(32) };
        await expect(isTimeoutReached(mockClient, unrelated, config)).rejects.toThrow("Process state");
        expect(await isTimeoutReached(mockClient, mockIntention, config)).toBe(false);
        const getFee = vi.spyOn(ccc.Transaction.prototype, "getFee")
          .mockImplementationOnce(async function (this: ccc.Transaction) {
            expect(this.cellDeps.some((dep) =>
              dep.depType === "code" && dep.outPoint.eq(state.outPoint)
            )).toBe(true);
            return 1200n;
          });
        try {
          expect(await estimateTimeoutReclaimFee(mockSigner, config, mockIntention)).toBe(1200n);
        } finally {
          getFee.mockRestore();
        }
        await expect(buildTimeoutReclaimTx(mockSigner, config, mockIntention)).rejects.toThrow("need 25 blocks");
        await expect(reclaimTimeout(mockSigner, config, mockIntention)).rejects.toThrow("need 25 blocks");
        expect(capturedTx).toBeUndefined();
        judgeHeight++;
        expect(await isTimeoutReached(mockClient, mockIntention, config)).toBe(true);
      }
      const sign = vi.fn();
      Object.assign(mockSigner, { signTransaction: sign });
      const extraDep = ccc.CellDep.from({
        outPoint: { txHash: "0x" + "ab".repeat(32), index: 0 },
        depType: "code",
      });
      const options = { feeRate: 2000n, extraCellDeps: [extraDep] };
      const unsigned = await buildTimeoutReclaimTx(mockSigner, config, mockIntention, options);
      expect(sign).not.toHaveBeenCalled();
      expect(capturedTx).toBeUndefined();
      expect(unsigned.cellDeps.some((dep) => dep.outPoint.eq(extraDep.outPoint))).toBe(true);
      expect(unsigned.headerDeps).toEqual(["0x" + "aa".repeat(32), "0x" + "ff".repeat(32)]);

      const result = await reclaimTimeout(mockSigner, config, mockIntention, options);
      expect(result.txHash).toBe("0x" + "bb".repeat(32));
      expect(capturedTx!.toBytes()).toEqual(unsigned.toBytes());
      expect(capturedTx!.cellDeps.some((dep) =>
        dep.depType === "code" && dep.outPoint.eq(state.outPoint)
      )).toBe(true);

      // Verify xUDT refund
      expect(capturedTx).toBeDefined();
      expect(capturedTx!.outputs[0].type?.eq(script)).toBe(true);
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
          async getKnownScript(script: ccc.KnownScript) {
            if (script === ccc.KnownScript.XUdt) {
              return knownXUdtInfo("data1");
            }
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
