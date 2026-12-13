import { describe, expect, it } from "vitest";
import { PROCESS_INIT_STATE, ssriMethodArgv0 } from "../src/ckb/ssri-vm.js";
import { encodeProcessLockArgs } from "../src/ckb/process-lock-args.js";
import { hexToBytes } from "@ckb-cid/intention";

describe("SSRI host", () => {
  it("encodes argv[0] as the first 8 bytes of CKB blake2b(method path)", () => {
    const argv0 = ssriMethodArgv0(PROCESS_INIT_STATE);
    expect(argv0).toMatch(/^[0-9a-f]{16}$/);
    expect(ssriMethodArgv0("Process.batch")).not.toBe(argv0);
  });
});

describe("Process lock args", () => {
  it("encodes cid_code_hash || cid_hash_type || instance_salt", () => {
    const hex = encodeProcessLockArgs({
      cidCodeHash: `0x${"ab".repeat(32)}`,
      cidHashType: "type",
      instanceSalt: hexToBytes("0x0102"),
    });
    expect(hex).toBe(`0x${"ab".repeat(32)}01${"0102"}`);
  });
});
