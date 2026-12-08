import { Command } from "commander";
import { registerDoctorCommand } from "./commands/doctor.js";
import { registerIntentionCommands } from "./commands/intention.js";
import {
  registerBlindboxCommands,
  registerProcessCommands,
  registerRegisterCommands,
  registerSequencerCommands,
  registerStateCommands,
} from "./commands/stubs.js";
import type { GlobalOpts, NetworkName } from "./config.js";
import { CliError, printError } from "./util.js";

export function buildProgram(): Command {
  const program = new Command();

  program
    .name("cid")
    .description("CID developer CLI — Intention encode/send plus Process/sequencer tooling")
    .version("0.1.0")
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

  registerProcessCommands(program);
  registerStateCommands(program);
  registerSequencerCommands(program);
  registerRegisterCommands(program);
  registerIntentionCommands(program, getGlobals);
  registerDoctorCommand(program, getGlobals);
  registerBlindboxCommands(program);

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
