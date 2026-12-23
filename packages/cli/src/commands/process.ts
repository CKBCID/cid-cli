import { Command } from "commander";
import { predefined } from "@ckb-lumos/config-manager";
import { parseAddress } from "@ckb-lumos/helpers";
import { scaffoldProcessProject } from "../scaffold/process-new.js";
import { defaultInitProjectName, runProcessInit } from "../scaffold/process-init.js";
import { buildAllContracts } from "../scaffold/process-build.js";
import type { GlobalOpts, NetworkName } from "../config.js";
import { CliError, printResult } from "../util.js";
import { autoPrompter, createPrompter, isInteractive } from "../io.js";
import { explicitOrDefaultNetwork } from "../network-flag.js";
import {
  compiledArtifactExists,
  compiledArtifactPath,
  listDeploymentRecords,
} from "../ckb/deployment.js";
import { deployWithCinnabar, ensureCinnabar, migrateWithCinnabar } from "../ckb/cinnabar.js";
import { ensureCkbCli } from "../ckb/ckb-cli.js";
import { registerStateCommands } from "./state.js";

interface DeployOptions {
  contract: string;
  tag: string;
  payerAddress: string;
  contractOwnerAddress?: string;
  typeId: boolean;
}

function deploymentAddress(value: string, flag: string, network: NetworkName): string {
  const address = value.trim();
  const config = network === "mainnet" ? predefined.LINA : predefined.AGGRON4;
  try {
    parseAddress(address, { config });
  } catch {
    throw new CliError(`${flag} must be a valid ${network} address (${config.PREFIX}1…)`);
  }
  return address;
}

