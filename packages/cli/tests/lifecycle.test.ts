import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildProgram } from "../src/index.js";
import { setSpawnFn, setForegroundFn } from "../src/tools.js";
import { setInteractiveOverride } from "../src/io.js";
import { setCinnabarFn } from "../src/ckb/cinnabar.js";
import { setCkbCliSignFn } from "../src/ckb/ckb-cli.js";
import { setSsriRunner } from "../src/ckb/ssri-vm.js";
import { appendStateTypeId, loadStateTypeIdStore } from "../src/ckb/state-store.js";
import { writePidFile, readPidFile } from "../src/sequencer/daemon.js";
import { spawn } from "node:child_process";
import { Command } from "commander";

const tempDirs: string[] = [];
const origCwd = process.cwd();
const origCliHome = process.env.CKB_CLI_HOME;
const origPath = process.env.PATH;
const origCinnabarBin = process.env.CID_CINNABAR_BIN;

function tempDir(): string {
  // The build mocks compare paths against process.cwd(), which resolves macOS /var symlinks.
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "cid-lifecycle-")));
  tempDirs.push(dir);
  return dir;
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

function fakeBin(dir: string, name: string, script = "#!/bin/sh\nexit 0\n"): string {
  const path = join(dir, name);
  writeFileSync(path, script, "utf8");
  chmodSync(path, 0o755);
  return path;
}

afterEach(() => {
  process.chdir(origCwd);
  setSpawnFn(undefined);
  setForegroundFn(undefined);
  setInteractiveOverride(undefined);
  setCinnabarFn(undefined);
  setCkbCliSignFn(undefined);
  setSsriRunner(undefined);
  if (origCliHome === undefined) {
    delete process.env.CKB_CLI_HOME;
  } else {
    process.env.CKB_CLI_HOME = origCliHome;
  }
  process.env.PATH = origPath;
  if (origCinnabarBin === undefined) {
    delete process.env.CID_CINNABAR_BIN;
  } else {
    process.env.CID_CINNABAR_BIN = origCinnabarBin;
  }
  while (tempDirs.length) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("cid process init", () => {
  it("non-interactive / --json uses the default project name and applies every item", async () => {
    const dir = tempDir();
    process.chdir(dir);
    const cap = captureStdout();
    try {
      await program().parseAsync(["node", "cid", "--json", "process", "init"]);
    } finally {
      cap.restore();
    }
    const agents = readFileSync(join(dir, "AGENTS.md"), "utf8");
    expect(agents).toContain("Process.init_state");
    expect(agents).toContain("Process.new_context");
    expect(agents).toContain("Process.handle");
    expect(agents).not.toContain("Process.filter");
    expect(readFileSync(join(dir, "README.md"), "utf8")).toContain("cid process build");
    expect(readFileSync(join(dir, "Makefile"), "utf8")).toContain("cargo test");
    expect(readFileSync(join(dir, ".gitignore"), "utf8")).toMatch(/target/);
  });

  it("does not overwrite existing files and errors if ssri.rs lacks Process.init_state", async () => {
    const dir = tempDir();
    mkdirSync(join(dir, "contracts", "demo", "src"), { recursive: true });
    writeFileSync(join(dir, "README.md"), "keep-me\n", "utf8");
    writeFileSync(
      join(dir, "contracts", "demo", "src", "ssri.rs"),
      `pub fn batch_handler() {}\n`,
      "utf8",
    );
    process.chdir(dir);
    await expect(program().parseAsync(["node", "cid", "--json", "process", "init"])).rejects.toThrow(
      /missing Process\.init_state/,
    );
    expect(readFileSync(join(dir, "README.md"), "utf8")).toBe("keep-me\n");
  });

  it("leaves existing files untouched when applying remaining scaffold files", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "README.md"), "keep-me\n", "utf8");
    writeFileSync(join(dir, "Makefile"), "custom:\n\t@echo keep-me\n");
    process.chdir(dir);
    const cap = captureStdout();
    try {
      await program().parseAsync(["node", "cid", "--json", "process", "init", "--name", "demo"]);
    } finally {
      cap.restore();
    }
    expect(readFileSync(join(dir, "README.md"), "utf8")).toBe("keep-me\n");
    expect(readFileSync(join(dir, "Makefile"), "utf8")).toBe("custom:\n\t@echo keep-me\n");
    const agents = readFileSync(join(dir, "AGENTS.md"), "utf8");
    expect(agents).toContain("Process.init_state");
    expect(agents).toContain("Process.handle");
    const mainRs = readFileSync(join(dir, "contracts/demo/src/main.rs"), "utf8");
    expect(mainRs).toContain('"Process.new_context"');
    expect(mainRs).toContain('"Process.handle"');
    expect(mainRs).not.toContain('"Process.filter"');
  });

  it("supplements AGENTS.md instead of replacing it", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "AGENTS.md"), "# existing notes\n", "utf8");
    process.chdir(dir);
    const cap = captureStdout();
    try {
      await program().parseAsync(["node", "cid", "--json", "process", "init", "--name", "demo"]);
    } finally {
      cap.restore();
    }
    const agents = readFileSync(join(dir, "AGENTS.md"), "utf8");
    expect(agents).toContain("# existing notes");
    expect(agents).toContain("Process.init_state");
  });
});

