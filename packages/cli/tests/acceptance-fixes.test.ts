import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Script } from "@ckb-lumos/base";
import { utils } from "@ckb-lumos/base";
import { occupiedCapacityShannons } from "../src/ckb/intention-tx.js";
import {
  extractSubmittedTxHash,
  setCkbCliSignFn,
  wrapCkbCliTxFile,
} from "../src/ckb/ckb-cli.js";
import { setSpawnFn } from "../src/tools.js";
import { loadProcessElf } from "../src/ckb/state-tx.js";
import { TYPE_ID_CODE_HASH_HEX } from "../src/ckb/type-id.js";
import { detectExistingProcessName, runProcessInit } from "../src/scaffold/process-init.js";
import { DISPATCHER_REV, scaffoldProcessProject } from "../src/scaffold/process-new.js";
import { autoPrompter } from "../src/io.js";
import {
  isSupportedNativePlatform,
  nativePlatformKey,
  nativeSsriLibCandidates,
  resolveNativeSsriLib,
  SUPPORTED_NATIVE_PLATFORMS,
} from "../src/ckb/native-ssri.js";
import type { DeploymentRecord } from "../src/ckb/deployment.js";

const tempDirs: string[] = [];
const origCwd = process.cwd();
const liveType = { codeHash: TYPE_ID_CODE_HASH_HEX, hashType: "type" as const, args: "0x" + "97".repeat(32) };
const liveTypeHash = utils.computeScriptHash(liveType);
const liveCellOutput = { type: { code_hash: liveType.codeHash, hash_type: liveType.hashType, args: liveType.args } };

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "cid-accept-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  process.chdir(origCwd);
  setSpawnFn(undefined);
  setCkbCliSignFn(undefined);
  while (tempDirs.length) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("ckb-cli transaction wrapper and strict hash decoding", () => {
  it("wraps a raw RPC tx as ReprTxHelper", () => {
    const wrapped = wrapCkbCliTxFile({
      version: "0x0",
      cell_deps: [{ out_point: { tx_hash: `0x${"11".repeat(32)}`, index: "0x0" }, dep_type: "code" }],
      inputs: [],
      outputs: [],
      outputs_data: [],
      witnesses: [],
    });
    expect(wrapped.transaction).toBeTruthy();
    expect(wrapped.multisig_configs).toEqual({});
    expect(wrapped.signatures).toEqual({});
  });

  it("extracts only the official JSON-string send hash", () => {
    expect(extractSubmittedTxHash(`"0x${"ab".repeat(32)}"`)).toBe(`0x${"ab".repeat(32)}`);
    // Bare hex / YAML / warnings are not accepted (default ckb-cli format is YAML).
    expect(extractSubmittedTxHash(`0x${"cd".repeat(32)}`)).toBeUndefined();
    expect(
      extractSubmittedTxHash(
        JSON.stringify({
          transaction: { cell_deps: [{ out_point: { tx_hash: `0x${"11".repeat(32)}` } }] },
          signatures: {},
        }),
      ),
    ).toBeUndefined();
    // A warning with a longer hex must not be truncated to 32 bytes.
    const longer = `0x${"ee".repeat(33)}`;
    expect(
      extractSubmittedTxHash(`warning: unexpected cell ${longer} while sending\n`),
    ).toBeUndefined();
    expect(extractSubmittedTxHash(`"${longer}"`)).toBeUndefined();
  });
});

describe("state output capacity includes TYPE_ID", () => {
  it("adds the TYPE_ID script (65 CKB for 32-byte args) to occupied capacity", () => {
    const lock: Script = {
      codeHash: `0x${"11".repeat(32)}`,
      hashType: "type",
      args: `0x${"22".repeat(33)}`,
    };
    const type: Script = {
      codeHash: TYPE_ID_CODE_HASH_HEX,
      hashType: "type",
      args: `0x${"ab".repeat(32)}`,
    };
    const without = occupiedCapacityShannons(lock, "0x");
    const withType = occupiedCapacityShannons(lock, "0x", type);
    expect(withType - without).toBe(65_00000000n);
    // Buffer on top of occupied minimum (state create adds 10 CKB).
    expect(withType + 10_00000000n).toBeGreaterThan(without + 10_00000000n);
  });
});

