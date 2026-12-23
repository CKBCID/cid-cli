import { predefined } from "@ckb-lumos/config-manager";
import { parseAddress } from "@ckb-lumos/helpers";
import type { NetworkName } from "./config.js";
import { CliError } from "./util.js";

/** Parse and require a CKB address that belongs to the selected network. */
export function networkAddress(value: string, flag: string, network: NetworkName): string {
  const address = value.trim();
  const config = network === "mainnet" ? predefined.LINA : predefined.AGGRON4;
  try {
    parseAddress(address, { config });
  } catch {
    throw new CliError(`${flag} must be a valid ${network} address (${config.PREFIX}1…)`);
  }
  return address;
}
