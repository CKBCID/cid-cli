import { ccc } from "@ckb-ccc/core";
import { createCidArgs, encodeCidArgs } from "@ckb-cid/intention";
import type { CidConfig, IntentionCell } from "../src/types.js";
import {
  encodeXUdtAmountRaw,
  fromCkbScript,
  toCkbScript,
} from "../src/utils.js";

/** Build an on-chain Intention cell with real CID args (for live-redecode). */
export function intentionOnChain(
  config: CidConfig,
  intention: IntentionCell,
): ccc.Cell {
  const args = encodeCidArgs(
    createCidArgs({
      processTypeHash: ccc.bytesFrom(intention.processTypeHash),
      userLock: toCkbScript(fromCkbScript(intention.userLock)),
      payloadData: intention.payload,
    }),
  );
  return ccc.Cell.from({
    outPoint: intention.outPoint,
    cellOutput: {
      lock: {
        codeHash: config.cidLock.codeHash,
        hashType: config.cidLock.hashType,
        args: ccc.hexFrom(args),
      },
      capacity: intention.capacity,
      type: intention.xUdt?.typeScript,
    },
    outputData: intention.xUdt
      ? intention.cell?.outputData ??
        ccc.hexFrom(encodeXUdtAmountRaw(intention.xUdt.amount))
      : "0x",
  });
}

/** Minimal fee-completion mock that adds a User Lock capacity input. */
export function addMockFeeInput(
  this: ccc.Transaction,
): Promise<[number, boolean]> {
  this.inputs.push(
    ccc.CellInput.from({
      previousOutput: { txHash: "0x" + "ee".repeat(32), index: 0 },
    }),
  );
  return Promise.resolve([1, false]);
}

export function feeCell(
  intention: IntentionCell,
  outPoint: ccc.OutPointLike,
): ccc.Cell {
  return ccc.Cell.from({
    outPoint,
    cellOutput: {
      lock: fromCkbScript(intention.userLock),
      capacity: 100_00000000n,
    },
    outputData: "0x",
  });
}
