import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { buildProgram } from "../src/index.js";
import { exampleConfigYaml, requireProcessTypeHashForSend } from "../src/config.js";
import { bytesToHex } from "@ckb-cid/intention";
import {
  blindboxPayloadFromJson,
  encodeBlindboxPayload,
} from "@ckb-cid/payload-blindbox";

const repoRoot = resolve(fileURLToPath(new URL(".", import.meta.url)), "../../..");

// Pre-encode a sample payload for testing
const samplePayloadHex = bytesToHex(
  encodeBlindboxPayload(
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
  ),
);

const sendArgs = (configPath: string) => [
  "node",
  "cid",
  "--config",
  configPath,
  "intention",
  "send",
  "--payload-hex",
  samplePayloadHex,
];

describe("requireProcessTypeHashForSend", () => {
  it("accepts a non-zero 32-byte hash with 0x or 0X prefix", () => {
    const body = "42".repeat(32);
    expect(requireProcessTypeHashForSend(`0x${body}`)).toBe(`0x${body}`);
    expect(requireProcessTypeHashForSend(`0X${body}`)).toBe(`0x${body}`);
  });

  it("rejects missing, malformed, and all-zero hashes", () => {
    expect(() => requireProcessTypeHashForSend(undefined)).toThrow(/required/i);
    expect(() => requireProcessTypeHashForSend("0xdead")).toThrow(/32-byte hex/i);
    expect(() => requireProcessTypeHashForSend("0X" + "00".repeat(32))).toThrow(/all-zero/i);
    expect(() => requireProcessTypeHashForSend("0x" + "00".repeat(32))).toThrow(/all-zero/i);
  });
});

describe("intention send processTypeHash guards", () => {
  it("rejects the shipped examples/config.yaml before reading a private key", async () => {
    delete process.env.CID_INTENTION_PRIVKEY;
    // Example must not ship an active placeholder hash.
    const example = readFileSync(resolve(repoRoot, "examples/config.yaml"), "utf8");
    expect(example).toMatch(/#\s*processTypeHash:/);
    expect(example).not.toMatch(/^processTypeHash:/m);

    const program = buildProgram();
    program.exitOverride();
    await expect(
      program.parseAsync(sendArgs(resolve(repoRoot, "examples/config.yaml"))),
    ).rejects.toThrow(/process type hash required/i);
  });

  it("rejects an all-zero processTypeHash before reading a private key", async () => {
    delete process.env.CID_INTENTION_PRIVKEY;
    const dir = mkdtempSync(join(tmpdir(), "cid-pth-"));
    const path = join(dir, "config.yaml");
    writeFileSync(
      path,
      `network: testnet
rpcUrl: https://testnet.ckb.dev/rpc
cidLock:
  codeHash: "0xf3f8a56c2594030f99f05b09ff1b6a1b07e6e07ed04309c1c4e246561faad326"
  hashType: type
processTypeHash: "0x0000000000000000000000000000000000000000000000000000000000000000"
`,
    );

    const program = buildProgram();
    program.exitOverride();
    await expect(program.parseAsync(sendArgs(path))).rejects.toThrow(/all-zero/i);
  });

  it("generated exampleConfigYaml does not enable a placeholder processTypeHash", () => {
    const yaml = exampleConfigYaml();
    expect(yaml).toMatch(/#\s*processTypeHash:/);
    expect(yaml).not.toMatch(/^processTypeHash:/m);
    expect(yaml).not.toMatch(/0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/);
  });
});
