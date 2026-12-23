import { spawnSync } from "node:child_process";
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

const staged = stagedBinPath();
if (!force && existsSync(staged)) {
  writeNativeReadme(join(root, "..", "cli", "native", platform), platform, {
    cinnabarRev: pin.rev,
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
