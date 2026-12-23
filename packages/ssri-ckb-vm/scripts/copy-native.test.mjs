import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync, rmSync, readFileSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { writeNativeReadme } from "../../cli/scripts/write-native-readme.mjs";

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

const metaPlatform = "copy-native-meta-test";
const metaDest = join(root, "..", "cli", "native", metaPlatform);
mkdirSync(metaDest, { recursive: true });
const cinnabarBytes = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 4, 5, 6, 7]);
writeFileSync(join(metaDest, "ckb-cinnabar"), cinnabarBytes);
writeNativeReadme(metaDest, metaPlatform, {
  cinnabarFormat: "elf",
  cinnabarRev: "bf14b848f3a015cef40b613186f88d21bea9313f",
});
const hostLib = join(root, "target", "release", "libssri_ckb_vm.so");
if (!existsSync(hostLib)) {
  console.error("expected host SSRI library for metadata preservation test:", hostLib);
  rmSync(metaDest, { recursive: true, force: true });
  process.exit(1);
}
const ssriCopy = runCopy({
  SSRI_NATIVE_PLATFORM: metaPlatform,
});
if (ssriCopy.status !== 0) {
  console.error("SSRI metadata copy failed:", ssriCopy.stderr || ssriCopy.stdout);
  rmSync(metaDest, { recursive: true, force: true });
  process.exit(1);
}
const readme = readFileSync(join(metaDest, "README.md"), "utf8");
const cinnabarSha = createHash("sha256").update(cinnabarBytes).digest("hex");
const ssriSha = createHash("sha256").update(readFileSync(join(metaDest, "libssri_ckb_vm.so"))).digest("hex");
if (
  !readme.includes(`SHA-256: \`${cinnabarSha}\``) ||
  !readme.includes("Cinnabar rev: `bf14b848f3a015cef40b613186f88d21bea9313f`") ||
  !readme.includes("Format: `elf`") ||
  !readme.includes(`SHA-256: \`${ssriSha}\``)
) {
  console.error("SSRI copy dropped Cinnabar metadata or omitted SHA-256:\n", readme);
  rmSync(metaDest, { recursive: true, force: true });
  process.exit(1);
}
rmSync(metaDest, { recursive: true, force: true });

console.log("copy-native cross-target guards ok");
