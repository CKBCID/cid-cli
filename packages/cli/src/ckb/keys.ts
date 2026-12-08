import { key } from "@ckb-lumos/hd";
import { encodeToAddress, parseAddress } from "@ckb-lumos/helpers";
import { getConfig, initializeConfig, predefined } from "@ckb-lumos/config-manager";
import type { Script } from "@ckb-lumos/base";
import type { NetworkName } from "../config.js";
import { CliError } from "../util.js";

export const PRIVKEY_ENV = "CID_INTENTION_PRIVKEY";

export function readPrivkeyFromEnv(): string {
  const raw = process.env[PRIVKEY_ENV];
  if (!raw || !raw.trim()) {
    throw new CliError(
      `${PRIVKEY_ENV} is required for intention send (32-byte hex). Never pass keys as CLI args.`,
    );
  }
  const trimmed = raw.trim();
  // Never log or return beyond local use; validate shape only.
  const hex = trimmed.startsWith("0x") ? trimmed.slice(2) : trimmed;
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) {
    throw new CliError(`${PRIVKEY_ENV} must be 32-byte hex (with optional 0x prefix)`);
  }
  return `0x${hex}`;
}

export function ensureLumosConfig(network: NetworkName): void {
  initializeConfig(network === "mainnet" ? predefined.LINA : predefined.AGGRON4);
}

export function lockFromPrivkey(privkey: string, network: NetworkName): {
  lock: Script;
  address: string;
  publicKey: string;
} {
  ensureLumosConfig(network);
  const publicKey = key.privateToPublic(privkey);
  const args = key.publicKeyToBlake160(publicKey);
  const template = getConfig().SCRIPTS.SECP256K1_BLAKE160;
  if (!template) {
    throw new CliError("SECP256K1_BLAKE160 script missing from lumos config");
  }
  const lock: Script = {
    codeHash: template.CODE_HASH,
    hashType: template.HASH_TYPE,
    args,
  };
  const address = encodeToAddress(lock, { config: getConfig() });
  // sanity: round-trip
  parseAddress(address, { config: getConfig() });
  return { lock, address, publicKey };
}
