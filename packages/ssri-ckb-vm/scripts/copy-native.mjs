import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const destDir = join(root, "..", "cli", "native");
mkdirSync(destDir, { recursive: true });

const names = ["libssri_ckb_vm.so", "libssri_ckb_vm.dylib", "ssri_ckb_vm.dll"];
let copied = 0;
for (const profile of ["release", "debug"]) {
  for (const name of names) {
    const src = join(root, "target", profile, name);
    if (existsSync(src)) {
      copyFileSync(src, join(destDir, name));
      copied += 1;
    }
  }
}
if (!copied) {
  console.error("ssri-ckb-vm: no cdylib found under target/{release,debug}");
  process.exit(1);
}
