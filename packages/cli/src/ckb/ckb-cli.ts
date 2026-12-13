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

export async function signAndSendWithCkbCli(opts: {
  unsignedTx: Record<string, unknown>;
  fromAccount: string;
  rpcUrl: string;
}): Promise<string> {
  if (injectedSign) {
    return injectedSign(opts.unsignedTx, opts.fromAccount);
  }
  const dir = mkdtempSync(join(tmpdir(), "cid-ckb-cli-"));
  const unsignedPath = join(dir, "unsigned.json");
  const signedPath = join(dir, "signed.json");
  try {
    writeFileSync(unsignedPath, `${JSON.stringify(opts.unsignedTx, null, 2)}\n`, "utf8");
    const sign = runCommand(
      "ckb-cli",
      [
        "util",
        "sign-tx",
        "--tx-file",
        unsignedPath,
        "--from-account",
        opts.fromAccount,
        "--output-file",
        signedPath,
      ],
      { env: ckbCliEnv(), inheritTty: shouldInheritTty() },
    );
    if (sign.status !== 0) {
      // Older ckb-cli prints the signed tx on stdout without --output-file.
      if (sign.stdout.trim().startsWith("{")) {
        writeFileSync(signedPath, sign.stdout, "utf8");
      } else {
        throw new CliError(`ckb-cli util sign-tx failed: ${sign.stderr || sign.stdout}`);
      }
    }
    const signedRaw = existsOrStdout(signedPath, sign.stdout);
    const send = runCommand(
      "ckb-cli",
      ["--url", opts.rpcUrl, "tx", "send", "--tx-file", signedPath],
      { env: ckbCliEnv(), inheritTty: shouldInheritTty() },
    );
    if (send.status !== 0) {
      throw new CliError(`ckb-cli tx send failed: ${send.stderr || send.stdout}`);
    }
    const hash = extractTxHash(send.stdout) ?? extractTxHash(signedRaw);
    if (!hash) {
      throw new CliError("ckb-cli tx send succeeded but no transaction hash was printed");
    }
    return hash;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function existsOrStdout(path: string, stdout: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return stdout;
  }
}

function extractTxHash(text: string): string | undefined {
  const m = text.match(/0x[0-9a-fA-F]{64}/);
  return m?.[0];
}
