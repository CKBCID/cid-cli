import { execFileSync } from "node:child_process";

export function commandExists(name: string, env: NodeJS.ProcessEnv = process.env): boolean {
  try {
    execFileSync("which", [name], { stdio: "ignore", env });
    return true;
  } catch {
    return false;
  }
}

