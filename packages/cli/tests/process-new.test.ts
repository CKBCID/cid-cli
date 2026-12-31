import { execFileSync } from "node:child_process";
import {
  chmodSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildProgram } from "../src/index.js";
import { findContractMakefiles } from "../src/scaffold/process-build.js";
import { CliError } from "../src/util.js";
import {
  DISPATCHER_REV,
  scaffoldProcessProject,
  toKebabCase,
  toSnakeCase,
  validateProcessName,
} from "../src/scaffold/process-new.js";

const tempDirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "cid-process-new-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("process name normalization", () => {
  it("kebab/snake convert common inputs", () => {
    expect(toKebabCase("MyProcess")).toBe("my-process");
    expect(toSnakeCase("MyProcess")).toBe("my_process");
    expect(toKebabCase("my_process")).toBe("my-process");
    expect(validateProcessName("demo-process")).toEqual({
      kebab: "demo-process",
      snake: "demo_process",
    });
  });

  it("rejects path-like or empty names", () => {
    expect(() => validateProcessName("")).toThrow(CliError);
    expect(() => validateProcessName("../evil")).toThrow(CliError);
    expect(() => validateProcessName("foo/bar")).toThrow(CliError);
    expect(() => validateProcessName("9lives")).toThrow(CliError);
  });
});

