import { ccc } from "@ckb-ccc/core";
import { createCidArgs, encodeCidArgs } from "@ckb-cid/intention";
import type { CidConfig, IntentionCell } from "../src/types.js";
import {
  encodeXUdtAmountRaw,
  fromCkbScript,
  toCccHex,
  toCkbScript,
  XUDT_CODE_HASH,
  XUDT_TESTNET_TYPE_HASH,
} from "../src/utils.js";

/** Live CID v0.1.5 testnet code cell. */
export const LIVE_TESTNET_CID_OUTPOINT =
  "0xaf8b5f1097dcbd4686156ffad14f68827d2423e1c8d187ba193627141aab98fb";

/** Fixture Process timeout used by reclaim tests (legacy 10,800-block window). */
export const FIXTURE_TIMEOUT_BLOCKS = 10800n;

export const FIXTURE_PROCESS_STATE_OUT_POINT = {
  txHash: "0x" + "cd".repeat(32),
  index: 1,
};

/** Molecule table whose first field is an 8-byte little-endian timeout. */
export function processStateTimeoutData(blocks: bigint = FIXTURE_TIMEOUT_BLOCKS): ccc.Hex {
  const timeout = new Uint8Array(8);
  new DataView(timeout.buffer).setBigUint64(0, blocks, true);
  const table = new Uint8Array(16);
  new DataView(table.buffer).setUint32(0, 16, true);
  new DataView(table.buffer).setUint32(4, 8, true);
  table.set(timeout, 8);
  return ccc.hexFrom(table);
}

/**
 * Duck-typed live Process state Cell whose type script hash matches
 * `processTypeHash`. Tests keep arbitrary Intention process hashes.
 */
export function mockLiveProcessState(
  processTypeHash: string,
  blocks: bigint = FIXTURE_TIMEOUT_BLOCKS,
) {
  const outPoint = ccc.OutPoint.from(FIXTURE_PROCESS_STATE_OUT_POINT);
  return {
    outPoint,
    cellOutput: {
      type: {
        hash: () => toCccHex(processTypeHash),
      },
    },
    outputData: processStateTimeoutData(blocks),
  };
}

export function withProcessState(config: CidConfig): CidConfig {
  return {
    ...config,
    processStateOutPoint: FIXTURE_PROCESS_STATE_OUT_POINT,
  };
}

export function knownXUdtInfo(
  kind: "data1" | "type",
  depTxHash = "0x" + "72".repeat(32),
) {
  return {
    codeHash: kind === "data1" ? XUDT_CODE_HASH : XUDT_TESTNET_TYPE_HASH,
    hashType: kind === "data1" ? ("data1" as const) : ("type" as const),
    cellDeps: [
      {
        cellDep: {
          outPoint: { txHash: depTxHash, index: 0 },
          depType: "code" as const,
        },
      },
    ],
  };
}

export function isProcessStateOutPoint(outPoint: {
  txHash: string;
  index: number | bigint;
}): boolean {
  return (
    outPoint.txHash.toLowerCase() === FIXTURE_PROCESS_STATE_OUT_POINT.txHash &&
    Number(outPoint.index) === FIXTURE_PROCESS_STATE_OUT_POINT.index
  );
}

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
