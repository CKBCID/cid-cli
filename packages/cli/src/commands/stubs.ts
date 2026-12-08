import { Command } from "commander";
import { notImplemented } from "../util.js";

export function registerProcessCommands(parent: Command): void {
  const processCmd = parent
    .command("process")
    .description("Process lifecycle (scaffold / build / deploy) — mostly stubbed in v1");

  processCmd
    .command("new")
    .argument("<name>", "process package name")
    .description("Scaffold a new Process project")
    .action(() => notImplemented("cid process new"));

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

export function registerStateCommands(parent: Command): void {
  const state = parent.command("state").description("Process state cell helpers — stubbed in v1");

  state
    .command("create")
    .description("Create a Process state cell")
    .action(() => notImplemented("cid state create"));

  state
    .command("show")
    .description("Show a Process state cell")
    .action(() => notImplemented("cid state show"));
}

export function registerSequencerCommands(parent: Command): void {
  const seq = parent.command("sequencer").description("Local / remote sequencer control — stubbed in v1");

  seq
    .command("start")
    .description("Start the keyless sequencer")
    .action(() => notImplemented("cid sequencer start"));

  seq
    .command("status")
    .description("Show sequencer status")
    .action(() => notImplemented("cid sequencer status"));

  seq
    .command("stop")
    .description("Stop the sequencer")
    .action(() => notImplemented("cid sequencer stop"));
}

export function registerRegisterCommands(parent: Command): void {
  parent
    .command("register")
    .description("Register a Process with the sequencer — stubbed in v1")
    .action(() => notImplemented("cid register"));

  parent
    .command("unregister")
    .description("Unregister a Process from the sequencer — stubbed in v1")
    .action(() => notImplemented("cid unregister"));
}

export function registerBlindboxCommands(parent: Command): void {
  const blindbox = parent
    .command("blindbox")
    .description("Spore blindbox Process plugin helpers (NOT core CID)");

  const inventory = blindbox.command("inventory").description("Inventory box helpers");

  inventory
    .command("create")
    .description("Create inventory (stub)")
    .action(() => notImplemented("cid blindbox inventory create"));

  inventory
    .command("show")
    .description("Show inventory (stub)")
    .action(() => notImplemented("cid blindbox inventory show"));
}
