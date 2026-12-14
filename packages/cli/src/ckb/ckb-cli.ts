import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { blockchain, utils, type Cell, type Script, type Transaction } from "@ckb-lumos/base";
import { getConfig } from "@ckb-lumos/config-manager";
import { parseAddress } from "@ckb-lumos/helpers";
import { key } from "@ckb-lumos/hd";
import { bytesToHex } from "@ckb-cid/intention";
import { toRpcTx } from "./intention-tx.js";
import { CkbRpc } from "./rpc.js";
import type { NetworkName } from "../config.js";
import { CliError } from "../util.js";
import { CKB_CLI_INSTALL, requireBinary, runCommand, shouldInheritTty } from "../tools.js";
import type { GlobalOpts } from "../config.js";
import { ckbCliHome } from "./ckb-cli-home.js";

export interface CkbCliAccount {
  lockArg?: string;
  lock_arg?: string;
  lockHash?: string;
  lock_hash?: string;
  address?: { mainnet?: string; testnet?: string } | string;
  hasPrivateKey?: boolean;
  has_private_key?: boolean;
}

export type DefaultAddressFn = (network: NetworkName) => string;
export type SignAndSendFn = (unsigned: Record<string, unknown>, fromAccount: string) => Promise<string>;

let injectedAddress: DefaultAddressFn | undefined;
let injectedSign: SignAndSendFn | undefined;

export function setCkbCliAddressFn(fn: DefaultAddressFn | undefined): void {
  injectedAddress = fn;
}

export function setCkbCliSignFn(fn: SignAndSendFn | undefined): void {
  injectedSign = fn;
}

export async function ensureCkbCli(globals: GlobalOpts): Promise<void> {
  await requireBinary({
    name: "ckb-cli",
    install: CKB_CLI_INSTALL,
    globals,
  });
}

function ckbCliEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    CKB_CLI_HOME: process.env.CKB_CLI_HOME || ckbCliHome(),
  };
}

export function defaultPayerAddress(network: NetworkName): string {
  if (injectedAddress) {
    return injectedAddress(network);
  }
  const result = runCommand(
    "ckb-cli",
    ["--local-only", "--output-format", "json", "account", "list"],
    { env: ckbCliEnv() },
  );
  if (result.status !== 0) {
    throw new CliError(
      `ckb-cli account list failed (need a default account in ${ckbCliHome()}): ${result.stderr || result.stdout}`,
    );
  }
  const parsed = parseAccountList(result.stdout);
  const withKey = parsed.filter((a) => (a.hasPrivateKey ?? a.has_private_key) !== false);
  const pick = (withKey[0] ?? parsed[0]) as CkbCliAccount | undefined;
  if (!pick) {
    throw new CliError(
      `ckb-cli has no accounts in ${ckbCliHome()}; create one with \`ckb-cli account new\``,
    );
  }
  return addressForNetwork(pick, network);
}

function parseAccountList(stdout: string): CkbCliAccount[] {
  const trimmed = stdout.trim();
  if (!trimmed) {
    return [];
  }
  try {
    const json = JSON.parse(trimmed) as unknown;
    if (Array.isArray(json)) {
      return json as CkbCliAccount[];
    }
    if (json && typeof json === "object" && Array.isArray((json as { accounts?: unknown }).accounts)) {
      return (json as { accounts: CkbCliAccount[] }).accounts;
    }
  } catch {
    /* fall through to line parse */
  }
  const addrs = [...trimmed.matchAll(/\b(ckt1[0-9a-z]+|ckb1[0-9a-z]+)\b/g)].map((m) => m[1]!);
  return addrs.map((address) => ({ address }));
}

function addressForNetwork(account: CkbCliAccount, network: NetworkName): string {
  if (typeof account.address === "string" && account.address) {
    return account.address;
  }
  if (account.address && typeof account.address === "object") {
    const fromMap = network === "mainnet" ? account.address.mainnet : account.address.testnet;
    if (fromMap) {
      return fromMap;
    }
  }
  throw new CliError("ckb-cli default account has no address for this network");
}

