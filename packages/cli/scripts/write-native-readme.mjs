import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

function displayPath(path) {
  if (!path) return "";
  if (!isAbsolute(path)) return path;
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

function sha256File(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function detectFormat(buf) {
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

function existingReadme(destDir) {
  const path = join(destDir, "README.md");
  return existsSync(path) ? readFileSync(path, "utf8") : "";
}

function sectionBody(readme, heading) {
  const marker = `## ${heading}`;
  const start = readme.indexOf(marker);
  if (start === -1) return "";
  const rest = readme.slice(start + marker.length);
  const next = rest.search(/\n## /);
  return next === -1 ? rest : rest.slice(0, next);
}

function fieldFromSection(section, label) {
  const match = section.match(new RegExp(`^${label}: \`([^\`]+)\``, "m"));
  return match?.[1] ?? "";
}

/** Write a combined native README for one platform directory. */
export function writeNativeReadme(destDir, platformKey, extras = {}) {
  const ssri = ssriLibName(platformKey);
  const cinnabar = cinnabarBinName(platformKey);
  const previous = existingReadme(destDir);
  const ssriPrev = sectionBody(previous, "SSRI CKB-VM");
  const cinnabarPrev = sectionBody(previous, "Embedded ckb-cinnabar");
  const lines = [
    `# Native artifacts (${platformKey})`,
    "",
    "The CLI resolves `packages/cli/native/<platform>-<arch>/` for the current",
    "Node process. See `../SUPPORTED.md` for the platforms shipped in the",
    "published CLI layout.",
    "",
  ];

  const ssriPath = join(destDir, ssri);
  if (existsSync(ssriPath)) {
    const bytes = readFileSync(ssriPath);
    const source = extras.ssriSource || fieldFromSection(ssriPrev, "Source");
    const format = extras.ssriFormat || detectFormat(bytes);
    const target = extras.ssriTarget || fieldFromSection(ssriPrev, "Cargo target");
    lines.push("## SSRI CKB-VM", "", `Library: \`${ssri}\``);
    if (source) lines.push(`Source: \`${displayPath(source)}\``);
    if (format) lines.push(`Format: \`${format}\``);
    if (target) lines.push(`Cargo target: \`${target}\``);
    lines.push(`SHA-256: \`${sha256File(ssriPath)}\``);
    lines.push("");
  }

  const cinnabarPath = join(destDir, cinnabar);
  if (existsSync(cinnabarPath)) {
    const bytes = readFileSync(cinnabarPath);
    const verifiedCinnabar = Boolean(extras.cinnabarRev);
    const source = extras.cinnabarSource || fieldFromSection(cinnabarPrev, "Source");
    const format = extras.cinnabarFormat || fieldFromSection(cinnabarPrev, "Format") || detectFormat(bytes);
    const target = extras.cinnabarTarget || fieldFromSection(cinnabarPrev, "Cargo target");
    // Only a verified Cinnabar copy/build may stamp rev and SHA-256. An SSRI-only
    // rewrite must keep the previously recorded provenance so a later pin check
    // can still see a stale or mismatched artifact.
    const rev = extras.cinnabarRev || fieldFromSection(cinnabarPrev, "Cinnabar rev");
    const sha = verifiedCinnabar
      ? sha256File(cinnabarPath)
      : fieldFromSection(cinnabarPrev, "SHA-256");
    lines.push("## Embedded ckb-cinnabar", "", `Binary: \`${cinnabar}\``);
    if (source) lines.push(`Source: \`${displayPath(source)}\``);
    if (format) lines.push(`Format: \`${format}\``);
    if (target) lines.push(`Cargo target: \`${target}\``);
    if (rev) lines.push(`Cinnabar rev: \`${rev}\``);
    if (sha) lines.push(`SHA-256: \`${sha}\``);
    lines.push("");
  }

  writeFileSync(join(destDir, "README.md"), `${lines.join("\n")}\n`, "utf8");
}
