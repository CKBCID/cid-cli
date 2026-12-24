import { Command } from "commander";
import type { GlobalOpts, NetworkName } from "../config.js";
import { loadConfig } from "../config.js";
import { CliError, printResult } from "../util.js";
import { explicitOrDefaultNetwork, defaultRpcUrl } from "../network-flag.js";
import { networkAddress } from "../network-address.js";
import { createProcessState } from "../ckb/state-tx.js";
import { ensureCkbCli } from "../ckb/ckb-cli.js";
import { findStoredStateOptional, loadStateTypeIdStore } from "../ckb/state-store.js";
import { CkbRpc } from "../ckb/rpc.js";
import { lookupProcessStateCell } from "../ckb/state-lookup.js";
import { ckbCliHome, stateTypeIdStorePath } from "../ckb/ckb-cli-home.js";

function asNetwork(value: string | undefined): NetworkName | undefined {
  return value === "mainnet" || value === "testnet" ? value : undefined;
}

function normalizeHex(raw: string): string {
  const trimmed = raw.trim();
  const hex = trimmed.startsWith("0x") || trimmed.startsWith("0X") ? trimmed : `0x${trimmed}`;
  return hex.toLowerCase();
}

function is32ByteHex(hex: string): boolean {
  return /^0x[0-9a-f]{64}$/.test(hex);
}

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
    .option(
      "--payer-address <address>",
      "optional ckb-cli account that funds and signs state creation (defaults to the deployed contract's contract_owner_address)",
    )
    .option("--instance-salt <hex>", "instance salt (generated if omitted)")
    .action(async (opts: { contract: string; tag: string; payerAddress?: string; instanceSalt?: string }) => {
      const globals = getGlobals();
      const network = explicitOrDefaultNetwork(globals);
      const payer = opts.payerAddress === undefined
        ? undefined
        : networkAddress(opts.payerAddress, "--payer-address", network);
      const { config } = loadConfig({ ...globals, network });
      const rpcUrl = config.rpcUrl || defaultRpcUrl(network);
      const result = await createProcessState({
        contract: opts.contract,
        tag: opts.tag,
        instanceSalt: opts.instanceSalt,
        payerAddress: payer,
        network,
        config,
        cwd: process.cwd(),
        rpcUrl,
        beforeSign: () => ensureCkbCli(globals),
      });
      const human = [
        `Submitted Process state transaction on ${network}`,
        `  payer:        ${result.payer}`,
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
      const selectorRaw = opts.stateTypeId ?? typeIdArg;
      const stored = findStoredStateOptional(selectorRaw);
      let typeIdArgs: string | undefined;
      if (stored) {
        typeIdArgs = stored.typeIdArgs;
      } else if (selectorRaw) {
        typeIdArgs = normalizeHex(selectorRaw);
      } else if (loadStateTypeIdStore().entries.length > 1) {
        throw new CliError(
          `multiple Process state Type IDs stored; pass a Process Type ID to show`,
        );
      } else {
        throw new CliError(
          `pass a Process Type ID (script hash or TYPE_ID args); none stored at ${stateTypeIdStorePath()}`,
        );
      }
      if (!is32ByteHex(typeIdArgs)) {
        throw new CliError(
          `Process Type ID must be 32-byte hex (script hash or TYPE_ID args); got ${selectorRaw ?? typeIdArgs}`,
        );
      }
      const network =
        globals.network ?? asNetwork(stored?.network) ?? explicitOrDefaultNetwork(globals);
      let rpcUrl = defaultRpcUrl(network);
      try {
        const { config } = loadConfig(globals);
        if (config.network === network && config.rpcUrl) {
          rpcUrl = config.rpcUrl;
        }
      } catch {
        /* show still queries the stored/default network RPC */
      }
      const rpc = new CkbRpc(rpcUrl);
      let hit;
      try {
        hit = await lookupProcessStateCell(rpc, stored?.typeIdArgs ?? typeIdArgs);
      } catch (err) {
        if (err instanceof CliError) {
          throw err;
        }
        throw new CliError(
          `indexer get_cells failed while looking up state Type ID ${stored?.typeId ?? typeIdArgs}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
      const cell = hit.cell;
      const typeId = stored?.typeId ?? hit.typeId;
      typeIdArgs = stored?.typeIdArgs ?? hit.typeIdArgs;
      const human = [
        `Process state ${typeId}`,
        `  network:   ${network}`,
        `  out point: ${cell.out_point.tx_hash}#${cell.out_point.index}`,
        `  capacity:  ${cell.output.capacity}`,
        `  lock:      ${JSON.stringify(cell.output.lock)}`,
        `  type:      ${JSON.stringify(cell.output.type)}`,
        `  data:      ${cell.output_data}`,
      ].join("\n");
      printResult(globals, human, {
        ok: true,
        command: "state show",
        network,
        stored: Boolean(stored),
        typeId,
        typeIdArgs,
        outPoint: cell.out_point,
        lock: cell.output.lock,
        type: cell.output.type,
        data: cell.output_data,
        capacity: cell.output.capacity,
      });
    });
}
