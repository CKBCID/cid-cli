import { existsSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

function displayPath(path) {
  if (!path) return "";
  const rel = relative(repoRoot, path);
  return rel && !rel.startsWith("..") ? rel : path;
}

function ssriLibName(platformKey) {
  if (platformKey.startsWith("darwin")) return "libssri_ckb_vm.dylib";
  if (platformKey.startsWith("win32")) return "ssri_ckb_vm.dll";
  return "libssri_ckb_vm.so";
}

function cinnabarBinName(platformKey) {
  return platformKey.startsWith("win32") ? "ckb-cinnabar.exe" : "ckb-cinnabar";
}

/** Write a combined native README for one platform directory. */
export function writeNativeReadme(destDir, platformKey, extras = {}) {
  const ssri = ssriLibName(platformKey);
  const cinnabar = cinnabarBinName(platformKey);
  const lines = [
    `# Native artifacts (${platformKey})`,
    "",
    "The CLI resolves `packages/cli/native/<platform>-<arch>/` for the current",
    "Node process. See `../SUPPORTED.md` for the platforms shipped in the",
    "published CLI layout.",
    "",
  ];
  if (existsSync(join(destDir, ssri))) {
    lines.push("## SSRI CKB-VM", "", `Library: \`${ssri}\``);
    if (extras.ssriSource) lines.push(`Source: \`${displayPath(extras.ssriSource)}\``);
    if (extras.ssriFormat) lines.push(`Format: \`${extras.ssriFormat}\``);
    if (extras.ssriTarget) lines.push(`Cargo target: \`${extras.ssriTarget}\``);
    lines.push("");
  }
  if (existsSync(join(destDir, cinnabar))) {
    lines.push("## Embedded ckb-cinnabar", "", `Binary: \`${cinnabar}\``);
    if (extras.cinnabarSource) lines.push(`Source: \`${displayPath(extras.cinnabarSource)}\``);
    if (extras.cinnabarFormat) lines.push(`Format: \`${extras.cinnabarFormat}\``);
    if (extras.cinnabarTarget) lines.push(`Cargo target: \`${extras.cinnabarTarget}\``);
    if (extras.cinnabarRev) lines.push(`Cinnabar rev: \`${extras.cinnabarRev}\``);
    if (extras.cinnabarSha256) lines.push(`SHA-256: \`${extras.cinnabarSha256}\``);
    lines.push("");
  }
  writeFileSync(join(destDir, "README.md"), `${lines.join("\n")}\n`, "utf8");
}
