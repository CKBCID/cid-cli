import { Command } from "commander";
import { scaffoldProcessProject } from "../scaffold/process-new.js";
import type { GlobalOpts } from "../config.js";
import { notImplemented, printResult } from "../util.js";

export function registerProcessCommands(parent: Command, getGlobals: () => GlobalOpts): void {
  const processCmd = parent
    .command("process")
    .description("Process lifecycle (scaffold / build / deploy) — only `new` is implemented in v1");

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
        "Next: read AGENTS.md, then `make -C contracts/<crate> prepare && make -C contracts/<crate> build`.",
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
    .description("Initialize Process metadata in the current directory")
    .action(() => notImplemented("cid process init"));

  processCmd
    .command("build")
    .description("Build Process artifacts")
    .action(() => notImplemented("cid process build"));

  processCmd
    .command("deploy")
    .description("Deploy Process (default dry-run; --broadcast sends on-chain)")
    .option("--broadcast", "actually broadcast (default is dry-run)", false)
    .action(() => notImplemented("cid process deploy"));

  processCmd
    .command("migrate")
    .description("Migrate a Process code cell in place")
    .action(() => notImplemented("cid process migrate"));

  processCmd
    .command("list")
    .description("List known Processes")
    .action(() => notImplemented("cid process list"));
}
