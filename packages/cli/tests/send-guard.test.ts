import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildProgram } from "../src/index.js";
import { loadConfig } from "../src/config.js";

// Golden payload hex for blindbox with beneficiary (ab*32, type, 0x01020304) and box (cd*32, index 7)
const GOLDEN_PAYLOAD_HEX =
  "0x750000000c0000004500000039000000100000003000000031000000abababababababababababababababababababababababababababababababab010400000001020304300000000c0000002c000000cdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd07000000";

function mainnetConfigPath(): string {
  const dir = mkdtempSync(join(tmpdir(), "cid-cfg-"));
  const path = join(dir, "config.yaml");
  writeFileSync(
    path,
    `network: mainnet
rpcUrl: https://mainnet.ckb.dev/rpc
cidLock:
  codeHash: "0xf3f8a56c2594030f99f05b09ff1b6a1b07e6e07ed04309c1c4e246561faad326"
  hashType: type
processTypeHash: "0x0000000000000000000000000000000000000000000000000000000000000042"
`,
  );
  return path;
}

describe("intention send guards", () => {
  it("refuses --network mainnet without reading a key", async () => {
    const program = buildProgram();
    program.exitOverride();
    delete process.env.CID_INTENTION_PRIVKEY;
    await expect(
      program.parseAsync([
        "node",
        "cid",
        "--network",
        "mainnet",
        "intention",
        "send",
        "--payload-hex",
        GOLDEN_PAYLOAD_HEX,
      ]),
    ).rejects.toThrow(/TESTNET ONLY|mainnet/i);
  });

  it("refuses config.network=mainnet when --network is omitted", async () => {
    const program = buildProgram();
    program.exitOverride();
    delete process.env.CID_INTENTION_PRIVKEY;
    const configPath = mainnetConfigPath();
    await expect(
      program.parseAsync([
        "node",
        "cid",
        "--config",
        configPath,
        "intention",
        "send",
        "--payload-hex",
        GOLDEN_PAYLOAD_HEX,
      ]),
    ).rejects.toThrow(/TESTNET ONLY|mainnet/i);
  });

  it("keeps config.network when --network flag is absent", () => {
    const configPath = mainnetConfigPath();
    const { config } = loadConfig({ config: configPath, json: false });
    expect(config.network).toBe("mainnet");
    expect(config.rpcUrl).toContain("mainnet");
  });

  it("rejects --network that conflicts with config.network before key access", () => {
    delete process.env.CID_INTENTION_PRIVKEY;
    const configPath = mainnetConfigPath();
    expect(() =>
      loadConfig({ config: configPath, network: "testnet", json: false }),
    ).toThrow(/refuse to mix CID identifiers across networks/i);
  });

  it("refuses send when --network testnet conflicts with mainnet config", async () => {
    const program = buildProgram();
    program.exitOverride();
    delete process.env.CID_INTENTION_PRIVKEY;
    const configPath = mainnetConfigPath();
    await expect(
      program.parseAsync([
        "node",
        "cid",
        "--config",
        configPath,
        "--network",
        "testnet",
        "intention",
        "send",
        "--payload-hex",
        GOLDEN_PAYLOAD_HEX,
      ]),
    ).rejects.toThrow(/refuse to mix CID identifiers across networks|TESTNET ONLY|mainnet/i);
  });
});