describe("cid process new scaffold", () => {
  it("writes a usable Process project including AGENTS.md", () => {
    const parent = tempDir();
    const target = join(parent, "demo-process");
    const result = scaffoldProcessProject({ name: "demo-process", directory: target });

    expect(result.directory).toBe(target);
    expect(result.contractCrate).toBe("demo_process");
    expect(result.policyPackage).toBe("demo-process-policy");
    expect(result.policyCrate).toBe("demo_process_policy");
    expect(result.filesWritten).toContain("AGENTS.md");
    expect(result.filesWritten).toContain("README.md");
    expect(result.filesWritten).toContain("Cargo.toml");
    expect(result.filesWritten).toContain("Makefile");
    expect(result.filesWritten).toContain("contracts/demo_process/Makefile");
    expect(findContractMakefiles(target)).toEqual([join(target, "contracts/demo_process/Makefile")]);
    expect(result.filesWritten).toContain("contracts/demo_process/src/main.rs");
    expect(result.filesWritten).toContain("contracts/demo_process/src/ssri.rs");
    expect(result.filesWritten).toContain("contracts/demo_process/src/verify.rs");
    expect(result.filesWritten).toContain("crates/demo-process-policy/src/lib.rs");
    expect(result.filesWritten).toContain(".gitignore");

    const agents = readFileSync(join(target, "AGENTS.md"), "utf8");
    const readme = readFileSync(join(target, "README.md"), "utf8");
    for (const doc of [agents, readme]) {
      expect(doc).toContain("make check");
      expect(doc).toContain("build/release/demo_process");
      expect(doc).not.toContain("{{");
    }
    expect(agents).toContain("Process.new_context");
    expect(agents).toContain("Process.batch");
    expect(agents).toContain("Process.handle");
    expect(agents).toContain("Process.assemble");
    expect(agents).toContain("serde_molecule");
    expect(agents).toContain("opaque hex");
    expect(agents).toContain("cid_process_example");
    expect(agents).toMatch(/not.*Spore blindbox Process/i);
    expect(agents).not.toContain("Process.filter");
    expect(agents).not.toContain("payload-blindbox");
    expect(agents).not.toContain("@ckb-cid/payload-blindbox");

    const rootCargo = readFileSync(join(target, "Cargo.toml"), "utf8");
    expect(rootCargo).toContain(`rev = "${DISPATCHER_REV}"`);
    expect(rootCargo).toContain("contracts/demo_process");
    expect(rootCargo).toContain("crates/demo-process-policy");
    expect(rootCargo).toContain("serde_molecule");
    expect(rootCargo).not.toContain("{{");

    const mainRs = readFileSync(join(target, "contracts/demo_process/src/main.rs"), "utf8");
    expect(mainRs).toContain('"Process.new_context"');
    expect(mainRs).toContain('"Process.batch"');
    expect(mainRs).toContain('"Process.handle"');
    expect(mainRs).toContain('"Process.assemble"');
    expect(mainRs).toContain('"Process.init_state"');
    expect(mainRs).not.toContain('"Process.filter"');
    const ssriRs = readFileSync(join(target, "contracts/demo_process/src/ssri.rs"), "utf8");
    expect(ssriRs).toContain("init_state_handler");
    expect(ssriRs).toContain("new_context_handler");
    expect(ssriRs).toContain("handle_handler");
    expect(ssriRs).toContain("BatchPlan");
    expect(ssriRs).toContain("HandleResult");
    expect(ssriRs).toContain("encode_handle_result");
    expect(ssriRs).toContain("decode_intention_list");
    expect(ssriRs).toContain("IntentionCell");
    expect(ssriRs).toContain("args.with_offset(1)");
    expect(ssriRs).toContain("find_process_state");
    expect(ssriRs).toContain("fee_from_tx_molecule_len(sized.as_slice().len() as u64)");
    expect(ssriRs).not.toContain("HandleRequest");
    expect(ssriRs).not.toContain("FILTER_STDIN_MAX");
    expect(ssriRs).not.toContain("read_stdin_capped(FILTER");
    expect(ssriRs).not.toContain("HOST_MERGED_CELL_DEP_RESERVE");
    expect(ssriRs).not.toContain("filter_handler");
    expect(ssriRs).not.toContain("batch_min");
    expect(ssriRs).not.toContain("process_out_point");
    expect(ssriRs).not.toContain("or_else");
    expect(agents).toContain("argv[1]");
    expect(agents).toContain("HandleResult");
    expect(agents).toContain("IntentionList");
    expect(agents).toContain("confirmation_block_number");
    expect(agents).toContain("host may merge `cell_deps`");
    expect(agents).toContain("only the shortfall");
    expect(agents).not.toContain("submit unchanged");
    expect(agents).not.toContain("Process state OutPoint");
    expect(agents).not.toContain("Empty stdin is an error");

    const classify = readFileSync(join(target, "contracts/demo_process/src/classify.rs"), "utf8");
    expect(classify).toContain("use demo_process_policy::");
    expect(classify).not.toContain("cid_process_example_policy");
    expect(classify).not.toContain("{{");

    const policy = readFileSync(join(target, "crates/demo-process-policy/src/lib.rs"), "utf8");
    expect(policy).toContain("MIN_DEPOSIT_CAPACITY");
    expect(policy).toContain("ProcessLockArgs");
    expect(policy).toContain("opaque hex");
    expect(policy).not.toContain("{{");

    // No payload encoder package coupling in the scaffold (mentioning that
    // this is *not* Spore blindbox in docs is fine).
    const allText = result.filesWritten
      .filter((f) => !f.endsWith("find_clang"))
      .map((f) => readFileSync(join(target, f), "utf8"))
      .join("\n");
    expect(allText).not.toContain("@ckb-cid/payload-blindbox");
    expect(allText).not.toContain("payload-blindbox");
  });

  it("stops retaining accepted cells at capacity and lets the host continue scanning", () => {
    const directory = tempDir();
    scaffoldProcessProject({ name: "demo", directory });
    const ssri = readFileSync(join(directory, "contracts/demo/src/ssri.rs"), "utf8");
    const handle = ssri.match(/pub fn handle_handler\b[\s\S]*?\n\}/)?.[0];
    expect(handle).not.toContain("IncompatibleBatch");
    expect(handle).toMatch(/>= MAX_INTENTIONS[^{]*\{\s*break;\s*\}\s*ctx\.selected\.push/);
    expect(handle).toContain("HandleResult::continue_scan(encode_context(&ctx)?)");
  });

  it("runs the project targets from the root even when build/ already exists", () => {
    const target = join(tempDir(), "with spaces");
    scaffoldProcessProject({ name: "my-process", directory: target });
    mkdirSync(join(target, "build"));
    const dryRun = (...args: string[]) =>
      execFileSync("make", ["-n", ...args], { cwd: target, encoding: "utf8" });

    expect(dryRun("prepare")).toContain("rustup target add riscv64imac-unknown-none-elf");
    expect(dryRun()).toMatch(/cargo build .* -p my_process\b/);
    const tests = dryRun("test");
    expect(tests).toMatch(/cargo test .*?-p my-process-policy\b/);
    expect(tests).not.toContain("cargo build");

    const check = dryRun("check", "CARGO_ARGS=--offline", "CLANG=clang-18");
    expect(check).toMatch(/cargo test .*--offline.*-p my-process-policy\b/);
    expect(check).toMatch(/cargo build .*--offline.*-p my_process\b/);
    expect(check).toContain('TARGET_CC="clang-18"');
    expect(check).not.toContain("--locked");
    const clean = dryRun("clean");
    expect(clean).toContain("cargo clean");
    expect(clean).toContain("build/release");
  });

  it("allows an empty target directory and refuses a non-empty one", () => {
    const parent = tempDir();
    const empty = join(parent, "empty-target");
    mkdirSync(empty);
    const ok = scaffoldProcessProject({ name: "empty-ok", directory: empty });
    expect(ok.filesWritten.length).toBeGreaterThan(5);

    const nonempty = join(parent, "nonempty");
    mkdirSync(nonempty);
    writeFileSync(join(nonempty, "keep.txt"), "nope");
    expect(() => scaffoldProcessProject({ name: "clash", directory: nonempty })).toThrow(
      /refusing to overwrite non-empty directory/,
    );

    // Second scaffold into the already-filled empty dir must also refuse.
    expect(() => scaffoldProcessProject({ name: "empty-ok", directory: empty })).toThrow(
      /refusing to overwrite non-empty directory/,
    );
  });

  it("passes CLANG alongside TARGET_CC for versioned-only LLVM installs", () => {
    const parent = tempDir();
    const target = join(parent, "clang-env");
    scaffoldProcessProject({ name: "clang-env", directory: target });

    const makefile = readFileSync(join(target, "contracts/clang_env/Makefile"), "utf8");
    expect(makefile).toMatch(/TARGET_CC="\$\(CLANG\)"\s+CLANG="\$\(CLANG\)"/);

    // PATH with only a versioned clang-18 (no unversioned `clang`).
    const bin = join(parent, "fake-llvm-bin");
    mkdirSync(bin);
    const clang18 = join(bin, "clang-18");
    writeFileSync(
      clang18,
      `#!/bin/sh\necho "clang version 18.1.0"\nexit 0\n`,
      "utf8",
    );
    chmodSync(clang18, 0o755);

    const dryRun = execFileSync(
      "make",
      ["-n", "-C", join(target, "contracts/clang_env"), "build"],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${bin}:/usr/bin:/bin`,
        },
      },
    );
    expect(dryRun).toMatch(/CLANG=.*clang-18/);
    expect(dryRun).toMatch(/TARGET_CC=.*clang-18/);
  });

  it("keeps make paths intact when the project directory contains spaces", () => {
    const parent = tempDir();
    const target = join(parent, "with spaces");
    mkdirSync(target);
    scaffoldProcessProject({ name: "demo", directory: target });

    const contractDir = join(target, "contracts/demo");
    const makefile = readFileSync(join(contractDir, "Makefile"), "utf8");
    expect(makefile).toContain("CONTRACT_DIR := $(CURDIR)");
    expect(makefile).toContain('CLANG := $(shell "$(CONTRACT_DIR)/scripts/find_clang")');
    expect(makefile).not.toMatch(/^\s*cur_dir\s*=\s*\$\(dir/m);

    const dryRun = execFileSync("make", ["-n", "-C", contractDir, "build"], {
      encoding: "utf8",
      env: process.env,
    });
    // make -C with a spaced path must keep TOP / copy destinations intact
    // (GNU Make's `dir` would otherwise split "with spaces" into words).
    expect(dryRun).toContain("with spaces");
    expect(dryRun).toMatch(/mkdir -p ".*with spaces.*build\/release"/);
    expect(dryRun).toMatch(/cp ".*with spaces.*\/target\//);
    expect(dryRun).not.toMatch(/mkdir -p "\/with"/);
    expect(dryRun).not.toMatch(/Entering directory '\/tmp\/[^']*\/with'/);
  });

  it("wires through the CLI (json)", async () => {
    const parent = tempDir();
    const target = join(parent, "cli-wired");
    const program = buildProgram();
    program.exitOverride();

    let stdout = "";
    const origWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string | Uint8Array) => {
      stdout += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
      return true;
    }) as typeof process.stdout.write;

    try {
      await program.parseAsync([
        "node",
        "cid",
        "--json",
        "process",
        "new",
        "cli-wired",
        "--dir",
        target,
      ]);
    } finally {
      process.stdout.write = origWrite;
    }

    const payload = JSON.parse(stdout);
    expect(payload.ok).toBe(true);
    expect(payload.command).toBe("process new");
    expect(payload.filesWritten).toContain("Makefile");
    expect(payload.filesWritten).toContain("AGENTS.md");
    expect(readFileSync(join(target, "AGENTS.md"), "utf8")).toContain("Process.batch");
    expect(readFileSync(join(target, "AGENTS.md"), "utf8")).toContain("Process.handle");
    expect(readFileSync(join(target, "AGENTS.md"), "utf8")).toContain("Process.new_context");
    expect(readFileSync(join(target, "AGENTS.md"), "utf8")).toContain("Process.init_state");
  });
});
