import { describe, expect, it } from "vitest";
import { ccc } from "@ckb-ccc/core";
import { classifySettlementHop } from "../src/query.js";
import type { CidConfig } from "../src/types.js";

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

/**
 * Tests for settlement hop classification.
 * Covers digest_ok, digest_incompatible, timeout_burn detection.
 */
describe("Settlement classification", () => {
  describe("digest_ok settlement", () => {
    it("detects Process Type ID in both inputs and outputs", async () => {
      // Create a realistic TYPE_ID type script with arbitrary args
      const processType = ccc.Script.from({
        codeHash: "0x00000000000000000000000000000000000000000000000000545950455f4944",
        hashType: "type",
        args: "0x" + "aa".repeat(32) + "00000000", // Realistic TYPE_ID args: first input outpoint hash + index
      });

      // processTypeHash is the HASH of the TYPE_ID type script, not its args
      const processTypeHash = processType.hash();

      const userLock = {
        codeHash: "0x" + "11".repeat(32),
        hashType: 1,
        args: new Uint8Array([0xaa, 0xbb]),
      };

      // Spending tx with Process Type ID in inputs and outputs (digest_ok)
      const spendingTx = ccc.Transaction.from({
        inputs: [],
        outputs: [
          {
            capacity: "0x0",
            lock: ccc.Script.from({ codeHash: "0x" + "ff".repeat(32), hashType: "type", args: "0x" }),
            type: processType,
          },
        ],
        outputsData: ["0x"],
      });

      // Mock client to simulate fetching input cells
      const mockInputCells = [
        // Intention cell
        {
          cellOutput: {
            capacity: "0x0",
            lock: ccc.Script.from({
              codeHash: mockConfig.cidLock.codeHash,
              hashType: mockConfig.cidLock.hashType,
              args: processTypeHash + "00".repeat(50),
            }),
          },
          data: "0x",
        },
        // Process cell
        {
          cellOutput: {
            capacity: "0x0",
            lock: ccc.Script.from({ codeHash: "0x" + "ff".repeat(32), hashType: "type", args: "0x" }),
            type: processType,
          },
          data: "0x",
        },
      ];

      const mockClient = {
        addressPrefix: "ckt",
      } as unknown as ccc.Client;

      // Add dummy inputs to test with
      spendingTx.inputs.push(
        ccc.CellInput.from({
          previousOutput: { txHash: "0x" + "aa".repeat(32), index: 0 },
          since: "0x0",
        }),
        ccc.CellInput.from({
          previousOutput: { txHash: "0x" + "bb".repeat(32), index: 0 },
          since: "0x0",
        }),
      );

      // Inject mock cells via input.getCell (after inputs are in the array)
      let inputIndex = 0;
      for (const input of spendingTx.inputs) {
        (input as any).getCell = async () => mockInputCells[inputIndex++];
      }

      const hop = await classifySettlementHop(
        mockClient,
        spendingTx,
        userLock,
        processTypeHash,
      );

      expect(hop).toBe("digest_ok");
    });
  });

  describe("digest_incompatible settlement", () => {
    it("detects refund without Process pair and User Lock absent from inputs", async () => {
      // Create a realistic TYPE_ID type script
      const processType = ccc.Script.from({
        codeHash: "0x00000000000000000000000000000000000000000000000000545950455f4944",
        hashType: "type",
        args: "0x" + "aa".repeat(32) + "00000000",
      });

      // processTypeHash is the hash of the TYPE_ID type script
      const processTypeHash = processType.hash();

      const userLock = {
        codeHash: "0x" + "11".repeat(32),
        hashType: 1,
        args: new Uint8Array([0xaa, 0xbb]),
      };

      const userLockScript = ccc.Script.from({
        codeHash: userLock.codeHash,
        hashType: "type",
        args: ccc.hexFrom(userLock.args),
      });

      // Spending tx with refund but no Process Type ID and no User Lock in inputs
      const spendingTx = ccc.Transaction.from({
        inputs: [],
        outputs: [
          {
            capacity: "0x0",
            lock: userLockScript, // Refund to user
          },
        ],
        outputsData: ["0x"],
      });

      // Mock input cells - only Intention cell
      const mockInputCells = [
        {
          cellOutput: {
            capacity: "0x0",
            lock: ccc.Script.from({
              codeHash: mockConfig.cidLock.codeHash,
              hashType: mockConfig.cidLock.hashType,
              args: processTypeHash + "00".repeat(50),
            }),
          },
          data: "0x",
        },
      ];

      let inputIndex = 0;
      const mockClient = {
        addressPrefix: "ckt",
      } as unknown as ccc.Client;

      spendingTx.inputs.push(
        ccc.CellInput.from({
          previousOutput: { txHash: "0x" + "aa".repeat(32), index: 0 },
          since: "0x0",
        }),
      );

      for (const input of spendingTx.inputs) {
        (input as any).getCell = async () => mockInputCells[inputIndex++];
      }

      const hop = await classifySettlementHop(
        mockClient,
        spendingTx,
        userLock,
        processTypeHash,
      );

      expect(hop).toBe("digest_incompatible");
    });
  });

  describe("timeout_burn settlement", () => {
    it("detects User Lock in inputs with refund", async () => {
      // Create a realistic TYPE_ID type script
      const processType = ccc.Script.from({
        codeHash: "0x00000000000000000000000000000000000000000000000000545950455f4944",
        hashType: "type",
        args: "0x" + "aa".repeat(32) + "00000000",
      });

      // processTypeHash is the hash of the TYPE_ID type script
      const processTypeHash = processType.hash();

      const userLock = {
        codeHash: "0x" + "11".repeat(32),
        hashType: 1,
        args: new Uint8Array([0xaa, 0xbb]),
      };

      const userLockScript = ccc.Script.from({
        codeHash: userLock.codeHash,
        hashType: "type",
        args: ccc.hexFrom(userLock.args),
      });

      // Spending tx with User Lock in inputs (timeout reclaim)
      const spendingTx = ccc.Transaction.from({
        inputs: [],
        outputs: [
          {
            capacity: "0x0",
            lock: userLockScript, // Refund to user
          },
        ],
        outputsData: ["0x"],
      });

      // Mock input cells - Intention cell + User Lock cell
      const mockInputCells = [
        {
          cellOutput: {
            capacity: "0x0",
            lock: ccc.Script.from({
              codeHash: mockConfig.cidLock.codeHash,
              hashType: mockConfig.cidLock.hashType,
              args: processTypeHash + "00".repeat(50),
            }),
          },
          data: "0x",
        },
        {
          cellOutput: {
            capacity: "0x0",
            lock: userLockScript, // User Lock in inputs!
          },
          data: "0x",
        },
      ];

      let inputIndex = 0;
      const mockClient = {
        addressPrefix: "ckt",
      } as unknown as ccc.Client;

      spendingTx.inputs.push(
        ccc.CellInput.from({
          previousOutput: { txHash: "0x" + "aa".repeat(32), index: 0 },
          since: "0x0",
        }),
        ccc.CellInput.from({
          previousOutput: { txHash: "0x" + "dd".repeat(32), index: 0 },
          since: "0x0",
        }),
      );

      for (const input of spendingTx.inputs) {
        (input as any).getCell = async () => mockInputCells[inputIndex++];
      }

      const hop = await classifySettlementHop(
        mockClient,
        spendingTx,
        userLock,
        processTypeHash,
      );

      expect(hop).toBe("timeout_burn");
    });
  });

  describe("Process type script hash matching", () => {
    it("matches Process Type ID by script hash, not args", async () => {
      // Create the CORRECT Process TYPE_ID type script
      const correctProcessType = ccc.Script.from({
        codeHash: "0x00000000000000000000000000000000000000000000000000545950455f4944",
        hashType: "type",
        args: "0x" + "aa".repeat(32) + "00000000",
      });

      // processTypeHash is the hash of this TYPE_ID type script
      const processTypeHash = correctProcessType.hash();

      // Create a WRONG Process TYPE_ID type script with different args
      const wrongProcessType = ccc.Script.from({
        codeHash: "0x00000000000000000000000000000000000000000000000000545950455f4944",
        hashType: "type",
        args: "0x" + "ff".repeat(32) + "00000000", // Different args → different script hash
      });

      const userLock = {
        codeHash: "0x" + "11".repeat(32),
        hashType: 1,
        args: new Uint8Array([0xaa, 0xbb]),
      };

      const userLockScript = ccc.Script.from({
        codeHash: userLock.codeHash,
        hashType: "type",
        args: ccc.hexFrom(userLock.args),
      });

      // Spending tx with WRONG Process Type ID (not matching processTypeHash)
      const spendingTx = ccc.Transaction.from({
        inputs: [],
        outputs: [
          {
            capacity: "0x0",
            lock: userLockScript, // Refund
          },
        ],
        outputsData: ["0x"],
      });

      // Mock input cells - Intention + wrong Process
      const mockInputCells = [
        {
          cellOutput: {
            capacity: "0x0",
            lock: ccc.Script.from({
              codeHash: mockConfig.cidLock.codeHash,
              hashType: mockConfig.cidLock.hashType,
              args: processTypeHash + "00".repeat(50),
            }),
          },
          data: "0x",
        },
        {
          cellOutput: {
            capacity: "0x0",
            lock: ccc.Script.from({ codeHash: "0x" + "ff".repeat(32), hashType: "type", args: "0x" }),
            type: wrongProcessType, // Wrong hash
          },
          data: "0x",
        },
      ];

      let inputIndex = 0;
      const mockClient = {
        addressPrefix: "ckt",
      } as unknown as ccc.Client;

      spendingTx.inputs.push(
        ccc.CellInput.from({
          previousOutput: { txHash: "0x" + "aa".repeat(32), index: 0 },
          since: "0x0",
        }),
        ccc.CellInput.from({
          previousOutput: { txHash: "0x" + "bb".repeat(32), index: 0 },
          since: "0x0",
        }),
      );

      for (const input of spendingTx.inputs) {
        (input as any).getCell = async () => mockInputCells[inputIndex++];
      }

      const hop = await classifySettlementHop(
        mockClient,
        spendingTx,
        userLock,
        processTypeHash,
      );

      // Should be digest_incompatible (refund without matching Process)
      expect(hop).toBe("digest_incompatible");
    });
  });
});