export function registerProcessCommands(parent: Command, getGlobals: () => GlobalOpts): void {
  const processCmd = parent
    .command("process")
    .description("Process lifecycle: scaffold, init, build, deploy, migrate, list, state");

  processCmd
    .command("new")
    .argument("<name>", "process package name (letters, digits, hyphens)")
    .description(
      "Scaffold a generic CID Process project (based on cid_process_example). " +
        "Refuses to overwrite an existing non-empty directory; an empty directory is allowed.",
    )
    .option(
      "--dir <path>",
      "target directory (default: ./<normalized-name> under the current working directory)",
    )
    .action((name: string, opts: { dir?: string }) => {
      const globals = getGlobals();
      const result = scaffoldProcessProject({ name, directory: opts.dir });
      const human = [
        `Created Process project ${result.name}`,
        `  directory: ${result.directory}`,
        `  contract:  contracts/${result.contractCrate}`,
        `  policy:    crates/${result.policyPackage}`,
        `  files:     ${result.filesWritten.length} (see AGENTS.md)`,
        "",
        "Read AGENTS.md in the project root. Run `make prepare && make check` to test and build, or `cid process build` to build the contracts.",
        "Intention payload stays opaque hex (--payload-hex); this scaffold has no payload encoder.",
      ].join("\n");
      printResult(globals, human, {
        ok: true,
        command: "process new",
        ...result,
      });
    });

  processCmd
    .command("init")
    .description(
      "Initialize Process metadata in the current directory (git init, AGENTS.md, missing scaffold files). " +
        "Confirms each item; never overwrites existing files. Missing Process.init_state in existing ssri.rs is an error.",
    )
    .option("--name <name>", "project name (default: current directory name)")
    .action(async (opts: { name?: string }) => {
      const globals = getGlobals();
      const auto = !isInteractive(globals);
      const prompter = auto ? autoPrompter() : createPrompter();
      const result = await runProcessInit({
        name: opts.name,
        prompter,
        auto,
      });
      const done = result.items.filter((i) => i.status === "done");
      const skipped = result.items.filter((i) => i.status === "skipped");
      const human = [
        `Initialized Process project ${result.name} in ${result.directory}`,
        `  default name: ${defaultInitProjectName(result.directory)}`,
        `  applied: ${done.length}`,
        `  skipped: ${skipped.length}`,
        ...result.items.map((i) => `  [${i.status}] ${i.summary}`),
      ].join("\n");
      printResult(globals, human, {
        ok: true,
        command: "process init",
        auto,
        ...result,
      });
    });

  processCmd
    .command("build")
    .description(
      "Build every Process contract (make -C contracts/<crate> build). " +
        "Runs make prepare if the RISC-V target is missing. Continues after a failure; exits non-zero if any crate failed.",
    )
    .action(() => {
      const globals = getGlobals();
      const { results, ok } = buildAllContracts(process.cwd());
      const human = results
        .map((r) => `${r.ok ? "ok" : "FAIL"}  ${r.crate}${r.detail ? ` — ${r.detail}` : ""}`)
        .join("\n");
      printResult(globals, human, {
        ok,
        command: "process build",
        results,
      });
      if (!ok) {
        throw new CliError("cid process build: one or more contracts failed", 1);
      }
    });

  processCmd
    .command("deploy")
    .description(
      "Deploy a compiled Process contract on-chain via the embedded ckb-cinnabar binary. " +
        "ckb-cli signs (no env private key). Type ID by default. Testnet unless --network mainnet.",
    )
    .requiredOption("--contract <name>", "contract crate / binary name")
    .requiredOption("--tag <tag>", "deployment tag (e.g. v0.1.0)")
    .requiredOption("--payer-address <address>", "required ckb-cli account that funds and signs deployment")
    .option("--contract-owner-address <address>", "address that controls the code cell (default: payer)")
    .option("--no-type-id", "deploy without a Type ID (default is Type ID)")
    .action(async (opts: DeployOptions) => {
      const globals = getGlobals();
      const network = explicitOrDefaultNetwork(globals);
      const { contract, tag, typeId } = opts;
      const payer = deploymentAddress(opts.payerAddress, "--payer-address", network);
      const contractOwner = opts.contractOwnerAddress === undefined
        ? payer
        : deploymentAddress(opts.contractOwnerAddress, "--contract-owner-address", network);
      if (!compiledArtifactExists(process.cwd(), contract)) {
        throw new CliError(
          `compiled artifact missing at ${compiledArtifactPath(process.cwd(), contract)}; run \`cid process build\` (deploy does not auto-build)`,
        );
      }
      await ensureCinnabar(globals);
      await ensureCkbCli(globals);
      const result = deployWithCinnabar({
        contract,
        tag,
        payerAddress: payer,
        contractOwnerAddress: contractOwner,
        network,
        typeId,
        cwd: process.cwd(),
      });
      printResult(
        globals,
        [
          `Deployed ${contract}@${tag} on ${network} (Type ID ${typeId ? "yes" : "no"})`,
          `  payer: ${payer}`,
          `  contract owner: ${contractOwner}`,
          result.stdout,
        ].join("\n").trim(),
        {
          ok: true,
          command: "process deploy",
          network,
          contract,
          tag,
          typeId,
          payer,
          contractOwner,
          cinnabar: result.parsed ?? result.stdout,
        },
      );
    });

  processCmd
    .command("migrate")
    .description(
      "Migrate a Process code cell in place via the embedded ckb-cinnabar binary. " +
        "--from-tag and --to-tag required. Type-ID mode default keep. ckb-cli signs; testnet unless --network mainnet.",
    )
    .requiredOption("--contract <name>", "contract crate / binary name")
    .requiredOption("--from-tag <tag>", "currently deployed tag")
    .requiredOption("--to-tag <tag>", "new tag for the compiled binary")
    .option("--type-id-mode <mode>", "keep | remove | new", "keep")
    .action(async (opts: { contract: string; fromTag: string; toTag: string; typeIdMode: string }) => {
      const globals = getGlobals();
      const network = explicitOrDefaultNetwork(globals);
      const mode = opts.typeIdMode;
      if (mode !== "keep" && mode !== "remove" && mode !== "new") {
        throw new CliError(`--type-id-mode must be keep|remove|new, got ${mode}`);
      }
      if (!compiledArtifactExists(process.cwd(), opts.contract)) {
        throw new CliError(
          `compiled artifact missing at ${compiledArtifactPath(process.cwd(), opts.contract)}; run \`cid process build\` (migrate does not auto-build)`,
        );
      }
      await ensureCinnabar(globals);
      await ensureCkbCli(globals);
      const result = migrateWithCinnabar({
        contract: opts.contract,
        fromTag: opts.fromTag,
        toTag: opts.toTag,
        network,
        typeIdMode: mode,
        cwd: process.cwd(),
      });
      printResult(
        globals,
        `Migrated ${opts.contract} ${opts.fromTag} → ${opts.toTag} on ${network} (type-id-mode ${mode})\n${result.stdout}`.trim(),
        {
          ok: true,
          command: "process migrate",
          network,
          contract: opts.contract,
          fromTag: opts.fromTag,
          toTag: opts.toTag,
          typeIdMode: mode,
          cinnabar: result.parsed ?? result.stdout,
        },
      );
    });

  processCmd
    .command("list")
    .description(
      "List Process deployment records from deployment/<network>/<contract>.json (including consumed). " +
        "Does not shell out to ckb-cinnabar. Default: all networks.",
    )
    .option("--contract <name>", "filter by contract name")
    .option("--network-filter <network>", "filter by network directory (testnet|mainnet|…)")
    .action((opts: { contract?: string; networkFilter?: string }) => {
      const globals = getGlobals();
      const records = listDeploymentRecords(undefined, {
        network: opts.networkFilter,
        contract: opts.contract,
      });
      const lines =
        records.length === 0
          ? "no deployment records under ./deployment"
          : records
              .map(
                (r) =>
                  `${r.network}\t${r.name}\t${r.version}\t${r.operation}\t${r.tx_hash}#${r.out_index}` +
                  (r.type_id ? `\t${r.type_id}` : ""),
              )
              .join("\n");
      printResult(globals, lines, {
        ok: true,
        command: "process list",
        records,
      });
    });

  registerStateCommands(processCmd, getGlobals);
}
