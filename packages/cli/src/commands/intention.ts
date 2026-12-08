import { readFileSync } from "node:fs";
import { Command } from "commander";
import { hexToBytes, scriptFromJson, type ScriptJson } from "@ckb-cid/intention";
import {
  blindboxPayloadFromJson,
  encodeBlindboxPayload,
  PLUGIN_ID,
} from "@ckb-cid/payload-blindbox";
import { loadConfig, requireProcessTypeHashForSend, type GlobalOpts } from "../config.js";
import {
  buildLockArgs,
  buildUnsignedTxSkeleton,
  parseDepIndex,
  sendIntentionTestnet,
  userLockFromLumos,
} from "../ckb/intention-tx.js";
import { lockFromPrivkey, readPrivkeyFromEnv } from "../ckb/keys.js";
import { queryIntentionStatus } from "../ckb/status.js";
import { CliError, printResult } from "../util.js";

function loadJsonFile(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf8"));
}

function resolvePluginPayload(opts: {
  plugin: string;
  beneficiary?: string;
  boxTx?: string;
  boxIndex?: string;
  payloadJson?: string;
  payloadHex?: string;
}): { plugin: string; payloadData: Uint8Array } {
  if (opts.payloadHex) {
    return { plugin: opts.plugin, payloadData: hexToBytes(opts.payloadHex) };
  }

  if (opts.plugin !== PLUGIN_ID && opts.plugin !== "blindbox") {
    throw new CliError(`unsupported plugin: ${opts.plugin} (v1 supports blindbox)`);
  }

  if (opts.payloadJson) {
    const raw = loadJsonFile(opts.payloadJson) as Parameters<typeof blindboxPayloadFromJson>[0];
    return { plugin: PLUGIN_ID, payloadData: encodeBlindboxPayload(blindboxPayloadFromJson(raw)) };
  }

  if (!opts.beneficiary || !opts.boxTx || opts.boxIndex === undefined) {
    throw new CliError(
      "blindbox encode requires --beneficiary <script.json> --box-tx <hash> --box-index <n> (or --payload-json / --payload-hex)",
    );
  }

  const beneficiary = scriptFromJson(loadJsonFile(opts.beneficiary) as ScriptJson);
  const indexRaw = opts.boxIndex;
  const index = indexRaw.startsWith("0x")
    ? Number.parseInt(indexRaw.slice(2), 16)
    : Number.parseInt(indexRaw, 10);

  return {
    plugin: PLUGIN_ID,
    payloadData: encodeBlindboxPayload({
      beneficiary,
      boxOutPoint: {
        txHash: hexToBytes(opts.boxTx),
        index,
      },
    }),
  };
}

