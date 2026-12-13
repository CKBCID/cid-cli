import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import type { Prompter } from "../io.js";
import { CliError } from "../util.js";
import {
  applyPlaceholders,
  listFilesRecursive,
  processTemplateVars,
  templateRelativePath,
  templateRoot,
  validateProcessName,
} from "./process-new.js";

export interface InitItem {
  id: string;
  summary: string;
  kind: "git-init" | "agents-create" | "agents-supplement" | "file-create";
  path?: string;
  apply: () => void;
}

export interface ProcessInitOptions {
  cwd?: string;
  name?: string;
  prompter: Prompter;
  /** Execute every item without prompting (non-interactive / --json). */
  auto: boolean;
}

export interface ProcessInitResult {
  name: string;
  directory: string;
  items: Array<{ id: string; summary: string; status: "done" | "skipped" }>;
}

const INIT_STATE_NEEDLE = "Process.init_state";

export function defaultInitProjectName(cwd: string): string {
  const base = cwd.split(/[/\\]/).filter(Boolean).at(-1) ?? "process";
  try {
    return validateProcessName(base).kebab;
  } catch {
    return "process";
  }
}

function isGitRepo(dir: string): boolean {
  if (existsSync(join(dir, ".git"))) {
    return true;
  }
  try {
    execFileSync("git", ["rev-parse", "--is-inside-work-tree"], {
      cwd: dir,
      stdio: "ignore",
    });
    return true;
  } catch {
    return false;
  }
}

function assertExistingSsriHasInitState(cwd: string): void {
  const hits: string[] = [];
  const walk = (dir: string) => {
    if (!existsSync(dir)) {
      return;
    }
    for (const rel of listFilesRecursive(dir)) {
      if (rel.endsWith("ssri.rs")) {
        hits.push(join(dir, rel));
      }
    }
  };
  walk(join(cwd, "contracts"));
  walk(join(cwd, "src"));
  for (const file of hits) {
    const text = readFileSync(file, "utf8");
    if (!text.includes(INIT_STATE_NEEDLE)) {
      throw new CliError(
        `${relative(cwd, file) || file} is missing ${INIT_STATE_NEEDLE}; add an init_state handler (stdin=instance_salt, stdout=state data only) before \`cid process init\``,
      );
    }
  }
}

function agentsSupplement(existing: string, rendered: string): string {
  if (existing.includes(INIT_STATE_NEEDLE)) {
    return existing;
  }
  const sectionMatch = rendered.match(/### `Process\.init_state`[\s\S]*?(?=### `Process\.|$)/);
  const section = sectionMatch
    ? sectionMatch[0].trim()
    : `### \`Process.init_state\`\n\n- **stdin:** \`instance_salt\`\n- **stdout:** initial Process state cell data only\n- **Default:** empty data.\n`;
  return `${existing.replace(/\s*$/, "")}\n\n${section}\n`;
}

export function planProcessInit(opts: {
  cwd: string;
  name: string;
}): { vars: Record<string, string>; items: InitItem[] } {
  const { kebab, snake } = validateProcessName(opts.name);
  const contractCrate = snake;
  const policyPackage = `${kebab}-policy`;
  const policyCrate = `${snake}_policy`;
  const vars = processTemplateVars({ kebab, snake, contractCrate, policyPackage, policyCrate });
  const tmpl = templateRoot();
  const items: InitItem[] = [];

  if (!isGitRepo(opts.cwd)) {
    items.push({
      id: "git-init",
      summary: "git init",
      kind: "git-init",
      apply: () => {
        execFileSync("git", ["init"], { cwd: opts.cwd, stdio: "ignore" });
      },
    });
  }

  const agentsDest = join(opts.cwd, "AGENTS.md");
  const agentsSrc = join(tmpl, "AGENTS.md");
  const renderedAgents = applyPlaceholders(readFileSync(agentsSrc, "utf8"), vars);
  if (!existsSync(agentsDest)) {
    items.push({
      id: "agents-create",
      summary: "create AGENTS.md",
      kind: "agents-create",
      path: "AGENTS.md",
      apply: () => {
        writeFileSync(agentsDest, renderedAgents, "utf8");
      },
    });
  } else {
    const existing = readFileSync(agentsDest, "utf8");
    if (!existing.includes(INIT_STATE_NEEDLE)) {
      items.push({
        id: "agents-supplement",
        summary: "supplement AGENTS.md with Process.init_state",
        kind: "agents-supplement",
        path: "AGENTS.md",
        apply: () => {
          writeFileSync(agentsDest, agentsSupplement(existing, renderedAgents), "utf8");
        },
      });
    }
  }

  for (const rel of listFilesRecursive(tmpl)) {
    if (rel === "AGENTS.md") {
      continue;
    }
    const mapped = templateRelativePath(rel, vars);
    const dest = join(opts.cwd, mapped);
    if (existsSync(dest)) {
      continue;
    }
    items.push({
      id: `file:${mapped}`,
      summary: `create ${mapped}`,
      kind: "file-create",
      path: mapped,
      apply: () => {
        mkdirSync(dirname(dest), { recursive: true });
        const src = join(tmpl, rel);
        const raw = readFileSync(src);
        if (raw.includes(0)) {
          writeFileSync(dest, raw);
        } else {
          writeFileSync(dest, applyPlaceholders(raw.toString("utf8"), vars), "utf8");
        }
        if (mapped.endsWith("scripts/find_clang")) {
          try {
            chmodSync(dest, 0o755);
          } catch {
            /* non-fatal */
          }
        }
      },
    });
  }

  return { vars, items };
}

export async function runProcessInit(opts: ProcessInitOptions): Promise<ProcessInitResult> {
  const cwd = resolve(opts.cwd ?? process.cwd());
  let name: string;
  if (opts.name?.trim()) {
    name = validateProcessName(opts.name).kebab;
  } else if (opts.auto) {
    name = defaultInitProjectName(cwd);
  } else {
    const fallback = defaultInitProjectName(cwd);
    const answered = await opts.prompter.prompt("Project name", fallback);
    name = validateProcessName(answered || fallback).kebab;
  }

  assertExistingSsriHasInitState(cwd);

  const { items } = planProcessInit({ cwd, name });
  const results: ProcessInitResult["items"] = [];

  for (const item of items) {
    let go = opts.auto;
    if (!opts.auto) {
      go = await opts.prompter.confirm(`Apply: ${item.summary}?`);
    }
    if (!go) {
      results.push({ id: item.id, summary: item.summary, status: "skipped" });
      continue;
    }
    item.apply();
    results.push({ id: item.id, summary: item.summary, status: "done" });
  }

  return { name, directory: cwd, items: results };
}