/**
 * Wrap a raw RPC transaction for `ckb-cli tx …` (ReprTxHelper).
 * Official ckb-cli v2 expects this wrapper; `util sign-tx` is gone.
 */
export function wrapCkbCliTxFile(transaction: Record<string, unknown>): Record<string, unknown> {
  if (
    transaction &&
    typeof transaction === "object" &&
    "transaction" in transaction &&
    (transaction as { transaction?: unknown }).transaction
  ) {
    return {
      multisig_configs: {},
      signatures: {},
      ...transaction,
    };
  }
  return {
    transaction,
    multisig_configs: {},
    signatures: {},
  };
}

const TX_HASH_RE = /^0x[0-9a-fA-F]{64}$/;

/** True when `value` is a 32-byte CKB hash hex string. */
export function isTxHashHex(value: unknown): value is string {
  return typeof value === "string" && TX_HASH_RE.test(value);
}

/**
 * Persist only the official `ckb-cli --output-format json` send result:
 * a JSON string that is exactly `0x` + 64 hex digits (H256).
 *
 * Never scrape free-form warnings/YAML, never take a 64-hex prefix of a longer
 * value, and never dig cell-dep hashes out of nested objects.
 */
export function extractSubmittedTxHash(sendStdout: string): string | undefined {
  const trimmed = sendStdout.trim();
  if (!trimmed) {
    return undefined;
  }
  try {
    const json = JSON.parse(trimmed) as unknown;
    if (isTxHashHex(json)) {
      return json;
    }
  } catch {
    /* not JSON */
  }
  return undefined;
}

/**
 * Optional post-check: when the caller already knows the raw tx hash that was
 * submitted, require the send stdout hash to match. Mismatch means unconfirmed.
 */
export function assertSubmittedTxHash(
  sendStdout: string,
  expectedTxHash?: string,
): string {
  const hash = extractSubmittedTxHash(sendStdout);
  if (!hash) {
    throw new CliError(
      "ckb-cli tx send succeeded but stdout was not the official JSON-string transaction hash " +
        `(expected --output-format json to print "0x" + 64 hex digits); submission is unconfirmed`,
    );
  }
  if (expectedTxHash && expectedTxHash.toLowerCase() !== hash.toLowerCase()) {
    throw new CliError(
      `ckb-cli tx send hash ${hash} does not match expected raw transaction hash ${expectedTxHash}; ` +
        `submission is unconfirmed (not stored)`,
    );
  }
  return hash;
}

/** A state-create transaction has only one standard secp input group and
 * one empty witness per input. ckb-cli signs that group; CID verifies the
 * signature and submits its own unchanged transaction to the node. */
