import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { Command } from "commander";
import { loadConfig, type GlobalOpts } from "../config.js";
import { CkbRpc } from "../ckb/rpc.js";
import { printResult } from "../util.js";

const require = createRequire(import.meta.url);

interface Check {
  name: string;
  ok: boolean;
  detail: string;
}

export function registerDoctorCommand(parent: Command, getGlobals: () => GlobalOpts): void {
  parent
    .command("doctor")
    .description("Check config presence, RPC reachability, and package wiring")
    .action(async () => {
      const globals = getGlobals();
      const { path, config, exists } = loadConfig(globals);
      const checks: Check[] = [];

      checks.push({
        name: "config_file",
        ok: exists,
        detail: exists ? `found ${path}` : `missing ${path} (defaults in use; create one for production)`,
      });

      checks.push({
        name: "cid_lock",
        ok: Boolean(config.cidLock?.codeHash),
        detail: config.cidLock
          ? `${config.cidLock.codeHash} (${config.cidLock.hashType})`
          : "cidLock not set",
      });

      checks.push({
        name: "process_type_hash",
        ok: Boolean(config.processTypeHash),
        detail: config.processTypeHash
          ? config.processTypeHash
          : "optional for doctor; required for intention encode/send unless passed via flags",
      });

      checks.push({
        name: "default_plugin",
        ok: true,
        detail: config.defaultPlugin
          ? config.defaultPlugin
          : "unset (optional; payload passed via --payload-hex)",
      });

      // Package wiring
      for (const pkg of ["@ckb-cid/intention", "@ckb-cid/cli"]) {
        try {
          require.resolve(pkg);
          checks.push({ name: `package:${pkg}`, ok: true, detail: "resolvable" });
        } catch {
          checks.push({ name: `package:${pkg}`, ok: false, detail: "not resolvable from CLI install" });
        }
      }

      checks.push({
        name: "bin_entry",
        ok: existsSync(new URL("../../bin/cid.js", import.meta.url)),
        detail: "packages/cli/bin/cid.js",
      });

      // RPC — partial pass if unreachable
      try {
        const rpc = new CkbRpc(config.rpcUrl);
        const tip = await rpc.getTipBlockNumber();
        let chain = "unknown";
        try {
          chain = (await rpc.getBlockchainInfo()).chain;
        } catch {
          /* optional */
        }
        checks.push({
          name: "rpc",
          ok: true,
          detail: `${config.rpcUrl} tip=${tip} chain=${chain}`,
        });
      } catch (err) {
        checks.push({
          name: "rpc",
          ok: false,
          detail: `unreachable ${config.rpcUrl}: ${err instanceof Error ? err.message : String(err)}`,
        });
      }

      checks.push({
        name: "sequencer",
        ok: true,
        detail: config.sequencerUrl
          ? `configured ${config.sequencerUrl} (not required for doctor pass)`
          : "not configured (ok — sequencer not required for doctor)",
      });

      const hard = checks.filter((c) => c.name !== "sequencer" && c.name !== "process_type_hash");
      const failedHard = hard.filter((c) => !c.ok && c.name.startsWith("package:"));
      const summary = {
        ok: failedHard.length === 0,
        network: config.network,
        configPath: path,
        checks,
      };

      const human = checks
        .map((c) => `${c.ok ? "ok" : "!!"}  ${c.name}: ${c.detail}`)
        .join("\n");
      printResult(globals, human, summary);

      // Partial pass: missing config / RPC fails soft (exit 0 if packages ok)
      if (failedHard.length > 0) {
        process.exitCode = 1;
      }
    });
}
