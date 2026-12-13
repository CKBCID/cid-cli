import { randomBytes } from "node:crypto";
import type { Input, Script } from "@ckb-lumos/base";
import { BI } from "@ckb-lumos/bi";
import { getConfig } from "@ckb-lumos/config-manager";
import { parseAddress } from "@ckb-lumos/helpers";
import { bytesToHex, hexToBytes } from "@ckb-cid/intention";
import type { CidConfig, NetworkName } from "../config.js";
import { CliError } from "../util.js";
import { CkbRpc, toHexUint } from "./rpc.js";
import { collectSecpCells, occupiedCapacityShannons } from "./intention-tx.js";
import { ensureLumosConfig } from "./keys.js";
import { encodeProcessLockArgs } from "./process-lock-args.js";
import { executeProcessInitState, loadElfBytes, saltBytes } from "./ssri-vm.js";
import {
  defaultDeploymentRoot,
  findDeploymentRecord,
  listDeploymentRecords,
  resolveCompiledArtifact,
  type DeploymentRecord,
} from "./deployment.js";
import { generateTypeIdScript, scriptHash } from "./type-id.js";
import { defaultPayerAddress, signAndSendWithCkbCli } from "./ckb-cli.js";
import { appendStateTypeId, type StoredStateTypeId } from "./state-store.js";

export interface StateCreateInput {
  contract: string;
  tag: string;
  instanceSalt?: string;
  network: NetworkName;
  config: CidConfig;
  cwd: string;
  rpcUrl: string;
}

export interface StateCreateResult {
  txHash: string;
  outPoint: { txHash: string; index: number };
  typeId: string;
  typeIdArgs: string;
  typeScript: Script;
  lock: Script;
  data: string;
  instanceSalt: string;
  codeTypeId?: string | null;
  codeTypeIdArgs?: string | null;
}

