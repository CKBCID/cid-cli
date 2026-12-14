import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Command } from "commander";
import { describe, expect, it } from "vitest";
import { buildProgram, readCliPackageVersion } from "../src/index.js";

const cliRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const packageJsonVersion = (
  JSON.parse(readFileSync(join(cliRoot, "package.json"), "utf8")) as { version: string }
).version;

function exitOverrideAll(cmd: Command): void {
  cmd.exitOverride();
  for (const child of cmd.commands) {
    exitOverrideAll(child);
  }
}

function versionText(args: string[]): string {
  const program = buildProgram();
  exitOverrideAll(program);
  let out = "";
  program.configureOutput({
    writeOut: (str) => {
      out += str;
    },
    writeErr: (str) => {
      out += str;
    },
  });
  try {
    program.parse(["node", "cid", ...args]);
  } catch (err) {
    if (
      !(
        err &&
        typeof err === "object" &&
        "code" in err &&
        (err as { code: string }).code === "commander.version"
      )
    ) {
      throw err;
    }
  }
  return out.trim();
}

describe("cid --version", () => {
  it("matches packages/cli/package.json", () => {
    expect(packageJsonVersion).toMatch(/^\d+\.\d+\.\d+/);
    expect(readCliPackageVersion()).toBe(packageJsonVersion);
    expect(versionText(["--version"])).toBe(packageJsonVersion);
    expect(versionText(["-V"])).toBe(packageJsonVersion);
  });
});
