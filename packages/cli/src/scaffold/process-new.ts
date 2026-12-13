import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CliError } from "../util.js";

/** Dispatcher commit the scaffold pins for cid-protocol / cid-intention-filter. */
export const DISPATCHER_REV = "f396cb9d77fcf38aa05bca0bf96ea9bd6ce61b2c";

export interface ProcessNewOptions {
  /** Process package / project name from the CLI argument. */
  name: string;
  /** Directory to create (default: ./<normalized-name>). */
  directory?: string;
}

export interface ProcessNewResult {
  name: string;
  directory: string;
  contractCrate: string;
  policyPackage: string;
  policyCrate: string;
  filesWritten: string[];
}

export function packageRoot(): string {
  // dist/scaffold/process-new.js → packages/cli/
  return join(dirname(fileURLToPath(import.meta.url)), "../..");
}

export function templateRoot(root = packageRoot()): string {
  return join(root, "templates", "process");
}

/** Normalize a user-facing name into kebab-case package segment. */
export function toKebabCase(name: string): string {
  return name
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
    .replace(/[_\s]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .toLowerCase();
}

/** Normalize into a Rust crate / lib identifier (snake_case). */
export function toSnakeCase(name: string): string {
  return toKebabCase(name).replace(/-/g, "_");
}

export function processTemplateVars(input: {
  kebab: string;
  snake: string;
  contractCrate: string;
  policyPackage: string;
  policyCrate: string;
}): Record<string, string> {
  return {
    PROJECT_NAME: input.kebab,
    CONTRACT_CRATE: input.contractCrate,
    POLICY_PACKAGE: input.policyPackage,
    POLICY_CRATE: input.policyCrate,
    DISPATCHER_REV: DISPATCHER_REV,
  };
}

export function templateRelativePath(rel: string, vars: Record<string, string>): string {
  let mapped = rel;
  if (mapped === "_gitignore") {
    mapped = ".gitignore";
  }
  mapped = mapped.replace(/^contracts\/process(\/|$)/, `contracts/${vars.CONTRACT_CRATE}$1`);
  mapped = mapped.replace(/^crates\/policy(\/|$)/, `crates/${vars.POLICY_PACKAGE}$1`);
  return mapped;
}

export function validateProcessName(name: string): { kebab: string; snake: string } {
  const trimmed = name.trim();
  if (!trimmed) {
    throw new CliError("process name must not be empty");
  }
  if (trimmed.includes("/") || trimmed.includes("\\") || trimmed.includes("..")) {
    throw new CliError(`process name must not contain path separators or '..': ${name}`);
  }
  const kebab = toKebabCase(trimmed);
  const snake = toSnakeCase(trimmed);
  if (!kebab || !/^[a-z][a-z0-9-]*$/.test(kebab)) {
    throw new CliError(
      `invalid process name ${JSON.stringify(name)}: use letters, digits, hyphens (must start with a letter)`,
    );
  }
  if (!/^[a-z][a-z0-9_]*$/.test(snake)) {
    throw new CliError(
      `invalid process name ${JSON.stringify(name)}: cannot form a Rust crate identifier`,
    );
  }
  if (snake.length > 64) {
    throw new CliError("process name is too long (max 64 characters after normalization)");
  }
  return { kebab, snake };
}

function isDirectoryEmpty(dir: string): boolean {
  return readdirSync(dir).length === 0;
}

/**
 * Refuse to write into an existing non-empty path.
 * Empty directories are allowed (safe to fill).
 */
export function assertSafeTargetDirectory(directory: string): void {
  if (!existsSync(directory)) {
    return;
  }
  const st = statSync(directory);
  if (!st.isDirectory()) {
    throw new CliError(`refusing to overwrite ${directory}: path exists and is not a directory`);
  }
  if (!isDirectoryEmpty(directory)) {
    throw new CliError(
      `refusing to overwrite non-empty directory ${directory} (remove it, choose another name, or use an empty directory)`,
    );
  }
}

export function listFilesRecursive(root: string, prefix = ""): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const abs = join(root, entry.name);
    if (entry.isDirectory()) {
      out.push(...listFilesRecursive(abs, rel));
    } else if (entry.isFile()) {
      out.push(rel);
    }
  }
  return out.sort();
}

export function applyPlaceholders(content: string, vars: Record<string, string>): string {
  let out = content;
  for (const [key, value] of Object.entries(vars)) {
    out = out.split(`{{${key}}}`).join(value);
  }
  return out;
}

export function rewriteTreePlaceholders(dir: string, vars: Record<string, string>): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, entry.name);
    if (entry.isDirectory()) {
      rewriteTreePlaceholders(abs, vars);
      continue;
    }
    if (!entry.isFile()) {
      continue;
    }
    const raw = readFileSync(abs);
    if (raw.includes(0)) {
      continue;
    }
    const text = raw.toString("utf8");
    const next = applyPlaceholders(text, vars);
    if (next !== text) {
      writeFileSync(abs, next, "utf8");
    }
  }
}

/**
 * Scaffold a generic CID Process project into `directory`.
 *
 * Overwrite policy: creates the directory if missing; allows an existing
 * **empty** directory; refuses a non-empty path (documented in CLI help / README).
 */
export function scaffoldProcessProject(opts: ProcessNewOptions): ProcessNewResult {
  const { kebab, snake } = validateProcessName(opts.name);
  const directory = resolve(opts.directory ?? join(process.cwd(), kebab));
  const contractCrate = snake;
  const policyPackage = `${kebab}-policy`;
  const policyCrate = `${snake}_policy`;

  const tmpl = templateRoot();
  if (!existsSync(tmpl)) {
    throw new CliError(`process template missing at ${tmpl} (broken CLI install)`);
  }

  assertSafeTargetDirectory(directory);
  mkdirSync(directory, { recursive: true });

  cpSync(tmpl, directory, { recursive: true });

  const contractSrc = join(directory, "contracts", "process");
  const contractDst = join(directory, "contracts", contractCrate);
  const policySrc = join(directory, "crates", "policy");
  const policyDst = join(directory, "crates", policyPackage);

  renameSync(contractSrc, contractDst);
  renameSync(policySrc, policyDst);

  const gitignoreSrc = join(directory, "_gitignore");
  const gitignoreDst = join(directory, ".gitignore");
  if (existsSync(gitignoreSrc)) {
    renameSync(gitignoreSrc, gitignoreDst);
  }

  const vars = processTemplateVars({ kebab, snake, contractCrate, policyPackage, policyCrate });
  rewriteTreePlaceholders(directory, vars);

  const findClang = join(contractDst, "scripts", "find_clang");
  if (existsSync(findClang)) {
    try {
      chmodSync(findClang, 0o755);
    } catch {
      /* non-fatal */
    }
  }

  return {
    name: kebab,
    directory,
    contractCrate,
    policyPackage,
    policyCrate,
    filesWritten: listFilesRecursive(directory),
  };
}
