import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { parse as parseToml } from "@iarna/toml";
import type { Prompter } from "../io.js";
import { CliError } from "../util.js";
import {
  DISPATCHER_REV,
  applyPlaceholders,
  listFilesRecursive,
  processTemplateVars,
  templateRelativePath,
  templateRoot,
  toKebabCase,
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
  const existing = detectExistingProcessName(cwd);
  if (existing) {
    return existing;
  }
  const base = cwd.split(/[/\\]/).filter(Boolean).at(-1) ?? "process";
  try {
    return validateProcessName(base).kebab;
  } catch {
    return "process";
  }
}

/**
 * Prefer an already-scaffolded Process identity (Cargo workspace / contracts/)
 * so `process init` does not invent a second crate from the directory name.
 */
export function detectExistingProcessName(cwd: string): string | undefined {
  const cargoPath = join(cwd, "Cargo.toml");
  if (existsSync(cargoPath)) {
    const text = readFileSync(cargoPath, "utf8");
    const members = [...text.matchAll(/["']contracts\/([^/"']+)["']/g)].map((m) => m[1]!);
    const unique = [...new Set(members)];
    if (unique.length === 1) {
      try {
        return validateProcessName(unique[0]!).kebab;
      } catch {
        try {
          return validateProcessName(toKebabCase(unique[0]!)).kebab;
        } catch {
          /* fall through */
        }
      }
    }
  }
  const contractsDir = join(cwd, "contracts");
  if (existsSync(contractsDir) && readdirSync(contractsDir, { withFileTypes: true }).some((e) => e.isDirectory())) {
    const dirs = readdirSync(contractsDir, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort();
    if (dirs.length === 1) {
      try {
        return validateProcessName(dirs[0]!).kebab;
      } catch {
        try {
          return validateProcessName(toKebabCase(dirs[0]!)).kebab;
        } catch {
          return undefined;
        }
      }
    }
  }
  return undefined;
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

type CargoDependencies = Record<string, { workspace?: boolean; rev?: string }>;

function readManifest(path: string): {
  workspace?: { dependencies?: CargoDependencies };
  dependencies?: CargoDependencies;
} {
  if (!existsSync(path)) return {};
  try {
    return parseToml(readFileSync(path, "utf8"));
  } catch (err) {
    throw new CliError(`Cannot check dispatcher dependencies in ${path}: ${err}`);
  }
}

function assertHandlerDependencies(cwd: string, contractCrate: string): void {
  const contractPath = `contracts/${contractCrate}/Cargo.toml`;
  const workspace = readManifest(join(cwd, "Cargo.toml")).workspace?.dependencies;
  const contract = readManifest(join(cwd, contractPath)).dependencies;
  for (const name of ["cid-protocol", "cid-intention-filter"]) {
    // The generated contract inherits both dependencies from the workspace.
    const direct = contract?.[name];
    const inherited = !direct || direct.workspace;
    const rev = (inherited ? workspace?.[name] : direct)?.rev;
    if (rev && rev !== DISPATCHER_REV) {
      throw new CliError(
        `${inherited ? "Cargo.toml" : contractPath} pins ${name} to ${rev}. ` +
          "Before generating ssri.rs with HandleResult, update cid-protocol and cid-intention-filter " +
          `to git = "https://github.com/CKBCID/ckb-common-intention-dispatch", rev = "${DISPATCHER_REV}", ` +
          "then rerun `cid process init`.",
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
    if (rel === "contracts/process/src/ssri.rs") {
      assertHandlerDependencies(opts.cwd, contractCrate);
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
  const existing = detectExistingProcessName(cwd);
  let name: string;
  if (opts.name?.trim()) {
    name = validateProcessName(opts.name).kebab;
    if (existing && existing !== name) {
      throw new CliError(
        `this directory already has Process project ${existing} (see Cargo.toml / contracts/); ` +
          `omit --name or pass --name ${existing} so init does not scaffold a second crate`,
      );
    }
  } else if (opts.auto) {
    name = existing ?? defaultInitProjectName(cwd);
  } else {
    const fallback = existing ?? defaultInitProjectName(cwd);
    const answered = await opts.prompter.prompt("Project name", fallback);
    name = validateProcessName(answered || fallback).kebab;
    if (existing && existing !== name) {
      throw new CliError(
        `this directory already has Process project ${existing}; refusing to init as ${name}`,
      );
    }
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

