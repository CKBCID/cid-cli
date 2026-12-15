import { CliError } from "../util.js";
import { CkbRpc } from "./rpc.js";
import { scriptHash, typeIdScript, TYPE_ID_CODE_HASH_HEX } from "./type-id.js";

export interface StateCellHit {
  cell: {
    out_point: { tx_hash: string; index: string };
    output: {
      capacity: string;
      lock: { code_hash: string; hash_type: string; args: string };
      type?: { code_hash: string; hash_type: string; args: string } | null;
    };
    output_data: string;
  };
  typeId: string;
  typeIdArgs: string;
}

function rpcScript(script: { codeHash: string; hashType: string; args: string }) {
  return {
    code_hash: script.codeHash,
    hash_type: script.hashType,
    args: script.args,
  };
}

function typeScriptHash(type: { code_hash: string; hash_type: string; args: string }): string {
  return scriptHash({
    codeHash: type.code_hash,
    hashType: type.hash_type as "type" | "data" | "data1" | "data2",
    args: type.args,
  }).toLowerCase();
}

/**
 * Look up a live Process state cell by Process Type ID (TYPE_ID script hash)
 * or by TYPE_ID args. Script hash is the identity printed by `cid process state create`.
 */
export async function lookupProcessStateCell(
  rpc: CkbRpc,
  selector: string,
): Promise<StateCellHit> {
  const asArgs = typeIdScript(selector);
  const exact = await rpc.getCells(
    {
      script: rpcScript(asArgs),
      script_type: "type",
      script_search_mode: "exact",
    },
    "asc",
    "0x10",
  );
  if (exact.objects[0]) {
    return {
      cell: exact.objects[0],
      typeId: scriptHash(asArgs),
      typeIdArgs: selector,
    };
  }

  const wantHash = selector.toLowerCase();
  let after: string | undefined;
  for (;;) {
    const page = await rpc.getCells(
      {
        script: {
          code_hash: TYPE_ID_CODE_HASH_HEX,
          hash_type: "type",
          args: "0x",
        },
        script_type: "type",
        script_search_mode: "prefix",
      },
      "asc",
      "0x64",
      after,
    );
    for (const cell of page.objects) {
      const type = cell.output.type;
      if (!type) {
        continue;
      }
      if (typeScriptHash(type) === wantHash) {
        return {
          cell,
          typeId: selector,
          typeIdArgs: type.args,
        };
      }
    }
    if (!page.last_cursor || page.objects.length === 0) {
      break;
    }
    after = page.last_cursor;
  }

  throw new CliError(`no live cell for Process Type ID ${selector}`);
}