export function registerIntentionCommands(parent: Command, getGlobals: () => GlobalOpts): void {
  const intention = parent
    .command("intention")
    .description("Encode, send, and query CID Intention cells");

  intention
    .command("encode")
    .description("Encode CID Intention lock args (no private key required)")
    .option("--plugin <name>", "payload plugin (default: config or blindbox)")
    .option("--process-type-hash <hex>", "Process state TYPE_ID script hash")
    .option("--user-lock <path>", "JSON Script for refund / timeout user lock")
    .option("--beneficiary <path>", "blindbox: beneficiary Script JSON")
    .option("--box-tx <hash>", "blindbox: inventory OutPoint tx hash")
    .option("--box-index <n>", "blindbox: inventory OutPoint index")
    .option("--payload-json <path>", "plugin payload JSON (blindbox shape)")
    .option("--payload-hex <hex>", "raw opaque payload bytes (advanced)")
    .option("--capacity <shannons>", "intention capacity in shannons")
    .option("--output <mode>", "lock-args | unsigned-tx", "lock-args")
    .action(async (opts) => {
      const globals = getGlobals();
      const { config } = loadConfig(globals);
      const plugin = (opts.plugin as string | undefined) ?? config.defaultPlugin ?? "blindbox";
      const processTypeHash =
        (opts.processTypeHash as string | undefined) ?? config.processTypeHash;
      if (!processTypeHash) {
        throw new CliError(
          "process type hash required (--process-type-hash or config.processTypeHash)",
        );
      }

      if (!opts.userLock) {
        throw new CliError("--user-lock <script.json> is required");
      }
      const userLock = scriptFromJson(loadJsonFile(opts.userLock as string) as ScriptJson);
      const { payloadData } = resolvePluginPayload({
        plugin,
        beneficiary: opts.beneficiary,
        boxTx: opts.boxTx,
        boxIndex: opts.boxIndex,
        payloadJson: opts.payloadJson,
        payloadHex: opts.payloadHex,
      });

      const capacity = BigInt(
        (opts.capacity as string | undefined) ?? config.intentionCapacity ?? "60000000000",
      );

      const encoded = buildLockArgs({
        processTypeHash,
        userLock,
        payloadData,
        cidLock: config.cidLock,
        intentionCapacity: capacity,
        plugin,
      });

      if (opts.output === "unsigned-tx") {
        const skeleton = buildUnsignedTxSkeleton({
          encoded,
          cidLockDep: config.cidLockDep
            ? {
                txHash: config.cidLockDep.txHash,
                index: parseDepIndex(config.cidLockDep.index),
              }
            : undefined,
        });
        const data = { ok: true, output: "unsigned-tx", encoded, transaction: skeleton };
        printResult(globals, JSON.stringify(data, null, 2), data);
        return;
      }

      if (opts.output !== "lock-args") {
        throw new CliError(`unknown --output ${opts.output}`);
      }

      const data = { ok: true, output: "lock-args", ...encoded };
      printResult(globals, encoded.lockArgs, data);
    });

  intention
    .command("send")
    .description("Sign & broadcast a pure-CKB Intention on TESTNET (key from env only)")
    .option("--plugin <name>", "payload plugin (default: config or blindbox)")
    .option("--process-type-hash <hex>", "Process state TYPE_ID script hash")
    .option("--user-lock <path>", "JSON Script (defaults to lock derived from env key)")
    .option("--beneficiary <path>", "blindbox: beneficiary Script JSON")
    .option("--box-tx <hash>", "blindbox: inventory OutPoint tx hash")
    .option("--box-index <n>", "blindbox: inventory OutPoint index")
    .option("--payload-json <path>", "plugin payload JSON")
    .option("--payload-hex <hex>", "raw opaque payload bytes")
    .option("--capacity <shannons>", "intention capacity in shannons")
    .option("--fee <shannons>", "miner fee in shannons", "100000")
    .action(async (opts) => {
      const globals = getGlobals();
      const { config } = loadConfig(globals);
      // Explicit --network must match config.network (loader rejects mismatches).
      if (globals.network === "mainnet" || config.network === "mainnet") {
        throw new CliError(
          "cid intention send is TESTNET ONLY — refusing mainnet (--network or config.network)",
        );
      }

      const plugin = (opts.plugin as string | undefined) ?? config.defaultPlugin ?? "blindbox";
      let processTypeHash: string;
      try {
        processTypeHash = requireProcessTypeHashForSend(
          (opts.processTypeHash as string | undefined) ?? config.processTypeHash,
        );
      } catch (err) {
        throw new CliError(err instanceof Error ? err.message : String(err));
      }

      // Key/RPC only after process hash is known-good — avoids signing placeholder Intentions.
      const privkey = readPrivkeyFromEnv();
      const { lock } = lockFromPrivkey(privkey, "testnet");

      const userLock = opts.userLock
        ? scriptFromJson(loadJsonFile(opts.userLock as string) as ScriptJson)
        : userLockFromLumos(lock);

      const { payloadData } = resolvePluginPayload({
        plugin,
        beneficiary: opts.beneficiary,
        boxTx: opts.boxTx,
        boxIndex: opts.boxIndex,
        payloadJson: opts.payloadJson,
        payloadHex: opts.payloadHex,
      });

      const capacity = BigInt(
        (opts.capacity as string | undefined) ?? config.intentionCapacity ?? "60000000000",
      );

      const encoded = buildLockArgs({
        processTypeHash,
        userLock,
        payloadData,
        cidLock: config.cidLock,
        intentionCapacity: capacity,
        plugin,
      });

      const { txHash } = await sendIntentionTestnet({
        config,
        network: "testnet",
        encoded,
        feeShannons: BigInt(opts.fee as string),
      });

      printResult(globals, txHash, { ok: true, txHash, network: "testnet" });
    });

  intention
    .command("status")
    .argument("<tx>", "transaction hash (optional #index or /index, default 0)")
    .description("Query whether an Intention output is live, spent, or pending")
    .action(async (tx: string) => {
      const globals = getGlobals();
      const { config } = loadConfig(globals);
      const result = await queryIntentionStatus(config, tx);
      const human = `${result.lifecycle}  ${result.txHash}#${result.outputIndex}${
        result.notes.length ? `\n${result.notes.map((n) => `- ${n}`).join("\n")}` : ""
      }`;
      printResult(globals, human, { ok: true, ...result });
    });
}
