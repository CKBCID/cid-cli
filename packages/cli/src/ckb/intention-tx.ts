import type { Cell, CellDep, HexString, Script, Transaction } from "@ckb-lumos/base";
import { blockchain, utils } from "@ckb-lumos/base";
import { BI } from "@ckb-lumos/bi";
import { getConfig } from "@ckb-lumos/config-manager";
import { key } from "@ckb-lumos/hd";
import {
  createTransactionFromSkeleton,
  minimalCellCapacity,
  sealTransaction,
  TransactionSkeleton,
  type TransactionSkeletonType,
} from "@ckb-lumos/helpers";
import { secp256k1Blake160 } from "@ckb-lumos/common-scripts";
import {
  bytesToHex,
  createCidArgs,
  encodeCidArgs,
  hexToBytes,
  scriptFromJson,
  SCRIPT_HASH_TYPE,
  type CkbScript,
} from "@ckb-cid/intention";
import type { CidConfig, NetworkName } from "../config.js";
import { CliError } from "../util.js";
import { CkbRpc, toHexUint } from "./rpc.js";
import { ensureLumosConfig, lockFromPrivkey, readPrivkeyFromEnv } from "./keys.js";

export interface EncodeIntentionInput {
  processTypeHash: string;
  userLock: CkbScript;
  payloadData: Uint8Array;
  cidLock: { codeHash: string; hashType: string };
  intentionCapacity: bigint;
  plugin: string;
}

export interface LockArgsEncodeResult {
  lockArgs: string;
  cidLock: {
    code_hash: string;
    hash_type: string;
    args: string;
  };
  processTypeHash: string;
  plugin: string;
  intentionCapacity: string;
}

export function buildLockArgs(input: EncodeIntentionInput): LockArgsEncodeResult {
  const processTypeHash = hexToBytes(input.processTypeHash);
  if (processTypeHash.length !== 32) {
    throw new CliError("process_type_hash must be 32 bytes");
  }
  const cidArgs = createCidArgs({
    processTypeHash,
    userLock: input.userLock,
    payloadData: input.payloadData,
  });
  const lockArgsBytes = encodeCidArgs(cidArgs);
  const lockArgs = bytesToHex(lockArgsBytes);
  return {
    lockArgs,
    cidLock: {
      code_hash: input.cidLock.codeHash,
      hash_type: input.cidLock.hashType,
      args: lockArgs,
    },
    processTypeHash: input.processTypeHash,
    plugin: input.plugin,
    intentionCapacity: input.intentionCapacity.toString(),
  };
}

export function buildUnsignedTxSkeleton(input: {
  encoded: LockArgsEncodeResult;
  funding?: { txHash: string; index: number; capacity: string; lock: Script; data?: string };
  feeShannons?: bigint;
  changeLock?: Script;
  cidLockDep?: { txHash: string; index: number };
}): Record<string, unknown> {
  const intentionLock: Script = {
    codeHash: input.encoded.cidLock.code_hash,
    hashType: input.encoded.cidLock.hash_type as Script["hashType"],
    args: input.encoded.cidLock.args,
  };
  const capacity = `0x${BigInt(input.encoded.intentionCapacity).toString(16)}`;
  const outputs: Array<{ capacity: string; lock: Script; type: null }> = [
    {
      capacity,
      lock: intentionLock,
      type: null,
    },
  ];
  const outputsData = ["0x"];
  const inputs = input.funding
    ? [
        {
          previousOutput: {
            txHash: input.funding.txHash,
            index: toHexUint(input.funding.index),
          },
          since: "0x0",
        },
      ]
    : [];
  const cellDeps: CellDep[] = [];
  if (input.cidLockDep) {
    cellDeps.push({
      outPoint: {
        txHash: input.cidLockDep.txHash,
        index: toHexUint(input.cidLockDep.index),
      },
      depType: "code",
    });
  }

  if (input.funding && input.changeLock) {
    const fee = input.feeShannons ?? 10000n;
    const inCap = BigInt(input.funding.capacity);
    const intentionCap = BigInt(input.encoded.intentionCapacity);
    const change = inCap - intentionCap - fee;
    const changeDust = minimalCellCapacity({
      cellOutput: { capacity: "0x0", lock: input.changeLock },
      data: "0x",
    });
    if (change < changeDust) {
      throw new CliError(
        `funding capacity too small for intention+fee+change (in=${inCap}, intention=${intentionCap}, fee=${fee}, changeDust=${changeDust})`,
      );
    }
    outputs.push({
      capacity: `0x${change.toString(16)}`,
      lock: input.changeLock,
      type: null,
    });
    outputsData.push("0x");
  }

  return {
    version: "0x0",
    cellDeps,
    headerDeps: [],
    inputs,
    outputs,
    outputsData,
    witnesses: inputs.length ? ["0x"] : [],
    note: "unsigned CID Intention skeleton — wallet must fund/sign; empty-data pure-CKB Intention output",
  };
}

