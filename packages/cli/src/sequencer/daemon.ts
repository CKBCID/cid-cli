import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import type { GlobalOpts } from "../config.js";
import { CliError } from "../util.js";
import { isTxHashHex } from "../ckb/ckb-cli.js";
import { sequencerPidPath, cidGlobalDir } from "../ckb/ckb-cli-home.js";
import {
  DAEMON_INSTALL,
  requireBinary,
  runForeground,
  type ForegroundHandle,
} from "../tools.js";
import { commandExists } from "../which.js";

export const SEQUENCER_BIN = "cid-backend-daemon";
export const DEFAULT_SEQUENCER_API = "http://127.0.0.1:9101";
export const DEFAULT_SEQUENCER_HEALTH = "http://127.0.0.1:9100";

export interface SequencerPidFile {
  pid: number;
  startedAt: string;
  apiUrl: string;
  healthUrl: string;
  bin: string;
}

export async function ensureSequencerDaemon(globals: GlobalOpts): Promise<void> {
  await requireBinary({
    name: SEQUENCER_BIN,
    install: DAEMON_INSTALL,
    globals,
  });
}

export function readPidFile(path = sequencerPidPath()): SequencerPidFile | undefined {
  if (!existsSync(path)) {
    return undefined;
  }
  try {
    return JSON.parse(readFileSync(path, "utf8")) as SequencerPidFile;
  } catch {
    return undefined;
  }
}

export function writePidFile(info: SequencerPidFile, path = sequencerPidPath()): void {
  mkdirSync(cidGlobalDir(), { recursive: true });
  writeFileSync(path, `${JSON.stringify(info, null, 2)}\n`, "utf8");
}

export function clearPidFile(path = sequencerPidPath()): void {
  if (existsSync(path)) {
    unlinkSync(path);
  }
}

export function pidIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export interface StartSequencerOpts {
  configPath?: string;
  rpcUrl: string;
  cidLockCodeHash: string;
  cidLockHashType: string;
  apiBind?: string;
  healthBind?: string;
  pollIntervalSecs?: number;
  extraArgs?: string[];
  env?: NodeJS.ProcessEnv;
}

export function startSequencerForeground(opts: StartSequencerOpts): {
  handle: ForegroundHandle;
  info: SequencerPidFile;
} {
  if (!commandExists(SEQUENCER_BIN) && !process.env.CID_SEQUENCER_BIN) {
    throw new CliError(
      `${SEQUENCER_BIN} is not installed. Install with:\n  ${DAEMON_INSTALL}`,
    );
  }
  const bin = process.env.CID_SEQUENCER_BIN || SEQUENCER_BIN;
  const apiBind = opts.apiBind ?? "127.0.0.1:9101";
  const healthBind = opts.healthBind ?? "127.0.0.1:9100";
  const args: string[] = [];
  if (opts.configPath) {
    args.push("--config", opts.configPath);
  }
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...opts.env,
    CID_CKB_RPC_URL: opts.rpcUrl,
    CID_POLL_INTERVAL_SECS: String(opts.pollIntervalSecs ?? 5),
    CID_API_BIND: apiBind,
    CID_HEALTH_BIND: healthBind,
    CID_LOCK_CODE_HASH: opts.cidLockCodeHash,
    CID_LOCK_HASH_TYPE: opts.cidLockHashType,
  };
  // CLI `CID_CONFIG` is YAML; cid-backend-daemon treats `CID_CONFIG` as TOML.
  // Never forward the CLI path unless a daemon TOML config was given.
  if (opts.configPath) {
    env.CID_CONFIG = opts.configPath;
  } else {
    delete env.CID_CONFIG;
  }
  if (opts.extraArgs) {
    args.push(...opts.extraArgs);
  }
  const handle = runForeground(bin, args, { env });
  const info: SequencerPidFile = {
    pid: handle.pid,
    startedAt: new Date().toISOString(),
    apiUrl: `http://${apiBind}`,
    healthUrl: `http://${healthBind}`,
    bin,
  };
  writePidFile(info);
  return { handle, info };
}

