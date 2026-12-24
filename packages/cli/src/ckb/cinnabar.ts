import type { GlobalOpts, NetworkName } from "../config.js";
import { CliError } from "../util.js";
import { runCommand, shouldInheritTty } from "../tools.js";
import { resolveCinnabarBin } from "./native-cinnabar.js";

export { CINNABAR_BIN_ENV, resolveCinnabarBin, resolveEmbeddedCinnabarBin } from "./native-cinnabar.js";

/** Display name kept for diagnostics; the live binary is resolved, not looked up on PATH. */
export const CINNABAR_BIN = "ckb-cinnabar";

export interface CinnabarDeployOpts {
  contract: string;
  tag: string;
  payerAddress: string;
  contractOwnerAddress: string;
  network: NetworkName;
  typeId: boolean;
  cwd: string;
}

export interface CinnabarMigrateOpts {
  contract: string;
  fromTag: string;
  toTag: string;
  network: NetworkName;
  typeIdMode: "keep" | "remove" | "new";
  cwd: string;
}

export interface CinnabarResult {
  ok: boolean;
  status?: number | null;
  stdout: string;
  stderr: string;
  parsed?: Record<string, unknown>;
}

export type CinnabarFn = (args: string[], cwd: string) => CinnabarResult;

let injected: CinnabarFn | undefined;

export function setCinnabarFn(fn: CinnabarFn | undefined): void {
  injected = fn;
}

export async function ensureCinnabar(_globals: GlobalOpts): Promise<void> {
  resolveCinnabarBin();
}

// Both CLI variants report 0.1.0. Check support before signing to avoid
// retrying a deployment or migration that may already have been submitted.
function cinnabarOutputFlags(cwd: string): string[] {
  const bin = resolveCinnabarBin();
  const help = runCommand(bin, ["--help"], { cwd });
  if (help.status !== 0) {
    throw new CliError(`ckb-cinnabar --help failed: ${formatCinnabarError(help)}`);
  }
  return /^\s*(?:-\w,\s+)?--json(?:\s|$)/m.test(help.stdout) ? ["--json"] : [];
}

export function invokeCinnabar(args: string[], cwd: string): CinnabarResult {
  if (injected) {
    return injected(args, cwd);
  }
  const result = runCommand(resolveCinnabarBin(), args, {
    cwd,
    inheritTty: shouldInheritTty(),
  });
  let parsed: Record<string, unknown> | undefined;
  const trimmed = result.stdout.trim();
  if (trimmed.startsWith("{")) {
    try {
      parsed = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      parsed = undefined;
    }
  }
  return {
    ok: result.status === 0,
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
    parsed,
  };
}

export function deployWithCinnabar(opts: CinnabarDeployOpts): CinnabarResult {
  const args = [
    ...cinnabarOutputFlags(opts.cwd),
    "--network",
    opts.network,
    "deploy",
    "--contract-name",
    opts.contract,
    "--tag",
    opts.tag,
    "--payer-address",
    opts.payerAddress,
    "--contract-owner-address",
    opts.contractOwnerAddress,
  ];
  if (opts.typeId) {
    args.push("--type-id");
  }
  const result = invokeCinnabar(args, opts.cwd);
  if (!result.ok) {
    throw new CliError(
      `ckb-cinnabar deploy failed: ${formatCinnabarError(result)}`,
    );
  }
  return result;
}

export function migrateWithCinnabar(opts: CinnabarMigrateOpts): CinnabarResult {
  const args = [
    ...cinnabarOutputFlags(opts.cwd),
    "--network",
    opts.network,
    "migrate",
    "--contract-name",
    opts.contract,
    "--from-tag",
    opts.fromTag,
    "--to-tag",
    opts.toTag,
    "--type-id-mode",
    opts.typeIdMode,
  ];
  const result = invokeCinnabar(args, opts.cwd);
  if (!result.ok) {
    throw new CliError(`ckb-cinnabar migrate failed: ${formatCinnabarError(result)}`);
  }
  return result;
}

function formatCinnabarError(result: Omit<CinnabarResult, "ok">): string {
  const err = result.parsed?.error;
  if (err && typeof err === "object") {
    const obj = err as { message?: string; kind?: string };
    return obj.message || obj.kind || JSON.stringify(err);
  }
  // Live signing inherits stderr, so the diagnostic may already be on the terminal.
  return (
    result.stderr.trim() ||
    result.stdout.trim() ||
    (result.status == null ? "no exit status" : `exit code ${result.status}`)
  );
}
