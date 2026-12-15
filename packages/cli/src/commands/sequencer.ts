import { Command } from "commander";
import type { GlobalOpts } from "../config.js";
import { loadConfig } from "../config.js";
import { printResult } from "../util.js";
import { explicitOrDefaultNetwork, defaultRpcUrl } from "../network-flag.js";
import { sequencerPidPath } from "../ckb/ckb-cli-home.js";
import {
  DEFAULT_SEQUENCER_API,
  DEFAULT_SEQUENCER_HEALTH,
  ensureSequencerDaemon,
  pidIsAlive,
  readPidFile,
  sequencerHealth,
  startSequencerForeground,
  stopCliStartedSequencer,
} from "../sequencer/daemon.js";
import { registerRegisterCommands } from "./register.js";

export function registerSequencerCommands(parent: Command, getGlobals: () => GlobalOpts): void {
  const seq = parent
    .command("sequencer")
    .description(
      "Local keyless sequencer (cid-backend-daemon): start, status, stop, register, unregister",
    );

  seq
    .command("start")
    .description(
      "Start cid-backend-daemon in the foreground. Records the pid so `cid sequencer stop` can halt it. " +
        "Asks to install the official binary if missing; non-interactive errors instead of installing.",
    )
    .option("--daemon-config <path>", "TOML config passed as cid-backend-daemon --config")
    .option("--api-bind <host:port>", "registry API bind", "127.0.0.1:9101")
    .option("--health-bind <host:port>", "health bind", "127.0.0.1:9100")
    .action(async (opts: { daemonConfig?: string; apiBind: string; healthBind: string }) => {
      const globals = getGlobals();
      await ensureSequencerDaemon(globals);
      const network = explicitOrDefaultNetwork(globals);
      const { config } = loadConfig({ ...globals, network });
      const { handle, info } = startSequencerForeground({
        configPath: opts.daemonConfig,
        rpcUrl: config.rpcUrl || defaultRpcUrl(network),
        cidLockCodeHash: config.cidLock.codeHash,
        cidLockHashType: config.cidLock.hashType,
        apiBind: opts.apiBind,
        healthBind: opts.healthBind,
      });
      printResult(
        globals,
        `Starting ${info.bin} in the foreground (pid ${info.pid})\n  api:    ${info.apiUrl}\n  health: ${info.healthUrl}\n  pid:    ${sequencerPidPath()}`,
        {
          ok: true,
          command: "sequencer start",
          ...info,
        },
      );
      const code = await handle.wait;
      process.exitCode = code ?? 0;
    });

  seq
    .command("status")
    .description("Check local cid-backend-daemon health (HTTP /healthz and recorded pid)")
    .option("--health-url <url>", "health URL", `${DEFAULT_SEQUENCER_HEALTH}/healthz`)
    .option("--api-url <url>", "registry API origin", DEFAULT_SEQUENCER_API)
    .action(async (opts: { healthUrl: string; apiUrl: string }) => {
      const globals = getGlobals();
      const pidInfo = readPidFile();
      const health = await sequencerHealth(opts.healthUrl);
      let apiOk = false;
      let apiDetail = "";
      try {
        const res = await fetch(`${opts.apiUrl.replace(/\/$/, "")}/v1/processes`, {
          signal: AbortSignal.timeout(3000),
        });
        apiOk = res.ok;
        apiDetail = `HTTP ${res.status}`;
      } catch (err) {
        apiDetail = err instanceof Error ? err.message : String(err);
      }
      const running = pidInfo ? pidIsAlive(pidInfo.pid) : false;
      const human = [
        `daemon binary: cid-backend-daemon`,
        `pid file:      ${sequencerPidPath()}${pidInfo ? ` (pid ${pidInfo.pid}${running ? ", alive" : ", not running"})` : " (none — this CLI has not started a daemon)"}`,
        `health:        ${opts.healthUrl} ${health.ok ? "ok" : "fail"} (${health.status || health.body})`,
        `api:           ${opts.apiUrl} ${apiOk ? "ok" : "fail"} (${apiDetail})`,
      ].join("\n");
      printResult(globals, human, {
        ok: health.ok || apiOk || running,
        command: "sequencer status",
        binary: "cid-backend-daemon",
        pid: pidInfo,
        pidAlive: running,
        health,
        api: { ok: apiOk, detail: apiDetail, url: opts.apiUrl },
      });
    });

  seq
    .command("stop")
    .description("Stop a cid-backend-daemon previously started by this CLI (refuses other pids)")
    .action(() => {
      const globals = getGlobals();
      const info = stopCliStartedSequencer();
      printResult(globals, `Stopped cid-backend-daemon pid ${info.pid}`, {
        ok: true,
        command: "sequencer stop",
        ...info,
      });
    });

  registerRegisterCommands(seq, getGlobals);
}