describe("cid process build", () => {
  it("continues after one crate fails and exits non-zero", async () => {
    const dir = tempDir();
    mkdirSync(join(dir, "contracts", "ok"), { recursive: true });
    mkdirSync(join(dir, "contracts", "bad"), { recursive: true });
    writeFileSync(join(dir, "contracts", "ok", "Makefile"), "build:\n\ttrue\n");
    writeFileSync(join(dir, "contracts", "bad", "Makefile"), "build:\n\tfalse\n");
    process.chdir(dir);

    const calls: string[] = [];
    setSpawnFn((file, args) => {
      calls.push([file, ...args].join(" "));
      if (file === "rustup") {
        return { status: 0, stdout: "riscv64imac-unknown-none-elf\n", stderr: "" };
      }
      if (file === "make" && args.includes(join(dir, "contracts", "bad"))) {
        return { status: 1, stdout: "", stderr: "boom" };
      }
      return { status: 0, stdout: "", stderr: "" };
    });

    const cap = captureStdout();
    let err: unknown;
    try {
      await program().parseAsync(["node", "cid", "--json", "process", "build"]);
    } catch (e) {
      err = e;
    }
    const out = cap.restore();
    expect(err).toMatchObject({ message: expect.stringContaining("one or more contracts failed") });
    const payload = JSON.parse(out);
    expect(payload.ok).toBe(false);
    expect(payload.results).toHaveLength(2);
    expect(payload.results.filter((r: { ok: boolean }) => r.ok)).toHaveLength(1);
    expect(payload.results.filter((r: { ok: boolean }) => !r.ok)).toHaveLength(1);
    expect(calls.some((c) => c.includes("contracts/ok") || c.includes("contracts/bad"))).toBe(true);
  });

  it("retries make prepare on later crates if an earlier prepare failed", async () => {
    const dir = tempDir();
    mkdirSync(join(dir, "contracts", "aaa"), { recursive: true });
    mkdirSync(join(dir, "contracts", "zzz"), { recursive: true });
    writeFileSync(join(dir, "contracts", "aaa", "Makefile"), "build:\n\ttrue\n");
    writeFileSync(join(dir, "contracts", "zzz", "Makefile"), "prepare:\n\ttrue\nbuild:\n\ttrue\n");
    process.chdir(dir);

    const calls: string[] = [];
    setSpawnFn((file, args) => {
      calls.push([file, ...args].join(" "));
      if (file === "rustup") {
        return { status: 0, stdout: "x86_64-unknown-linux-gnu\n", stderr: "" };
      }
      if (file === "make" && args.includes("prepare") && args.includes(join(dir, "contracts", "aaa"))) {
        return { status: 1, stdout: "", stderr: "No rule to make target 'prepare'" };
      }
      return { status: 0, stdout: "", stderr: "" };
    });

    const cap = captureStdout();
    let err: unknown;
    try {
      await program().parseAsync(["node", "cid", "--json", "process", "build"]);
    } catch (e) {
      err = e;
    }
    const out = cap.restore();
    expect(err).toMatchObject({ message: expect.stringContaining("one or more contracts failed") });
    const payload = JSON.parse(out);
    expect(payload.results).toHaveLength(2);
    const prepareCalls = calls.filter((c) => c.includes("prepare"));
    expect(prepareCalls.some((c) => c.includes("contracts/aaa"))).toBe(true);
    expect(prepareCalls.some((c) => c.includes("contracts/zzz"))).toBe(true);
    const zzz = payload.results.find((r: { crate: string }) => r.crate === "zzz");
    expect(zzz.ok).toBe(true);
    expect(zzz.prepared).toBe(true);
  });
});

