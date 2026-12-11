import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildProgram } from "../src/index.js";

const repoRoot = resolve(fileURLToPath(new URL(".", import.meta.url)), "../../..");

const GOLDEN_LOCK_ARGS =
  "0x0000000000000000000000000000000000000000000000000000000000000042c9000000100000001100000048000000003700000010000000300000003100000011111111111111111111111111111111111111111111111111111111111111110102000000aabb810000000800000075000000750000000c0000004500000039000000100000003000000031000000abababababababababababababababababababababababababababababababab010400000001020304300000000c0000002c000000cdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd07000000";

// Golden payload hex for blindbox with beneficiary (ab*32, type, 0x01020304) and box (cd*32, index 7)
const GOLDEN_PAYLOAD_HEX =
  "0x750000000c0000004500000039000000100000003000000031000000abababababababababababababababababababababababababababababababab010400000001020304300000000c0000002c000000cdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd07000000";

describe("intention encode fixture", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("matches serde_molecule golden lock-args via CLI with golden payload hex", async () => {
    const chunks: string[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation(((chunk: string | Uint8Array) => {
      chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      return true;
    }) as typeof process.stdout.write);

    const program = buildProgram();
    program.exitOverride();

    await program.parseAsync([
      "node",
      "cid",
      "--config",
      resolve(repoRoot, "fixtures/blindbox-encode/config.yaml"),
      "--json",
      "intention",
      "encode",
      "--user-lock",
      resolve(repoRoot, "fixtures/blindbox-encode/user-lock.json"),
      "--payload-hex",
      GOLDEN_PAYLOAD_HEX,
    ]);

    const parsed = JSON.parse(chunks.join("")) as { lockArgs: string };
    expect(parsed.lockArgs).toBe(GOLDEN_LOCK_ARGS);
  });
});
