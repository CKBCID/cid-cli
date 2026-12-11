import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildLockArgs,
  buildUnsignedTxSkeleton,
  parseDepIndex,
} from "../src/ckb/intention-tx.js";
import { SCRIPT_HASH_TYPE, scriptFromJson } from "@ckb-cid/intention";
import {
  PLUGIN_ID,
  blindboxPayloadFromJson,
  encodeBlindboxPayload,
} from "@ckb-cid/payload-blindbox";
import { buildProgram } from "../src/index.js";

const repoRoot = resolve(fileURLToPath(new URL(".", import.meta.url)), "../../..");

describe("parseDepIndex", () => {
  it("parses hex and decimal cell_dep indexes", () => {
    expect(parseDepIndex("0x1")).toBe(1);
    expect(parseDepIndex("0x10")).toBe(16);
    expect(parseDepIndex(1)).toBe(1);
    expect(parseDepIndex("1")).toBe(1);
  });
});

describe("unsigned-tx cidLockDep.index", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("preserves hex index 0x1 as outPoint index 0x1 in the skeleton", () => {
    const userLock = scriptFromJson({
      code_hash: "0x" + "11".repeat(32),
      hash_type: SCRIPT_HASH_TYPE.type,
      args: "0x" + "22".repeat(20),
    });
    const payloadData = encodeBlindboxPayload(
      blindboxPayloadFromJson({
        beneficiary: {
          code_hash: "0x" + "ab".repeat(32),
          hash_type: "type",
          args: "0x01020304",
        },
        box_out_point: {
          tx_hash: "0x" + "cd".repeat(32),
          index: 7,
        },
      }),
    );

    const encoded = buildLockArgs({
      processTypeHash: "0x" + "42".repeat(32),
      userLock,
      payloadData,
      cidLock: {
        codeHash: "0xf3f8a56c2594030f99f05b09ff1b6a1b07e6e07ed04309c1c4e246561faad326",
        hashType: "type",
      },
      intentionCapacity: 60000000000n,
      plugin: PLUGIN_ID,
    });

    const skeleton = buildUnsignedTxSkeleton({
      encoded,
      cidLockDep: {
        txHash: "0x" + "48".repeat(32),
        index: parseDepIndex("0x1"),
      },
    }) as {
      cellDeps: Array<{ outPoint: { index: string }; depType: string }>;
    };

    expect(parseDepIndex("0x1")).toBe(1);
    expect(Number.parseInt("0x1", 10)).toBe(0);
    expect(skeleton.cellDeps).toHaveLength(1);
    expect(skeleton.cellDeps[0]!.outPoint.index).toBe("0x1");
  });

  it("CLI unsigned-tx encode keeps hex cidLockDep.index from config", async () => {
    // Encode blindbox payload separately (using the library in test, not in CLI)
    const payloadData = encodeBlindboxPayload(
      blindboxPayloadFromJson({
        beneficiary: {
          code_hash: "0x" + "ab".repeat(32),
          hash_type: "type",
          args: "0x01020304",
        },
        box_out_point: {
          tx_hash: "0x" + "cd".repeat(32),
          index: 7,
        },
      }),
    );
    
    const dir = mkdtempSync(join(tmpdir(), "cid-dep-"));
    const configPath = join(dir, "config.yaml");
    writeFileSync(
      configPath,
      `network: testnet
rpcUrl: https://testnet.ckb.dev/rpc
cidLock:
  codeHash: "0xf3f8a56c2594030f99f05b09ff1b6a1b07e6e07ed04309c1c4e246561faad326"
  hashType: type
cidLockDep:
  txHash: "0x48ee645be85d43c1b531b43c857c2792ea275c471df58a51066e0adddf7a9e73"
  index: "0x1"
processTypeHash: "0x0000000000000000000000000000000000000000000000000000000000000042"
intentionCapacity: "60000000000"
`,
    );

    const chunks: string[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation(((chunk: string | Uint8Array) => {
      chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      return true;
    }) as typeof process.stdout.write);

    const program = buildProgram();
    program.exitOverride();
    
    const { bytesToHex } = await import("@ckb-cid/intention");
    
    await program.parseAsync([
      "node",
      "cid",
      "--config",
      configPath,
      "--json",
      "intention",
      "encode",
      "--output",
      "unsigned-tx",
      "--user-lock",
      resolve(repoRoot, "fixtures/blindbox-encode/user-lock.json"),
      "--payload-hex",
      bytesToHex(payloadData),
    ]);

    const parsed = JSON.parse(chunks.join("")) as {
      transaction: { cellDeps: Array<{ outPoint: { index: string; txHash: string } }> };
    };
    expect(parsed.transaction.cellDeps).toHaveLength(1);
    expect(parsed.transaction.cellDeps[0]!.outPoint.index).toBe("0x1");
    expect(parsed.transaction.cellDeps[0]!.outPoint.txHash).toBe(
      "0x48ee645be85d43c1b531b43c857c2792ea275c471df58a51066e0adddf7a9e73",
    );
  });
});
