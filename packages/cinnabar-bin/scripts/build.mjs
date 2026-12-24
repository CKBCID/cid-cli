import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { writeNativeReadme } from "../../cli/scripts/write-native-readme.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const pin = JSON.parse(readFileSync(join(root, "PIN.json"), "utf8"));
const cacheDir = join(root, ".cache", "ckb-cinnabar");

function argValue(flag) {
  const index = process.argv.indexOf(flag);
  if (index === -1) return "";
  return process.argv[index + 1] ?? "";
}

const target = argValue("--target");
const platform = argValue("--platform") || `${process.platform}-${process.arch}`;
const force =
  process.argv.includes("--force") || process.env.CID_REBUILD_CINNABAR === "1";

function stagedBinPath() {
  const name = platform.startsWith("win32") ? "ckb-cinnabar.exe" : "ckb-cinnabar";
  return join(root, "..", "cli", "native", platform, name);
}

function run(command, args, opts = {}) {
  const result = spawnSync(command, args, {
    stdio: "inherit",
    cwd: opts.cwd ?? root,
    env: opts.env ?? process.env,
  });
  if (result.status !== 0) {
    process.exit(result.status ?? 1);
  }
}

function ensureSource() {
  mkdirSync(join(root, ".cache"), { recursive: true });
  if (!existsSync(join(cacheDir, ".git"))) {
    rmSync(cacheDir, { recursive: true, force: true });
    run("git", ["clone", "--filter=blob:none", pin.repository, cacheDir]);
  }
  run("git", ["fetch", "--depth", "1", "origin", pin.rev], { cwd: cacheDir });
  run("git", ["checkout", "--force", pin.rev], { cwd: cacheDir });
  writeFileSync(join(cacheDir, "rust-toolchain.toml"), readFileSync(join(root, "rust-toolchain.toml")));
}

function sha256File(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function cinnabarReadmeSection(readme) {
  const marker = "## Embedded ckb-cinnabar";
  const start = readme.indexOf(marker);
  if (start === -1) return "";
  const rest = readme.slice(start + marker.length);
  const next = rest.search(/\n## /);
  return next === -1 ? rest : rest.slice(0, next);
}

function readmeField(section, label) {
  const match = section.match(new RegExp(`^${label}: \`([^\`]+)\``, "m"));
  return match?.[1] ?? "";
}

function rebuildHint() {
  return "pass --force, set CID_REBUILD_CINNABAR=1, or run pnpm --filter @ckb-cid/cli run build:cinnabar";
}

function assertStagedMatchesPin(stagedPath) {
  const nativeDir = join(root, "..", "cli", "native", platform);
  const readmePath = join(nativeDir, "README.md");
  if (!existsSync(readmePath)) {
    console.error(
      `cinnabar-bin: staged ${platform} binary exists but ${readmePath} is missing; ${rebuildHint()}`,
    );
    process.exit(1);
  }
  const section = cinnabarReadmeSection(readFileSync(readmePath, "utf8"));
  const recordedRev = readmeField(section, "Cinnabar rev");
  const recordedSha = readmeField(section, "SHA-256");
  const actualSha = sha256File(stagedPath);
  if (!recordedRev || !recordedSha) {
    console.error(
      `cinnabar-bin: staged ${platform} README is missing Cinnabar rev or SHA-256; ${rebuildHint()}`,
    );
    process.exit(1);
  }
  if (recordedRev !== pin.rev) {
    console.error(
      `cinnabar-bin: staged ${platform} binary was recorded at rev ${recordedRev}, but PIN.json is ${pin.rev}; ${rebuildHint()}`,
    );
    process.exit(1);
  }
  if (recordedSha !== actualSha) {
    console.error(
      `cinnabar-bin: staged ${platform} binary SHA-256 ${actualSha} does not match README ${recordedSha}; ${rebuildHint()}`,
    );
    process.exit(1);
  }
  return recordedRev;
}

const staged = stagedBinPath();
if (!force && existsSync(staged)) {
  const recordedRev = assertStagedMatchesPin(staged);
  writeNativeReadme(join(root, "..", "cli", "native", platform), platform, {
    cinnabarRev: recordedRev,
  });
  console.log(
    `cinnabar-bin: using staged ${platform} binary; pass --force or set CID_REBUILD_CINNABAR=1 to rebuild`,
  );
  process.exit(0);
}

ensureSource();

const cargoArgs = ["build", "--release", "--locked", "--bin", pin.bin];
if (target) {
  const zigbuild = spawnSync("cargo-zigbuild", ["--help"], { encoding: "utf8" });
  if (zigbuild.status === 0) {
    cargoArgs[0] = "zigbuild";
  }
  cargoArgs.push("--target", target);
}

run("cargo", cargoArgs, { cwd: cacheDir });

const copyEnv = { ...process.env };
if (target) copyEnv.CINNABAR_NATIVE_TARGET = target;
if (platform) copyEnv.CINNABAR_NATIVE_PLATFORM = platform;
run(process.execPath, [join(root, "scripts", "copy-native.mjs")], { env: copyEnv });
