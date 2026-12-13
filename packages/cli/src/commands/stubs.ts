import { Command } from "commander";
import { notImplemented } from "../util.js";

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
