import { Command } from "commander";
import type { GlobalOpts } from "../config.js";
import { loadConfig } from "../config.js";
import { printResult } from "../util.js";
import { findStoredState } from "../ckb/state-store.js";
import {
  defaultSequencerUrl,
  deleteProcessRegistry,
  postProcessRegistry,
  registerBodyFromState,
} from "../sequencer/registry.js";

export function registerRegisterCommands(parent: Command, getGlobals: () => GlobalOpts): void {
  parent
    .command("register")
    .description(
      "Register a Process with the sequencer (POST /v1/processes). " +
        "Identity is the stored Process state Type ID. Exactly one stored identity is used automatically; " +
        "more than one requires --state-type-id. Default sequencer is local (http://127.0.0.1:9101).",
    )
    .option("--state-type-id <hex>", "Process state TYPE_ID (script hash or args)")
    .option("--sequencer-url <url>", "override sequencer registry origin")
    .option("--code-type-id-args <hex>", "Process code TYPE_ID args (if not stored)")
    .option("--code-type-id <hex>", "Process code TYPE_ID script hash")
    .action(async (opts: {
      stateTypeId?: string;
      sequencerUrl?: string;
      codeTypeIdArgs?: string;
      codeTypeId?: string;
    }) => {
      const globals = getGlobals();
      const { config } = loadConfig(globals);
      const state = findStoredState(opts.stateTypeId);
      if (opts.codeTypeIdArgs) {
        state.codeTypeIdArgs = opts.codeTypeIdArgs;
      }
      if (opts.codeTypeId) {
        state.codeTypeId = opts.codeTypeId;
      }
      const body = registerBodyFromState(state);
      const url = defaultSequencerUrl(opts.sequencerUrl ?? config.sequencerUrl);
      const result = await postProcessRegistry(url, body);
      printResult(
        globals,
        `Registered Process ${state.typeId} with ${url}`,
        {
          ok: true,
          command: "register",
          sequencerUrl: url,
          identity: state.typeId,
          body,
          response: result.json,
          status: result.status,
        },
      );
    });

  parent
    .command("unregister")
    .description(
      "Unregister a Process from the sequencer (DELETE /v1/processes/<identity_type_hash>). " +
        "Same identity selection as register (one stored Type ID auto; many require --state-type-id).",
    )
    .option("--state-type-id <hex>", "Process state TYPE_ID script hash or args")
    .option("--sequencer-url <url>", "override sequencer registry origin")
    .action(async (opts: { stateTypeId?: string; sequencerUrl?: string }) => {
      const globals = getGlobals();
      const { config } = loadConfig(globals);
      const state = findStoredState(opts.stateTypeId);
      const url = defaultSequencerUrl(opts.sequencerUrl ?? config.sequencerUrl);
      const result = await deleteProcessRegistry(url, state.typeId);
      printResult(globals, `Unregistered Process ${state.typeId} from ${url}`, {
        ok: true,
        command: "unregister",
        sequencerUrl: url,
        identity: state.typeId,
        status: result.status,
        response: result.json,
      });
    });
}
