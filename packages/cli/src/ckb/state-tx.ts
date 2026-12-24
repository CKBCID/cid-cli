import { randomBytes } from "node:crypto";
import type { Input, Script, Transaction } from "@ckb-lumos/base";
import { utils } from "@ckb-lumos/base";
import { BI } from "@ckb-lumos/bi";
import { getConfig, predefined } from "@ckb-lumos/config-manager";
import { parseAddress } from "@ckb-lumos/helpers";
import { bytesToHex, hexToBytes } from "@ckb-cid/intention";
import type { CidConfig, NetworkName } from "../config.js";
import { networkAddress } from "../network-address.js";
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
import { generateTypeIdScript, scriptHash, TYPE_ID_CODE_HASH_HEX } from "./type-id.js";
import { isTxHashHex, signAndSendWithCkbCli } from "./ckb-cli.js";
import { appendStateTypeId, type StoredStateTypeId } from "./state-store.js";

export interface StateCreateInput {
  contract: string;
  tag: string;
  instanceSalt?: string;
  payerAddress?: string;
  network: NetworkName;
  config: CidConfig;
  cwd: string;
  rpcUrl: string;
  /** Runs after deployment, payer, live-code, and funding checks, immediately before signing. */
  beforeSign?: () => Promise<void>;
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
  payer: string;
  codeTypeId?: string | null;
  codeTypeIdArgs?: string | null;
}

function parsePayerLock(payerAddress: string, network: NetworkName): Script {
  const addressConfig = network === "mainnet" ? predefined.LINA : predefined.AGGRON4;
  try {
    return parseAddress(payerAddress, { config: addressConfig });
  } catch {
    throw new CliError(
      `--payer-address must be a valid ${network} address (${addressConfig.PREFIX}1…)`,
    );
  }
}

function requireSecpPayer(payerLock: Script, source: "flag" | "owner"): void {
  const secpPayer = getConfig().SCRIPTS.SECP256K1_BLAKE160;
  if (
    !secpPayer ||
    payerLock.codeHash !== secpPayer.CODE_HASH ||
    payerLock.hashType !== secpPayer.HASH_TYPE ||
    !/^0x[0-9a-f]{40}$/i.test(payerLock.args)
  ) {
    if (source === "owner") {
      throw new CliError(
        "deployment record contract_owner_address is not a standard secp256k1-blake160 address; pass --payer-address <address> to override",
      );
    }
    throw new CliError("state create requires a standard secp256k1-blake160 --payer-address");
  }
}

function resolveStateCreatePayer(
  input: StateCreateInput,
  record: DeploymentRecord,
): { payerAddress: string; payerLock: Script; source: "flag" | "owner" } {
  const explicit = input.payerAddress?.trim() ?? "";
  if (explicit) {
    const payerAddress = networkAddress(explicit, "--payer-address", input.network);
    const payerLock = parsePayerLock(payerAddress, input.network);
    requireSecpPayer(payerLock, "flag");
    return { payerAddress, payerLock, source: "flag" };
  }

  const owner = record.contract_owner_address?.trim() ?? "";
  if (!owner) {
    throw new CliError(
      `no --payer-address was provided and the deployment record for ${input.contract}@${input.tag} has no contract_owner_address; pass --payer-address <address>`,
    );
  }

  const addressConfig = input.network === "mainnet" ? predefined.LINA : predefined.AGGRON4;
  let payerAddress: string;
  try {
    payerAddress = networkAddress(owner, "contract_owner_address", input.network);
  } catch {
    throw new CliError(
      `deployment record for ${input.contract}@${input.tag} contract_owner_address must be a valid ${input.network} address (${addressConfig.PREFIX}1…); pass --payer-address <address> to override`,
    );
  }
  let payerLock: Script;
  try {
    payerLock = parseAddress(payerAddress, { config: addressConfig });
  } catch {
    throw new CliError(
      `deployment record for ${input.contract}@${input.tag} contract_owner_address must be a valid ${input.network} address (${addressConfig.PREFIX}1…); pass --payer-address <address> to override`,
    );
  }
  requireSecpPayer(payerLock, "owner");
  return { payerAddress, payerLock, source: "owner" };
}

function noFundingInputsMessage(source: "flag" | "owner", payerAddress: string): string {
  if (source === "owner") {
    return `no funding inputs collected from contract_owner_address ${payerAddress} (override with --payer-address)`;
  }
  return `no funding inputs collected from --payer-address ${payerAddress}`;
}

