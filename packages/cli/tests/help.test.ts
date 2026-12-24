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

/**
 * Extract command names from the Commands block.
 * Commander wraps long descriptions onto following indented lines without a
 * command token in column 0 of the name column — only lines that start a new
 * command entry (two spaces + name + two-or-more spaces before description)
 * count.
 */
function topLevelCommandNames(help: string): string[] {
  const lines = help.split("\n");
  const start = lines.findIndex((l) => /^Commands:/i.test(l.trim()));
  expect(start).toBeGreaterThanOrEqual(0);
  const names: string[] = [];
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i]!;
    if (!line.trim()) {
      if (names.length > 0) break;
      continue;
    }
    if (/^Options:/i.test(line.trim())) break;
    // Command rows use exactly two leading spaces before the name; wrapped
    // description lines are indented further into the description column.
    // e.g. "  intention            Encode..." or "  help [command]       display..."
    const m = line.match(/^  ([a-z][\w-]*)(?:\s|\s*$)/);
    if (m) names.push(m[1]!);
  }
  return names;
}

describe("cid help surface", () => {
  it("lists only intention, process, sequencer as main commands, with doctor and help last", () => {
    const out = helpText(["--help"]);
    const names = topLevelCommandNames(out);
    expect(names).toEqual(["intention", "process", "sequencer", "doctor", "help"]);
    expect(out).toContain("--config");
    expect(out).toContain("--network");
    expect(out).toContain("--json");
    // Former top-level paths must not appear in the command panel
    expect(out).not.toMatch(/^\s+state\b/m);
    expect(out).not.toMatch(/^\s+register\b/m);
    expect(out).not.toMatch(/^\s+unregister\b/m);
    expect(out).not.toContain("blindbox");
  });

  it("lists process subcommands including state", () => {
    const out = helpText(["process", "--help"]);
    for (const name of ["new", "init", "build", "deploy", "migrate", "list", "state"]) {
      expect(out).toContain(name);
    }
    expect(out).toMatch(/Scaffold a generic CID Process project/i);
  });

  it("documents process new overwrite refusal", () => {
    const out = helpText(["process", "new", "--help"]);
    expect(out).toContain("--dir");
    expect(out).toMatch(/non-empty/i);
  });

  it("explains the required payer and default contract owner for deploy", () => {
    const out = helpText(["process", "deploy", "--help"]).replace(/\s+/g, " ");
    expect(out).toMatch(/--payer-address <address>.*required/i);
    expect(out).toMatch(/--contract-owner-address <address>.*default.*payer/i);
    expect(out).toMatch(/embedded ckb-cinnabar/i);
  });

  it("explains the optional payer for state create defaulting to the contract owner", () => {
    const out = helpText(["process", "state", "create", "--help"]).replace(/\s+/g, " ");
    expect(out).toMatch(/--payer-address <address>/i);
    expect(out).toMatch(/optional/i);
    expect(out).toMatch(/contract_owner_address/i);
    expect(out).not.toMatch(/--payer-address <address>.*required/i);
  });

  it("lists intention subcommands", () => {
    const out = helpText(["intention", "--help"]);
    for (const name of ["encode", "send", "status"]) {
      expect(out).toContain(name);
    }
  });

  it("lists sequencer and process state subcommands", () => {
    const seq = helpText(["sequencer", "--help"]);
    expect(seq).toMatch(/start[\s\S]*status[\s\S]*stop/);
    expect(seq).toMatch(/register/);
    expect(seq).toMatch(/unregister/);
    expect(helpText(["process", "state", "--help"])).toMatch(/create[\s\S]*show/);
  });
});
