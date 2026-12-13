import { Command } from "commander";
import { describe, expect, it } from "vitest";
import { buildProgram } from "../src/index.js";

function exitOverrideAll(cmd: Command): void {
  cmd.exitOverride();
  for (const child of cmd.commands) {
    exitOverrideAll(child);
  }
}

function helpText(args: string[]): string {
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
        (err as { code: string }).code === "commander.helpDisplayed"
      )
    ) {
      throw err;
    }
  }
  return out;
}

describe("cid help surface", () => {
  it("lists locked top-level commands", () => {
    const out = helpText(["--help"]);
    for (const name of [
      "process",
      "state",
      "sequencer",
      "register",
      "unregister",
      "intention",
      "doctor",
    ]) {
      expect(out).toContain(name);
    }
    expect(out).toContain("--config");
    expect(out).toContain("--network");
    expect(out).toContain("--json");
    // Blindbox should not appear in top-level help
    expect(out).not.toContain("blindbox");
  });

  it("lists process subcommands", () => {
    const out = helpText(["process", "--help"]);
    for (const name of ["new", "init", "build", "deploy", "migrate", "list"]) {
      expect(out).toContain(name);
    }
    expect(out).toMatch(/Scaffold a generic CID Process project/i);
  });

  it("documents process new overwrite refusal", () => {
    const out = helpText(["process", "new", "--help"]);
    expect(out).toContain("--dir");
    expect(out).toMatch(/non-empty/i);
  });

  it("lists intention subcommands", () => {
    const out = helpText(["intention", "--help"]);
    for (const name of ["encode", "send", "status"]) {
      expect(out).toContain(name);
    }
  });

  it("lists sequencer and state subcommands", () => {
    expect(helpText(["sequencer", "--help"])).toMatch(/start[\s\S]*status[\s\S]*stop/);
    expect(helpText(["state", "--help"])).toMatch(/create[\s\S]*show/);
  });
});
