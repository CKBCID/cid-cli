import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Command } from "commander";
import { blockchain, utils, type Cell, type Script, type Transaction } from "@ckb-lumos/base";
import { predefined } from "@ckb-lumos/config-manager";
import { secp256k1Blake160 } from "@ckb-lumos/common-scripts";
import { TransactionSkeleton, encodeToAddress } from "@ckb-lumos/helpers";
import { key } from "@ckb-lumos/hd";
import { bytesToHex } from "@ckb-cid/intention";
import { createProcessState } from "../src/ckb/state-tx.js";
import { stateTypeIdStorePath } from "../src/ckb/ckb-cli-home.js";
import { typeIdScript } from "../src/ckb/type-id.js";
import { DEFAULT_TESTNET_CID_LOCK } from "../src/config.js";
import { setSpawnFn } from "../src/tools.js";
import { buildProgram } from "../src/index.js";

const h = (byte: string, count = 32) => "0x" + byte.repeat(count);
const fixtureKey = h("29");
const ownerKey = h("2a");
const config = predefined.AGGRON4;
const secp = config.SCRIPTS.SECP256K1_BLAKE160!;
const lock: Script = { codeHash: secp.CODE_HASH, hashType: secp.HASH_TYPE, args: key.privateKeyToBlake160(fixtureKey) };
const ownerLock: Script = { codeHash: secp.CODE_HASH, hashType: secp.HASH_TYPE, args: key.privateKeyToBlake160(ownerKey) };
const address = encodeToAddress(lock, { config });
const ownerAddress = encodeToAddress(ownerLock, { config });
const mainnetOwnerAddress = encodeToAddress(ownerLock, { config: predefined.LINA });
const nonSecpAddress = encodeToAddress(
  { codeHash: h("11"), hashType: "type", args: "0x" },
  { config },
);
const codeType = typeIdScript(h("81"));
const codeId = utils.computeScriptHash(codeType);
const codeOutpoint = { tx_hash: h("12"), index: "0x0" };
const scriptToRpc = (s: Script) => ({ code_hash: s.codeHash, hash_type: s.hashType, args: s.args });
const guest = readFileSync(new URL("./fixtures/ssri_cinnabar_pipe.elf", import.meta.url));
const endpoint = "http://127.0.0.1:18114";
const originalFetch = globalThis.fetch;
const originalCkbHome = process.env.CKB_CLI_HOME;
const originalPath = process.env.PATH;
const originalCwd = process.cwd();
const originalCidConfig = process.env.CID_CONFIG;
const temp: string[] = [];

afterEach(() => {
  globalThis.fetch = originalFetch;
  setSpawnFn(undefined);
  process.chdir(originalCwd);
  process.env.PATH = originalPath;
  if (originalCkbHome == null) delete process.env.CKB_CLI_HOME;
  else process.env.CKB_CLI_HOME = originalCkbHome;
  if (originalCidConfig == null) delete process.env.CID_CONFIG;
  else process.env.CID_CONFIG = originalCidConfig;
  for (const dir of temp.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function exitOverrideAll(cmd: Command): void {
  cmd.exitOverride();
  for (const child of cmd.commands) {
    exitOverrideAll(child);
  }
}

function program(): Command {
  const p = buildProgram();
  exitOverrideAll(p);
  p.configureOutput({
    writeOut: () => undefined,
    writeErr: () => undefined,
  });
  return p;
}

function captureStdout(): { restore: () => string } {
  let stdout = "";
  const orig = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: string | Uint8Array) => {
    stdout += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    return true;
  }) as typeof process.stdout.write;
  return {
    restore: () => {
      process.stdout.write = orig;
      return stdout;
    },
  };
}

type Mode = "ok" | "wrong-hash" | "lost-reply" | "wrong-code" | "wrong-signature" | "unknown-code";
type FixtureOpts = {
  liveLock?: Script;
  emptyFunding?: boolean;
};
function writeDeploymentRecord(cwd: string, extra: Record<string, unknown> = {}): void {
  const directory = join(cwd, "deployment", "testnet");
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, "demo.json"), JSON.stringify([{
    name: "demo", version: "v1", tx_hash: codeOutpoint.tx_hash,
    out_index: 0, type_id: codeId, type_id_args: codeType.args,
    data_hash: utils.ckbHash(guest),
    ...extra,
  }]));
}

