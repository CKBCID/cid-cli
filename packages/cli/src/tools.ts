import { spawn, spawnSync, type SpawnSyncReturns } from "node:child_process";
import { commandExists } from "./which.js";
import { CliError } from "./util.js";
import { createPrompter, isInteractive, type Prompter } from "./io.js";
import type { GlobalOpts } from "./config.js";

export interface SpawnResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

export type SpawnFn = (
  file: string,
  args: string[],
  opts?: { cwd?: string; env?: NodeJS.ProcessEnv; input?: string; inheritTty?: boolean; stdoutToStderr?: boolean },
) => SpawnResult;

let injectedSpawn: SpawnFn | undefined;

export function setSpawnFn(fn: SpawnFn | undefined): void {
  injectedSpawn = fn;
}

/**
 * Live ckb-cinnabar / ckb-cli signing must keep the TTY. Piped stdin/stdout
 * hides password and keystore prompts. Capture stdout only; inherit stdin/stderr.
 */
export function shouldInheritTty(stdio: {
  stdin?: { isTTY?: boolean };
  stderr?: { isTTY?: boolean };
} = process): boolean {
  return Boolean(stdio.stdin?.isTTY || stdio.stderr?.isTTY);
}

export function runCommand(
  file: string,
  args: string[],
  opts: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    input?: string;
    inheritTty?: boolean;
    stdoutToStderr?: boolean;
  } = {},
): SpawnResult {
  if (injectedSpawn) {
    return injectedSpawn(file, args, opts);
  }
  const inherit = opts.inheritTty === true;
  const result: SpawnSyncReturns<string> = spawnSync(file, args, {
    cwd: opts.cwd,
    env: opts.env ?? process.env,
    encoding: "utf8",
    input: inherit ? undefined : opts.input,
    stdio: inherit ? ["inherit", opts.stdoutToStderr ? 2 : "pipe", "inherit"] : undefined,
    maxBuffer: 32 * 1024 * 1024,
  });
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

export function runCommandInherit(
  file: string,
  args: string[],
  opts: { cwd?: string; env?: NodeJS.ProcessEnv } = {},
): SpawnResult {
  if (injectedSpawn) {
    return injectedSpawn(file, args, opts);
  }
  const result = spawnSync(file, args, {
    cwd: opts.cwd,
    env: opts.env ?? process.env,
    stdio: "inherit",
  });
  return {
    status: result.status,
    stdout: "",
    stderr: "",
  };
}

export interface ForegroundHandle {
  pid: number;
  wait: Promise<number | null>;
  kill: (signal?: NodeJS.Signals) => boolean;
}

export type ForegroundFn = (
  file: string,
  args: string[],
  opts?: { cwd?: string; env?: NodeJS.ProcessEnv },
) => ForegroundHandle;

let injectedForeground: ForegroundFn | undefined;

export function setForegroundFn(fn: ForegroundFn | undefined): void {
  injectedForeground = fn;
}

export function runForeground(
  file: string,
  args: string[],
  opts: { cwd?: string; env?: NodeJS.ProcessEnv } = {},
): ForegroundHandle {
  if (injectedForeground) {
    return injectedForeground(file, args, opts);
  }
  const child = spawn(file, args, {
    cwd: opts.cwd,
    env: opts.env ?? process.env,
    stdio: "inherit",
  });
  if (child.pid === undefined) {
    throw new CliError(`failed to start ${file}`);
  }
  const wait = new Promise<number | null>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code) => resolve(code));
  });
  return {
    pid: child.pid,
    wait,
    kill: (signal?: NodeJS.Signals) => child.kill(signal),
  };
}

export const CINNABAR_INSTALL =
  "cargo install --git https://github.com/ashuralyk/ckb-cinnabar --locked";
export const DAEMON_INSTALL =
  "cargo install --git https://github.com/CKBCID/ckb-cid-backend-server --locked --bin cid-backend-daemon";
export const CKB_CLI_INSTALL =
  "see https://github.com/nervosnetwork/ckb-cli/releases and put `ckb-cli` on PATH";

export async function requireBinary(opts: {
  name: string;
  install: string;
  globals: GlobalOpts;
  prompt?: Prompter;
}): Promise<void> {
  if (commandExists(opts.name)) {
    return;
  }
  const interactive = isInteractive(opts.globals);
  if (!interactive) {
    throw new CliError(
      `${opts.name} is not installed. Install with:\n  ${opts.install}`,
    );
  }
  const prompt = opts.prompt ?? createPrompter();
  const cargoArgs = opts.install.startsWith("cargo ")
    ? opts.install.split(" ").slice(1)
    : undefined;
  if (!cargoArgs) {
    throw new CliError(`${opts.name} is not installed. Install with:\n  ${opts.install}`);
  }
  const ok = await prompt.confirm(
    `${opts.name} is not installed. Install now with \`${opts.install}\`?`,
  );
  if (!ok) {
    throw new CliError(`${opts.name} is required. Install with:\n  ${opts.install}`);
  }
  process.stderr.write(`Installing ${opts.name}…\n`);
  const result = runCommandInherit("cargo", cargoArgs);
  if (result.status !== 0) {
    throw new CliError(`failed to install ${opts.name}; try:\n  ${opts.install}`);
  }
  if (!commandExists(opts.name)) {
    throw new CliError(`${opts.name} still missing after install; is cargo's bin dir on PATH?`);
  }
}

export function rustupHasRiscvTarget(env: NodeJS.ProcessEnv = process.env): boolean {
  const result = runCommand("rustup", ["target", "list", "--installed"], { env });
  if (result.status !== 0) {
    return false;
  }
  return result.stdout.split("\n").some((line) => line.trim() === "riscv64imac-unknown-none-elf");
}
