import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync, rmSync, readFileSync, existsSync, copyFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { writeNativeReadme } from "../../cli/scripts/write-native-readme.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const script = join(here, "copy-native.mjs");
const root = join(here, "..");
const pin = JSON.parse(readFileSync(join(root, "PIN.json"), "utf8"));

function runCopy(env) {
  return spawnSync(process.execPath, [script], {
    cwd: root,
    env: { ...process.env, ...env },
    encoding: "utf8",
  });
}

const missing = runCopy({
  CINNABAR_NATIVE_TARGET: "aarch64-apple-darwin-missing-for-test",
  CINNABAR_NATIVE_PLATFORM: "darwin-arm64",
});
if (missing.status === 0) {
  console.error("expected failure when cross-target artifact is missing; stdout=", missing.stdout);
  process.exit(1);
}
if (!/missing ckb-cinnabar|do not fall back/i.test(missing.stderr + missing.stdout)) {
  console.error("unexpected stderr:", missing.stderr);
  process.exit(1);
}

const plantDir = join(
  root,
  ".cache",
  "ckb-cinnabar",
  "target",
  "aarch64-apple-darwin-format-test",
  "release",
);
mkdirSync(plantDir, { recursive: true });
writeFileSync(join(plantDir, "ckb-cinnabar"), Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0, 0, 0, 0]));
const formatFail = runCopy({
  CINNABAR_NATIVE_TARGET: "aarch64-apple-darwin-format-test",
  CINNABAR_NATIVE_PLATFORM: "darwin-arm64",
});
rmSync(plantDir, { recursive: true, force: true });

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
const metaTarget = "copy-native-meta-target";
const metaPlant = join(root, ".cache", "ckb-cinnabar", "target", metaTarget, "release");
mkdirSync(metaDest, { recursive: true });
mkdirSync(metaPlant, { recursive: true });

const ssriBytes = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 1, 2, 3, 4]);
writeFileSync(join(metaDest, "libssri_ckb_vm.so"), ssriBytes);
writeNativeReadme(metaDest, metaPlatform, {
  ssriFormat: "elf",
  ssriTarget: "x86_64-unknown-linux-gnu",
});

const cinnabarBytes = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 9, 8, 7, 6]);
writeFileSync(join(metaPlant, "ckb-cinnabar"), cinnabarBytes);
const metaCopy = runCopy({
  CINNABAR_NATIVE_TARGET: metaTarget,
  CINNABAR_NATIVE_PLATFORM: metaPlatform,
});
if (metaCopy.status !== 0) {
  console.error("metadata copy failed:", metaCopy.stderr || metaCopy.stdout);
  rmSync(metaDest, { recursive: true, force: true });
  rmSync(metaPlant, { recursive: true, force: true });
  process.exit(1);
}

const readmeAfterCinnabar = readFileSync(join(metaDest, "README.md"), "utf8");
const cinnabarSha = createHash("sha256").update(cinnabarBytes).digest("hex");
const ssriSha = createHash("sha256").update(ssriBytes).digest("hex");
if (!readmeAfterCinnabar.includes("## SSRI CKB-VM") || !readmeAfterCinnabar.includes(`SHA-256: \`${ssriSha}\``)) {
  console.error("cinnabar copy dropped SSRI metadata:\n", readmeAfterCinnabar);
  process.exit(1);
}
if (
  !readmeAfterCinnabar.includes(`SHA-256: \`${cinnabarSha}\``) ||
  !readmeAfterCinnabar.includes(`Cinnabar rev: \`${pin.rev}\``) ||
  !readmeAfterCinnabar.includes("Format: `elf`")
) {
  console.error("cinnabar copy did not emit SHA-256/rev/format:\n", readmeAfterCinnabar);
  process.exit(1);
}

const hostSsri = join(root, "..", "cli", "native", `${process.platform}-${process.arch}`, "libssri_ckb_vm.so");
if (existsSync(hostSsri)) {
  copyFileSync(hostSsri, join(metaDest, "libssri_ckb_vm.so"));
  writeNativeReadme(metaDest, metaPlatform, {
    ssriSource: hostSsri,
    ssriFormat: "elf",
  });
  const readmeAfterSsri = readFileSync(join(metaDest, "README.md"), "utf8");
  if (
    !readmeAfterSsri.includes(`SHA-256: \`${cinnabarSha}\``) ||
    !readmeAfterSsri.includes(`Cinnabar rev: \`${pin.rev}\``) ||
    !readmeAfterSsri.includes("Format: `elf`")
  ) {
    console.error("SSRI rewrite dropped Cinnabar metadata:\n", readmeAfterSsri);
    process.exit(1);
  }
}

rmSync(metaDest, { recursive: true, force: true });
rmSync(metaPlant, { recursive: true, force: true });

console.log("cinnabar copy-native cross-target guards ok");
