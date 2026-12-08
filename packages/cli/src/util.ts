import type { GlobalOpts } from "./config.js";

export class CliError extends Error {
  readonly exitCode: number;

  constructor(message: string, exitCode = 1) {
    super(message);
    this.name = "CliError";
    this.exitCode = exitCode;
  }
}

export function notImplemented(feature: string): never {
  throw new CliError(`not implemented yet: ${feature}`, 2);
}

export function printResult(opts: GlobalOpts, human: string, data: unknown): void {
  if (opts.json) {
    process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
    return;
  }
  process.stdout.write(`${human}\n`);
}

export function printError(opts: GlobalOpts, err: unknown): void {
  const message = err instanceof Error ? err.message : String(err);
  if (opts.json) {
    process.stderr.write(`${JSON.stringify({ ok: false, error: message })}\n`);
  } else {
    process.stderr.write(`error: ${message}\n`);
  }
}