/** Parse a cell_dep outpoint index from decimal or `0x`-prefixed hex. */
export function parseDepIndex(index: number | string): number {
  if (typeof index === "number") return index;
  const raw = String(index).trim();
  if (raw.startsWith("0x") || raw.startsWith("0X")) {
    return Number.parseInt(raw.slice(2), 16);
  }
  return Number.parseInt(raw, 10);
}

/**
 * Occupied capacity in shannons for a cell with the given lock (and optional type + data).
 * TYPE_ID / other type scripts must be included — omitting them underfunds the output.
 */
export function occupiedCapacityShannons(
  lock: Script,
  data: HexString = "0x",
  type?: Script | null,
): bigint {
  return minimalCellCapacity({
    cellOutput: {
      capacity: "0x0",
      lock,
      ...(type ? { type } : {}),
    },
    data,
  });
}

/** Fail instead of silently raising the requested Intention amount. */
export function assertIntentionCapacity(intentionCap: bigint, intentionLock: Script): void {
  const minCap = occupiedCapacityShannons(intentionLock);
  if (intentionCap < minCap) {
    throw new CliError(
      `intention capacity ${intentionCap} is below occupied minimum ${minCap}; increase intentionCapacity / --capacity`,
    );
  }
}

/**
 * Collect pure-CKB secp cells under `lock` until `need` shannons are available.
 * Follows the indexer cursor across pages (does not stop after the first 100 rows).
 */
export async function collectSecpCells(
  rpc: CkbRpc,
  lock: Script,
  need: bigint,
  pageLimitHex = "0x64",
): Promise<Cell[]> {
  const searchKey = {
    script: {
      code_hash: lock.codeHash,
      hash_type: lock.hashType,
      args: lock.args,
    },
    script_type: "lock",
    filter: {
      output_data_len_range: ["0x0", "0x1"],
    },
  };

  const cells: Cell[] = [];
  let sum = 0n;
  let after: string | undefined;
  const limit = Number.parseInt(pageLimitHex.slice(2), 16);

  for (;;) {
    let page;
    try {
      page = await rpc.getCells(searchKey, "asc", pageLimitHex, after);
    } catch {
      throw new CliError(
        "indexer get_cells failed — provide an RPC with indexer support, or use `cid intention encode` and sign externally",
      );
    }

    const objects = page.objects ?? [];
    for (const obj of objects) {
      if (obj.output.type) continue;
      if (obj.output_data !== "0x" && obj.output_data !== "") continue;
      const cellLock: Script = {
        codeHash: obj.output.lock.code_hash,
        hashType: obj.output.lock.hash_type as Script["hashType"],
        args: obj.output.lock.args,
      };
      cells.push({
        cellOutput: {
          capacity: obj.output.capacity,
          lock: cellLock,
        },
        data: obj.output_data || "0x",
        outPoint: {
          txHash: obj.out_point.tx_hash,
          index: obj.out_point.index,
        },
      });
      sum += BI.from(obj.output.capacity).toBigInt();
      if (sum >= need) {
        return cells;
      }
    }

    // Full page ⇒ follow last_cursor; short/empty page ⇒ exhausted.
    if (objects.length < limit) {
      break;
    }
    const next = page.last_cursor;
    if (!next || next === after) {
      break;
    }
    after = next;
  }

  throw new CliError(`insufficient pure-CKB capacity under lock (have ${sum}, need ${need})`);
}

