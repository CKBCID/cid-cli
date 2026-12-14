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

console.log(JSON.stringify({ ok: true, platform: key, lib }));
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
    const payload = JSON.parse(line) as { ok: boolean; platform: string; lib: string };
    expect(payload.ok).toBe(true);
    expect(payload.lib).toContain(join(layout, "native", payload.platform));
  });
});