function httpUrl(raw: string, invalid: CliError): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw invalid;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw invalid;
  return url;
}

function probeUrl(raw: string): URL {
  const invalid = new CliError("--health-url must be an HTTP(S) URL ending in /healthz or /readyz");
  const url = httpUrl(raw, invalid);
  url.pathname = url.pathname.replace(/\/$/, "");
  if (!/\/(healthz|readyz)$/.test(url.pathname)) throw invalid;
  return url;
}

async function statusRequest(url: string, expectedBody?: string) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(3000), redirect: "manual" });
    const body = await res.text();
    if (res.status === 200 && expectedBody && body.trim() !== expectedBody) {
      return { ok: false, status: res.status, body: `unexpected response, expected ${expectedBody}` };
    }
    return { ok: res.status === 200, status: res.status, body };
  } catch (err) {
    return { ok: false, status: 0, body: err instanceof Error ? err.message : String(err) };
  }
}

export async function sequencerHealth(url = `${DEFAULT_SEQUENCER_HEALTH}/healthz`) {
  const probe = probeUrl(url);
  return statusRequest(probe.href, probe.pathname.endsWith("/readyz") ? "ready" : "ok");
}

export async function sequencerStatus(healthUrl: string, apiUrl: string) {
  // Keep the supplied path prefix and query when probing the sibling endpoint.
  const sibling = probeUrl(healthUrl);
  const requestedReady = sibling.pathname.endsWith("/readyz");
  sibling.pathname = sibling.pathname.replace(/\/[^/]+$/, requestedReady ? "/healthz" : "/readyz");
  const registryUrl = httpUrl(apiUrl, new CliError("--api-url must be an HTTP(S) URL"));
  registryUrl.pathname = `${registryUrl.pathname.replace(/\/+$/, "")}/v1/processes`;
  registryUrl.hash = "";
  const [health, other, registry] = await Promise.all([
    sequencerHealth(healthUrl),
    sequencerHealth(sibling.href),
    statusRequest(registryUrl.href),
  ]);
  const liveness = requestedReady ? other : health;
  const readiness = requestedReady ? health : other;

  // Older daemons can return 200 from /readyz even with zero registered Processes.
  let processCount: number | undefined;
  if (registry.ok) {
    try {
      const processes: unknown = JSON.parse(registry.body);
      if (Array.isArray(processes) && processes.every((p) => isTxHashHex(p?.identity_type_hash))) {
        processCount = processes.length;
      }
    } catch {
      // An unreadable response cannot establish readiness.
    }
  }
  const api = {
    ok: registry.ok && processCount !== undefined,
    detail: registry.status ? `HTTP ${registry.status}` : registry.body,
    url: apiUrl,
    processCount,
  };
  if (registry.ok && processCount === undefined) api.detail += " (invalid Process list)";
  return {
    ok: liveness.ok && readiness.ok && api.ok && (processCount ?? 0) > 0,
    health, // Compatibility: this is always the response to --health-url.
    liveness,
    readiness,
    api,
  };
}

export function stopCliStartedSequencer(): SequencerPidFile {
  const info = readPidFile();
  if (!info) {
    throw new CliError(
      `no sequencer pid at ${sequencerPidPath()}; \`cid sequencer stop\` only stops a daemon started by this CLI`,
    );
  }
  if (!pidIsAlive(info.pid)) {
    clearPidFile();
    throw new CliError(
      `recorded sequencer pid ${info.pid} is not running (cleared ${sequencerPidPath()})`,
    );
  }
  try {
    process.kill(info.pid, "SIGTERM");
  } catch (err) {
    throw new CliError(
      `failed to stop sequencer pid ${info.pid}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  clearPidFile();
  return info;
}
