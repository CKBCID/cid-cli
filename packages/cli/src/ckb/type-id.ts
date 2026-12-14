import { utils } from "@ckb-lumos/base";
import type { Input, Script } from "@ckb-lumos/base";
import { bytesToHex, TYPE_ID_CODE_HASH } from "@ckb-cid/intention";

export const TYPE_ID_CODE_HASH_HEX = bytesToHex(TYPE_ID_CODE_HASH);

export function typeIdScript(args: string): Script {
  return {
    codeHash: TYPE_ID_CODE_HASH_HEX,
    hashType: "type",
    args,
  };
}

export function generateTypeIdScript(firstInput: Input, outputIndex = 0): Script {
  return utils.generateTypeIdScript(firstInput, `0x${outputIndex.toString(16)}`);
}

export function scriptHash(script: Script): string {
  return utils.computeScriptHash(script);
}
