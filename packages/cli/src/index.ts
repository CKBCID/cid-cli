import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Command } from "commander";
import { registerDoctorCommand } from "./commands/doctor.js";
import { registerIntentionCommands } from "./commands/intention.js";
import { registerProcessCommands } from "./commands/process.js";
import { registerRegisterCommands } from "./commands/register.js";
import { registerSequencerCommands } from "./commands/sequencer.js";
import { registerStateCommands } from "./commands/state.js";
import type { GlobalOpts, NetworkName } from "./config.js";
import { CliError, printError } from "./util.js";

/** Version from this package's package.json (src/ or dist/ → ../package.json). */
export function readCliPackageVersion(): string {
  const packageJsonPath = join(dirname(fileURLToPath(import.meta.url)), "..", "package.json");
  const pkg = JSON.parse(readFileSync(packageJsonPath, "utf8")) as { version?: unknown };
  if (typeof pkg.version !== "string" || pkg.version.length === 0) {
    throw new Error(`missing version in ${packageJsonPath}`);
  }
  return pkg.version;
}

export function buildProgram(): Command {
  const program = new Command();

  program
    .name("cid")
    .description("CID developer CLI — Intention encode/send plus Process, state, and sequencer tooling")
    .version(readCliPackageVersion())
    .option("--config <path>", "path to CID config (YAML/JSON); default ~/.cid/config.yaml")
    // No commander default: a default would override config.network and weaken mainnet send guards.
    .option("--network <network>", "testnet | mainnet (default: config file, else testnet)")
    .option("--json", "machine-readable JSON output", false);

  const getGlobals = (): GlobalOpts => {
    const opts = program.opts<{ config?: string; network?: string; json?: boolean }>();
    let network: NetworkName | undefined;
    if (opts.network !== undefined) {
      if (opts.network !== "testnet" && opts.network !== "mainnet") {
        throw new CliError(`--network must be testnet|mainnet, got ${opts.network}`);
      }
      network = opts.network;
    }
    return {
      config: opts.config,
      network,
      json: Boolean(opts.json),
    };
  };

  registerProcessCommands(program, getGlobals);
  registerStateCommands(program, getGlobals);
  registerSequencerCommands(program, getGlobals);
  registerRegisterCommands(program, getGlobals);
  registerIntentionCommands(program, getGlobals);
  registerDoctorCommand(program, getGlobals);

  program.configureHelp({
    sortSubcommands: true,
  });

  return program;
}

export async function main(argv = process.argv): Promise<void> {
  const program = buildProgram();
  // Commander exits on --help; keep exit codes for CliError.
  program.exitOverride();
  try {
    await program.parseAsync(argv);
  } catch (err) {
    if (err && typeof err === "object" && "code" in err) {
      const code = (err as { code?: string }).code;
      if (code === "commander.helpDisplayed" || code === "commander.version") {
        return;
      }
    }
    const opts = program.opts<{ json?: boolean; network?: string; config?: string }>();
    const network =
      opts.network === "mainnet" || opts.network === "testnet" ? opts.network : undefined;
    printError(
      {
        config: opts.config,
        network,
        json: Boolean(opts.json),
      },
      err,
    );
    process.exitCode = err instanceof CliError ? err.exitCode : 1;
  }
}
