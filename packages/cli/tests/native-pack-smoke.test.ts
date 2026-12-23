import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import { SUPPORTED_NATIVE_PLATFORMS } from "../src/ckb/native-platforms.js";

const here = dirname(fileURLToPath(import.meta.url));
const cliRoot = join(here, "..");
const repoFixtures = join(cliRoot, "..", "ssri-ckb-vm", "fixtures");
const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function nativeCinnabarName(key: string): string {
  return key.startsWith("win32") ? "ckb-cinnabar.exe" : "ckb-cinnabar";
}

function detectBinFormat(buf: Buffer): "elf" | "macho" | "pe" | "unknown" {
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
  if (buf.length >= 2 && buf[0] === 0x4d && buf[1] === 0x5a) {
    return "pe";
  }
  return "unknown";
}

function expectedCinnabarFormat(key: string): "elf" | "macho" | "pe" {
  if (key.startsWith("darwin")) return "macho";
  if (key.startsWith("win32")) return "pe";
  return "elf";
}

function packCleanCliLayout(): string {
  const dir = mkdtempSync(join(tmpdir(), "cid-native-pack-"));
  tempDirs.push(dir);
  for (const part of ["bin", "dist", "native", "package.json"]) {
    const src = join(cliRoot, part);
    if (!existsSync(src)) {
      throw new Error(`missing published layout part: ${src}`);
    }
    cpSync(src, join(dir, part), { recursive: true });
  }
  mkdirSync(join(dir, "node_modules"), { recursive: true });
  const koffiSrc = createRequire(join(cliRoot, "package.json")).resolve("koffi");
  cpSync(dirname(koffiSrc), join(dir, "node_modules", "koffi"), { recursive: true });
  return dir;
}

describe("clean published layout native SSRI", () => {
  it("includes every supported platform artifact", () => {
    for (const key of SUPPORTED_NATIVE_PLATFORMS) {
      const name = key.startsWith("darwin")
        ? "libssri_ckb_vm.dylib"
        : key.startsWith("win32")
          ? "ssri_ckb_vm.dll"
          : "libssri_ckb_vm.so";
      expect(existsSync(join(cliRoot, "native", key, name))).toBe(true);
      const cinnabarPath = join(cliRoot, "native", key, nativeCinnabarName(key));
      expect(existsSync(cinnabarPath), `missing embedded cinnabar: ${cinnabarPath}`).toBe(true);
      const bytes = readFileSync(cinnabarPath);
      expect(detectBinFormat(bytes)).toBe(expectedCinnabarFormat(key));
      if (key === "darwin-arm64") {
        expect(createHash("sha256").update(bytes).digest("hex")).toBe(
          "4c1d560949f66b0247f4000960a4e399a2fbf3137af4bd363588078e0cfc9a91",
        );
      }
    }
  });

  it("loads the host library from a clean install layout and runs a real guest", () => {
    const layout = packCleanCliLayout();
    const script = join(layout, "smoke.mjs");
    writeFileSync(
      script,
      `import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createRequire } from "node:module";

const layout = ${JSON.stringify(layout)};
const fixtures = ${JSON.stringify(repoFixtures)};
const require = createRequire(join(layout, "package.json"));
const koffiPath = require.resolve("koffi");
if (!koffiPath.includes(join(layout, "node_modules", "koffi"))) {
  throw new Error("koffi did not resolve from clean layout: " + koffiPath);
}

const native = await import(pathToFileURL(join(layout, "dist/ckb/native-ssri.js")).href);
const key = native.nativePlatformKey();
const lib = native.resolveNativeSsriLib();
if (!lib || !lib.includes(join(layout, "native", key))) {
  throw new Error("native lib not resolved under clean layout: " + lib);
}

const salt = new TextEncoder().encode("pack-smoke-salt");
const echo = native.runEmbeddedCkbVm({
  elf: new Uint8Array(readFileSync(join(fixtures, "ssri_echo.elf"))),
  method: "Process.init_state",
  stdin: salt,
});
if (Buffer.from(echo).toString("utf8") !== "pack-smoke-salt") {
  throw new Error("echo guest failed: " + Buffer.from(echo).toString("utf8"));
}

const pipe = native.runEmbeddedCkbVm({
  elf: new Uint8Array(readFileSync(join(fixtures, "ssri_cinnabar_pipe.elf"))),
  method: "Process.init_state",
  stdin: new TextEncoder().encode("salt"),
});
if (Buffer.from(pipe).toString("utf8") !== "non-empty-init-state") {
  throw new Error("pipe guest failed: " + Buffer.from(pipe).toString("utf8"));
}

const cinnabar = await import(pathToFileURL(join(layout, "dist/ckb/native-cinnabar.js")).href);
const cinnabarBin = cinnabar.resolveCinnabarBin();
if (!cinnabarBin || !cinnabarBin.includes(join(layout, "native", key))) {
  throw new Error("embedded cinnabar not resolved under clean layout: " + cinnabarBin);
}

console.log(JSON.stringify({ ok: true, platform: key, lib, cinnabar: cinnabarBin }));
`,
      "utf8",
    );

    const result = spawnSync(process.execPath, [script], {
      cwd: layout,
      encoding: "utf8",
      env: {
        ...process.env,
        NODE_PATH: join(layout, "node_modules"),
      },
    });
    expect(result.status, result.stderr || result.stdout).toBe(0);
    const line = (result.stdout || "").trim().split("\n").at(-1) || "";
    const payload = JSON.parse(line) as { ok: boolean; platform: string; lib: string; cinnabar: string };
    expect(payload.ok).toBe(true);
    expect(payload.lib).toContain(join(layout, "native", payload.platform));
    expect(payload.cinnabar).toContain(join(layout, "native", payload.platform));
    const help = spawnSync(payload.cinnabar, ["--help"], { encoding: "utf8" });
    expect(help.status, help.stderr || help.stdout).toBe(0);
    expect(help.stdout).toMatch(/deploy/);
    expect(help.stdout).toMatch(/--json/);
  });
});
