import { describe, expect, it, vi } from "vitest";
import {
  SCRIPT_HASH_TYPE,
  bytesToHex,
  createCidArgs,
  encodeCidArgs,
  hexToBytes,
  scriptFromJson,
} from "@ckb-cid/intention";
import { DEFAULT_TESTNET_CID_LOCK, type CidConfig } from "../src/config.js";
import { queryIntentionStatus } from "../src/ckb/status.js";

const processTypeHash = "0x" + "42".repeat(32);
const userLock = scriptFromJson({
  code_hash: "0x" + "11".repeat(32),
  hash_type: SCRIPT_HASH_TYPE.type,
  args: "0x" + "22".repeat(20),
});
const cidArgs = bytesToHex(
  encodeCidArgs(
    createCidArgs({
      processTypeHash: hexToBytes(processTypeHash),
      userLock,
      payloadData: new Uint8Array([1, 2, 3]),
    }),
  ),
);

const config: CidConfig = {
  network: "testnet",
  rpcUrl: "https://example.invalid/rpc",
  cidLock: DEFAULT_TESTNET_CID_LOCK,
};

const txHash = "0x" + "cd".repeat(32);

function mockFetch(lock: { code_hash: string; hash_type: string; args: string }, liveStatus = "live") {
  return vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    if (body.method === "get_transaction") {
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          result: {
            transaction: {
              hash: txHash,
              outputs: [{ lock }],
              outputs_data: ["0x"],
            },
            tx_status: { status: "committed", block_number: "0x10" },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (body.method === "get_live_cell") {
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { status: liveStatus } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response(
      JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -1, message: `unexpected ${body.method}` } }),
      { status: 200 },
    );
  }) as typeof fetch;
}

describe("intention status CID classification", () => {
  it("reports live Intention only when cidLock matches and args decode", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = mockFetch({
      code_hash: DEFAULT_TESTNET_CID_LOCK.codeHash,
      hash_type: DEFAULT_TESTNET_CID_LOCK.hashType,
      args: cidArgs,
    });
    try {
      const result = await queryIntentionStatus(config, `${txHash}/0`);
      expect(result.lifecycle).toBe("live");
      expect(result.intention).toBeDefined();
      expect(result.notes.some((n) => /awaiting digest/i.test(n))).toBe(true);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("does not classify a live non-CID lock as an Intention", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = mockFetch({
      code_hash: "0x" + "99".repeat(32),
      hash_type: "type",
      args: "0x" + "11".repeat(20),
    });
    try {
      const result = await queryIntentionStatus(config, `${txHash}/0`);
      expect(result.lifecycle).toBe("ambiguous");
      expect(result.intention).toBeUndefined();
      expect(result.notes.some((n) => /awaiting digest/i.test(n))).toBe(false);
      expect(result.notes.some((n) => /not a valid CID Intention/i.test(n))).toBe(true);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("does not classify CID lock with undecodable args as an Intention", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = mockFetch({
      code_hash: DEFAULT_TESTNET_CID_LOCK.codeHash,
      hash_type: DEFAULT_TESTNET_CID_LOCK.hashType,
      args: "0xdead",
    });
    try {
      const result = await queryIntentionStatus(config, `${txHash}/0`);
      expect(result.lifecycle).toBe("ambiguous");
      expect(result.intention).toBeUndefined();
      expect(result.notes.some((n) => /awaiting digest/i.test(n))).toBe(false);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
