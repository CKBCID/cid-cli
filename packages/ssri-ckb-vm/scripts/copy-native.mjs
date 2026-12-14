import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Copy the SSRI CKB-VM cdylib into packages/cli/native/<platform>-<arch>/.
 *
 * Host build (default):
 *   cargo build --release && node ./scripts/copy-native.mjs
 *
 * Cross-build example (Linux → Darwin ARM64 via cargo-zigbuild):
 *   cargo zigbuild --release --target aarch64-apple-darwin
 *   SSRI_NATIVE_TARGET=aarch64-apple-darwin SSRI_NATIVE_PLATFORM=darwin-arm64 \
 *     node ./scripts/copy-native.mjs
 *
 * When SSRI_NATIVE_TARGET is set, only that target's output directory is
 * searched — never fall back to a host library (which would stage e.g. a Linux
 * .so under darwin-arm64).
 *
 * Supported shipped platforms are listed in packages/cli/native/SUPPORTED.md
 * and packages/cli/src/ckb/native-platforms.ts.
 */

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const targetTriple = process.env.SSRI_NATIVE_TARGET?.trim() || "";
const platformKey =
  process.env.SSRI_NATIVE_PLATFORM?.trim() || `${process.platform}-${process.arch}`;
const destDir = join(root, "..", "cli", "native", platformKey);
mkdirSync(destDir, { recursive: true });

function expectedLibName(platform) {
  if (platform.startsWith("darwin")) return "libssri_ckb_vm.dylib";
  if (platform.startsWith("win32")) return "ssri_ckb_vm.dll";
  return "libssri_ckb_vm.so";
}

/** Magics: ELF, Mach-O 64 LE/BE, PE. */
function detectLibFormat(buf) {
  if (buf.length >= 4 && buf[0] === 0x7f && buf[1] === 0x45 && buf[2] === 0x4c && buf[3] === 0x46) {
    return "elf";
  }
  if (buf.length >= 4) {
    const le = buf.readUInt32LE(0);
    const be = buf.readUInt32BE(0);
    // MH_MAGIC_64 / MH_CIGAM_64
    if (le === 0xfeedfacf || be === 0xfeedfacf || le === 0xcffaedfe || be === 0xcffaedfe) {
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

const expectedName = expectedLibName(platformKey);
const searchRoots = [];
if (targetTriple) {
  for (const profile of ["release", "debug"]) {
    searchRoots.push(join(root, "target", targetTriple, profile));
  }
} else {
  for (const profile of ["release", "debug"]) {
    searchRoots.push(join(root, "target", profile));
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
    ? `target/${targetTriple}/{release,debug}/${expectedName}`
    : `target/{release,debug}/${expectedName}`;
  console.error(
    `ssri-ckb-vm: missing ${expectedName} for ${platformKey}` +
      (targetTriple ? ` (cargo target ${targetTriple})` : "") +
      `; looked under ${where}` +
      (targetTriple
        ? ". Cross-builds do not fall back to the host library — build the target first."
        : ""),
  );
  process.exit(1);
}

const bytes = readFileSync(copiedSrc);
const format = detectLibFormat(bytes);
const want = expectedFormat(platformKey);
if (format !== want) {
  console.error(
    `ssri-ckb-vm: ${copiedSrc} has format ${format}, expected ${want} for ${platformKey}`,
  );
  process.exit(1);
}

copyFileSync(copiedSrc, join(destDir, expectedName));

writeFileSync(
  join(destDir, "README.md"),
  `# SSRI CKB-VM native (${platformKey})

Library: \`${expectedName}\`
Source: \`${copiedSrc}\`
Format: \`${format}\`
${targetTriple ? `Cargo target: \`${targetTriple}\`\n` : ""}
The CLI loader resolves \`packages/cli/native/<platform>-<arch>/\` for the
current Node process. See \`../SUPPORTED.md\` for the platforms shipped in the
published CLI layout.
`,
  "utf8",
);

console.log(`ssri-ckb-vm: copied ${expectedName} → native/${platformKey}/`);