describe("loadProcessElf prefers live deployment code", () => {
  it("rejects a deployment without an OutPoint even when a local ELF exists", async () => {
    const dir = tempDir();
    mkdirSync(join(dir, "build", "release"), { recursive: true });
    writeFileSync(join(dir, "build", "release", "demo"), "local-only-elf");
    const record: DeploymentRecord = {
      name: "demo",
      operation: "deploy",
      version: "v0.1.0",
      tx_hash: "",
      out_index: 0,
      data_hash: `0x${"11".repeat(32)}`,
      path: join(dir, "deployment", "testnet", "demo.json"),
      network: "testnet",
      type_id: `0x${"aa".repeat(32)}`,
    };
    await expect(loadProcessElf(dir, "demo", record, "https://testnet.ckb.dev/rpc")).rejects.toThrow(
      /OutPoint|process deploy/,
    );
  });

  it("rejects a local ELF that does not match the selected deployment live code", async () => {
    const dir = tempDir();
    mkdirSync(join(dir, "build", "release"), { recursive: true });
    writeFileSync(join(dir, "build", "release", "demo"), "local-v2-elf");
    const onChain = new TextEncoder().encode("live-v1-elf");
    const record: DeploymentRecord = {
      name: "demo",
      operation: "deploy",
      version: "v0.1.0",
      tx_hash: `0x${"aa".repeat(32)}`,
      out_index: 0,
      data_hash: utils.ckbHash(onChain),
      type_id: liveTypeHash,
      network: "testnet",
      path: join(dir, "deployment", "testnet", "demo.json"),
    };
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          result: {
            status: "live",
            cell: {
              output: liveCellOutput,
              data: {
                content: `0x${Buffer.from(onChain).toString("hex")}`,
                hash: utils.ckbHash(onChain),
              },
            },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      )) as typeof fetch;
    try {
      await expect(
        loadProcessElf(dir, "demo", record, "https://testnet.ckb.dev/rpc"),
      ).rejects.toThrow(/does not match deployed/);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("uses on-chain code when it matches the local artifact", async () => {
    const dir = tempDir();
    mkdirSync(join(dir, "build", "release"), { recursive: true });
    const bytes = new TextEncoder().encode("same-elf");
    writeFileSync(join(dir, "build", "release", "demo"), bytes);
    const record: DeploymentRecord = {
      name: "demo",
      operation: "deploy",
      version: "v0.1.0",
      tx_hash: `0x${"bb".repeat(32)}`,
      out_index: 0,
      network: "testnet",
      path: "x",
      type_id: liveTypeHash,
    };
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          result: {
            status: "live",
            cell: {
              output: liveCellOutput,
              data: {
                content: `0x${Buffer.from(bytes).toString("hex")}`,
                hash: utils.ckbHash(bytes),
              },
            },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      )) as typeof fetch;
    try {
      const elf = await loadProcessElf(dir, "demo", record, "https://testnet.ckb.dev/rpc");
      expect(Buffer.from(elf).toString("utf8")).toBe("same-elf");
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

describe("process init with an existing scaffold", () => {
  const previousRev = "f396cb9d77fcf38aa05bca0bf96ea9bd6ce61b2c";

  it("requires migrating old dispatcher pins before restoring a missing ssri.rs", async () => {
    const cwd = tempDir();
    scaffoldProcessProject({ name: "demo", directory: cwd });
    const cargo = join(cwd, "Cargo.toml");
    const handler = join(cwd, "contracts/demo/src/ssri.rs");
    const current = readFileSync(cargo, "utf8");
    const previous = current.replaceAll(DISPATCHER_REV, previousRev)
      .replaceAll("ckb-common-intention-dispatch", "ckb-common-intention-dispatcher");
    writeFileSync(cargo, previous);
    rmSync(handler);
    rmSync(join(cwd, "AGENTS.md"));
    const init = () => runProcessInit({ cwd, auto: true, prompter: autoPrompter() });

    await expect(init()).rejects.toThrow(
      new RegExp(`Cargo\\.toml.*${previousRev}.*cid-protocol.*cid-intention-filter.*${DISPATCHER_REV}.*cid process init`),
    );
    expect(readFileSync(cargo, "utf8")).toBe(previous);
    expect(existsSync(handler)).toBe(false);
    expect(existsSync(join(cwd, "AGENTS.md"))).toBe(false);

    writeFileSync(cargo, current);
    await init();
    expect(readFileSync(handler, "utf8")).toContain("encode_handle_result");
  });

  it("checks a direct filter pin even when the workspace pins are current", async () => {
    const cwd = tempDir();
    scaffoldProcessProject({ name: "demo", directory: cwd });
    const cargo = join(cwd, "contracts/demo/Cargo.toml");
    const manifest = readFileSync(cargo, "utf8").replace("cid-intention-filter = { workspace = true }", "");
    writeFileSync(cargo, `${manifest}
[dependencies.cid-intention-filter]
git = 'https://github.com/CKBCID/ckb-common-intention-dispatch'
rev = '${previousRev}'
`);
    rmSync(join(cwd, "contracts/demo/src/ssri.rs"));
    await expect(runProcessInit({ cwd, auto: true, prompter: autoPrompter() })).rejects.toThrow(
      /contracts\/demo\/Cargo\.toml.*cid-intention-filter/,
    );
  });

  it("leaves an existing handler and its old dispatcher pins alone", async () => {
    const cwd = tempDir();
    scaffoldProcessProject({ name: "demo", directory: cwd });
    const cargo = join(cwd, "Cargo.toml");
    const handler = join(cwd, "contracts/demo/src/ssri.rs");
    const previous = readFileSync(cargo, "utf8").replaceAll(DISPATCHER_REV, previousRev);
    writeFileSync(cargo, previous);
    writeFileSync(handler, "// Process.init_state and custom handlers");
    await runProcessInit({ cwd, auto: true, prompter: autoPrompter() });
    expect(readFileSync(cargo, "utf8")).toBe(previous);
    expect(readFileSync(handler, "utf8")).toBe("// Process.init_state and custom handlers");
  });

  it("detects the scaffold name from Cargo.toml / contracts, not the directory name", async () => {
    const parent = tempDir();
    const spaced = join(parent, "with spaces");
    scaffoldProcessProject({ name: "demo", directory: spaced });
    expect(detectExistingProcessName(spaced)).toBe("demo");

    const result = await runProcessInit({
      cwd: spaced,
      auto: true,
      prompter: {
        confirm: async () => true,
        prompt: async (_q, d) => d,
      },
    });
    expect(result.name).toBe("demo");
    expect(readFileSync(join(spaced, "Cargo.toml"), "utf8")).toContain("contracts/demo");
    expect(readFileSync(join(spaced, "Cargo.toml"), "utf8")).not.toMatch(/with_spaces|with-spaces/);
  });
});

describe("native SSRI platform selection", () => {
  it("declares linux-x64 and darwin-arm64 as supported shipped platforms", () => {
    expect(SUPPORTED_NATIVE_PLATFORMS).toEqual(["linux-x64", "darwin-arm64"]);
    expect(isSupportedNativePlatform("linux-x64")).toBe(true);
    expect(isSupportedNativePlatform("darwin-arm64")).toBe(true);
    expect(isSupportedNativePlatform("darwin-x64")).toBe(false);
  });

  it("resolves under native/<platform>-<arch>/ for the current host", () => {
    const key = nativePlatformKey();
    expect(key).toMatch(/^(linux|darwin|win32)-/);
    const candidates = nativeSsriLibCandidates();
    expect(candidates.some((p) => p.includes(`/native/${key}/`))).toBe(true);
    expect(resolveNativeSsriLib()).toBeTruthy();
  });

  it("ships a Darwin ARM64 library in the published native layout", () => {
    expect(resolveNativeSsriLib("darwin", "arm64")).toMatch(
      /native\/darwin-arm64\/libssri_ckb_vm\.dylib$/,
    );
  });

  it("ships a Linux x64 library in the published native layout", () => {
    expect(resolveNativeSsriLib("linux", "x64")).toMatch(
      /native\/linux-x64\/libssri_ckb_vm\.so$/,
    );
  });
});