function rpcLockMatches(
  expected: Script,
  live: { code_hash?: unknown; hash_type?: unknown; args?: unknown } | null | undefined,
): boolean {
  return Boolean(
    live &&
      typeof live.code_hash === "string" &&
      typeof live.hash_type === "string" &&
      typeof live.args === "string" &&
      live.code_hash.toLowerCase() === expected.codeHash.toLowerCase() &&
      live.hash_type.toLowerCase() === expected.hashType.toLowerCase() &&
      live.args.toLowerCase() === expected.args.toLowerCase(),
  );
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
  const { payerAddress, payerLock, source } = resolveStateCreatePayer(input, record);

  const salt = input.instanceSalt ? saltBytes(input.instanceSalt) : new Uint8Array(randomBytes(16));
  const saltHex = bytesToHex(salt);

  const elf = await loadProcessElf(
    input.cwd,
    input.contract,
    record,
    input.rpcUrl,
    source === "owner" ? payerLock : undefined,
  );
  const stateData = await executeProcessInitState(elf, salt);
  const dataHex = bytesToHex(stateData);

  const processCodeHash = record.type_id;
  if (!isTxHashHex(processCodeHash)) {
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

  const rpc = new CkbRpc(input.rpcUrl);

  const fee = 100000n;
  const changeDust = occupiedCapacityShannons(payerLock);
  // First pass: fund enough for a conservatively large TYPE_ID output (lock+type+data+buffer).
  // Exact TYPE_ID args depend on the first input; we recompute capacity after collecting inputs.
  const typeIdPlaceholder: Script = {
    codeHash: TYPE_ID_CODE_HASH_HEX,
    hashType: "type",
    args: `0x${"00".repeat(32)}`,
  };
  const provisionalMin = occupiedCapacityShannons(processLock, dataHex, typeIdPlaceholder);
  const provisionalCap = provisionalMin + 10_0000_0000n;
  const need = provisionalCap + fee + changeDust;
  let inputs;
  try {
    inputs = await collectSecpCells(rpc, payerLock, need);
  } catch (err) {
    if (
      err instanceof CliError &&
      /^insufficient pure-CKB capacity under lock \(have 0,/.test(err.message)
    ) {
      throw new CliError(noFundingInputsMessage(source, payerAddress));
    }
    throw err;
  }
  const first = inputs[0];
  if (!first?.outPoint) {
    throw new CliError(noFundingInputsMessage(source, payerAddress));
  }

  const firstInput: Input = {
    previousOutput: first.outPoint,
    since: "0x0",
  };
  const typeScript = generateTypeIdScript(firstInput, 0);
  const typeId = scriptHash(typeScript);
  // Complete output: lock + TYPE_ID type script + init_state data.
  const minState = occupiedCapacityShannons(processLock, dataHex, typeScript);
  const stateCap = minState + 10_0000_0000n;

  const lumosCfg = getConfig();
  const secp = lumosCfg.SCRIPTS.SECP256K1_BLAKE160;
  if (!secp) {
    throw new CliError("SECP256K1_BLAKE160 missing from lumos config");
  }
  const cellDeps: Transaction["cellDeps"] = [
    { outPoint: { txHash: secp.TX_HASH, index: secp.INDEX }, depType: secp.DEP_TYPE },
    {
      outPoint: { txHash: record.tx_hash, index: toHexUint(record.out_index) },
      depType: "code",
    },
  ];

  const inputCap = inputs.reduce((s, c) => s + BI.from(c.cellOutput.capacity).toBigInt(), 0n);
  const change = inputCap - stateCap - fee;
  if (change < changeDust) {
    throw new CliError("change below dust after fee for state create");
  }

  const unsigned: Transaction = {
    version: "0x0",
    cellDeps,
    headerDeps: [],
    inputs: inputs.map((c) => ({ previousOutput: c.outPoint!, since: "0x0" })),
    outputs: [
      { capacity: toHexUint(stateCap), lock: processLock, type: typeScript },
      { capacity: toHexUint(change), lock: payerLock },
    ],
    outputsData: [dataHex, "0x"],
    witnesses: inputs.map(() => "0x"),
  };

  if (input.beforeSign) {
    await input.beforeSign();
  }

  const txHash = await signAndSendWithCkbCli({
    unsignedTx: unsigned,
    fundingCells: inputs,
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
    payer: payerAddress,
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
    payer: payerAddress,
    codeTypeId: record.type_id,
    codeTypeIdArgs: record.type_id_args ?? null,
  };
}

/** True when the deployment record has a usable Process code OutPoint. */
export function hasDeploymentOutPoint(record: DeploymentRecord): boolean {
  return isTxHashHex(record.tx_hash) &&
    Number.isInteger(record.out_index) && record.out_index >= 0 && record.out_index <= 0xffffffff;
}

/**
 * Prefer the selected deployment's live on-chain Process code so init_state
 * matches the lock / code dep. A local ELF that disagrees is rejected.
 *
 * On-chain `cid process state create` always requires a valid deployment OutPoint and
 * verified live code before signing — a local ELF alone is not enough.
 */
export async function loadProcessElf(
  cwd: string,
  contract: string,
  record: DeploymentRecord,
  rpcUrl: string,
  expectedOwnerLock?: Script,
): Promise<Uint8Array> {
  if (!hasDeploymentOutPoint(record)) {
    throw new CliError(
      `deployment ${contract}@${record.version} has no valid Process code OutPoint (tx_hash and out_index); ` +
        `run \`cid process deploy\` before \`cid process state create\` (local ELF alone is not enough for on-chain state creation)`,
    );
  }

  const rpc = new CkbRpc(rpcUrl);
  const live = await rpc.getLiveCell(
    { tx_hash: record.tx_hash, index: toHexUint(record.out_index) },
    true,
  );
  const cell = live.cell as {
    output?: {
      lock?: { code_hash?: unknown; hash_type?: unknown; args?: unknown } | null;
      type?: { code_hash?: unknown; hash_type?: unknown; args?: unknown } | null;
    };
    data?: { content?: string; hash?: string };
  } | undefined;
  const content = cell?.data?.content;
  if (live.status !== "live" || typeof content !== "string" || !/^0x(?:[0-9a-fA-F]{2})+$/.test(content)) {
    throw new CliError(
      `Process ELF missing at build/release/${contract}; on-chain code cell ${record.tx_hash}#${record.out_index} has no data. Run \`cid process build\` then \`cid process deploy\`.`,
    );
  }
  const codeType = cell?.output?.type;
  if (
    typeof codeType?.code_hash !== "string" ||
    codeType.code_hash.toLowerCase() !== TYPE_ID_CODE_HASH_HEX ||
    codeType.hash_type !== "type" ||
    !isTxHashHex(codeType.args) ||
    !isTxHashHex(record.type_id) ||
    scriptHash({ codeHash: TYPE_ID_CODE_HASH_HEX, hashType: "type", args: codeType.args }).toLowerCase() !==
      record.type_id.toLowerCase() ||
    (record.type_id_args != null &&
      (!isTxHashHex(record.type_id_args) || record.type_id_args.toLowerCase() !== codeType.args.toLowerCase()))
  ) {
    throw new CliError(
      `live Process code at ${record.tx_hash}#${record.out_index} does not match the recorded deployment TYPE_ID for ${contract}@${record.version}`,
    );
  }
  if (expectedOwnerLock && !rpcLockMatches(expectedOwnerLock, cell?.output?.lock)) {
    throw new CliError(
      `deployment record for ${contract}@${record.version} contract_owner_address does not match the live on-chain code cell lock; ` +
        `pass --payer-address <address> or update the deployment record`,
    );
  }

  const onChain = hexToBytes(content);
  const onChainHash = utils.ckbHash(onChain);
  for (const hash of [cell?.data?.hash, record.data_hash]) {
    if (hash != null && (!isTxHashHex(hash) || hash.toLowerCase() !== onChainHash.toLowerCase())) {
      throw new CliError(`live Process code data hash does not match deployment ${contract}@${record.version}`);
    }
  }
  const localPath = resolveCompiledArtifact(cwd, contract);
  if (localPath && utils.ckbHash(loadElfBytes(localPath)).toLowerCase() !== onChainHash.toLowerCase()) {
    throw new CliError(
      `local build/release/${contract} does not match deployed ${contract}@${record.version} ` +
      `code at ${record.tx_hash}#${record.out_index}. Remove or rebuild the local artifact, ` +
      `or deploy the local build before \`cid process state create\`.`,
    );
  }
  return onChain;
}
