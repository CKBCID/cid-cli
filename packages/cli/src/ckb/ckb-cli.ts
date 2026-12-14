import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
    ["account", "list", "--output-format", "json"],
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

/**
 * Persist only a verified submission hash from `ckb-cli tx send` stdout.
 * Never fall back to the first 0x…64 in the tx file (often a cell-dep hash).
 */
export function extractSubmittedTxHash(sendStdout: string): string | undefined {
  const trimmed = sendStdout.trim();
  if (!trimmed) {
    return undefined;
  }
  try {
    const json = JSON.parse(trimmed) as unknown;
    if (typeof json === "string" && /^0x[0-9a-fA-F]{64}$/.test(json)) {
      return json;
    }
    if (json && typeof json === "object") {
      const hash = (json as { hash?: unknown; tx_hash?: unknown; txHash?: unknown }).hash
        ?? (json as { tx_hash?: unknown }).tx_hash
        ?? (json as { txHash?: unknown }).txHash;
      if (typeof hash === "string" && /^0x[0-9a-fA-F]{64}$/.test(hash)) {
        return hash;
      }
      // Parsed JSON without a top-level submission hash — do not dig for cell-dep hashes.
      return undefined;
    }
  } catch {
    /* plain text */
  }
  const lines = trimmed.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  for (const line of lines) {
    if (/^0x[0-9a-fA-F]{64}$/.test(line)) {
      return line;
    }
  }
  // Single hash in the whole stdout and nothing else material.
  const matches = [...trimmed.matchAll(/0x[0-9a-fA-F]{64}/g)].map((m) => m[0]!);
  if (matches.length === 1) {
    return matches[0];
  }
  return undefined;
}

export async function signAndSendWithCkbCli(opts: {
  unsignedTx: Record<string, unknown>;
  fromAccount: string;
  rpcUrl: string;
}): Promise<string> {
  if (injectedSign) {
    return injectedSign(opts.unsignedTx, opts.fromAccount);
  }
  const dir = mkdtempSync(join(tmpdir(), "cid-ckb-cli-"));
  const txPath = join(dir, "tx.json");
  try {
    writeFileSync(txPath, `${JSON.stringify(wrapCkbCliTxFile(opts.unsignedTx), null, 2)}\n`, "utf8");
    const inheritTty = shouldInheritTty();
    const env = ckbCliEnv();
    // Same --url for sign and send so live cells / network match.
    const sign = runCommand(
      "ckb-cli",
      [
        "--url",
        opts.rpcUrl,
        "tx",
        "sign-inputs",
        "--tx-file",
        txPath,
        "--from-account",
        opts.fromAccount,
        "--add-signatures",
      ],
      { env, inheritTty },
    );
    if (sign.status !== 0) {
      throw new CliError(
        `ckb-cli tx sign-inputs failed: ${sign.stderr || sign.stdout}`,
      );
    }
    // Ensure the wrapper was updated in place (add-signatures).
    try {
      const after = JSON.parse(readFileSync(txPath, "utf8")) as {
        signatures?: Record<string, unknown>;
      };
      const sigs = after.signatures ?? {};
      if (Object.keys(sigs).length === 0) {
        throw new CliError(
          "ckb-cli tx sign-inputs returned success but wrote no signatures; pass --add-signatures and a keystore account",
        );
      }
    } catch (err) {
      if (err instanceof CliError) {
        throw err;
      }
      throw new CliError(
        `ckb-cli tx file unreadable after sign-inputs: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    const send = runCommand(
      "ckb-cli",
      ["--url", opts.rpcUrl, "tx", "send", "--tx-file", txPath],
      { env, inheritTty },
    );
    if (send.status !== 0) {
      throw new CliError(`ckb-cli tx send failed: ${send.stderr || send.stdout}`);
    }
    const hash = extractSubmittedTxHash(send.stdout);
    if (!hash) {
      throw new CliError(
        "ckb-cli tx send succeeded but no verified transaction hash was printed on stdout",
      );
    }
    return hash;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
