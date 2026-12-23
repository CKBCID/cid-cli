import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { writeNativeReadme } from "../../cli/scripts/write-native-readme.mjs";

/**
 * Copy the pinned ckb-cinnabar executable into packages/cli/native/<platform>-<arch>/.
 *
 * Host build (default):
 *   node ./scripts/build.mjs
 *
 * Cross-build example (Linux → Darwin ARM64 via cargo-zigbuild):
 *   CINNABAR_NATIVE_TARGET=aarch64-apple-darwin CINNABAR_NATIVE_PLATFORM=darwin-arm64 \
 *     node ./scripts/copy-native.mjs
 *
 * When CINNABAR_NATIVE_TARGET is set, only that target's output directory is
 * searched — never fall back to a host binary.
 */

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const pin = JSON.parse(readFileSync(join(root, "PIN.json"), "utf8"));
const targetTriple = process.env.CINNABAR_NATIVE_TARGET?.trim() || "";
const platformKey =
  process.env.CINNABAR_NATIVE_PLATFORM?.trim() || `${process.platform}-${process.arch}`;
const destDir = join(root, "..", "cli", "native", platformKey);
mkdirSync(destDir, { recursive: true });

function expectedBinName(platform) {
  return platform.startsWith("win32") ? "ckb-cinnabar.exe" : "ckb-cinnabar";
}

function detectBinFormat(buf) {
  if (buf.length >= 4 && buf[0] === 0x7f && buf[1] === 0x45 && buf[2] === 0x4c && buf[3] === 0x46) {
    return "elf";
  }
  if (buf.length >= 4) {
    const le = buf.readUInt32LE(0);
    const be = buf.readUInt32BE(0);
    if (le === 0xfeedfacf || be === 0xfeedfacf || le === 0xcffaedfe || be === 0xcffaedfe) {
      return "macho";
    }
    if (le === 0xcafebabe || be === 0xcafebabe || le === 0xbebafeca || be === 0xbebafeca) {
      return "macho";
    }
  }
  if (buf.length >= 2 && buf[0] === 0x4d && buf[1] === 0x5a) {
    return "pe";
  }
  return "unknown";
}

function expectedFormat(platform) {
  if (platform.startsWith("darwin")) return "macho";
  if (platform.startsWith("win32")) return "pe";
  return "elf";
}

const expectedName = expectedBinName(platformKey);
const cacheTarget = join(root, ".cache", "ckb-cinnabar", "target");
const searchRoots = [];
if (targetTriple) {
  for (const profile of ["release", "debug"]) {
    searchRoots.push(join(cacheTarget, targetTriple, profile));
  }
} else {
  for (const profile of ["release", "debug"]) {
    searchRoots.push(join(cacheTarget, profile));
  }
}

let copiedSrc = "";
for (const dir of searchRoots) {
  const src = join(dir, expectedName);
  if (existsSync(src)) {
    copiedSrc = src;
    break;
  }
}

if (!copiedSrc) {
  const where = targetTriple
    ? `.cache/ckb-cinnabar/target/${targetTriple}/{release,debug}/${expectedName}`
    : `.cache/ckb-cinnabar/target/{release,debug}/${expectedName}`;
  console.error(
    `cinnabar-bin: missing ${expectedName} for ${platformKey}` +
      (targetTriple ? ` (cargo target ${targetTriple})` : "") +
      `; looked under ${where}` +
      (targetTriple
        ? ". Cross-builds do not fall back to the host binary — build the target first."
        : ""),
  );
  process.exit(1);
}

const bytes = readFileSync(copiedSrc);
const format = detectBinFormat(bytes);
const want = expectedFormat(platformKey);
if (format !== want) {
  console.error(
    `cinnabar-bin: ${copiedSrc} has format ${format}, expected ${want} for ${platformKey}`,
  );
  process.exit(1);
}

const dest = join(destDir, expectedName);
copyFileSync(copiedSrc, dest);
chmodSync(dest, 0o755);
if (!targetTriple && format === "elf") {
  spawnSync("strip", ["--strip-unneeded", dest], { stdio: "ignore" });
}

writeNativeReadme(destDir, platformKey, {
  cinnabarSource: copiedSrc,
  cinnabarFormat: format,
  cinnabarTarget: targetTriple || undefined,
  cinnabarRev: pin.rev,
});

console.log(`cinnabar-bin: copied ${expectedName} → native/${platformKey}/`);
