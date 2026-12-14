import { mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const here = dirname(fileURLToPath(import.meta.url));
const script = join(here, "copy-native.mjs");
const root = join(here, "..");

function runCopy(env) {
  return spawnSync(process.execPath, [script], {
    cwd: root,
    env: { ...process.env, ...env },
    encoding: "utf8",
  });
}

// Missing cross-target must fail even when host target/release/*.so exists.
const missing = runCopy({
  SSRI_NATIVE_TARGET: "aarch64-apple-darwin-missing-for-test",
  SSRI_NATIVE_PLATFORM: "darwin-arm64",
});
if (missing.status === 0) {
  console.error("expected failure when cross-target artifact is missing; stdout=", missing.stdout);
  process.exit(1);
}
if (!/missing libssri_ckb_vm\.dylib|do not fall back/i.test(missing.stderr + missing.stdout)) {
  console.error("unexpected stderr:", missing.stderr);
  process.exit(1);
}

// ELF bytes named .dylib under a Darwin target must fail the format check.
const plantDir = join(root, "target", "aarch64-apple-darwin-format-test", "release");
mkdirSync(plantDir, { recursive: true });
writeFileSync(
  join(plantDir, "libssri_ckb_vm.dylib"),
  Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0, 0, 0, 0]),
);
const formatFail = runCopy({
  SSRI_NATIVE_TARGET: "aarch64-apple-darwin-format-test",
  SSRI_NATIVE_PLATFORM: "darwin-arm64",
});
rmSync(join(root, "target", "aarch64-apple-darwin-format-test"), { recursive: true, force: true });

if (formatFail.status === 0) {
  console.error("expected format mismatch failure");
  process.exit(1);
}
if (!/expected macho|format elf/i.test(formatFail.stderr + formatFail.stdout)) {
  console.error("unexpected format stderr:", formatFail.stderr);
  process.exit(1);
}

console.log("copy-native cross-target guards ok");
