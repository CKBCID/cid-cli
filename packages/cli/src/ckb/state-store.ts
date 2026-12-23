import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { CliError } from "../util.js";
import { cidGlobalDir, stateTypeIdStorePath } from "./ckb-cli-home.js";

export interface StoredStateTypeId {
  /** Process state cell TYPE_ID script hash (Intention process_type_hash). */
  typeId: string;
  /** Built-in TYPE_ID script args. */
  typeIdArgs: string;
  network: string;
  contract?: string;
  tag?: string;
  instanceSalt?: string;
  codeTypeId?: string | null;
  codeTypeIdArgs?: string | null;
  outPoint?: { txHash: string; index: number };
  /** Optional funding/signing account. Older store entries omit this field. */
  payer?: string;
  createdAt: string;
}

export interface StateTypeIdStore {
  entries: StoredStateTypeId[];
}

export function loadStateTypeIdStore(path = stateTypeIdStorePath()): StateTypeIdStore {
  if (!existsSync(path)) {
    return { entries: [] };
  }
  const raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
  if (!raw || typeof raw !== "object") {
    throw new CliError(`invalid state type-id store at ${path}`);
  }
  const entries = Array.isArray((raw as StateTypeIdStore).entries)
    ? (raw as StateTypeIdStore).entries
    : [];
  return { entries };
}

export function saveStateTypeIdStore(
  store: StateTypeIdStore,
  path = stateTypeIdStorePath(),
): void {
  mkdirSync(dirname(path), { recursive: true });
  mkdirSync(cidGlobalDir(), { recursive: true });
  writeFileSync(path, `${JSON.stringify(store, null, 2)}\n`, "utf8");
}

export function appendStateTypeId(entry: StoredStateTypeId, path = stateTypeIdStorePath()): void {
  const store = loadStateTypeIdStore(path);
  const next = store.entries.filter((e) => e.typeId !== entry.typeId);
  next.push(entry);
  saveStateTypeIdStore({ entries: next }, path);
}

export function findStoredStateOptional(
  selector: string | undefined,
  path = stateTypeIdStorePath(),
): StoredStateTypeId | undefined {
  const store = loadStateTypeIdStore(path);
  if (store.entries.length === 0) {
    return undefined;
  }
  if (selector) {
    const needle = selector.toLowerCase();
    return store.entries.find(
      (e) => e.typeId.toLowerCase() === needle || e.typeIdArgs.toLowerCase() === needle,
    );
  }
  if (store.entries.length === 1) {
    return store.entries[0];
  }
  return undefined;
}

export function findStoredState(
  selector: string | undefined,
  path = stateTypeIdStorePath(),
): StoredStateTypeId {
  const store = loadStateTypeIdStore(path);
  if (store.entries.length === 0) {
    throw new CliError(
      `no Process state Type IDs in ${path}; run \`cid process state create\` first`,
    );
  }
  if (selector) {
    const needle = selector.toLowerCase();
    const found = store.entries.find(
      (e) => e.typeId.toLowerCase() === needle || e.typeIdArgs.toLowerCase() === needle,
    );
    if (!found) {
      throw new CliError(
        `state Type ID ${selector} is not in ${path}; pass --state-type-id of a stored identity`,
      );
    }
    return found;
  }
  if (store.entries.length === 1) {
    return store.entries[0]!;
  }
  throw new CliError(
    `multiple Process state Type IDs stored (${store.entries.length}); pass --state-type-id to pick one`,
  );
}

export function listStoredStates(path = stateTypeIdStorePath()): StoredStateTypeId[] {
  return loadStateTypeIdStore(path).entries;
}
