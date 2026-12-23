import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const cliRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const pinPath = join(cliRoot, "..", "cinnabar-bin", "PIN.json");
const platforms = [
  { key: "linux-x64", format: "elf", arch: "x86-64" },
  { key: "darwin-arm64", format: "macho", arch: "arm64" },
];

function fail(message) {
  console.error(`native artifact check failed: ${message}`);
  process.exit(1);
}

function sha256File(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function cinnabarSection(readme) {
  const marker = "## Embedded ckb-cinnabar";
  const start = readme.indexOf(marker);
  if (start === -1) return "";
  const rest = readme.slice(start + marker.length);
  const next = rest.search(/\n## /);
  return next === -1 ? rest : rest.slice(0, next);
}

function field(section, label) {
  const match = section.match(new RegExp(`^${label}: \`([^\`]+)\``, "m"));
  return match?.[1] ?? "";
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
  }
  return "unknown";
}

function detectArch(buf, format) {
  if (format === "elf") {
    if (buf.length < 20) return "unknown";
    const little = buf[5] !== 2;
    const machine = little ? buf.readUInt16LE(18) : buf.readUInt16BE(18);
    if (machine === 62) return "x86-64";
    if (machine === 183) return "arm64";
    return `elf-machine-${machine}`;
  }
  if (format === "macho") {
    if (buf.length < 8) return "unknown";
    const magic = buf.readUInt32BE(0);
    const swapped = magic === 0xcffaedfe || magic === 0xbebafeca;
    const cputype = swapped ? buf.readUInt32LE(4) : buf.readUInt32BE(4);
    if (cputype === 0x0100000c) return "arm64";
    if (cputype === 0x01000007) return "x86-64";
    return `macho-cpu-${cputype.toString(16)}`;
  }
  return "unknown";
}

if (!existsSync(pinPath)) {
  fail(`missing ${pinPath}`);
}
const pin = JSON.parse(readFileSync(pinPath, "utf8"));
if (typeof pin.rev !== "string" || !pin.rev) {
  fail("PIN.json is missing rev");
}

for (const platform of platforms) {
  const dir = join(cliRoot, "native", platform.key);
  const bin = join(dir, "ckb-cinnabar");
  const readmePath = join(dir, "README.md");
  if (!existsSync(bin)) fail(`missing ${bin}`);
  if (!existsSync(readmePath)) fail(`missing ${readmePath}`);
  const bytes = readFileSync(bin);
  const format = detectFormat(bytes);
  const arch = detectArch(bytes, format);
  if (format !== platform.format) {
    fail(`${platform.key} ckb-cinnabar format is ${format}, expected ${platform.format}`);
  }
  if (arch !== platform.arch) {
    fail(`${platform.key} ckb-cinnabar arch is ${arch}, expected ${platform.arch}`);
  }
  const section = cinnabarSection(readFileSync(readmePath, "utf8"));
  const recordedRev = field(section, "Cinnabar rev");
  const recordedSha = field(section, "SHA-256");
  const actualSha = sha256File(bin);
  if (recordedRev !== pin.rev) {
    fail(
      `${platform.key} README rev ${recordedRev || "(missing)"} does not match PIN.json ${pin.rev}`,
    );
  }
  if (recordedSha !== actualSha) {
    fail(
      `${platform.key} README SHA-256 ${recordedSha || "(missing)"} does not match binary ${actualSha}`,
    );
  }
}

console.log("native cinnabar artifacts match PIN.json, SHA-256, and CPU architecture");