describe("cid process deploy / migrate", () => {
  // Synthetic secp lock args 0x11… and 0x22… on testnet.
  const payer = "ckt1qzda0cr08m85hc8jlnfp3zer7xulejywt49kt2rr0vthywaa50xwsqg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zygfhutwy";
  const owner = "ckt1qzda0cr08m85hc8jlnfp3zer7xulejywt49kt2rr0vthywaa50xwsqfzyg3zyg3zyg3zyg3zyg3zyg3zyg3zygs7lpc2t";
  const deploy = ["node", "cid", "process", "deploy", "--contract", "simple_orderbook", "--tag", "v0.1.0"];

  function setupDeployment(cinnabarScript?: string): string {
    const dir = tempDir();
    mkdirSync(join(dir, "build", "release"), { recursive: true });
    writeFileSync(join(dir, "build", "release", "simple_orderbook"), "elf");
    fakeBin(dir, "ckb-cli");
    const cinnabar = fakeBin(dir, "ckb-cinnabar", cinnabarScript);
    process.chdir(dir);
    process.env.PATH = `${dir}:/usr/bin:/bin`;
    process.env.CID_CINNABAR_BIN = cinnabar;
    return dir;
  }

  it("deploy requires --contract, --tag and --payer-address", async () => {
    await expect(program().parseAsync(["node", "cid", "process", "deploy"])).rejects.toThrow(
      /required option|--contract|--tag/i,
    );
    await expect(
      program().parseAsync(["node", "cid", "process", "deploy", "--contract", "demo"]),
    ).rejects.toThrow(/required option|--tag/i);
    await expect(program().parseAsync(deploy)).rejects.toThrow(/--payer-address/);
    await expect(
      program().parseAsync([...deploy, "--contract-owner-address", owner]),
    ).rejects.toThrow(/--payer-address/);
  });

  it.each([
    { flags: ["--payer-address", "  "], error: /--payer-address.*testnet/ },
    { flags: ["--payer-address", payer, "--contract-owner-address", ""], error: /--contract-owner-address.*testnet/ },
    { flags: ["--network", "mainnet", "--payer-address", payer], error: /--payer-address.*mainnet/ },
    { flags: ["--payer-address", payer, "--contract-owner-address", "ckt1bad"], error: /--contract-owner-address.*testnet/ },
  ])("rejects invalid deploy inputs before calling cinnabar: $flags", async ({ flags, error }) => {
    setupDeployment();
    setSpawnFn(() => { throw new Error("unexpected tool invocation"); });
    await expect(program().parseAsync([...deploy, ...flags])).rejects.toThrow(error);
  });

  it("migrate requires --contract, --from-tag, and --to-tag", async () => {
    await expect(program().parseAsync(["node", "cid", "process", "migrate"])).rejects.toThrow(
      /required option/i,
    );
    await expect(
      program().parseAsync([
        "node",
        "cid",
        "process",
        "migrate",
        "--contract",
        "demo",
        "--from-tag",
        "v1",
      ]),
    ).rejects.toThrow(/required option|--to-tag/i);
  });

  it("deploy errors on missing artifact without auto-building", async () => {
    const dir = tempDir();
    process.chdir(dir);
    await expect(
      program().parseAsync([
        "node",
        "cid",
        "process",
        "deploy",
        "--contract",
        "demo",
        "--tag",
        "v0.1.0",
        "--payer-address",
        payer,
      ]),
    ).rejects.toThrow(/process build/);
  });

  it.each([
    { flags: [], expectedOwner: payer, typeId: true },
    { flags: ["--contract-owner-address", owner, "--no-type-id"], expectedOwner: owner, typeId: false },
  ])("deploy passes the selected payer and effective owner exactly once: $flags", async ({ flags, expectedOwner, typeId }) => {
    setupDeployment('#!/bin/sh\necho "      --json  Print JSON"\n');
    const invocations: string[][] = [];
    setCinnabarFn((args) => {
      invocations.push(args);
      return { ok: true, stdout: `{"ok":true}`, stderr: "", parsed: { ok: true } };
    });
    const cap = captureStdout();
    let stdout: string;
    try {
      await program().parseAsync([...deploy, "--json", "--payer-address", payer, ...flags]);
    } finally {
      stdout = cap.restore();
    }
    expect(JSON.parse(stdout)).toMatchObject({
      payer, contractOwner: expectedOwner, typeId, cinnabar: { ok: true },
    });
    expect(invocations).toEqual([[
      "--json", "--network", "testnet", "deploy",
      "--contract-name", "simple_orderbook", "--tag", "v0.1.0",
      "--payer-address", payer, "--contract-owner-address", expectedOwner,
      ...(typeId ? ["--type-id"] : []),
    ]]);
  });

  it.each([
    { command: "deploy", flags: ["--tag", "v0.1.0", "--payer-address", payer] },
    { command: "migrate", flags: ["--from-tag", "v0.1.0", "--to-tag", "v0.1.1"] },
  ])("$command keeps cid --json working with a text-only ckb-cinnabar", async ({ command, flags }) => {
    const dir = setupDeployment(`#!/bin/sh
echo "$*" >> calls
if [ "$1" = "--help" ]; then
  echo "  -n, --network <NETWORK>"
  exit 0
fi
if [ "$1" = "--json" ]; then
  echo "unexpected argument '--json' found" >&2
  exit 2
fi
echo "Transaction hash: 0x1234"
`);
    const cap = captureStdout();
    let stdout: string;
    try {
      await program().parseAsync([
        "node", "cid", "--json", "process", command, "--contract", "simple_orderbook", ...flags,
      ]);
    } finally {
      stdout = cap.restore();
    }
    expect(JSON.parse(stdout).cinnabar).toContain("Transaction hash: 0x1234");
    const extra = command === "deploy" ? `--contract-owner-address ${payer} --type-id` : "--type-id-mode keep";
    expect(readFileSync(join(dir, "calls"), "utf8").trim().split("\n")).toEqual([
      "--help",
      `--network testnet ${command} --contract-name simple_orderbook ${flags.join(" ")} ${extra}`,
    ]);
  });

  it("stops before deployment if the cinnabar capability check fails", async () => {
    setupDeployment();
    const calls: string[][] = [];
    setSpawnFn((_file, args) => {
      calls.push(args);
      return { status: 1, stdout: "", stderr: "could not load library" };
    });
    await expect(program().parseAsync([...deploy, "--payer-address", payer]))
      .rejects.toThrow(/--help failed: could not load library/);
    expect(calls).toEqual([["--help"]]);
  });

  it("reports the exit code without retrying when cinnabar writes directly to the terminal", async () => {
    setupDeployment();
    const calls: string[][] = [];
    setSpawnFn((_file, args) => {
      calls.push(args);
      return args[0] === "--help"
        ? { status: 0, stdout: "      --json\n", stderr: "" }
        : { status: 2, stdout: "", stderr: "" };
    });
    await expect(program().parseAsync([...deploy, "--payer-address", payer]))
      .rejects.toThrow(/deploy failed: .*exit code 2/);
    expect(calls.filter((args) => args.includes("deploy"))).toHaveLength(1);
    expect(calls[1]?.[0]).toBe("--json");
  });

  it("deploy errors when the embedded cinnabar override is missing (does not cargo-install)", async () => {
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
        payer,
      ]),
    ).rejects.toThrow(/CID_CINNABAR_BIN is set to .*missing-ckb-cinnabar/);
    expect(cargo.some((c) => c.startsWith("cargo "))).toBe(false);
  });
});

