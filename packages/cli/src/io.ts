import { createInterface } from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import type { GlobalOpts } from "./config.js";

let interactiveOverride: boolean | undefined;

/** Test-only: force interactive / non-interactive without a TTY. */
export function setInteractiveOverride(value: boolean | undefined): void {
  interactiveOverride = value;
}

export function isInteractive(opts: Pick<GlobalOpts, "json">): boolean {
  if (opts.json) {
    return false;
  }
  if (interactiveOverride !== undefined) {
    return interactiveOverride;
  }
  return Boolean(process.stdin.isTTY && process.stdout.isTTY);
}

export interface Prompter {
  confirm(question: string): Promise<boolean>;
  prompt(question: string, defaultValue: string): Promise<string>;
}

export function createPrompter(): Prompter {
  return {
    async confirm(question: string): Promise<boolean> {
      const rl = createInterface({ input, output });
      try {
        const answer = (await rl.question(`${question} [y/N] `)).trim().toLowerCase();
        return answer === "y" || answer === "yes";
      } finally {
        rl.close();
      }
    },
    async prompt(question: string, defaultValue: string): Promise<string> {
      const rl = createInterface({ input, output });
      try {
        const answer = (await rl.question(`${question} [${defaultValue}]: `)).trim();
        return answer || defaultValue;
      } finally {
        rl.close();
      }
    },
  };
}

export function autoPrompter(): Prompter {
  return {
    async confirm(): Promise<boolean> {
      return true;
    },
    async prompt(_question: string, defaultValue: string): Promise<string> {
      return defaultValue;
    },
  };
}
