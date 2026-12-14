import type { GlobalOpts, NetworkName } from "../config.js";
import { CliError } from "../util.js";
import { CINNABAR_INSTALL, requireBinary, runCommand, shouldInheritTty } from "../tools.js";

export const CINNABAR_BIN = "ckb-cinnabar";

export interface CinnabarDeployOpts {
  contract: string;
  tag: string;
  payerAddress: string;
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
  stdout: string;
  stderr: string;
  parsed?: Record<string, unknown>;
}

export type CinnabarFn = (args: string[], cwd: string) => CinnabarResult;

let injected: CinnabarFn | undefined;

export function setCinnabarFn(fn: CinnabarFn | undefined): void {
  injected = fn;
}

export async function ensureCinnabar(globals: GlobalOpts): Promise<void> {
  await requireBinary({
    name: CINNABAR_BIN,
    install: CINNABAR_INSTALL,
    globals,
  });
}

export function invokeCinnabar(args: string[], cwd: string): CinnabarResult {
  if (injected) {
    return injected(args, cwd);
  }
  const result = runCommand(CINNABAR_BIN, args, {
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
    stdout: result.stdout,
    stderr: result.stderr,
    parsed,
  };
}

export function deployWithCinnabar(opts: CinnabarDeployOpts): CinnabarResult {
  const args = [
    "--json",
    "--network",
    opts.network,
    "deploy",
    "--contract-name",
    opts.contract,
    "--tag",
    opts.tag,
    "--payer-address",
    opts.payerAddress,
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
    "--json",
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

function formatCinnabarError(result: CinnabarResult): string {
  const err = result.parsed?.error;
  if (err && typeof err === "object") {
    const obj = err as { message?: string; kind?: string };
    return obj.message || obj.kind || JSON.stringify(err);
  }
  return (result.stderr || result.stdout || "unknown error").trim();
}
