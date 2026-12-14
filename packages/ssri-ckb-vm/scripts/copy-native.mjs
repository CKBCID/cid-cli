import { copyFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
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
 * Supported shipped platforms are listed in packages/cli/native/SUPPORTED.md
 * and packages/cli/src/ckb/native-platforms.ts.
 */

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const targetTriple = process.env.SSRI_NATIVE_TARGET?.trim() || "";
const platformKey =
  process.env.SSRI_NATIVE_PLATFORM?.trim() || `${process.platform}-${process.arch}`;
const destDir = join(root, "..", "cli", "native", platformKey);
mkdirSync(destDir, { recursive: true });

const names = ["libssri_ckb_vm.so", "libssri_ckb_vm.dylib", "ssri_ckb_vm.dll"];
const searchRoots = [];
if (targetTriple) {
  for (const profile of ["release", "debug"]) {
    searchRoots.push(join(root, "target", targetTriple, profile));
  }
}
for (const profile of ["release", "debug"]) {
  searchRoots.push(join(root, "target", profile));
}

let copied = 0;
let copiedName = "";
let copiedSrc = "";
for (const dir of searchRoots) {
  for (const name of names) {
    const src = join(dir, name);
    if (existsSync(src)) {
      copyFileSync(src, join(destDir, name));
      copied += 1;
      copiedName = name;
      copiedSrc = src;
      break;
    }
  }
  if (copied) break;
}

if (!copied) {
  console.error(
    "ssri-ckb-vm: no cdylib found under target/{release,debug}" +
      (targetTriple ? ` or target/${targetTriple}/{release,debug}` : ""),
  );
  process.exit(1);
}

writeFileSync(
  join(destDir, "README.md"),
  `# SSRI CKB-VM native (${platformKey})

Library: \`${copiedName}\`
Source: \`${copiedSrc}\`
${targetTriple ? `Cargo target: \`${targetTriple}\`\n` : ""}
The CLI loader resolves \`packages/cli/native/<platform>-<arch>/\` for the
current Node process. See \`../SUPPORTED.md\` for the platforms shipped in the
published CLI layout.
`,
  "utf8",
);

console.log(`ssri-ckb-vm: copied ${copiedName} → native/${platformKey}/`);