describe("cid process state create payer", () => {
  const payer = "ckt1qzda0cr08m85hc8jlnfp3zer7xulejywt49kt2rr0vthywaa50xwsqg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zygfhutwy";
  const mainnetPayer = "ckb1qzda0cr08m85hc8jlnfp3zer7xulejywt49kt2rr0vthywaa50xwsqg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg89hyyu";
  const create = ["node", "cid", "process", "state", "create", "--contract", "demo", "--tag", "v0.1.0"];

  it("requires --contract, --tag and --payer-address", async () => {
    await expect(program().parseAsync(["node", "cid", "process", "state", "create"])).rejects.toThrow(
      /required option|--contract|--tag|--payer-address/i,
    );
    await expect(
      program().parseAsync(["node", "cid", "process", "state", "create", "--contract", "demo", "--tag", "v0.1.0"]),
    ).rejects.toThrow(/--payer-address/);
  });

  it.each([
    { flags: ["--payer-address", "  "], error: /--payer-address.*testnet/ },
    { flags: ["--payer-address", "ckt1bad"], error: /--payer-address.*testnet/ },
    { flags: ["--payer-address", mainnetPayer], error: /--payer-address.*testnet/ },
    { flags: ["--network", "mainnet", "--payer-address", payer], error: /--payer-address.*mainnet/ },
  ])("rejects invalid state-create payer inputs: $flags", async ({ flags, error }) => {
    setSpawnFn(() => {
      throw new Error("unexpected tool invocation");
    });
    await expect(program().parseAsync([...create, ...flags])).rejects.toThrow(error);
  });
});

