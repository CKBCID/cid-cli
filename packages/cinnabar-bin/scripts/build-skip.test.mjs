import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const platform = `${process.platform}-${process.arch}`;
const staged = join(root, "..", "cli", "native", platform, "ckb-cinnabar");
const pinPath = join(root, "PIN.json");
const readmePath = join(root, "..", "cli", "native", platform, "README.md");

if (!existsSync(staged)) {
  console.error(`expected staged host binary at ${staged}`);
  process.exit(1);
}

function runBuild() {
  return spawnSync(process.execPath, [join(here, "build.mjs")], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, CID_REBUILD_CINNABAR: "" },
  });
}

const result = runBuild();
if (result.status !== 0) {
  console.error(result.stderr || result.stdout);
  process.exit(1);
}
if (!/using staged/.test(result.stdout + result.stderr)) {
  console.error("expected skip message when staged binary exists:", result.stdout, result.stderr);
  process.exit(1);
}
if (/Compiling|cargo/.test(result.stdout + result.stderr)) {
  console.error("skip path should not invoke cargo:", result.stdout, result.stderr);
  process.exit(1);
}

const originalPin = readFileSync(pinPath, "utf8");
const originalReadme = readFileSync(readmePath, "utf8");
try {
  const pin = JSON.parse(originalPin);
  pin.rev = "0000000000000000000000000000000000000000";
  writeFileSync(pinPath, `${JSON.stringify(pin, null, 2)}\n`);
  const pinMismatch = runBuild();
  if (pinMismatch.status === 0) {
    console.error("expected skip to fail when PIN.json rev does not match the staged README");
    process.exit(1);
  }
  const pinOut = `${pinMismatch.stdout}${pinMismatch.stderr}`;
  if (!/PIN\.json/.test(pinOut) || !/--force|build:cinnabar|CID_REBUILD_CINNABAR/.test(pinOut)) {
    console.error("pin mismatch should tell the developer to rebuild:", pinOut);
    process.exit(1);
  }
  if (/using staged/.test(pinOut)) {
    console.error("pin mismatch must not skip and stamp the new rev:", pinOut);
    process.exit(1);
  }
  const readmeAfterPin = readFileSync(readmePath, "utf8");
  if (readmeAfterPin.includes("0000000000000000000000000000000000000000")) {
    console.error("skip path stamped a new PIN rev onto the old staged binary");
    process.exit(1);
  }
} finally {
  writeFileSync(pinPath, originalPin);
}

try {
  const tampered = originalReadme.replace(
    /SHA-256: `[0-9a-f]{64}`\n\n?$/,
    "SHA-256: `aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa`\n",
  );
  if (tampered === originalReadme) {
    console.error("failed to tamper staged README SHA-256 for mismatch test");
    process.exit(1);
  }
  writeFileSync(readmePath, tampered);
  const shaMismatch = runBuild();
  if (shaMismatch.status === 0) {
    console.error("expected skip to fail when README SHA-256 does not match the staged binary");
    process.exit(1);
  }
  const shaOut = `${shaMismatch.stdout}${shaMismatch.stderr}`;
  if (!/SHA-256/.test(shaOut) || !/--force|build:cinnabar|CID_REBUILD_CINNABAR/.test(shaOut)) {
    console.error("sha mismatch should tell the developer to rebuild:", shaOut);
    process.exit(1);
  }
} finally {
  writeFileSync(readmePath, originalReadme);
  writeFileSync(pinPath, originalPin);
}

const restored = runBuild();
if (restored.status !== 0) {
  console.error("skip should succeed again after restoring PIN.json and README:", restored.stderr || restored.stdout);
  process.exit(1);
}

function runNativeBuild() {
  return spawnSync("pnpm", ["--dir", join(root, "..", "cli"), "run", "build:native"], {
    cwd: join(root, "..", ".."),
    encoding: "utf8",
    env: { ...process.env, CID_REBUILD_CINNABAR: "" },
  });
}

try {
  const pin = JSON.parse(originalPin);
  pin.rev = "1111111111111111111111111111111111111111";
  writeFileSync(pinPath, `${JSON.stringify(pin, null, 2)}\n`);
  const nativePin = runNativeBuild();
  if (nativePin.status === 0) {
    console.error("expected build:native to fail when PIN.json does not match staged Cinnabar metadata");
    process.exit(1);
  }
  const nativePinOut = `${nativePin.stdout}${nativePin.stderr}`;
  if (!/PIN\.json|does not match PIN/.test(nativePinOut)) {
    console.error("build:native pin mismatch should fail the provenance check:", nativePinOut);
    process.exit(1);
  }
  const readmeAfterNativePin = readFileSync(readmePath, "utf8");
  if (readmeAfterNativePin.includes("1111111111111111111111111111111111111111")) {
    console.error("SSRI/native build stamped a new PIN rev onto the staged binary");
    process.exit(1);
  }
} finally {
  writeFileSync(pinPath, originalPin);
  writeFileSync(readmePath, originalReadme);
}

try {
  const tampered = originalReadme.replace(
    /SHA-256: `[0-9a-f]{64}`\n\n?$/,
    "SHA-256: `cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc`\n",
  );
  writeFileSync(readmePath, tampered);
  const nativeSha = runNativeBuild();
  if (nativeSha.status === 0) {
    console.error("expected build:native to fail when README SHA-256 does not match the staged binary");
    process.exit(1);
  }
  const nativeShaOut = `${nativeSha.stdout}${nativeSha.stderr}`;
  if (!/SHA-256/.test(nativeShaOut)) {
    console.error("build:native checksum mismatch should fail the provenance check:", nativeShaOut);
    process.exit(1);
  }
  const readmeAfterNativeSha = readFileSync(readmePath, "utf8");
  if (!readmeAfterNativeSha.includes("cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc")) {
    console.error("SSRI/native build rewrote a mismatched Cinnabar SHA-256 before the check");
    process.exit(1);
  }
} finally {
  writeFileSync(readmePath, originalReadme);
  writeFileSync(pinPath, originalPin);
}

const restoredNative = runNativeBuild();
if (restoredNative.status !== 0) {
  console.error("build:native should succeed after restoring provenance:", restoredNative.stderr || restoredNative.stdout);
  process.exit(1);
}

console.log("cinnabar build skip ok");