export async function createProcessState(input: StateCreateInput): Promise<StateCreateResult> {
  ensureLumosConfig(input.network);
  const records = listDeploymentRecords(defaultDeploymentRoot(input.cwd), {
    network: input.network,
    contract: input.contract,
  });
  const record = findDeploymentRecord(records, input.contract, input.tag);
  if (!record) {
    throw new CliError(
      `no deployment record for ${input.contract} tag ${input.tag} on ${input.network}; run \`cid process deploy\` first`,
    );
  }
  if (record.operation === "consume") {
    throw new CliError(`deployment ${input.contract}@${input.tag} was consumed; pick a live tag`);
  }

  const salt = input.instanceSalt ? saltBytes(input.instanceSalt) : new Uint8Array(randomBytes(16));
  const saltHex = bytesToHex(salt);

  const elf = await loadProcessElf(input.cwd, input.contract, record, input.rpcUrl);
  const stateData = await executeProcessInitState(elf, salt);
  const dataHex = bytesToHex(stateData);

  const processCodeHash = record.type_id;
  if (!processCodeHash) {
    throw new CliError(
      `deployment record for ${input.contract}@${input.tag} has no type_id; deploy with Type ID`,
    );
  }

  const lockArgs = encodeProcessLockArgs({
    cidCodeHash: input.config.cidLock.codeHash,
    cidHashType: input.config.cidLock.hashType,
    instanceSalt: salt,
  });
  const processLock: Script = {
    codeHash: processCodeHash,
    hashType: "type",
    args: lockArgs,
  };

  const payerAddress = defaultPayerAddress(input.network);
  const payerLock = parseAddress(payerAddress);
  const rpc = new CkbRpc(input.rpcUrl);

  const minState = occupiedCapacityShannons(processLock, dataHex);
  const stateCap = minState + 10_0000_0000n;
  const fee = 100000n;
  const changeDust = occupiedCapacityShannons(payerLock);
  const need = stateCap + fee + changeDust;
  const inputs = await collectSecpCells(rpc, payerLock, need);
  const first = inputs[0];
  if (!first?.outPoint) {
    throw new CliError("no funding inputs collected from ckb-cli default account");
  }

  const firstInput: Input = {
    previousOutput: first.outPoint,
    since: "0x0",
  };
  const typeScript = generateTypeIdScript(firstInput, 0);
  const typeId = scriptHash(typeScript);

  const lumosCfg = getConfig();
  const secp = lumosCfg.SCRIPTS.SECP256K1_BLAKE160;
  if (!secp) {
    throw new CliError("SECP256K1_BLAKE160 missing from lumos config");
  }
  const cellDeps = [
    {
      out_point: { tx_hash: secp.TX_HASH, index: secp.INDEX },
      dep_type: secp.DEP_TYPE === "depGroup" ? "dep_group" : secp.DEP_TYPE,
    },
  ];
  if (record.tx_hash) {
    cellDeps.push({
      out_point: {
        tx_hash: record.tx_hash,
        index: toHexUint(record.out_index),
      },
      dep_type: "code",
    });
  }

  const inputCap = inputs.reduce((s, c) => s + BI.from(c.cellOutput.capacity).toBigInt(), 0n);
  const change = inputCap - stateCap - fee;
  if (change < changeDust) {
    throw new CliError("change below dust after fee for state create");
  }

  const unsigned = {
    version: "0x0",
    cell_deps: cellDeps,
    header_deps: [],
    inputs: inputs.map((c) => ({
      previous_output: {
        tx_hash: c.outPoint!.txHash,
        index: c.outPoint!.index,
      },
      since: "0x0",
    })),
    outputs: [
      {
        capacity: toHexUint(stateCap),
        lock: {
          code_hash: processLock.codeHash,
          hash_type: processLock.hashType,
          args: processLock.args,
        },
        type: {
          code_hash: typeScript.codeHash,
          hash_type: typeScript.hashType,
          args: typeScript.args,
        },
      },
      {
        capacity: toHexUint(change),
        lock: {
          code_hash: payerLock.codeHash,
          hash_type: payerLock.hashType,
          args: payerLock.args,
        },
        type: null,
      },
    ],
    outputs_data: [dataHex, "0x"],
    witnesses: inputs.map(() => "0x"),
  };

  const txHash = await signAndSendWithCkbCli({
    unsignedTx: unsigned,
    fromAccount: payerAddress,
    rpcUrl: input.rpcUrl,
  });

  const stored: StoredStateTypeId = {
    typeId,
    typeIdArgs: typeScript.args,
    network: input.network,
    contract: input.contract,
    tag: input.tag,
    instanceSalt: saltHex,
    codeTypeId: record.type_id,
    codeTypeIdArgs: record.type_id_args ?? null,
    outPoint: { txHash, index: 0 },
    createdAt: new Date().toISOString(),
  };
  appendStateTypeId(stored);

  return {
    txHash,
    outPoint: { txHash, index: 0 },
    typeId,
    typeIdArgs: typeScript.args,
    typeScript,
    lock: processLock,
    data: dataHex,
    instanceSalt: saltHex,
    codeTypeId: record.type_id,
    codeTypeIdArgs: record.type_id_args ?? null,
  };
}

async function loadProcessElf(
  cwd: string,
  contract: string,
  record: DeploymentRecord,
  rpcUrl: string,
): Promise<Uint8Array> {
  const local = resolveCompiledArtifact(cwd, contract);
  if (local) {
    return loadElfBytes(local);
  }
  if (!record.tx_hash) {
    throw new CliError(
      `Process ELF missing at build/release/${contract} and no on-chain Process code cell; run \`cid process build\` then \`cid process deploy\``,
    );
  }
  const rpc = new CkbRpc(rpcUrl);
  const live = await rpc.getLiveCell(
    { tx_hash: record.tx_hash, index: toHexUint(record.out_index) },
    true,
  );
  const cell = live.cell as { data?: { content?: string } } | undefined;
  const content = cell?.data?.content;
  if (!content || content === "0x") {
    throw new CliError(
      `Process ELF missing at build/release/${contract}; on-chain code cell ${record.tx_hash}#${record.out_index} has no data. Run \`cid process build\` then \`cid process deploy\`.`,
    );
  }
  return hexToBytes(content);
}
