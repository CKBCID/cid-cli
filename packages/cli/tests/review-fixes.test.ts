import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_TESTNET_CID_LOCK } from "../src/config.js";
import { setInteractiveOverride } from "../src/io.js";
import {
  requireBinary,
  setForegroundFn,
  setSpawnFn,
  shouldInheritTty,
} from "../src/tools.js";
import { executeProcessInitState, PROCESS_INIT_STATE } from "../src/ckb/ssri-vm.js";
import { resolveNativeSsriLib } from "../src/ckb/native-ssri.js";
import { scriptHash, typeIdScript } from "../src/ckb/type-id.js";
import { createProcessState } from "../src/ckb/state-tx.js";
import { appendStateTypeId } from "../src/ckb/state-store.js";
import { startSequencerForeground } from "../src/sequencer/daemon.js";
import { runProcessInit } from "../src/scaffold/process-init.js";
import { invokeCinnabar, resolveCinnabarBin, setCinnabarFn } from "../src/ckb/cinnabar.js";
import { resolveEmbeddedCinnabarBin, setCinnabarChmodSyncForTests } from "../src/ckb/native-cinnabar.js";
import { buildProgram } from "../src/index.js";
import { Command } from "commander";

const tempDirs: string[] = [];
const origCliHome = process.env.CKB_CLI_HOME;
const origPath = process.env.PATH;
const origCidConfig = process.env.CID_CONFIG;
const origSeqBin = process.env.CID_SEQUENCER_BIN;
const origCinnabarBin = process.env.CID_CINNABAR_BIN;
const origHome = process.env.HOME;
const origTmpdir = process.env.TMPDIR;
const origCwd = process.cwd();

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "cid-review-"));
  tempDirs.push(dir);
  return dir;
}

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