function fixture(mode: Mode, recordExtra: Record<string, unknown> = {}, opts: FixtureOpts = {}) {
  const cwd = mkdtempSync(join(tmpdir(), "cid-state-submit-"));
  temp.push(cwd);
  process.env.CKB_CLI_HOME = join(cwd, "home");
  writeDeploymentRecord(cwd, recordExtra);

  const calls: string[] = [];
  let signerCalls = 0;
  let signedFromAccount: string | undefined;
  let collectedLock: unknown;
  let expectedHash: string;
  let expectedSignature: string;
  let signedChangeLock: unknown;
  const cells: Cell[] = ["34", "56"].map((byte) => ({
    outPoint: { txHash: h(byte), index: "0x0" },
    cellOutput: { capacity: "0x37e11d600", lock }, // 150 CKB each; both are needed.
    data: "0x",
  }));
  setSpawnFn((bin, args) => {
    signerCalls++;
    expect(bin).toBe("ckb-cli");
    expect(args).toContain("sign-inputs");
    expect(args).toContain("--add-signatures");
    expect(args[args.indexOf("--url") + 1]).toBe(endpoint);
    signedFromAccount = args[args.indexOf("--from-account") + 1];
    expect(signedFromAccount).toBe(address);
    const path = args[args.indexOf("--tx-file") + 1]!;
    const wrapped = JSON.parse(readFileSync(path, "utf8"));
    const tx = utils.deepCamelizeTransaction(wrapped.transaction) as Transaction;
    expectedHash = utils.ckbHash(blockchain.RawTransaction.pack(tx));
    expect(tx.inputs).toHaveLength(2);
    signedChangeLock = tx.outputs[1]?.lock;
    expect(tx.outputs[1]?.lock).toEqual(lock);

    // Use Lumos' independent standard secp signing implementation.
    let skeleton = TransactionSkeleton();
    skeleton = skeleton.update("cellDeps", (list) => list.push(...tx.cellDeps));
    skeleton = skeleton.update("inputs", (list) => list.push(...cells));
    skeleton = skeleton.update("outputs", (list) => list.push(
      ...tx.outputs.map((output, i) => ({ cellOutput: output, data: tx.outputsData[i]! })),
    ));
    const placeholder = bytesToHex(blockchain.WitnessArgs.pack({ lock: h("00", 65) }));
    skeleton = skeleton.update("witnesses", (list) => list.push(placeholder, "0x"));
    const entry = secp256k1Blake160.prepareSigningEntries(skeleton, { config }).get("signingEntries").get(0)!;
    expectedSignature = key.signRecoverable(entry.message, mode === "wrong-signature" ? h("30") : fixtureKey);
    wrapped.signatures = { [lock.args]: [expectedSignature] };
    writeFileSync(path, JSON.stringify(wrapped));
    return { status: 0, stdout: "[]", stderr: "" };
  });

  globalThis.fetch = (async (url, init) => {
    expect(url).toBe(endpoint);
    const { method, params } = JSON.parse(String(init?.body));
    calls.push(method);
    if (method === "get_live_cell") {
      expect(params).toEqual([codeOutpoint, true]);
      return Response.json({ result: {
        status: mode === "unknown-code" ? "unknown" : "live",
        cell: {
          output: {
            lock: scriptToRpc(opts.liveLock ?? lock),
            type: scriptToRpc(mode === "wrong-code" ? typeIdScript(h("82")) : codeType),
          },
          data: { content: bytesToHex(guest), hash: utils.ckbHash(guest) },
        },
      } });
    }
    if (method === "get_cells") {
      collectedLock = params[0]?.script;
      expect(params[0]?.script).toEqual(scriptToRpc(lock));
      if (opts.emptyFunding) {
        return Response.json({ result: { objects: [] } });
      }
      return Response.json({ result: { objects: cells.map((cell) => ({
        out_point: { tx_hash: cell.outPoint!.txHash, index: cell.outPoint!.index },
        output: { capacity: cell.cellOutput.capacity, lock: scriptToRpc(lock), type: null },
        output_data: "0x",
      })) } });
    }
    expect(method).toBe("send_transaction");
    expect(params[1]).toBe("passthrough");
    const signed = utils.deepCamelizeTransaction(params[0]) as Transaction;
    expect(signed.outputs[0]?.lock.codeHash).toBe(codeId);
    expect(signed.outputs[1]?.lock).toEqual(lock);
    expect(utils.ckbHash(blockchain.RawTransaction.pack(signed))).toBe(expectedHash);
    expect(signed.witnesses[1]).toBe("0x");
    expect(blockchain.WitnessArgs.unpack(signed.witnesses[0]!).lock).toBe(expectedSignature);
    if (mode === "lost-reply") throw new Error("fixture response lost");
    return Response.json({ result: mode === "wrong-hash" ? h("de") : expectedHash });
  }) as typeof fetch;

  return {
    cwd,
    run: () => createProcessState({
      contract: "demo", tag: "v1", network: "testnet", cwd, rpcUrl: endpoint, instanceSalt: h("ab", 16),
      payerAddress: address,
      config: { network: "testnet", rpcUrl: endpoint, cidLock: DEFAULT_TESTNET_CID_LOCK },
    }),
    calls,
    signerCalls: () => signerCalls,
    signedFromAccount: () => signedFromAccount,
    collectedLock: () => collectedLock,
    signedChangeLock: () => signedChangeLock,
    expectedHash: () => expectedHash,
    store: stateTypeIdStorePath(),
  };
}

