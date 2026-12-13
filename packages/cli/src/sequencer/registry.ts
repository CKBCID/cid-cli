import { CliError } from "../util.js";
import type { StoredStateTypeId } from "../ckb/state-store.js";
import { DEFAULT_SEQUENCER_API } from "./daemon.js";

export interface RegisterBody {
  identity_type_id_args: string;
  code_type_id_args: string;
  identity_type_id?: string;
  code_type_id?: string;
}

export function defaultSequencerUrl(configured?: string): string {
  return configured || DEFAULT_SEQUENCER_API;
}

export function registerBodyFromState(state: StoredStateTypeId): RegisterBody {
  if (!state.codeTypeIdArgs) {
    throw new CliError(
      "stored state is missing Process code Type ID args; pass --code-type-id-args or redeploy with Type ID",
    );
  }
  const body: RegisterBody = {
    identity_type_id_args: state.typeIdArgs,
    code_type_id_args: state.codeTypeIdArgs,
  };
  if (state.typeId) {
    body.identity_type_id = state.typeId;
  }
  if (state.codeTypeId) {
    body.code_type_id = state.codeTypeId;
  }
  return body;
}

export async function postProcessRegistry(
  sequencerUrl: string,
  body: RegisterBody,
): Promise<{ status: number; json: unknown }> {
  const url = `${sequencerUrl.replace(/\/$/, "")}/v1/processes`;
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15000),
  });
  let json: unknown;
  try {
    json = await res.json();
  } catch {
    json = await res.text();
  }
  if (!res.ok) {
    throw new CliError(`sequencer register failed HTTP ${res.status}: ${JSON.stringify(json)}`);
  }
  return { status: res.status, json };
}

export async function deleteProcessRegistry(
  sequencerUrl: string,
  identityTypeHash: string,
): Promise<{ status: number; json: unknown }> {
  const id = identityTypeHash.startsWith("0x") ? identityTypeHash : `0x${identityTypeHash}`;
  const url = `${sequencerUrl.replace(/\/$/, "")}/v1/processes/${id}`;
  const res = await fetch(url, {
    method: "DELETE",
    signal: AbortSignal.timeout(15000),
  });
  let json: unknown;
  try {
    json = await res.json();
  } catch {
    json = undefined;
  }
  if (res.status === 404) {
    throw new CliError(`sequencer has no process ${id}`);
  }
  if (!res.ok) {
    throw new CliError(`sequencer unregister failed HTTP ${res.status}: ${JSON.stringify(json)}`);
  }
  return { status: res.status, json };
}
