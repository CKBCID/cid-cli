import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { CliError } from "../util.js";

export interface DeploymentRecord {
  name: string;
  date?: string;
  operation: string;
  version: string;
  tx_hash: string;
  out_index: number;
  data_hash?: string;
  occupied_capacity?: number;
  payer_address?: string;
  contract_owner_address?: string;
  type_id?: string | null;
  type_id_args?: string | null;
  __comment?: string | null;
  network: string;
  path: string;
}

export function defaultDeploymentRoot(cwd = process.cwd()): string {
  return join(cwd, "deployment");
}

export function listDeploymentRecords(
  root = defaultDeploymentRoot(),
  filter: { network?: string; contract?: string } = {},
): DeploymentRecord[] {
  if (!existsSync(root) || !statSync(root).isDirectory()) {
    return [];
  }
  const networks = readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory());
  const out: DeploymentRecord[] = [];
  for (const net of networks) {
    if (filter.network && net.name !== filter.network) {
      continue;
    }
    const netDir = join(root, net.name);
    for (const file of readdirSync(netDir, { withFileTypes: true })) {
      if (!file.isFile() || !file.name.endsWith(".json")) {
        continue;
      }
      const contract = file.name.replace(/\.json$/i, "");
      if (filter.contract && contract !== filter.contract && !namesEqual(contract, filter.contract)) {
        continue;
      }
      const path = join(netDir, file.name);
      out.push(...readDeploymentFile(path, net.name));
    }
  }
  return out;
}

function namesEqual(a: string, b: string): boolean {
  return a.replace(/-/g, "_") === b.replace(/-/g, "_");
}

export function readDeploymentFile(path: string, network: string): DeploymentRecord[] {
  const raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
  const rows = Array.isArray(raw) ? raw : [raw];
  return rows.map((row) => {
    if (!row || typeof row !== "object") {
      throw new CliError(`invalid deployment record in ${path}`);
    }
    const rec = row as Record<string, unknown>;
    return {
      name: String(rec.name ?? ""),
      date: rec.date as string | undefined,
      operation: String(rec.operation ?? "deploy"),
      version: String(rec.version ?? rec.tag ?? ""),
      tx_hash: String(rec.tx_hash ?? rec.txHash ?? ""),
      out_index: Number(rec.out_index ?? rec.outIndex ?? 0),
      data_hash: (rec.data_hash ?? rec.dataHash) as string | undefined,
      occupied_capacity: rec.occupied_capacity as number | undefined,
      payer_address: (rec.payer_address ?? rec.payerAddress) as string | undefined,
      contract_owner_address: (rec.contract_owner_address ?? rec.contractOwnerAddress) as
        | string
        | undefined,
      type_id: (rec.type_id ?? rec.typeId) as string | null | undefined,
      type_id_args: (rec.type_id_args ?? rec.typeIdArgs) as string | null | undefined,
      __comment: rec.__comment as string | null | undefined,
      network,
      path,
    };
  });
}

export function findDeploymentRecord(
  records: DeploymentRecord[],
  contract: string,
  tag: string,
): DeploymentRecord | undefined {
  const matches = records.filter(
    (r) => namesEqual(r.name, contract) && r.version === tag,
  );
  return matches.at(-1);
}

export function compiledArtifactPath(cwd: string, contract: string): string {
  return join(cwd, "build", "release", contract);
}

export function compiledArtifactExists(cwd: string, contract: string): boolean {
  const path = compiledArtifactPath(cwd, contract);
  if (existsSync(path) && statSync(path).isFile()) {
    return true;
  }
  const alt = contract.includes("_") ? contract.replace(/_/g, "-") : contract.replace(/-/g, "_");
  const altPath = compiledArtifactPath(cwd, alt);
  return existsSync(altPath) && statSync(altPath).isFile();
}

export function resolveCompiledArtifact(cwd: string, contract: string): string | undefined {
  const path = compiledArtifactPath(cwd, contract);
  if (existsSync(path) && statSync(path).isFile()) {
    return path;
  }
  const alt = contract.includes("_") ? contract.replace(/_/g, "-") : contract.replace(/-/g, "_");
  const altPath = compiledArtifactPath(cwd, alt);
  if (existsSync(altPath) && statSync(altPath).isFile()) {
    return altPath;
  }
  return undefined;
}
