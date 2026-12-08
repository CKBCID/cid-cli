import { describe, expect, it, vi } from "vitest";
import type { Script } from "@ckb-lumos/base";
import {
  assertIntentionCapacity,
  collectSecpCells,
  occupiedCapacityShannons,
} from "../src/ckb/intention-tx.js";
import type { CkbRpc } from "../src/ckb/rpc.js";

const secpLock: Script = {
  codeHash: "0x9bd7e06f3ecf4be0f2fcd2188b23f1b9fcc88e5d4b65a8637b17723bbda7444d",
  hashType: "type",
  args: "0x" + "11".repeat(20),
};

describe("occupied capacity", () => {
  it("uses CKB occupied-capacity (61 CKB for 20-byte lock args), not molecule pack size", () => {
    const min = occupiedCapacityShannons(secpLock);
    expect(min).toBe(61_00000000n);
  });

  it("rejects under-minimum Intention capacity instead of raising it", () => {
    expect(() => assertIntentionCapacity(60_00000000n, secpLock)).toThrow(
      /below occupied minimum 6100000000/,
    );
    expect(() => assertIntentionCapacity(61_00000000n, secpLock)).not.toThrow();
  });
});

function cellObj(capacity: bigint, index: string, typed = false) {
  return {
    out_point: { tx_hash: "0x" + "aa".repeat(32), index },
    output: {
      capacity: `0x${capacity.toString(16)}`,
      lock: {
        code_hash: secpLock.codeHash,
        hash_type: secpLock.hashType,
        args: secpLock.args,
      },
      type: typed
        ? {
            code_hash: "0x" + "bb".repeat(32),
            hash_type: "type",
            args: "0x",
          }
        : null,
    },
    output_data: "0x",
  };
}

describe("collectSecpCells pagination", () => {
  it("follows the indexer cursor to page 2 before funding", async () => {
    const getCells = vi
      .fn()
      // Page 1: 100 typed-only / small cells that do not fund `need`
      .mockResolvedValueOnce({
        objects: Array.from({ length: 100 }, (_, i) =>
          cellObj(1_00000000n, `0x${i.toString(16)}`, true),
        ),
        last_cursor: "cursor-page-1",
      })
      // Page 2: eligible capacity
      .mockResolvedValueOnce({
        objects: [cellObj(500_00000000n, "0x64")],
        last_cursor: "cursor-page-2",
      });

    const rpc = { getCells } as unknown as CkbRpc;
    const cells = await collectSecpCells(rpc, secpLock, 200_00000000n, "0x64");
    expect(getCells).toHaveBeenCalledTimes(2);
    expect(getCells.mock.calls[0]![3]).toBeUndefined();
    expect(getCells.mock.calls[1]![3]).toBe("cursor-page-1");
    expect(cells).toHaveLength(1);
    expect(cells[0]!.outPoint!.index).toBe("0x64");
  });

  it("errors when all pages are exhausted without enough capacity", async () => {
    const getCells = vi.fn().mockResolvedValue({
      objects: [cellObj(10_00000000n, "0x0")],
      last_cursor: "end",
    });
    const rpc = { getCells } as unknown as CkbRpc;
    await expect(collectSecpCells(rpc, secpLock, 100_00000000n, "0x64")).rejects.toThrow(
      /insufficient pure-CKB capacity/,
    );
  });
});
