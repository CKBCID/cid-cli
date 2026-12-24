import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const platform = `${process.platform}-${process.arch}`;
const staged = join(root, "..", "cli", "native", platform, "ckb-cinnabar");
const realPinPath = join(root, "PIN.json");
const realReadmePath = join(root, "..", "cli", "native", platform, "README.md");

if (!existsSync(staged)) {
  console.error(`expected staged host binary at ${staged}`);
  process.exit(1);
}

const realPinBefore = readFileSync(realPinPath, "utf8");
const realReadmeBefore = readFileSync(realReadmePath, "utf8");

const fixture = mkdtempSync(join(tmpdir(), "cid-cinnabar-build-skip-"));
const fixtureBin = join(fixture, "packages", "cinnabar-bin");
const fixtureCli = join(fixture, "packages", "cli");
const pinPath = join(fixtureBin, "PIN.json");
const readmePath = join(fixtureCli, "native", platform, "README.md");
const buildScript = join(fixtureBin, "scripts", "build.mjs");

function cleanup() {
  rmSync(fixture, { recursive: true, force: true });
}

function fail(message) {
  throw new Error(message);
}

try {
  mkdirSync(join(fixtureBin, "scripts"), { recursive: true });
  mkdirSync(join(fixtureCli, "scripts"), { recursive: true });
  cpSync(join(root, "PIN.json"), pinPath);
  cpSync(join(here, "build.mjs"), buildScript);
  cpSync(join(root, "..", "cli", "scripts", "write-native-readme.mjs"), join(fixtureCli, "scripts", "write-native-readme.mjs"));
  cpSync(
    join(root, "..", "cli", "scripts", "verify-native-artifacts.mjs"),
    join(fixtureCli, "scripts", "verify-native-artifacts.mjs"),
  );
  cpSync(join(root, "..", "cli", "native"), join(fixtureCli, "native"), { recursive: true });

  function runBuild() {
    return spawnSync(process.execPath, [buildScript], {
      cwd: fixtureBin,
      encoding: "utf8",
      env: { ...process.env, CID_REBUILD_CINNABAR: "" },
    });
  }

  function runVerify() {
    return spawnSync(process.execPath, [join(fixtureCli, "scripts", "verify-native-artifacts.mjs")], {
      cwd: fixtureCli,
      encoding: "utf8",
    });
  }

  async function rewriteSsriReadme() {
    const mod = await import(pathToFileURL(join(fixtureCli, "scripts", "write-native-readme.mjs")).href);
    mod.writeNativeReadme(join(fixtureCli, "native", platform), platform, {
      ssriFormat: platform.startsWith("darwin") ? "macho" : "elf",
    });
  }

  const result = runBuild();
  if (result.status !== 0) {
    fail(result.stderr || result.stdout || "fixture skip build failed");
  }
  if (!/using staged/.test(result.stdout + result.stderr)) {
    fail(`expected skip message when staged binary exists: ${result.stdout} ${result.stderr}`);
  }
  if (/Compiling|cargo/.test(result.stdout + result.stderr)) {
    fail(`skip path should not invoke cargo: ${result.stdout} ${result.stderr}`);
  }

  const originalPin = readFileSync(pinPath, "utf8");
  const originalReadme = readFileSync(readmePath, "utf8");

  const pin = JSON.parse(originalPin);
  pin.rev = "0000000000000000000000000000000000000000";
  writeFileSync(pinPath, `${JSON.stringify(pin, null, 2)}\n`);
  const pinMismatch = runBuild();
  if (pinMismatch.status === 0) {
    fail("expected skip to fail when PIN.json rev does not match the staged README");
  }
  const pinOut = `${pinMismatch.stdout}${pinMismatch.stderr}`;
  if (!/PIN\.json/.test(pinOut) || !/--force|build:cinnabar|CID_REBUILD_CINNABAR/.test(pinOut)) {
    fail(`pin mismatch should tell the developer to rebuild: ${pinOut}`);
  }
  if (/using staged/.test(pinOut)) {
    fail(`pin mismatch must not skip and stamp the new rev: ${pinOut}`);
  }
  if (readFileSync(readmePath, "utf8").includes("0000000000000000000000000000000000000000")) {
    fail("skip path stamped a new PIN rev onto the old staged binary");
  }
  writeFileSync(pinPath, originalPin);
  writeFileSync(readmePath, originalReadme);

  const tampered = originalReadme.replace(
    /SHA-256: `[0-9a-f]{64}`\n\n?$/,
    "SHA-256: `aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa`\n",
  );
  if (tampered === originalReadme) {
    fail("failed to tamper staged README SHA-256 for mismatch test");
  }
  writeFileSync(readmePath, tampered);
  const shaMismatch = runBuild();
  if (shaMismatch.status === 0) {
    fail("expected skip to fail when README SHA-256 does not match the staged binary");
  }
  const shaOut = `${shaMismatch.stdout}${shaMismatch.stderr}`;
  if (!/SHA-256/.test(shaOut) || !/--force|build:cinnabar|CID_REBUILD_CINNABAR/.test(shaOut)) {
    fail(`sha mismatch should tell the developer to rebuild: ${shaOut}`);
  }
  writeFileSync(readmePath, originalReadme);

  const restored = runBuild();
  if (restored.status !== 0) {
    fail(`skip should succeed again after restoring PIN.json and README: ${restored.stderr || restored.stdout}`);
  }

  const nativePin = JSON.parse(originalPin);
  nativePin.rev = "1111111111111111111111111111111111111111";
  writeFileSync(pinPath, `${JSON.stringify(nativePin, null, 2)}\n`);
  await rewriteSsriReadme();
  const nativePinBuild = runBuild();
  const nativePinVerify = runVerify();
  if (nativePinBuild.status === 0 && nativePinVerify.status === 0) {
    fail("expected native provenance check to fail when PIN.json does not match staged Cinnabar metadata");
  }
  const nativePinOut = `${nativePinBuild.stdout}${nativePinBuild.stderr}${nativePinVerify.stdout}${nativePinVerify.stderr}`;
  if (!/PIN\.json|does not match PIN/.test(nativePinOut)) {
    fail(`native pin mismatch should fail the provenance check: ${nativePinOut}`);
  }
  if (readFileSync(readmePath, "utf8").includes("1111111111111111111111111111111111111111")) {
    fail("SSRI/native build stamped a new PIN rev onto the staged binary");
  }
  writeFileSync(pinPath, originalPin);
  writeFileSync(readmePath, originalReadme);

  const nativeTampered = originalReadme.replace(
    /SHA-256: `[0-9a-f]{64}`\n\n?$/,
    "SHA-256: `cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc`\n",
  );
  writeFileSync(readmePath, nativeTampered);
  await rewriteSsriReadme();
  const nativeShaBuild = runBuild();
  const nativeShaVerify = runVerify();
  if (nativeShaBuild.status === 0 && nativeShaVerify.status === 0) {
    fail("expected native provenance check to fail when README SHA-256 does not match the staged binary");
  }
  const nativeShaOut = `${nativeShaBuild.stdout}${nativeShaBuild.stderr}${nativeShaVerify.stdout}${nativeShaVerify.stderr}`;
  if (!/SHA-256/.test(nativeShaOut)) {
    fail(`native checksum mismatch should fail the provenance check: ${nativeShaOut}`);
  }
  if (!readFileSync(readmePath, "utf8").includes("cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc")) {
    fail("SSRI/native build rewrote a mismatched Cinnabar SHA-256 before the check");
  }
  writeFileSync(readmePath, originalReadme);

  await rewriteSsriReadme();
  const restoredBuild = runBuild();
  const restoredVerify = runVerify();
  if (restoredBuild.status !== 0 || restoredVerify.status !== 0) {
    fail(
      `native provenance check should succeed after restoring fixtures: ${restoredBuild.stderr || restoredBuild.stdout} ${restoredVerify.stderr || restoredVerify.stdout}`,
    );
  }

  if (readFileSync(realPinPath, "utf8") !== realPinBefore) {
    fail("real PIN.json changed during the isolated fixture test");
  }
  if (readFileSync(realReadmePath, "utf8") !== realReadmeBefore) {
    fail("real native README changed during the isolated fixture test");
  }

  console.log("cinnabar build skip ok");
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
} finally {
  cleanup();
}
