import { readFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { parse as parseYaml } from "yaml";

export type NetworkName = "testnet" | "mainnet";

export interface ScriptConfig {
  codeHash: string;
  hashType: string;
  args?: string;
}

export interface CidConfig {
  network: NetworkName;
  rpcUrl: string;
  indexerUrl?: string;
  /** CID lock identity: code_hash is the CID code cell Type-ID script hash. */
  cidLock: ScriptConfig;
  /**
   * Process state cell TYPE_ID script hash (Intention process_type_hash).
   * Optional in config; required for intention encode/send unless passed via flags.
   */
  processTypeHash?: string;
  /** Full TYPE_ID type script for the Process state cell (optional helper). */
  processTypeScript?: ScriptConfig;
  sequencerUrl?: string;
  defaultPlugin?: string;
  /** Intention output capacity in shannons (default 600 CKB). */
  intentionCapacity?: string;
  /** Live CID code cell outpoint for cell_deps (tx_hash + index). */
  cidLockDep?: {
    txHash: string;
    index: number | string;
  };
}

export interface GlobalOpts {
  config?: string;
  /**
   * Set only when the user passed `--network` on the CLI.
   * When omitted, `loadConfig` keeps `network` from the config file (defaulting to testnet).
   */
  network?: NetworkName;
  json: boolean;
}

const DEFAULT_TESTNET_RPC = "https://testnet.ckb.dev/rpc";
const DEFAULT_MAINNET_RPC = "https://mainnet.ckb.dev/rpc";

/** Published CID v0.1.4 testnet Type ID (code cell identity). */
export const DEFAULT_TESTNET_CID_LOCK: ScriptConfig = {
  codeHash: "0xf3f8a56c2594030f99f05b09ff1b6a1b07e6e07ed04309c1c4e246561faad326",
  hashType: "type",
};

export function defaultConfigPath(): string {
  return join(homedir(), ".cid", "config.yaml");
}

export function resolveConfigPath(explicit?: string): string {
  if (explicit) {
    return isAbsolute(explicit) ? explicit : resolve(process.cwd(), explicit);
  }
  const envPath = process.env.CID_CONFIG;
  if (envPath) {
    return isAbsolute(envPath) ? envPath : resolve(process.cwd(), envPath);
  }
  return defaultConfigPath();
}

function normalizeScript(raw: Record<string, unknown> | undefined): ScriptConfig | undefined {
  if (!raw || typeof raw !== "object") {
    return undefined;
  }
  const codeHash = (raw.codeHash ?? raw.code_hash) as string | undefined;
  const hashType = (raw.hashType ?? raw.hash_type) as string | undefined;
  const args = (raw.args as string | undefined) ?? "0x";
  if (!codeHash || !hashType) {
    return undefined;
  }
  return { codeHash, hashType, args };
}

export function parseConfigObject(raw: unknown): CidConfig {
  if (!raw || typeof raw !== "object") {
    throw new Error("config root must be an object");
  }
  const obj = raw as Record<string, unknown>;
  const network = (obj.network as NetworkName | undefined) ?? "testnet";
  if (network !== "testnet" && network !== "mainnet") {
    throw new Error(`config.network must be testnet|mainnet, got ${String(obj.network)}`);
  }
  const rpcUrl =
    (obj.rpcUrl as string | undefined) ??
    (obj.rpc_url as string | undefined) ??
    (network === "mainnet" ? DEFAULT_MAINNET_RPC : DEFAULT_TESTNET_RPC);

  const cidLock =
    normalizeScript((obj.cidLock ?? obj.cid_lock) as Record<string, unknown> | undefined) ??
    (network === "testnet" ? DEFAULT_TESTNET_CID_LOCK : undefined);
  if (!cidLock) {
    throw new Error("config.cidLock is required (codeHash + hashType of the CID code Type ID)");
  }

  const processTypeHash = (obj.processTypeHash ?? obj.process_type_hash) as string | undefined;
  const processTypeScript = normalizeScript(
    (obj.processTypeScript ?? obj.process_type_script) as Record<string, unknown> | undefined,
  );
  const sequencerUrl = (obj.sequencerUrl ?? obj.sequencer_url) as string | undefined;
  const defaultPlugin = (obj.defaultPlugin ?? obj.default_plugin) as string | undefined;
  const intentionCapacity = (obj.intentionCapacity ?? obj.intention_capacity) as string | undefined;
  const indexerUrl = (obj.indexerUrl ?? obj.indexer_url) as string | undefined;

  let cidLockDep: CidConfig["cidLockDep"];
  const depRaw = (obj.cidLockDep ?? obj.cid_lock_dep) as Record<string, unknown> | undefined;
  if (depRaw) {
    const txHash = (depRaw.txHash ?? depRaw.tx_hash) as string | undefined;
    const index = depRaw.index as number | string | undefined;
    if (txHash !== undefined && index !== undefined) {
      cidLockDep = { txHash, index };
    }
  }

  return {
    network,
    rpcUrl,
    indexerUrl,
    cidLock,
    processTypeHash,
    processTypeScript,
    sequencerUrl,
    defaultPlugin: defaultPlugin ?? "blindbox",
    intentionCapacity: intentionCapacity ?? "60000000000",
    cidLockDep,
  };
}

export function loadConfigFile(path: string): CidConfig | null {
  if (!existsSync(path)) {
    return null;
  }
  const text = readFileSync(path, "utf8");
  const trimmed = text.trim();
  if (!trimmed) {
    throw new Error(`config file is empty: ${path}`);
  }
  const raw = trimmed.startsWith("{") ? JSON.parse(trimmed) : parseYaml(trimmed);
  return parseConfigObject(raw);
}

export function loadConfig(opts: GlobalOpts): { path: string; config: CidConfig; exists: boolean } {
  const path = resolveConfigPath(opts.config);
  const loaded = loadConfigFile(path);
  if (loaded) {
    const config: CidConfig = { ...loaded };
    // Explicit `--network` must match the file. Rewriting network/RPC while keeping the
    // file's CID lock / Process identifiers would mix chains and weaken send guards.
    if (opts.network && opts.network !== loaded.network) {
      throw new Error(
        `config network is ${loaded.network} but --network ${opts.network} was passed; ` +
          `refuse to mix CID identifiers across networks (use a matching config file)`,
      );
    }
    if (opts.network) {
      config.network = opts.network;
    }
    return { path, config, exists: true };
  }

  const network = opts.network ?? "testnet";
  if (network === "mainnet") {
    // Do not invent a zeroed cidLock — mainnet deployments must be configured explicitly.
    throw new Error(
      `config file missing at ${path}; mainnet requires an explicit config with cidLock (no built-in default)`,
    );
  }
  const config: CidConfig = {
    network,
    rpcUrl: DEFAULT_TESTNET_RPC,
    cidLock: DEFAULT_TESTNET_CID_LOCK,
    defaultPlugin: "blindbox",
    intentionCapacity: "60000000000",
  };
  return { path, config, exists: false };
}

/**
 * Validate Process state TYPE_ID script hash for `intention send`.
 * Rejects missing, malformed, and all-zero placeholders before key/RPC use.
 */
export function requireProcessTypeHashForSend(value: string | undefined): string {
  if (value === undefined || !String(value).trim()) {
    throw new Error(
      "process type hash required (--process-type-hash or config.processTypeHash)",
    );
  }
  const trimmed = String(value).trim();
  // Normalize 0X… → 0x… so encode/send accept the same spellings.
  let hex = trimmed.startsWith("0x") || trimmed.startsWith("0X") ? trimmed : `0x${trimmed}`;
  hex = `0x${hex.slice(2)}`;
  if (!/^0x[0-9a-fA-F]{64}$/.test(hex)) {
    throw new Error("process type hash must be 32-byte hex (0x + 64 hex digits)");
  }
  if (/^0x0+$/i.test(hex)) {
    throw new Error(
      "process type hash must not be all-zero (placeholder); set a real Process state TYPE_ID script hash",
    );
  }
  return hex;
}

export function exampleConfigYaml(): string {
  return `# CID CLI config (~/.cid/config.yaml)
network: testnet
rpcUrl: https://testnet.ckb.dev/rpc
# indexerUrl: https://testnet.ckb.dev/indexer

# CID lock identity = hash of the CID code cell's TYPE_ID type script
cidLock:
  codeHash: "0xf3f8a56c2594030f99f05b09ff1b6a1b07e6e07ed04309c1c4e246561faad326"
  hashType: type

# Optional: live CID code cell for cell_deps when building txs
cidLockDep:
  txHash: "0x48ee645be85d43c1b531b43c857c2792ea275c471df58a51066e0adddf7a9e73"
  index: 0

# Required for intention encode/send — Process state cell TYPE_ID script hash.
# Do not leave an all-zero or illustrative placeholder; send rejects 0x00…00.
# processTypeHash: "0x…"

sequencerUrl: http://127.0.0.1:9101
defaultPlugin: blindbox
intentionCapacity: "60000000000"
`;
}
