import { bytesToHex, decodeCidArgs, hexToBytes } from "@ckb-cid/intention";
import type { CidConfig } from "../config.js";
import { CliError } from "../util.js";
import { CkbRpc, toHexUint } from "./rpc.js";

export type IntentionLifecycle =
  | "pending"
  | "live"
  | "spent_unknown"
  | "not_found"
  | "ambiguous";

export interface IntentionStatusResult {
  txHash: string;
  outputIndex: number;
  lifecycle: IntentionLifecycle;
  txStatus?: string;
  blockNumber?: string;
  intention?: {
    processTypeHash: string;
    version: number;
    userLock: { code_hash: string; hash_type: number; args: string };
    payloadLen: number;
  };
  notes: string[];
}

function normalizeTxHash(tx: string): { txHash: string; index: number } {
  if (tx.includes("/")) {
    const [hash, idx] = tx.split("/");
    return { txHash: hash!, index: Number(idx) };
  }
  if (tx.includes("#")) {
    const [hash, idx] = tx.split("#");
    return { txHash: hash!, index: Number(idx) };
  }
  return { txHash: tx, index: 0 };
}

export async function queryIntentionStatus(
  config: CidConfig,
  txRef: string,
): Promise<IntentionStatusResult> {
  const { txHash, index } = normalizeTxHash(txRef);
  if (!/^0x[0-9a-fA-F]{64}$/.test(txHash)) {
    throw new CliError(`invalid tx hash: ${txHash}`);
  }

  const rpc = new CkbRpc(config.rpcUrl);
  const notes: string[] = [
    "Best-effort status without a running sequencer: live vs spent via get_live_cell / get_transaction.",
  ];

  const tx = await rpc.getTransaction(txHash);
  if (!tx || !tx.transaction) {
    return {
      txHash,
      outputIndex: index,
      lifecycle: "not_found",
      notes: [...notes, "transaction not found on this RPC"],
    };
  }

  const status = tx.tx_status.status;
  if (status === "pending" || status === "proposed") {
    return {
      txHash,
      outputIndex: index,
      lifecycle: "pending",
      txStatus: status,
      notes: [...notes, "transaction not yet committed"],
    };
  }

  const outputs = (tx.transaction.outputs ?? []) as Array<{
    lock: { code_hash: string; hash_type: string; args: string };
  }>;
  const out = outputs[index];
  if (!out) {
    throw new CliError(`tx has no output index ${index}`);
  }

  let intention: IntentionStatusResult["intention"];
  try {
    const args = decodeCidArgs(hexToBytes(out.lock.args));
    intention = {
      processTypeHash: bytesToHex(args.processTypeHash),
      version: args.entry.version,
      userLock: {
        code_hash: bytesToHex(args.entry.userLock.codeHash),
        hash_type: args.entry.userLock.hashType,
        args: bytesToHex(args.entry.userLock.args),
      },
      payloadLen: args.entry.payload.data.length,
    };
  } catch {
    notes.push("output lock args did not decode as CID v0.1 (may not be an Intention)");
  }

  const live = await rpc.getLiveCell({ tx_hash: txHash, index: toHexUint(index) }, false);

  if (live.status === "live") {
    return {
      txHash,
      outputIndex: index,
      lifecycle: "live",
      txStatus: status,
      blockNumber: tx.tx_status.block_number,
      intention,
      notes: [...notes, "Intention cell is still live (awaiting digest / refund / timeout)"],
    };
  }

  if (live.status === "unknown") {
    notes.push(
      "Cell is not live. Spend path (digest_ok vs refund/timeout) needs the spending transaction; not resolved here.",
    );
    return {
      txHash,
      outputIndex: index,
      lifecycle: "spent_unknown",
      txStatus: status,
      blockNumber: tx.tx_status.block_number,
      intention,
      notes,
    };
  }

  return {
    txHash,
    outputIndex: index,
    lifecycle: "ambiguous",
    txStatus: status,
    blockNumber: tx.tx_status.block_number,
    intention,
    notes: [...notes, `unexpected live cell status: ${live.status}`],
  };
}