describe("state creation with a custom Process lock", () => {
  it("uses ckb-cli for signing only, submits a matching signed transaction once and stores its hash", async () => {
    const f = fixture("ok");
    const result = await f.run();
    expect(result.txHash).toBe(f.expectedHash());
    expect(result.payer).toBe(address);
    expect(f.signerCalls()).toBe(1);
    expect(f.signedFromAccount()).toBe(address);
    expect(f.collectedLock()).toEqual(scriptToRpc(lock));
    expect(f.signedChangeLock()).toEqual(lock);
    expect(f.calls).toEqual(["get_live_cell", "get_cells", "send_transaction"]);
    const stored = JSON.parse(readFileSync(f.store, "utf8")).entries[0];
    expect(stored.outPoint.txHash).toBe(result.txHash);
    expect(stored.payer).toBe(address);
  });

  it.each(["wrong-hash", "lost-reply"] as const)("does not persist or resend after %s", async (mode) => {
    const f = fixture(mode);
    await expect(f.run()).rejects.toThrow(/submission unconfirmed/);
    expect(f.calls.filter((call) => call === "send_transaction")).toHaveLength(1);
    expect(existsSync(f.store)).toBe(false);
  });

  it.each(["wrong-code", "unknown-code"] as const)("rejects %s before the signer", async (mode) => {
    const f = fixture(mode);
    await expect(f.run()).rejects.toThrow(/does not match.*TYPE_ID|no data/);
    expect(f.calls).toEqual(["get_live_cell"]);
    expect(f.signerCalls()).toBe(0);
    expect(existsSync(f.store)).toBe(false);
  });

  it("rejects a signature for a different payer without requesting submission", async () => {
    const f = fixture("wrong-signature");
    await expect(f.run()).rejects.toThrow(/signature does not match/);
    expect(f.calls).toEqual(["get_live_cell", "get_cells"]);
    expect(existsSync(f.store)).toBe(false);
  });

  it("rejects a non-secp payer before collecting cells or signing", async () => {
    const f = fixture("ok");
    await expect(createProcessState({
      contract: "demo", tag: "v1", network: "testnet", cwd: f.cwd, rpcUrl: endpoint, instanceSalt: h("ab", 16),
      payerAddress: encodeToAddress(
        { codeHash: h("11"), hashType: "type", args: "0x" },
        { config },
      ),
      config: { network: "testnet", rpcUrl: endpoint, cidLock: DEFAULT_TESTNET_CID_LOCK },
    })).rejects.toThrow(/standard secp256k1-blake160 --payer-address/);
    expect(f.calls).toEqual([]);
    expect(f.signerCalls()).toBe(0);
  });
});

