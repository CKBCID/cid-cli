import { describe, expect, it, vi } from "vitest";
import { ccc } from "@ckb-ccc/core";
import { sendIntention, estimateIntentionCost } from "../src/send.js";
import { XUDT_CODE_HASH, occupiedCapacity, toCkbScript } from "../src/utils.js";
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
    const signer = createMockSigner();
    const processTypeHash = "0x" + "42".repeat(32);
    const payload = new Uint8Array([1, 2, 3, 4]);

    // Old implementation used: new Uint8Array(32 + payload.length + 100)
    // which added 100 bytes of unnecessary padding
    // For 4-byte payload: 32 + 4 + 100 = 136 byte args
    // With typical lock overhead, this gave occupied ~ 220+ CKB

    // The implementation uses actual encodeCidArgs with the signer's real user lock

    // The fix: estimate should now use realistic encoding, not inflated padding
    // Verify estimate accepts a reasonable capacity (200 CKB)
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

    // Use realistic capacity: occupied is ~228 CKB, so use 250 CKB to be safe
    const capacity = 250_00000000n;

    // Should not throw for xUDT with sufficient capacity
    await expect(
      estimateIntentionCost(signer, mockConfig, processTypeHash, payload, capacity, xUdt),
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

describe("estimateIntentionCost boundary agrees with sendIntention", () => {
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
      async getKnownScript() {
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

describe("estimateIntentionCost fee rate", () => {
  const processTypeHash = "0x" + "42".repeat(32);
  const payload = new Uint8Array([1, 2, 3, 4]);
  const capacity = 250_00000000n;

  function createSignerWithFeeRate(feeRate: bigint | Error) {
    const getFeeRate = vi.fn(async () => {
      if (feeRate instanceof Error) throw feeRate;
      return feeRate;
    });
    const signer = {
      client: {
        addressPrefix: "ckt",
        getFeeRate,
        async getKnownScript() {
          return { cellDeps: [] };
        },
        async getCellDeps() {
          return [];
        },
      } as unknown as ccc.Client,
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
    return { signer, getFeeRate };
  }

  it("uses the client network fee rate when feeRate is omitted", async () => {
    const { signer, getFeeRate } = createSignerWithFeeRate(3000n);
    const omitted = await estimateIntentionCost(signer, mockConfig, processTypeHash, payload, capacity);
    expect(getFeeRate).toHaveBeenCalled();

    const explicit3000 = await estimateIntentionCost(
      signer, mockConfig, processTypeHash, payload, capacity, undefined, 3000n,
    );
    const explicit1000 = await estimateIntentionCost(
      signer, mockConfig, processTypeHash, payload, capacity, undefined, 1000n,
    );
    expect(omitted).toBe(explicit3000);
    expect(omitted).toBeGreaterThan(explicit1000);
    // Same skeleton: only the fee term differs with rate
    const userLock = (await signer.getRecommendedAddressObj()).script;
    const changeMin = occupiedCapacity(userLock, undefined, 0);
    const fee3000 = omitted - capacity - changeMin;
    const fee1000 = explicit1000 - capacity - changeMin;
    expect(fee1000).toBeGreaterThan(0n);
    // Ceiling in estimateFee prevents an exact 3x, but fee must scale with rate
    expect(fee3000).toBeGreaterThan(fee1000 * 2n);
    expect(fee3000).toBeLessThanOrEqual(fee1000 * 3n + 2n);
  });

  it("does not query the client fee rate when feeRate is given", async () => {
    const { signer, getFeeRate } = createSignerWithFeeRate(3000n);
    await estimateIntentionCost(signer, mockConfig, processTypeHash, payload, capacity, undefined, 2000n);
    expect(getFeeRate).not.toHaveBeenCalled();
  });

  it("propagates client fee rate errors instead of falling back", async () => {
    const { signer } = createSignerWithFeeRate(new Error("RPC unavailable"));
    await expect(
      estimateIntentionCost(signer, mockConfig, processTypeHash, payload, capacity),
    ).rejects.toThrow("RPC unavailable");
  });

  it("scales with payload size (large payload increases the estimate)", async () => {
    const { signer } = createSignerWithFeeRate(1000n);
    // Large payloads inflate Intention lock args / occupied capacity; use ample CKB
    const largeCapacity = 500_000_000_000n;
    const small = await estimateIntentionCost(
      signer, mockConfig, processTypeHash, new Uint8Array(4), largeCapacity, undefined, 1000n,
    );
    const large = await estimateIntentionCost(
      signer, mockConfig, processTypeHash, new Uint8Array(2000), largeCapacity, undefined, 1000n,
    );
    expect(large).toBeGreaterThan(small);
  });

  it("includes xUDT change in the estimated size", async () => {
    const { signer } = createSignerWithFeeRate(1000n);
    const xUdt = {
      typeScript: ccc.Script.from({
        codeHash: XUDT_CODE_HASH,
        hashType: "data1",
        args: "0x" + "77".repeat(32),
      }),
      amount: 1000000n,
    };
    vi.spyOn(ccc.Transaction.prototype, "addCellDepsOfKnownScripts").mockResolvedValue();
    const ckbOnly = await estimateIntentionCost(
      signer, mockConfig, processTypeHash, payload, capacity, undefined, 1000n,
    );
    const withXudt = await estimateIntentionCost(
      signer, mockConfig, processTypeHash, payload, capacity, xUdt, 1000n,
    );
    expect(withXudt).toBeGreaterThan(ckbOnly);
  });
});
