import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";

describe("doctor package resolution", () => {
  it("should resolve @ckb-cid/intention with createRequire", () => {
    const require = createRequire(import.meta.url);
    expect(() => require.resolve("@ckb-cid/intention")).not.toThrow();
    const resolved = require.resolve("@ckb-cid/intention");
    expect(resolved).toContain("intention");
    expect(resolved).toMatch(/dist\/index\.js$/);
  });

  it("should resolve @ckb-cid/cli with createRequire", () => {
    const require = createRequire(import.meta.url);
    expect(() => require.resolve("@ckb-cid/cli")).not.toThrow();
    const resolved = require.resolve("@ckb-cid/cli");
    expect(resolved).toContain("cli");
    expect(resolved).toMatch(/dist\/index\.js$/);
  });
});