/** Lumos uses camelCase (`depGroup`); CKB JSON-RPC expects snake_case (`dep_group`). */
export function toRpcDepType(depType: string): "code" | "dep_group" {
  if (depType === "code") return "code";
  if (depType === "depGroup" || depType === "dep_group") return "dep_group";
  throw new CliError(`unsupported cell_dep.dep_type: ${depType}`);
}

export function toRpcTx(tx: Transaction): Record<string, unknown> {
  return {
    version: tx.version,
    cell_deps: tx.cellDeps.map((d) => ({
      out_point: { tx_hash: d.outPoint.txHash, index: d.outPoint.index },
      dep_type: toRpcDepType(d.depType),
    })),
    header_deps: tx.headerDeps,
    inputs: tx.inputs.map((i) => ({
      previous_output: { tx_hash: i.previousOutput.txHash, index: i.previousOutput.index },
      since: i.since,
    })),
    outputs: tx.outputs.map((o) => ({
      capacity: o.capacity,
      lock: {
        code_hash: o.lock.codeHash,
        hash_type: o.lock.hashType,
        args: o.lock.args,
      },
      type: o.type
        ? { code_hash: o.type.codeHash, hash_type: o.type.hashType, args: o.type.args }
        : null,
    })),
    outputs_data: tx.outputsData,
    witnesses: tx.witnesses,
  };
}

const SECP_LOCK_PLACEHOLDER = ("0x" + "00".repeat(65)) as HexString;

/**
 * Build a TransactionSkeleton for a pure-CKB Intention create tx and prepare
 * secp256k1_blake160 sighash-all signing entries (message commits to tx hash +
 * zeroed first witness + remaining group/extra witnesses).
 */
export function buildSignedIntentionSkeleton(input: {
  inputs: Cell[];
  intentionLock: Script;
  intentionCapacity: bigint;
  changeLock: Script;
  changeCapacity: bigint;
  cellDeps: CellDep[];
}): { skeleton: TransactionSkeletonType; message: HexString; rawTxHash: HexString } {
  let skeleton = TransactionSkeleton();
  skeleton = skeleton.update("cellDeps", (deps) => deps.push(...input.cellDeps));
  skeleton = skeleton.update("inputs", (cells) => cells.push(...input.inputs));
  skeleton = skeleton.update("outputs", (outs) =>
    outs.push(
      {
        cellOutput: {
          capacity: toHexUint(input.intentionCapacity),
          lock: input.intentionLock,
        },
        data: "0x",
      },
      {
        cellOutput: {
          capacity: toHexUint(input.changeCapacity),
          lock: input.changeLock,
        },
        data: "0x",
      },
    ),
  );

  // One witness per input; first gets the 65-byte lock placeholder for sighash-all.
  const witnesses: HexString[] = input.inputs.map(() => "0x");
  witnesses[0] = bytesToHex(
    new Uint8Array(
      blockchain.WitnessArgs.pack({
        lock: SECP_LOCK_PLACEHOLDER,
      }),
    ),
  );
  skeleton = skeleton.update("witnesses", (w) => w.push(...witnesses));

  skeleton = secp256k1Blake160.prepareSigningEntries(skeleton);
  const entry = skeleton.get("signingEntries").get(0);
  if (!entry) {
    throw new CliError("missing secp256k1 signing entry after prepareSigningEntries");
  }

  const rawTx = createTransactionFromSkeleton(skeleton);
  const rawTxHash = utils.ckbHash(blockchain.RawTransaction.pack(rawTx));
  return { skeleton, message: entry.message, rawTxHash };
}