describe("cid process list", () => {
  it("reads deployment/<network>/<contract>.json including consumed records", async () => {
    const dir = tempDir();
    mkdirSync(join(dir, "deployment", "testnet"), { recursive: true });
    mkdirSync(join(dir, "deployment", "mainnet"), { recursive: true });
    writeFileSync(
      join(dir, "deployment", "testnet", "demo.json"),
      JSON.stringify([
        {
          name: "demo",
          operation: "deploy",
          version: "v0.1.0",
          tx_hash: `0x${"11".repeat(32)}`,
          out_index: 0,
          type_id: `0x${"aa".repeat(32)}`,
        },
        {
          name: "demo",
          operation: "consume",
          version: "v0.0.1",
          tx_hash: `0x${"22".repeat(32)}`,
          out_index: 0,
        },
      ]),
    );
    writeFileSync(
      join(dir, "deployment", "mainnet", "other.json"),
      JSON.stringify([
        {
          name: "other",
          operation: "deploy",
          version: "v1",
          tx_hash: `0x${"33".repeat(32)}`,
          out_index: 1,
        },
      ]),
    );
    process.chdir(dir);
    const cap = captureStdout();
    await program().parseAsync(["node", "cid", "--json", "process", "list"]);
    const payload = JSON.parse(cap.restore());
    expect(payload.records).toHaveLength(3);
    expect(payload.records.map((r: { operation: string }) => r.operation).sort()).toEqual([
      "consume",
      "deploy",
      "deploy",
    ]);
    expect(payload.records.some((r: { network: string }) => r.network === "mainnet")).toBe(true);
    expect(payload.records.some((r: { network: string }) => r.network === "testnet")).toBe(true);
  });
});

