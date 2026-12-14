import type { GlobalOpts, NetworkName } from "./config.js";

/**
 * Deploy / migrate / state create default to testnet. Mainnet is allowed only
 * when the user passed `--network mainnet` on the CLI.
 */
export function explicitOrDefaultNetwork(globals: GlobalOpts): NetworkName {
  return globals.network ?? "testnet";
}

export function defaultRpcUrl(network: NetworkName): string {
  return network === "mainnet" ? "https://mainnet.ckb.dev/rpc" : "https://testnet.ckb.dev/rpc";
}
