import { Command } from "commander";
import type { GlobalOpts } from "../config.js";
import { loadConfig } from "../config.js";
import { CliError, printResult } from "../util.js";
import { explicitOrDefaultNetwork, defaultRpcUrl } from "../network-flag.js";
import { createProcessState } from "../ckb/state-tx.js";
import { ensureCkbCli } from "../ckb/ckb-cli.js";
import { findStoredState } from "../ckb/state-store.js";
import { CkbRpc } from "../ckb/rpc.js";
import { typeIdScript } from "../ckb/type-id.js";
import { ckbCliHome, stateTypeIdStorePath } from "../ckb/ckb-cli-home.js";

export function registerStateCommands(parent: Command, getGlobals: () => GlobalOpts): void {
  const state = parent
    .command("state")
    .description("Create and inspect Process state cells (identity = state TYPE_ID)");

  state
    .command("create")
    .description(
      "Create a Process state cell on-chain. Initial data comes from SSRI Process.init_state " +
        "(stdin=instance_salt, stdout=state data only) in an embedded CKB-VM. " +
        "ckb-cli signs; testnet unless --network mainnet. Stores the state Type ID under the ckb-cli home.",
    )
    .requiredOption("--contract <name>", "deployed contract name")
    .requiredOption("--tag <tag>", "deployment tag")
    .option("--instance-salt <hex>", "instance salt (generated if omitted)")
    .action(async (opts: { contract: string; tag: string; instanceSalt?: string }) => {
      const globals = getGlobals();
      const network = explicitOrDefaultNetwork(globals);
      const { config } = loadConfig({ ...globals, network });
      const rpcUrl = config.rpcUrl || defaultRpcUrl(network);
      await ensureCkbCli(globals);
      const result = await createProcessState({
        contract: opts.contract,
        tag: opts.tag,
        instanceSalt: opts.instanceSalt,
        network,
        config,
        cwd: process.cwd(),
        rpcUrl,
      });
      const human = [
        `Created Process state cell on ${network}`,
        `  tx:           ${result.txHash}`,
        `  out point:    ${result.outPoint.txHash}#${result.outPoint.index}`,
        `  type id:      ${result.typeId}`,
        `  type id args: ${result.typeIdArgs}`,
        `  instance salt:${result.instanceSalt}`,
        `  stored in:    ${stateTypeIdStorePath()} (ckb-cli home ${ckbCliHome()})`,
      ].join("\n");
      printResult(globals, human, {
        ok: true,
        command: "state create",
        network,
        store: stateTypeIdStorePath(),
        ckbCliHome: ckbCliHome(),
        ...result,
      });
    });

  state
    .command("show")
    .description("Show a Process state cell (lock, type, data) looked up by Process Type ID")
    .argument("[type-id]", "Process state TYPE_ID script hash or args (default: the one stored identity)")
    .option("--state-type-id <hex>", "Process state TYPE_ID script hash or args")
    .action(async (typeIdArg: string | undefined, opts: { stateTypeId?: string }) => {
      const globals = getGlobals();
      const network = explicitOrDefaultNetwork(globals);
      const { config } = loadConfig({ ...globals, network });
      const selector = opts.stateTypeId ?? typeIdArg;
      const stored = findStoredState(selector);
      const rpc = new CkbRpc(config.rpcUrl || defaultRpcUrl(network));
      const type = typeIdScript(stored.typeIdArgs);
      let page;
      try {
        page = await rpc.getCells(
          {
            script: {
              code_hash: type.codeHash,
              hash_type: type.hashType,
              args: type.args,
            },
            script_type: "type",
          },
          "asc",
          "0x10",
        );
      } catch (err) {
        throw new CliError(
          `indexer get_cells failed while looking up state Type ID ${stored.typeId}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
      const cell = page.objects[0];
      if (!cell) {
        throw new CliError(`no live cell for Process Type ID ${stored.typeId}`);
      }
      const human = [
        `Process state ${stored.typeId}`,
        `  out point: ${cell.out_point.tx_hash}#${cell.out_point.index}`,
        `  capacity:  ${cell.output.capacity}`,
        `  lock:      ${JSON.stringify(cell.output.lock)}`,
        `  type:      ${JSON.stringify(cell.output.type)}`,
        `  data:      ${cell.output_data}`,
      ].join("\n");
      printResult(globals, human, {
        ok: true,
        command: "state show",
        typeId: stored.typeId,
        typeIdArgs: stored.typeIdArgs,
        outPoint: cell.out_point,
        lock: cell.output.lock,
        type: cell.output.type,
        data: cell.output_data,
        capacity: cell.output.capacity,
      });
    });
}