describe("cid sequencer register identity selection", () => {
  beforeEach(() => {
    const home = tempDir();
    process.env.CKB_CLI_HOME = home;
  });

  it("uses the only stored state Type ID", async () => {
    appendStateTypeId({
      typeId: `0x${"ab".repeat(32)}`,
      typeIdArgs: `0x${"cd".repeat(32)}`,
      network: "testnet",
      codeTypeId: `0x${"11".repeat(32)}`,
      codeTypeIdArgs: `0x${"22".repeat(32)}`,
      createdAt: new Date().toISOString(),
    });
    const origFetch = globalThis.fetch;
    const posts: unknown[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      posts.push({ url: String(input), body: init?.body });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;
    const cap = captureStdout();
    try {
      await program().parseAsync(["node", "cid", "--json", "sequencer", "register"]);
    } finally {
      globalThis.fetch = origFetch;
    }
    const payload = JSON.parse(cap.restore());
    expect(payload.identity).toBe(`0x${"ab".repeat(32)}`);
    expect(payload.body.identity_type_id_args).toBe(`0x${"cd".repeat(32)}`);
    expect(payload.body.code_type_id_args).toBe(`0x${"22".repeat(32)}`);
    expect(String((posts[0] as { url: string }).url)).toContain("/v1/processes");
  });

  it("errors when more than one state Type ID is stored unless the user specifies one", async () => {
    appendStateTypeId({
      typeId: `0x${"a1".repeat(32)}`,
      typeIdArgs: `0x${"a1".repeat(32)}`,
      network: "testnet",
      codeTypeIdArgs: `0x${"22".repeat(32)}`,
      createdAt: new Date().toISOString(),
    });
    appendStateTypeId({
      typeId: `0x${"a2".repeat(32)}`,
      typeIdArgs: `0x${"a2".repeat(32)}`,
      network: "testnet",
      codeTypeIdArgs: `0x${"22".repeat(32)}`,
      createdAt: new Date().toISOString(),
    });
    await expect(program().parseAsync(["node", "cid", "sequencer", "register"])).rejects.toThrow(
      /multiple Process state Type IDs/,
    );
  });
});

describe("cid sequencer stop", () => {
  it("only stops a daemon started by this CLI", async () => {
    const home = tempDir();
    process.env.CKB_CLI_HOME = home;
    await expect(program().parseAsync(["node", "cid", "sequencer", "stop"])).rejects.toThrow(
      /only stops a daemon started by this CLI/,
    );

    const child = spawn("sleep", ["30"], { stdio: "ignore" });
    const pid = child.pid!;
    writePidFile({
      pid,
      startedAt: new Date().toISOString(),
      apiUrl: "http://127.0.0.1:9101",
      healthUrl: "http://127.0.0.1:9100",
      bin: "cid-backend-daemon",
    });
    const cap = captureStdout();
    await program().parseAsync(["node", "cid", "--json", "sequencer", "stop"]);
    const payload = JSON.parse(cap.restore());
    expect(payload.pid).toBe(pid);
    expect(readPidFile()).toBeUndefined();
    try {
      child.kill("SIGKILL");
    } catch {
      /* already dead */
    }
  });
});

describe("ckb-cli home and state store", () => {
  it("stores CID extras under ~/.ckb-cli/cid (hyphen, CKB_CLI_HOME)", () => {
    const home = tempDir();
    process.env.CKB_CLI_HOME = home;
    appendStateTypeId({
      typeId: `0x${"ab".repeat(32)}`,
      typeIdArgs: `0x${"cd".repeat(32)}`,
      network: "testnet",
      createdAt: new Date().toISOString(),
    });
    const store = loadStateTypeIdStore();
    expect(store.entries).toHaveLength(1);
    expect(readFileSync(join(home, "cid", "state-type-ids.json"), "utf8")).toContain("typeId");
  });

  it("loads existing state entries that omit payer", () => {
    const home = tempDir();
    process.env.CKB_CLI_HOME = home;
    mkdirSync(join(home, "cid"), { recursive: true });
    writeFileSync(
      join(home, "cid", "state-type-ids.json"),
      JSON.stringify({
        entries: [
          {
            typeId: `0x${"ab".repeat(32)}`,
            typeIdArgs: `0x${"cd".repeat(32)}`,
            network: "testnet",
            createdAt: "2026-01-01T00:00:00.000Z",
          },
        ],
      }),
    );
    const store = loadStateTypeIdStore();
    expect(store.entries).toHaveLength(1);
    expect(store.entries[0]?.payer).toBeUndefined();
    expect(store.entries[0]?.typeId).toBe(`0x${"ab".repeat(32)}`);
  });
});

describe("none of the twelve commands still print not implemented yet", () => {
  it("help lists implemented lifecycle commands", async () => {
    const p = program();
    let out = "";
    p.configureOutput({
      writeOut: (s) => {
        out += s;
      },
      writeErr: (s) => {
        out += s;
      },
    });
    try {
      p.parse(["node", "cid", "process", "--help"]);
    } catch {
      /* commander help */
    }
    expect(out).not.toContain("not implemented yet");
    expect(out).toMatch(/init/);
    expect(out).toMatch(/build/);
    expect(out).toMatch(/deploy/);
  });
});
