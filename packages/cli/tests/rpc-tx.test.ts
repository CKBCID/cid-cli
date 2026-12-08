import { describe, expect, it } from "vitest";
import type { Transaction } from "@ckb-lumos/base";
import { toRpcDepType, toRpcTx } from "../src/ckb/intention-tx.js";

describe("RPC transaction serialization", () => {
  it("maps lumos depGroup to RPC dep_group", () => {
    expect(toRpcDepType("depGroup")).toBe("dep_group");
    expect(toRpcDepType("dep_group")).toBe("dep_group");
    expect(toRpcDepType("code")).toBe("code");
  });

  it("serializes cell_deps.dep_type for CKB JSON-RPC", () => {
    const tx = {
      version: "0x0",
      cellDeps: [
        {
          outPoint: { txHash: "0x" + "11".repeat(32), index: "0x0" },
          depType: "depGroup",
        },
        {
          outPoint: { txHash: "0x" + "22".repeat(32), index: "0x1" },
          depType: "code",
        },
      ],
      headerDeps: [],
      inputs: [],
      outputs: [],
      outputsData: [],
      witnesses: [],
    } as Transaction;

    const rpc = toRpcTx(tx) as {
      cell_deps: Array<{ dep_type: string }>;
    };
    expect(rpc.cell_deps[0]!.dep_type).toBe("dep_group");
    expect(rpc.cell_deps[1]!.dep_type).toBe("code");
  });
});