export async function signAndSendWithCkbCli(opts: {
  unsignedTx: Transaction;
  fundingCells: Cell[];
  fromAccount: string;
  rpcUrl: string;
}): Promise<string> {
  const tx = opts.unsignedTx;
  const payer = parseAddress(opts.fromAccount);
  const standard = getConfig().SCRIPTS.SECP256K1_BLAKE160;
  const lockHash = utils.computeScriptHash(payer);
  if (
    !standard ||
    payer.codeHash !== standard.CODE_HASH ||
    payer.hashType !== standard.HASH_TYPE ||
    !/^0x[0-9a-f]{40}$/i.test(payer.args) ||
    tx.inputs.length === 0 ||
    tx.inputs.length !== opts.fundingCells.length ||
    tx.witnesses.length !== tx.inputs.length ||
    tx.witnesses.some((w) => w !== "0x") ||
    opts.fundingCells.some((cell, i) =>
      cell.data !== "0x" ||
      cell.cellOutput.type != null ||
      utils.computeScriptHash(cell.cellOutput.lock) !== lockHash ||
      cell.outPoint?.txHash !== tx.inputs[i]?.previousOutput.txHash ||
      cell.outPoint?.index !== tx.inputs[i]?.previousOutput.index)
  ) {
    throw new CliError("state create requires one standard secp payer group with empty witnesses");
  }

  const expected = utils.ckbHash(blockchain.RawTransaction.pack(tx));
  const unsignedRpc = toRpcTx(tx);
  if (injectedSign) {
    const response = await injectedSign(unsignedRpc, opts.fromAccount);
    return assertSubmittedTxHash(JSON.stringify(response), expected);
  }

  const dir = mkdtempSync(join(tmpdir(), "cid-ckb-cli-"));
  const txPath = join(dir, "tx.json");
  try {
    writeFileSync(txPath, JSON.stringify(wrapCkbCliTxFile(unsignedRpc)), { mode: 0o600 });
    const sign = runCommand(
      "ckb-cli",
      [
        "--url", opts.rpcUrl, "--output-format", "json",
        "tx", "sign-inputs", "--tx-file", txPath,
        "--from-account", opts.fromAccount, "--add-signatures",
      ],
      { env: ckbCliEnv(), inheritTty: shouldInheritTty(), stdoutToStderr: true },
    );
    if (sign.status !== 0) {
      throw new CliError(`ckb-cli tx sign-inputs failed: ${sign.stderr || sign.stdout}`);
    }

    const signature = readPayerSignature(txPath, payer);
    const zeroWitness = bytesToHex(blockchain.WitnessArgs.pack({ lock: "0x" + "00".repeat(65) }));
    const signingMessage = new utils.CKBHasher()
      .update(expected)
      .update(utils.toBigUInt64LECompatible((zeroWitness.length - 2) / 2))
      .update(zeroWitness);
    // The remaining witnesses are empty but their lengths are still hashed.
    for (let i = 1; i < tx.witnesses.length; i++) {
      signingMessage.update(utils.toBigUInt64LECompatible(0));
    }
    let recovered: string;
    try {
      recovered = key.publicKeyToBlake160(key.recoverFromSignature(signingMessage.digestHex(), signature));
    } catch {
      throw new CliError("ckb-cli returned an invalid secp signature; no transaction submitted");
    }
    if (recovered.toLowerCase() !== payer.args.toLowerCase()) {
      throw new CliError("ckb-cli signature does not match the payer and transaction; no transaction submitted");
    }

    const signed = toRpcTx({
      ...tx,
      witnesses: [
        bytesToHex(blockchain.WitnessArgs.pack({ lock: signature })),
        ...tx.witnesses.slice(1),
      ],
    });
    // The ckb-cli tx-send wallet policy rejects custom output locks before
    // reaching the node. Use the CKB RPC's custom-output mode instead;
    // consensus, input, and signature validation still run on the node.
    let result: unknown;
    try {
      result = await new CkbRpc(opts.rpcUrl).sendTransaction(signed, "passthrough");
    } catch (err) {
      throw new CliError(
        `state submission unconfirmed for ${expected}; check this hash on the configured network before retrying (${err instanceof Error ? err.message : String(err)})`,
      );
    }
    if (!isTxHashHex(result) || result.toLowerCase() !== expected.toLowerCase()) {
      throw new CliError(
        `state submission unconfirmed: RPC response does not match expected transaction ${expected}; check this hash before retrying`,
      );
    }
    return expected;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function readPayerSignature(path: string, payer: Script): string {
  try {
    const after = JSON.parse(readFileSync(path, "utf8")) as {
      signatures?: Record<string, unknown>;
    };
    const signatures = Object.entries(after.signatures ?? {});
    const [lockArg, values] = signatures[0] ?? [];
    if (
      signatures.length === 1 &&
      lockArg?.toLowerCase() === payer.args.toLowerCase() &&
      Array.isArray(values) && values.length === 1 &&
      typeof values[0] === "string" && /^0x[0-9a-fA-F]{130}$/.test(values[0])
    ) {
      return values[0];
    }
  } catch {
    // Malformed signer output is not safe to submit.
  }
  throw new CliError("ckb-cli did not write exactly one valid signature for the state payer; no transaction submitted");
}
