import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { blockchain, utils, type Cell, type Script, type Transaction } from "@ckb-lumos/base";
import { predefined } from "@ckb-lumos/config-manager";
import { secp256k1Blake160 } from "@ckb-lumos/common-scripts";
import { TransactionSkeleton, encodeToAddress } from "@ckb-lumos/helpers";
import { key } from "@ckb-lumos/hd";
import { bytesToHex } from "@ckb-cid/intention";
import { setCkbCliAddressFn } from "../src/ckb/ckb-cli.js";
import { createProcessState } from "../src/ckb/state-tx.js";
import { stateTypeIdStorePath } from "../src/ckb/ckb-cli-home.js";
import { typeIdScript } from "../src/ckb/type-id.js";
import { DEFAULT_TESTNET_CID_LOCK } from "../src/config.js";
import { setSpawnFn } from "../src/tools.js";

const h = (byte: string, count = 32) => "0x" + byte.repeat(count);
const fixtureKey = h("29");
const config = predefined.AGGRON4;
const secp = config.SCRIPTS.SECP256K1_BLAKE160!;
const lock: Script = { codeHash: secp.CODE_HASH, hashType: secp.HASH_TYPE, args: key.privateKeyToBlake160(fixtureKey) };
const address = encodeToAddress(lock, { config });
const codeType = typeIdScript(h("81"));
const codeId = utils.computeScriptHash(codeType);
const codeOutpoint = { tx_hash: h("12"), index: "0x0" };
const scriptToRpc = (s: Script) => ({ code_hash: s.codeHash, hash_type: s.hashType, args: s.args });
const guest = readFileSync(new URL("./fixtures/ssri_cinnabar_pipe.elf", import.meta.url));
const endpoint = "http://127.0.0.1:18114";
const originalFetch = globalThis.fetch;
const originalCkbHome = process.env.CKB_CLI_HOME;
const temp: string[] = [];

afterEach(() => {
  globalThis.fetch = originalFetch;
  setSpawnFn(undefined);
  setCkbCliAddressFn(undefined);
  if (originalCkbHome == null) delete process.env.CKB_CLI_HOME;
  else process.env.CKB_CLI_HOME = originalCkbHome;
  for (const dir of temp.splice(0)) rmSync(dir, { recursive: true, force: true });
});

type Mode = "ok" | "wrong-hash" | "lost-reply" | "wrong-code" | "wrong-signature" | "unknown-code";
function fixture(mode: Mode) {
  const cwd = mkdtempSync(join(tmpdir(), "cid-state-submit-"));
  temp.push(cwd);
  process.env.CKB_CLI_HOME = join(cwd, "home");
  setCkbCliAddressFn(() => address);
  const directory = join(cwd, "deployment", "testnet");
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, "demo.json"), JSON.stringify([{
    name: "demo", version: "v1", tx_hash: codeOutpoint.tx_hash,
    out_index: 0, type_id: codeId, type_id_args: codeType.args,
    data_hash: utils.ckbHash(guest),
  }]));

  const calls: string[] = [];
  let signerCalls = 0;
  let expectedHash: string;
  let expectedSignature: string;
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
    const path = args[args.indexOf("--tx-file") + 1]!;
    const wrapped = JSON.parse(readFileSync(path, "utf8"));
    const tx = utils.deepCamelizeTransaction(wrapped.transaction) as Transaction;
    expectedHash = utils.ckbHash(blockchain.RawTransaction.pack(tx));
    expect(tx.inputs).toHaveLength(2);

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
          output: { type: scriptToRpc(mode === "wrong-code" ? typeIdScript(h("82")) : codeType) },
          data: { content: bytesToHex(guest), hash: utils.ckbHash(guest) },
        },
      } });
    }
    if (method === "get_cells") {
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
    expect(utils.ckbHash(blockchain.RawTransaction.pack(signed))).toBe(expectedHash);
    expect(signed.witnesses[1]).toBe("0x");
    expect(blockchain.WitnessArgs.unpack(signed.witnesses[0]!).lock).toBe(expectedSignature);
    if (mode === "lost-reply") throw new Error("fixture response lost");
    return Response.json({ result: mode === "wrong-hash" ? h("de") : expectedHash });
  }) as typeof fetch;

  return {
    run: () => createProcessState({
      contract: "demo", tag: "v1", network: "testnet", cwd, rpcUrl: endpoint, instanceSalt: h("ab", 16),
      config: { network: "testnet", rpcUrl: endpoint, cidLock: DEFAULT_TESTNET_CID_LOCK },
    }),
    calls,
    signerCalls: () => signerCalls,
    expectedHash: () => expectedHash,
    store: stateTypeIdStorePath(),
  };
}

describe("state creation with a custom Process lock", () => {
  it("uses ckb-cli for signing only, submits a matching signed transaction once and stores its hash", async () => {
    const f = fixture("ok");
    const result = await f.run();
    expect(result.txHash).toBe(f.expectedHash());
    expect(f.signerCalls()).toBe(1);
    expect(f.calls).toEqual(["get_live_cell", "get_cells", "send_transaction"]);
    expect(JSON.parse(readFileSync(f.store, "utf8")).entries[0].outPoint.txHash).toBe(result.txHash);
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
});
