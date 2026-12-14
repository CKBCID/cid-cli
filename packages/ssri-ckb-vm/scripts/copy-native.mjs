import { copyFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const platformKey = `${process.platform}-${process.arch}`;
const destDir = join(root, "..", "cli", "native", platformKey);
mkdirSync(destDir, { recursive: true });

const names = ["libssri_ckb_vm.so", "libssri_ckb_vm.dylib", "ssri_ckb_vm.dll"];
let copied = 0;
let copiedName = "";
for (const profile of ["release", "debug"]) {
  for (const name of names) {
    const src = join(root, "target", profile, name);
    if (existsSync(src)) {
      copyFileSync(src, join(destDir, name));
      copied += 1;
      copiedName = name;
    }
  }
}
if (!copied) {
  console.error("ssri-ckb-vm: no cdylib found under target/{release,debug}");
  process.exit(1);
}

writeFileSync(
  join(destDir, "README.md"),
  `# SSRI CKB-VM native (${platformKey})

Built on \`${platformKey}\` as \`${copiedName}\`.

The CLI loader resolves \`packages/cli/native/<platform>-<arch>/\` for the
current Node process. A tarball built on Linux x86-64 will not satisfy
macOS ARM64 — rebuild on that host or ship a matching optional package.
`,
  "utf8",
);

console.log(`ssri-ckb-vm: copied ${copiedName} → native/${platformKey}/`);
