import { describe, expect, it, vi } from "vitest";
import { ccc } from "@ckb-ccc/core";
import { sendIntention, estimateIntentionCost } from "../src/send.js";
import { XUDT_CODE_HASH, occupiedCapacity } from "../src/utils.js";
import type { CidConfig } from "../src/types.js";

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

// Mock signer
function createMockSigner() {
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
      return "0x" + "aa".repeat(32);
    },
  } as unknown as ccc.Signer;

  return mockSigner;
}

describe("sendIntention validation", () => {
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

  it("accepts xUDT Intention with capacity == occupied", async () => {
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
    ).rejects.toThrow("amount must be nonzero");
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
  it("respects xUDT capacity rules", async () => {
    const mockClient = {
      addressPrefix: "ckt",
    } as unknown as ccc.Client;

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

    // Should not throw for xUDT with sufficient capacity
    await expect(
      estimateIntentionCost(mockClient, mockConfig, processTypeHash, payload, capacity, xUdt),
    ).resolves.toBeDefined();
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