describe("cid process state create reports the selected payer", () => {
  function setupCli(mode: Mode) {
    const f = fixture(mode);
    const bin = join(f.cwd, "bin");
    mkdirSync(bin, { recursive: true });
    const cli = join(bin, "ckb-cli");
    writeFileSync(cli, "#!/bin/sh\nexit 0\n");
    chmodSync(cli, 0o755);
    process.env.PATH = `${bin}:${originalPath ?? ""}`;
    process.chdir(f.cwd);
    const configPath = join(f.cwd, "cid.yaml");
    writeFileSync(configPath, `network: testnet\nrpcUrl: ${endpoint}\n`);
    process.env.CID_CONFIG = configPath;
    return f;
  }

  it("uses --payer-address for funding, change, signing, and human output", async () => {
    const f = setupCli("ok");
    const cap = captureStdout();
    let stdout: string;
    try {
      await program().parseAsync([
        "node", "cid", "process", "state", "create",
        "--contract", "demo", "--tag", "v1",
        "--payer-address", address,
        "--instance-salt", h("ab", 16),
      ]);
    } finally {
      stdout = cap.restore();
    }
    expect(stdout).toContain(`payer:        ${address}`);
    expect(f.signedFromAccount()).toBe(address);
    expect(f.collectedLock()).toEqual(scriptToRpc(lock));
    expect(f.signedChangeLock()).toEqual(lock);
    expect(JSON.parse(readFileSync(f.store, "utf8")).entries[0].payer).toBe(address);
  });

  it("reports the selected payer in --json output", async () => {
    const f = setupCli("ok");
    const cap = captureStdout();
    let stdout: string;
    try {
      await program().parseAsync([
        "node", "cid", "--json", "process", "state", "create",
        "--contract", "demo", "--tag", "v1",
        "--payer-address", address,
        "--instance-salt", h("ab", 16),
      ]);
    } finally {
      stdout = cap.restore();
    }
    expect(JSON.parse(stdout)).toMatchObject({
      ok: true,
      command: "state create",
      payer: address,
    });
    expect(f.signedFromAccount()).toBe(address);
  });
});

