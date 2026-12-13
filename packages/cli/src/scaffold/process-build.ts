import { existsSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { rustupHasRiscvTarget, runCommandInherit } from "../tools.js";
import { CliError } from "../util.js";

export interface BuildCrateResult {
  crate: string;
  makefile: string;
  ok: boolean;
  prepared?: boolean;
  detail?: string;
}

export function findContractMakefiles(cwd: string): string[] {
  const root = join(cwd, "contracts");
  if (!existsSync(root) || !statSync(root).isDirectory()) {
    return [];
  }
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const abs = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(abs);
      } else if (entry.isFile() && entry.name === "Makefile") {
        out.push(abs);
      }
    }
  };
  walk(root);
  return out.sort();
}

export function crateDirForMakefile(makefile: string): string {
  return makefile.replace(/[/\\]Makefile$/, "");
}

export function buildAllContracts(cwd: string): {
  results: BuildCrateResult[];
  ok: boolean;
} {
  const makefiles = findContractMakefiles(cwd);
  if (makefiles.length === 0) {
    throw new CliError(
      `no Makefile under ${join(cwd, "contracts")}; run this from a Process project (see \`cid process new\`)`,
    );
  }

  const needPrepare = !rustupHasRiscvTarget();
  const results: BuildCrateResult[] = [];
  let riscvPrepared = false;

  for (const makefile of makefiles) {
    const crateDir = crateDirForMakefile(makefile);
    const crate = relative(join(cwd, "contracts"), crateDir) || crateDir;
    let prepared = false;
    if (needPrepare && !riscvPrepared) {
      const prep = runCommandInherit("make", ["-C", crateDir, "prepare"], { cwd });
      if (prep.status !== 0) {
        results.push({
          crate,
          makefile,
          ok: false,
          prepared: false,
          detail: "make prepare failed (riscv64imac-unknown-none-elf)",
        });
        continue;
      }
      riscvPrepared = true;
      prepared = true;
    }
    const build = runCommandInherit("make", ["-C", crateDir, "build"], { cwd });
    results.push({
      crate,
      makefile,
      ok: build.status === 0,
      prepared,
      detail: build.status === 0 ? undefined : `make -C ${crateDir} build failed (exit ${build.status})`,
    });
  }

  return { results, ok: results.every((r) => r.ok) };
}
