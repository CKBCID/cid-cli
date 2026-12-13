import { homedir } from "node:os";
import { join } from "node:path";

/**
 * ckb-cli stores its home at `~/.ckb-cli` (hyphen), overridable with `CKB_CLI_HOME`.
 *
 * The owner wrote `.ckb_cli` (underscore). That is not a second directory: it is
 * the ckb-cli home with a typo. This CLI uses the real ckb-cli home only, and
 * keeps CID extras under `<ckb-cli-home>/cid/` so we do not invent a parallel store.
 */
export function ckbCliHome(): string {
  const fromEnv = process.env.CKB_CLI_HOME;
  if (fromEnv && fromEnv.trim()) {
    return fromEnv.trim();
  }
  return join(homedir(), ".ckb-cli");
}

export function cidGlobalDir(): string {
  return join(ckbCliHome(), "cid");
}

export function stateTypeIdStorePath(): string {
  return join(cidGlobalDir(), "state-type-ids.json");
}

export function sequencerPidPath(): string {
  return join(cidGlobalDir(), "sequencer.pid");
}