describe("state create defaults --payer-address to contract_owner_address", () => {
  function setupCli(mode: Mode, recordExtra: Record<string, unknown> = {}, opts: FixtureOpts = {}) {
    const f = fixture(mode, recordExtra, opts);
    const bin = join(f.cwd, "bin");
    mkdirSync(bin, { recursive: true });
    const cli = join(bin, "ckb-cli");
    writeFileSync(cli, "#!/bin/sh\nexit 0\n");
    chmodSync(cli, 0o755);
    process.env.PATH = `${bin}:${originalPath ?? ""}`;
    process.chdir(f.cwd);
    const configPath = join(f.cwd, "cid.yaml");
    writeFileSync(configPath, `network: testnet\nrpcUrl: ${endpoint}\n`);
    process.env.CID_CONFIG = configPath;
    return f;
  }

  it("succeeds without --payer-address using record.contract_owner_address", async () => {
    const f = setupCli("ok", { contract_owner_address: address, payer_address: ownerAddress });
    const cap = captureStdout();
    let stdout: string;
    try {
      await program().parseAsync([
        "node", "cid", "process", "state", "create",
        "--contract", "demo", "--tag", "v1",
        "--instance-salt", h("ab", 16),
      ]);
    } finally {
      stdout = cap.restore();
    }
    expect(stdout).toContain(`payer:        ${address}`);
    expect(f.signedFromAccount()).toBe(address);
    expect(f.collectedLock()).toEqual(scriptToRpc(lock));
    expect(f.signedChangeLock()).toEqual(lock);
    expect(JSON.parse(readFileSync(f.store, "utf8")).entries[0].payer).toBe(address);
  });

  it("reports the defaulted owner as payer in --json output", async () => {
    const f = setupCli("ok", { contract_owner_address: address });
    const cap = captureStdout();
    let stdout: string;
    try {
      await program().parseAsync([
        "node", "cid", "--json", "process", "state", "create",
        "--contract", "demo", "--tag", "v1",
        "--instance-salt", h("ab", 16),
      ]);
    } finally {
      stdout = cap.restore();
    }
    expect(JSON.parse(stdout)).toMatchObject({
      ok: true,
      command: "state create",
      payer: address,
    });
    expect(f.signedFromAccount()).toBe(address);
    expect(f.signedChangeLock()).toEqual(lock);
  });

  it("lets an explicit --payer-address override record.contract_owner_address", async () => {
    const f = setupCli("ok", { contract_owner_address: ownerAddress });
    const cap = captureStdout();
    try {
      await program().parseAsync([
        "node", "cid", "process", "state", "create",
        "--contract", "demo", "--tag", "v1",
        "--payer-address", address,
        "--instance-salt", h("ab", 16),
      ]);
    } finally {
      cap.restore();
    }
    expect(f.signedFromAccount()).toBe(address);
    expect(f.collectedLock()).toEqual(scriptToRpc(lock));
    expect(JSON.parse(readFileSync(f.store, "utf8")).entries[0].payer).toBe(address);
  });

  it("fails clearly when --payer-address is omitted and contract_owner_address is missing", async () => {
    const f = setupCli("ok", { payer_address: address });
    await expect(program().parseAsync([
      "node", "cid", "process", "state", "create",
      "--contract", "demo", "--tag", "v1",
    ])).rejects.toThrow(
      /no --payer-address was provided and the deployment record for demo@v1 has no contract_owner_address; pass --payer-address <address>/,
    );
    expect(f.calls).toEqual([]);
    expect(f.signerCalls()).toBe(0);
  });

  it.each(["", "   "])("fails clearly when omitted --payer-address and contract_owner_address is %j", async (owner) => {
    const f = setupCli("ok", { contract_owner_address: owner, payer_address: address });
    await expect(program().parseAsync([
      "node", "cid", "process", "state", "create",
      "--contract", "demo", "--tag", "v1",
    ])).rejects.toThrow(
      /no --payer-address was provided and the deployment record for demo@v1 has no contract_owner_address; pass --payer-address <address>/,
    );
    expect(f.calls).toEqual([]);
    expect(f.signerCalls()).toBe(0);
  });

  it.each([
    {
      owner: "ckt1bad",
      error: /deployment record for demo@v1 contract_owner_address must be a valid testnet address.*--payer-address/,
    },
    {
      owner: mainnetOwnerAddress,
      error: /deployment record for demo@v1 contract_owner_address must be a valid testnet address.*--payer-address/,
    },
    {
      owner: nonSecpAddress,
      error: /contract_owner_address is not a standard secp256k1-blake160 address.*--payer-address/,
    },
  ])("rejects unusable defaulted contract_owner_address $owner", async ({ owner, error }) => {
    const f = setupCli("ok", { contract_owner_address: owner });
    await expect(program().parseAsync([
      "node", "cid", "process", "state", "create",
      "--contract", "demo", "--tag", "v1",
    ])).rejects.toThrow(error);
    expect(f.calls).toEqual([]);
    expect(f.signerCalls()).toBe(0);
  });

  it("defaults createProcessState to contract_owner_address when payerAddress is omitted", async () => {
    const f = fixture("ok", { contract_owner_address: `  ${address}  ` });
    const result = await createProcessState({
      contract: "demo", tag: "v1", network: "testnet", cwd: f.cwd, rpcUrl: endpoint, instanceSalt: h("ab", 16),
      config: { network: "testnet", rpcUrl: endpoint, cidLock: DEFAULT_TESTNET_CID_LOCK },
    });
    expect(result.payer).toBe(address);
    expect(f.signedFromAccount()).toBe(address);
    expect(f.signedChangeLock()).toEqual(lock);
  });

  it("reports missing deployment records before checking ckb-cli when --payer-address is omitted", async () => {
    const f = fixture("ok", { contract_owner_address: address });
    rmSync(join(f.cwd, "deployment", "testnet", "demo.json"));
    const emptyBin = join(f.cwd, "empty-bin");
    mkdirSync(emptyBin, { recursive: true });
    process.env.PATH = emptyBin;
    process.chdir(f.cwd);
    const configPath = join(f.cwd, "cid.yaml");
    writeFileSync(configPath, `network: testnet\nrpcUrl: ${endpoint}\n`);
    process.env.CID_CONFIG = configPath;
    await expect(program().parseAsync([
      "node", "cid", "process", "state", "create",
      "--contract", "demo", "--tag", "v1",
    ])).rejects.toThrow(/no deployment record for demo tag v1 on testnet/);
    expect(f.calls).toEqual([]);
    expect(f.signerCalls()).toBe(0);
  });

  it("reports consumed deployment records before checking ckb-cli when --payer-address is omitted", async () => {
    const f = fixture("ok", { operation: "consume", contract_owner_address: address });
    const emptyBin = join(f.cwd, "empty-bin");
    mkdirSync(emptyBin, { recursive: true });
    process.env.PATH = emptyBin;
    process.chdir(f.cwd);
    const configPath = join(f.cwd, "cid.yaml");
    writeFileSync(configPath, `network: testnet\nrpcUrl: ${endpoint}\n`);
    process.env.CID_CONFIG = configPath;
    await expect(program().parseAsync([
      "node", "cid", "process", "state", "create",
      "--contract", "demo", "--tag", "v1",
    ])).rejects.toThrow(/deployment demo@v1 was consumed/);
    expect(f.calls).toEqual([]);
    expect(f.signerCalls()).toBe(0);
  });

  it("fails when defaulted contract_owner_address disagrees with the live code cell lock", async () => {
    const f = setupCli("ok", { contract_owner_address: address }, { liveLock: ownerLock });
    await expect(program().parseAsync([
      "node", "cid", "process", "state", "create",
      "--contract", "demo", "--tag", "v1",
    ])).rejects.toThrow(
      /deployment record for demo@v1 contract_owner_address does not match the live on-chain code cell lock.*--payer-address.*deployment record/,
    );
    expect(f.calls).toEqual(["get_live_cell"]);
    expect(f.signerCalls()).toBe(0);
  });

  it("lets explicit --payer-address succeed even when it differs from the live code cell lock", async () => {
    const f = fixture("ok", { contract_owner_address: ownerAddress }, { liveLock: ownerLock });
    const bin = join(f.cwd, "bin");
    mkdirSync(bin, { recursive: true });
    const cli = join(bin, "ckb-cli");
    writeFileSync(cli, "#!/bin/sh\nexit 0\n");
    chmodSync(cli, 0o755);
    process.env.PATH = `${bin}:${originalPath ?? ""}`;
    process.chdir(f.cwd);
    const configPath = join(f.cwd, "cid.yaml");
    writeFileSync(configPath, `network: testnet\nrpcUrl: ${endpoint}\n`);
    process.env.CID_CONFIG = configPath;
    const cap = captureStdout();
    try {
      await program().parseAsync([
        "node", "cid", "process", "state", "create",
        "--contract", "demo", "--tag", "v1",
        "--payer-address", address,
        "--instance-salt", h("ab", 16),
      ]);
    } finally {
      cap.restore();
    }
    expect(f.signedFromAccount()).toBe(address);
    expect(f.collectedLock()).toEqual(scriptToRpc(lock));
    expect(f.signedChangeLock()).toEqual(lock);
  });

  it("names contract_owner_address when the default path collects no funding inputs", async () => {
    const f = fixture("ok", { contract_owner_address: address }, { emptyFunding: true });
    await expect(createProcessState({
      contract: "demo", tag: "v1", network: "testnet", cwd: f.cwd, rpcUrl: endpoint, instanceSalt: h("ab", 16),
      config: { network: "testnet", rpcUrl: endpoint, cidLock: DEFAULT_TESTNET_CID_LOCK },
    })).rejects.toThrow(
      new RegExp(`no funding inputs collected from contract_owner_address ${address} \\(override with --payer-address\\)`),
    );
    expect(f.calls).toEqual(["get_live_cell", "get_cells"]);
    expect(f.signerCalls()).toBe(0);
  });
});