afterEach(() => {
  process.chdir(origCwd);
  setInteractiveOverride(undefined);
  setSpawnFn(undefined);
  setForegroundFn(undefined);
  setCinnabarFn(undefined);
  setCinnabarChmodSyncForTests(undefined);
  vi.restoreAllMocks();
  if (origCliHome === undefined) {
    delete process.env.CKB_CLI_HOME;
  } else {
    process.env.CKB_CLI_HOME = origCliHome;
  }
  process.env.PATH = origPath;
  if (origCidConfig === undefined) {
    delete process.env.CID_CONFIG;
  } else {
    process.env.CID_CONFIG = origCidConfig;
  }
  if (origSeqBin === undefined) {
    delete process.env.CID_SEQUENCER_BIN;
  } else {
    process.env.CID_SEQUENCER_BIN = origSeqBin;
  }
  if (origCinnabarBin === undefined) {
    delete process.env.CID_CINNABAR_BIN;
  } else {
    process.env.CID_CINNABAR_BIN = origCinnabarBin;
  }
  if (origHome === undefined) {
    delete process.env.HOME;
  } else {
    process.env.HOME = origHome;
  }
  if (origTmpdir === undefined) {
    delete process.env.TMPDIR;
  } else {
    process.env.TMPDIR = origTmpdir;
  }
  while (tempDirs.length) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("embedded CKB-VM Process.init_state", () => {
  it("loads the native CKB-VM host without CID_SSRI_RUNNER", () => {
    expect(resolveNativeSsriLib()).toBeTruthy();
  });

  it("executes stdin as instance_salt and returns stdout as initial data", async () => {
    const elfPath = join(
      dirname(fileURLToPath(import.meta.url)),
      "fixtures",
      "ssri_echo.elf",
    );
    const elf = new Uint8Array(readFileSync(elfPath));
    const salt = new TextEncoder().encode("instance-salt");
    const out = await executeProcessInitState(elf, salt);
    expect(Buffer.from(out).toString("utf8")).toBe("instance-salt");
    expect(PROCESS_INIT_STATE).toBe("Process.init_state");
  });

  it("captures cinnabar_main! pipe()+write(pipe.1) SSRI return bytes", async () => {
    const elfPath = join(
      dirname(fileURLToPath(import.meta.url)),
      "fixtures",
      "ssri_cinnabar_pipe.elf",
    );
    const elf = new Uint8Array(readFileSync(elfPath));
    const out = await executeProcessInitState(elf, new TextEncoder().encode("salt"));
    expect(Buffer.from(out).toString("utf8")).toBe("non-empty-init-state");
  });
});

describe("requireBinary install prompt", () => {
  it("asks to install when interactive and the binary is missing", async () => {
    const dir = tempDir();
    process.env.PATH = dir;
    setInteractiveOverride(true);
    let question = "";
    await expect(
      requireBinary({
        name: "cid-backend-daemon",
        install: "cargo install --git https://github.com/CKBCID/ckb-cid-backend-server --locked --bin cid-backend-daemon",
        globals: { json: false },
        prompt: {
          confirm: async (q) => {
            question = q;
            return false;
          },
          prompt: async (_q, d) => d,
        },
      }),
    ).rejects.toThrow(/cid-backend-daemon is required/);
    expect(question).toMatch(/Install now/);
    expect(question).toContain("cid-backend-daemon");
  });

  it("does not auto-install when non-interactive", async () => {
    const dir = tempDir();
    process.env.PATH = dir;
    setInteractiveOverride(false);
    let asked = false;
    await expect(
      requireBinary({
        name: "cid-backend-daemon",
        install: "cargo install cid-backend-daemon",
        globals: { json: true },
        prompt: {
          confirm: async () => {
            asked = true;
            return true;
          },
          prompt: async (_q, d) => d,
        },
      }),
    ).rejects.toThrow(/cid-backend-daemon is not installed/);
    expect(asked).toBe(false);
  });
});

describe("interactive process init project name", () => {
  it("asks for the project name defaulting to the directory name", async () => {
    const dir = tempDir();
    let prompted: { question: string; fallback: string } | undefined;
    const result = await runProcessInit({
      cwd: dir,
      auto: false,
      prompter: {
        confirm: async () => false,
        prompt: async (question, fallback) => {
          prompted = { question, fallback };
          return "custom-process";
        },
      },
    });
    expect(prompted?.question).toMatch(/Project name/i);
    expect(prompted?.fallback).toBeTruthy();
    expect(result.name).toBe("custom-process");
  });
});

describe("state show on-chain lookup", () => {
  it("queries the chain for a Type ID that is not in the local store", async () => {
    process.env.CKB_CLI_HOME = tempDir();
    const typeArgs = `0x${"ab".repeat(32)}`;
    const origFetch = globalThis.fetch;
    const calls: unknown[] = [];
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      calls.push(JSON.parse(String(init?.body ?? "{}")));
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          result: {
            objects: [
              {
                out_point: { tx_hash: `0x${"11".repeat(32)}`, index: "0x0" },
                output: {
                  capacity: "0x1",
                  lock: { code_hash: `0x${"22".repeat(32)}`, hash_type: "type", args: "0x" },
                  type: {
                    code_hash: "0x00000000000000000000000000000000000000000000000000545950455f4944",
                    hash_type: "type",
                    args: typeArgs,
                  },
                },
                output_data: "0xabcd",
              },
            ],
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;
    const cap = captureStdout();
    try {
      await program().parseAsync(["node", "cid", "--json", "process", "state", "show", typeArgs]);
    } finally {
      globalThis.fetch = origFetch;
    }
    const payload = JSON.parse(cap.restore());
    expect(payload.stored).toBe(false);
    expect(payload.lock).toBeTruthy();
    expect(payload.type).toBeTruthy();
    expect(payload.data).toBe("0xabcd");
    const body = calls[0] as { method: string; params: Array<{ script: { args: string } }> };
    expect(body.method).toBe("get_cells");
    expect(body.params[0]?.script.args).toBe(typeArgs);
  });

  it("looks up an unstored Process Type ID by TYPE_ID script hash", async () => {
    process.env.CKB_CLI_HOME = tempDir();
    const typeArgs = `0x${"ab".repeat(32)}`;
    const type = typeIdScript(typeArgs);
    const typeId = scriptHash(type);
    expect(typeId).not.toBe(typeArgs);
    const origFetch = globalThis.fetch;
    const calls: Array<{ args?: string; mode?: string }> = [];
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        params: Array<{ script?: { args?: string }; script_search_mode?: string }>;
      };
      const search = body.params[0];
      calls.push({ args: search?.script?.args, mode: search?.script_search_mode });
      const empty = {
        jsonrpc: "2.0",
        id: 1,
        result: { objects: [] },
      };
      const hit = {
        jsonrpc: "2.0",
        id: 1,
        result: {
          objects: [
            {
              out_point: { tx_hash: `0x${"11".repeat(32)}`, index: "0x0" },
              output: {
                capacity: "0x1",
                lock: { code_hash: `0x${"22".repeat(32)}`, hash_type: "type", args: "0x" },
                type: {
                  code_hash: type.codeHash,
                  hash_type: type.hashType,
                  args: typeArgs,
                },
              },
              output_data: "0xbeef",
            },
          ],
        },
      };
      const usingHashAsArgs = search?.script?.args?.toLowerCase() === typeId.toLowerCase();
      const payload = usingHashAsArgs ? empty : hit;
      return new Response(JSON.stringify(payload), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;
    const cap = captureStdout();
    try {
      await program().parseAsync(["node", "cid", "--json", "process", "state", "show", typeId]);
    } finally {
      globalThis.fetch = origFetch;
    }
    const payload = JSON.parse(cap.restore());
    expect(payload.stored).toBe(false);
    expect(payload.typeId.toLowerCase()).toBe(typeId.toLowerCase());
    expect(payload.typeIdArgs.toLowerCase()).toBe(typeArgs.toLowerCase());
    expect(payload.data).toBe("0xbeef");
    expect(calls.some((c) => c.args?.toLowerCase() === typeId.toLowerCase())).toBe(true);
    expect(calls.some((c) => c.mode === "prefix" || c.args === "0x")).toBe(true);
  });

  it("uses the stored network unless --network is passed", async () => {
    const home = tempDir();
    process.env.CKB_CLI_HOME = home;
    const typeArgs = `0x${"cd".repeat(32)}`;
    appendStateTypeId({
      typeId: `0x${"ee".repeat(32)}`,
      typeIdArgs: typeArgs,
      network: "mainnet",
      createdAt: new Date().toISOString(),
    });
    const origFetch = globalThis.fetch;
    const urls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      urls.push(String(input));
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          result: {
            objects: [
              {
                out_point: { tx_hash: `0x${"11".repeat(32)}`, index: "0x0" },
                output: {
                  capacity: "0x1",
                  lock: { code_hash: `0x${"22".repeat(32)}`, hash_type: "type", args: "0x" },
                  type: {
                    code_hash: "0x00000000000000000000000000000000000000000000000000545950455f4944",
                    hash_type: "type",
                    args: typeArgs,
                  },
                },
                output_data: "0x",
              },
            ],
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;
    const cap = captureStdout();
    try {
      await program().parseAsync(["node", "cid", "--json", "process", "state", "show", typeArgs]);
    } finally {
      globalThis.fetch = origFetch;
    }
    const payload = JSON.parse(cap.restore());
    expect(payload.network).toBe("mainnet");
    expect(payload.stored).toBe(true);
    expect(urls.some((u) => u.includes("mainnet.ckb.dev"))).toBe(true);
  });
});

describe("live ckb-cinnabar / ckb-cli TTY", () => {
  it("inherits TTY when stdin or stderr is a TTY", () => {
    expect(shouldInheritTty({ stdin: { isTTY: true }, stderr: { isTTY: false } })).toBe(true);
    expect(shouldInheritTty({ stdin: { isTTY: false }, stderr: { isTTY: true } })).toBe(true);
    expect(shouldInheritTty({ stdin: { isTTY: false }, stderr: { isTTY: false } })).toBe(false);
  });

  it("requests inheritTty for live cinnabar when a TTY is present", () => {
    const calls: Array<{ inheritTty?: boolean }> = [];
    setSpawnFn((_file, _args, opts) => {
      calls.push({ inheritTty: opts?.inheritTty });
      return { status: 0, stdout: "{}", stderr: "" };
    });
    const orig = shouldInheritTty;
    // invokeCinnabar uses shouldInheritTty() at call time; with no TTY this is false.
    invokeCinnabar(["--json", "deploy"], tempDir());
    expect(calls[0]?.inheritTty).toBe(orig());
  });
});

describe("sequencer CID_CONFIG", () => {
  it("unsets CLI YAML CID_CONFIG unless a daemon TOML config was given", () => {
    process.env.CKB_CLI_HOME = tempDir();
    process.env.CID_CONFIG = "/tmp/cli-config.yaml";
    process.env.CID_SEQUENCER_BIN = "cid-backend-daemon";
    const captured: Array<NodeJS.ProcessEnv | undefined> = [];
    setForegroundFn((_file, _args, opts) => {
      captured.push(opts?.env);
      return {
        pid: 4242,
        wait: Promise.resolve(0),
        kill: () => true,
      };
    });
    startSequencerForeground({
      rpcUrl: "https://testnet.ckb.dev/rpc",
      cidLockCodeHash: DEFAULT_TESTNET_CID_LOCK.codeHash,
      cidLockHashType: DEFAULT_TESTNET_CID_LOCK.hashType,
    });
    expect(captured[0]?.CID_CONFIG).toBeUndefined();

    startSequencerForeground({
      configPath: "/tmp/daemon.toml",
      rpcUrl: "https://testnet.ckb.dev/rpc",
      cidLockCodeHash: DEFAULT_TESTNET_CID_LOCK.codeHash,
      cidLockHashType: DEFAULT_TESTNET_CID_LOCK.hashType,
    });
    expect(captured[1]?.CID_CONFIG).toBe("/tmp/daemon.toml");
  });
});

describe("state create missing ELF error", () => {
  it("tells the user to run process build and process deploy", async () => {
    const dir = tempDir();
    mkdirSync(join(dir, "deployment", "testnet"), { recursive: true });
    writeFileSync(
      join(dir, "deployment", "testnet", "demo.json"),
      JSON.stringify([
        {
          name: "demo",
          operation: "deploy",
          version: "v0.1.0",
          tx_hash: "",
          out_index: 0,
          type_id: `0x${"aa".repeat(32)}`,
        },
      ]),
    );
    await expect(
      createProcessState({
        contract: "demo",
        tag: "v0.1.0",
        payerAddress:
          "ckt1qzda0cr08m85hc8jlnfp3zer7xulejywt49kt2rr0vthywaa50xwsqg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zygfhutwy",
        network: "testnet",
        cwd: dir,
        rpcUrl: "https://testnet.ckb.dev/rpc",
        config: {
          network: "testnet",
          rpcUrl: "https://testnet.ckb.dev/rpc",
          cidLock: DEFAULT_TESTNET_CID_LOCK,
        },
      }),
    ).rejects.toThrow(/OutPoint|process deploy/);
  });
});

describe("embedded cinnabar", () => {
  it("resolves the packaged binary without requiring ckb-cinnabar on PATH", () => {
    const embedded = resolveEmbeddedCinnabarBin();
    expect(embedded).toBeTruthy();
    expect(resolveCinnabarBin()).toBe(embedded);
  });

  it("restores the executable bit when pack drops it", () => {
    const dir = tempDir();
    const bin = join(dir, "ckb-cinnabar");
    writeFileSync(bin, "#!/bin/sh\nexit 0\n", "utf8");
    chmodSync(bin, 0o644);
    process.env.CID_CINNABAR_BIN = bin;
    expect(resolveCinnabarBin()).toBe(bin);
    expect(statSync(bin).mode & 0o100).not.toBe(0);
  });

  it("restores owner execute when only group/other execute bits are set", () => {
    const dir = tempDir();
    const bin = join(dir, "ckb-cinnabar");
    writeFileSync(bin, "#!/bin/sh\nexit 0\n", "utf8");
    chmodSync(bin, 0o610);
    process.env.CID_CINNABAR_BIN = bin;
    expect(resolveCinnabarBin()).toBe(bin);
    expect(statSync(bin).mode & 0o100).not.toBe(0);
  });

  it("rejects a CID_CINNABAR_BIN override that is not a regular file", () => {
    const dir = tempDir();
    process.env.CID_CINNABAR_BIN = dir;
    expect(() => resolveCinnabarBin()).toThrow(/not a regular file/);
  });

  it("resolves a filename-only CID_CINNABAR_BIN against the current directory", () => {
    const dir = tempDir();
    const bin = join(dir, "ckb-cinnabar");
    writeFileSync(bin, "#!/bin/sh\nexit 0\n", "utf8");
    chmodSync(bin, 0o755);
    process.chdir(dir);
    process.env.CID_CINNABAR_BIN = "ckb-cinnabar";
    expect(resolveCinnabarBin()).toBe(bin);
  });

  it.each(["EPERM", "EACCES", "EROFS"] as const)(
    "stages a writable cache copy when chmod fails with %s",
    (code) => {
      const home = tempDir();
      process.env.HOME = home;
      const dir = tempDir();
      const bin = join(dir, "ckb-cinnabar");
      const body = "#!/bin/sh\necho cached-cinnabar\n";
      writeFileSync(bin, body, "utf8");
      chmodSync(bin, 0o644);
      process.env.CID_CINNABAR_BIN = bin;
      setCinnabarChmodSyncForTests((path, mode) => {
        if (String(path) === bin) {
          const err = new Error(code) as NodeJS.ErrnoException;
          err.code = code;
          throw err;
        }
        fs.chmodSync(path, mode);
      });
      const resolved = resolveCinnabarBin();
      const sha = createHash("sha256").update(body).digest("hex");
      expect(resolved).toBe(join(home, ".cid", "cache", "cinnabar", sha, "ckb-cinnabar"));
      expect(statSync(resolved).mode & 0o100).not.toBe(0);
      expect(statSync(join(home, ".cid", "cache", "cinnabar")).mode & 0o077).toBe(0);
      expect(readFileSync(resolved, "utf8")).toBe(body);
      expect(resolveCinnabarBin()).toBe(resolved);
    },
  );

  it("refuses a symlink home cache directory instead of executing an untrusted binary", () => {
    const home = tempDir();
    process.env.HOME = home;
    const evil = tempDir();
    mkdirSync(join(home, ".cid", "cache"), { recursive: true, mode: 0o700 });
    fs.symlinkSync(evil, join(home, ".cid", "cache", "cinnabar"));
    const dir = tempDir();
    const bin = join(dir, "ckb-cinnabar");
    writeFileSync(bin, "#!/bin/sh\nexit 0\n", "utf8");
    chmodSync(bin, 0o644);
    process.env.CID_CINNABAR_BIN = bin;
    setCinnabarChmodSyncForTests((path, mode) => {
      if (String(path) === bin) {
        const err = new Error("EPERM") as NodeJS.ErrnoException;
        err.code = "EPERM";
        throw err;
      }
      fs.chmodSync(path, mode);
    });
    expect(() => resolveCinnabarBin()).toThrow(/not a real directory|unsafe cinnabar cache/);
  });

  it("refuses a group/world-writable home cache directory", () => {
    const home = tempDir();
    process.env.HOME = home;
    mkdirSync(join(home, ".cid", "cache", "cinnabar"), { recursive: true, mode: 0o700 });
    chmodSync(join(home, ".cid", "cache", "cinnabar"), 0o777);
    const dir = tempDir();
    const bin = join(dir, "ckb-cinnabar");
    writeFileSync(bin, "#!/bin/sh\nexit 0\n", "utf8");
    chmodSync(bin, 0o644);
    process.env.CID_CINNABAR_BIN = bin;
    setCinnabarChmodSyncForTests((path, mode) => {
      if (String(path) === bin) {
        const err = new Error("EPERM") as NodeJS.ErrnoException;
        err.code = "EPERM";
        throw err;
      }
      fs.chmodSync(path, mode);
    });
    expect(() => resolveCinnabarBin()).toThrow(/writable by group or others|unsafe cinnabar cache/);
  });

  it("uses a private TMPDIR cache when the home cache is unusable", () => {
    const home = tempDir();
    process.env.HOME = home;
    writeFileSync(join(home, ".cid"), "not-a-directory");
    const privateTmp = tempDir();
    chmodSync(privateTmp, 0o700);
    process.env.TMPDIR = privateTmp;
    const dir = tempDir();
    const bin = join(dir, "ckb-cinnabar");
    const body = "#!/bin/sh\necho tmp-cached-cinnabar\n";
    writeFileSync(bin, body, "utf8");
    chmodSync(bin, 0o644);
    process.env.CID_CINNABAR_BIN = bin;
    setCinnabarChmodSyncForTests((path, mode) => {
      if (String(path) === bin) {
        const err = new Error("EPERM") as NodeJS.ErrnoException;
        err.code = "EPERM";
        throw err;
      }
      fs.chmodSync(path, mode);
    });
    const resolved = resolveCinnabarBin();
    const sha = createHash("sha256").update(body).digest("hex");
    expect(resolved).toBe(join(privateTmp, "cid-cinnabar-cache", sha, "ckb-cinnabar"));
    expect(readFileSync(resolved, "utf8")).toBe(body);
  });

  it("refuses the default world-writable tmp fallback when the home cache is unusable", () => {
    const home = tempDir();
    process.env.HOME = home;
    writeFileSync(join(home, ".cid"), "not-a-directory");
    delete process.env.TMPDIR;
    const dir = tempDir();
    const bin = join(dir, "ckb-cinnabar");
    writeFileSync(bin, "#!/bin/sh\nexit 0\n", "utf8");
    chmodSync(bin, 0o644);
    process.env.CID_CINNABAR_BIN = bin;
    setCinnabarChmodSyncForTests((path, mode) => {
      if (String(path) === bin) {
        const err = new Error("EPERM") as NodeJS.ErrnoException;
        err.code = "EPERM";
        throw err;
      }
      fs.chmodSync(path, mode);
    });
    expect(() => resolveCinnabarBin()).toThrow(/writable by group or others|unsafe cinnabar cache|could not be staged/);
  });

  it("does not spawn cargo install when the override binary is missing", async () => {
    const dir = tempDir();
    mkdirSync(join(dir, "build", "release"), { recursive: true });
    writeFileSync(join(dir, "build", "release", "demo"), "elf");
    process.chdir(dir);
    process.env.PATH = `${dir}:/usr/bin:/bin`;
    process.env.CID_CINNABAR_BIN = join(dir, "missing-ckb-cinnabar");
    const cargo: string[] = [];
    setSpawnFn((file, args) => {
      cargo.push([file, ...args].join(" "));
      return { status: 0, stdout: "", stderr: "" };
    });
    await expect(
      program().parseAsync([
        "node",
        "cid",
        "--json",
        "process",
        "deploy",
        "--contract",
        "demo",
        "--tag",
        "v0.1.0",
        "--payer-address",
        "ckt1qzda0cr08m85hc8jlnfp3zer7xulejywt49kt2rr0vthywaa50xwsqg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zygfhutwy",
      ]),
    ).rejects.toThrow(/CID_CINNABAR_BIN is set to .*missing-ckb-cinnabar/);
    expect(cargo.some((c) => c.startsWith("cargo "))).toBe(false);
  });
});