/** Sign a prepared Intention skeleton with a secp256k1 privkey (offline / tests). */
export function signIntentionSkeleton(
  skeleton: TransactionSkeletonType,
  privkey: HexString,
): Transaction {
  const entries = skeleton.get("signingEntries");
  if (entries.size === 0) {
    throw new CliError("no signing entries — call buildSignedIntentionSkeleton first");
  }
  const signatures = entries.map((e) => key.signRecoverable(e.message, privkey)).toArray();
  return sealTransaction(skeleton, signatures);
}

/**
 * Sign and broadcast a pure-CKB CID Intention create tx on testnet.
 * Private key is read only from CID_INTENTION_PRIVKEY.
 */
export async function sendIntentionTestnet(opts: {
  config: CidConfig;
  network: NetworkName;
  encoded: LockArgsEncodeResult;
  feeShannons?: bigint;
}): Promise<{ txHash: string }> {
  if (opts.network !== "testnet" || opts.config.network === "mainnet") {
    throw new CliError("cid intention send is TESTNET ONLY — refusing mainnet");
  }

  ensureLumosConfig("testnet");
  const privkey = readPrivkeyFromEnv();
  const { lock: userLock } = lockFromPrivkey(privkey, "testnet");

  const rpc = new CkbRpc(opts.config.rpcUrl);
  let chain: string;
  try {
    const info = await rpc.getBlockchainInfo();
    chain = info.chain;
  } catch (err) {
    throw new CliError(`RPC unreachable at ${opts.config.rpcUrl}: ${String(err)}`);
  }
  if (chain !== "ckb_testnet") {
    throw new CliError(`refusing send: expected chain ckb_testnet, got ${chain}`);
  }

  const intentionLock: Script = {
    codeHash: opts.encoded.cidLock.code_hash,
    hashType: opts.encoded.cidLock.hash_type as Script["hashType"],
    args: opts.encoded.cidLock.args,
  };

  const intentionCap = BigInt(opts.encoded.intentionCapacity);
  assertIntentionCapacity(intentionCap, intentionLock);

  const fee = opts.feeShannons ?? 100000n;
  const changeDust = occupiedCapacityShannons(userLock);
  const need = intentionCap + fee + changeDust;
  const inputs = await collectSecpCells(rpc, userLock, need);

  const config = getConfig();
  const secp = config.SCRIPTS.SECP256K1_BLAKE160!;
  const cellDeps: CellDep[] = [
    {
      outPoint: {
        txHash: secp.TX_HASH,
        index: secp.INDEX,
      },
      depType: secp.DEP_TYPE,
    },
  ];
  if (opts.config.cidLockDep) {
    cellDeps.push({
      outPoint: {
        txHash: opts.config.cidLockDep.txHash,
        index: toHexUint(parseDepIndex(opts.config.cidLockDep.index)),
      },
      depType: "code",
    });
  }

  const inputCap = inputs.reduce((s, c) => s + BI.from(c.cellOutput.capacity).toBigInt(), 0n);
  const change = inputCap - intentionCap - fee;
  if (change < changeDust) {
    throw new CliError("change below dust after fee");
  }

  const { skeleton } = buildSignedIntentionSkeleton({
    inputs,
    intentionLock,
    intentionCapacity: intentionCap,
    changeLock: userLock,
    changeCapacity: change,
    cellDeps,
  });
  const tx = signIntentionSkeleton(skeleton, privkey);

  const hash = await rpc.sendTransaction(toRpcTx(tx), "passthrough");
  return { txHash: hash };
}

export function userLockFromLumos(script: Script): CkbScript {
  return scriptFromJson({
    code_hash: script.codeHash,
    hash_type: script.hashType,
    args: script.args,
  });
}

export { SCRIPT_HASH_TYPE };
