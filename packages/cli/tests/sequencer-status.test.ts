import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { main } from "../src/index.js";
import { writePidFile } from "../src/sequencer/daemon.js";

describe("cid sequencer status", () => {
  let server: Server;
  let origin: string;
  let apiUrl: string;
  let home: string;
  let responses: Record<string, [number, string, string?]>;

  beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), "cid-status-"));
    vi.stubEnv("CKB_CLI_HOME", home);
    responses = {
      "/monitor/healthz": [200, "ok\n"],
      "/monitor/readyz": [200, "ready\n"],
      "/registry/v1/processes": [200, JSON.stringify([{ identity_type_hash: "0x" + "11".repeat(32) }])],
    };
    server = createServer((req, res) => {
      const [status, body, location] = responses[req.url!] ?? [404, "unexpected route"];
      if (location) res.setHeader("Location", location);
      res.writeHead(status, { Connection: "close" });
      res.end(body);
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("expected a TCP listener");
    origin = `http://127.0.0.1:${addr.port}`;
    apiUrl = `${origin}/registry/`;
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
    if (server.listening) {
      server.close();
      await once(server, "close");
    }
  });

  async function run(endpoint = "healthz", json = true) {
    const previous = process.exitCode;
    const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    try {
      await main([
        "node", "cid", "sequencer", "status",
        "--health-url", endpoint.includes("://") ? endpoint : `${origin}/monitor/${endpoint}`,
        "--api-url", apiUrl,
        ...(json ? ["--json"] : []),
      ]);
      const stream = stdout.mock.calls.length ? stdout : stderr;
      const text = stream.mock.calls.map(([chunk]) => chunk).join("");
      return { exit: process.exitCode, output: json ? JSON.parse(text) : text };
    } finally {
      stderr.mockRestore();
      stdout.mockRestore();
      process.exitCode = previous;
    }
  }

  it("keeps a live PID and reachable registry from masking failed readiness, then recovers", async () => {
    writePidFile({
      pid: process.pid,
      startedAt: new Date().toISOString(),
      apiUrl: origin,
      healthUrl: origin,
      bin: "cid-backend-daemon",
    });
    responses["/monitor/readyz"] = [503, "not ready\n"];
    expect(await run()).toMatchObject({
      exit: 1,
      output: {
        ok: false, pidAlive: true,
        liveness: { ok: true }, readiness: { ok: false, status: 503 },
        api: { ok: true, processCount: 1 },
      },
    });
    expect(await run("readyz")).toMatchObject({
      exit: 1,
      output: { ok: false, health: { status: 503 }, liveness: { status: 200 } },
    });
    responses["/monitor/readyz"] = [200, "ready\n"];
    expect(await run()).toMatchObject({ exit: 0, output: { ok: true } });
  });

  it("accepts a healthy externally started daemon and checks liveness with explicit /readyz", async () => {
    expect(await run()).toMatchObject({ exit: 0, output: { ok: true, pidAlive: false } });
    responses["/monitor/healthz"] = [503, "stale\n"];
    expect(await run("readyz")).toMatchObject({
      exit: 1,
      output: { ok: false, liveness: { status: 503 }, readiness: { status: 200 } },
    });
  });

  it("keeps the query and path prefix on both probes, trimming whitespace and a trailing slash", async () => {
    responses["/monitor/healthz"] = [503, "missing query"];
    responses["/monitor/healthz?probe=cid"] = [200, " ok\r\n"];
    responses["/monitor/readyz?probe=cid"] = [200, " ready\n"];
    expect(await run("readyz/?probe=cid")).toMatchObject({ exit: 0, output: { ok: true } });
  });

  it("appends the registry path before the query and ignores the fragment", async () => {
    apiUrl = `${origin}/registry/?probe=cid#status`;
    responses["/registry/v1/processes?probe=cid"] = responses["/registry/v1/processes"]!;
    responses["/registry/v1/processes"] = [404, "missing query"];
    expect(await run()).toMatchObject({
      exit: 0,
      output: { ok: true, api: { url: apiUrl, processCount: 1 } },
    });
  });

  it("does not accept a Process list from the base URL instead of the registry", async () => {
    apiUrl = `${origin}/registry#status`;
    responses["/registry"] = responses["/registry/v1/processes"]!;
    responses["/registry/v1/processes"] = [200, "[]"];
    expect(await run()).toMatchObject({
      exit: 1, output: { ok: false, api: { ok: true, processCount: 0 } },
    });
  });

  it.each(["/registry", "http://[invalid", "file:///tmp/registry"])(
    "reports an invalid --api-url (%s)",
    async (value) => {
      apiUrl = value;
      expect(await run()).toMatchObject({
        exit: 1,
        output: { ok: false, error: expect.stringContaining("--api-url") },
      });
    },
  );

  it("rejects a data URL even if it contains a valid Process list", async () => {
    apiUrl = `data:application/json,${encodeURIComponent(responses["/registry/v1/processes"]![1])}#`;
    expect(await run()).toMatchObject({
      exit: 1,
      output: { ok: false, error: expect.stringContaining("--api-url") },
    });
  });

  it.each(["stats", "file:///tmp/healthz", "http://[invalid/readyz"])(
    "reports an invalid --health-url (%s)",
    async (value) => {
      expect(await run(value)).toMatchObject({
        exit: 1,
        output: { ok: false, error: expect.stringContaining("--health-url") },
      });
    },
  );

  it.each([
    ["healthz", 200, "<html>please sign in</html>"],
    ["readyz", 200, "ok"],
    ["readyz", 202, "ready"],
  ] as const)("rejects unexpected %s responses (HTTP %i)", async (endpoint, status, body) => {
    responses[`/monitor/${endpoint}`] = [status, body];
    expect(await run(endpoint)).toMatchObject({
      exit: 1, output: { ok: false, health: { ok: false, status } },
    });
  });

  it.each(["/monitor/readyz", "/registry/v1/processes"])(
    "rejects redirects from %s even if the destination would pass",
    async (path) => {
      responses["/redirected"] = responses[path]!;
      responses[path] = [302, "", "/redirected"];
      expect(await run()).toMatchObject({ exit: 1, output: { ok: false } });
    },
  );

  it("rejects empty registries even when a legacy daemon returns ready", async () => {
    responses["/registry/v1/processes"] = [200, "[]"];
    expect(await run()).toMatchObject({
      exit: 1,
      output: { ok: false, readiness: { ok: true }, api: { ok: true, processCount: 0 } },
    });
    const human = await run("healthz", false);
    expect(human.exit).toBe(1);
    expect(human.output).toMatch(/registered:\s+0\nstatus:\s+not ready/);
  });

  it("reports an unreachable daemon with a nonzero exit code", async () => {
    server.close();
    await once(server, "close");
    expect(await run()).toMatchObject({
      exit: 1,
      output: { ok: false, liveness: { status: 0 }, readiness: { status: 0 }, api: { ok: false } },
    });
  });

  it.each([[503, "unavailable"], [200, "garbage"], [200, "{}"], [200, "[null]"]] as const)(
    "rejects an invalid registry response (%i, %s)",
    async (status, body) => {
      responses["/registry/v1/processes"] = [status, body];
      expect(await run()).toMatchObject({ exit: 1, output: { ok: false, api: { ok: false } } });
    },
  );
});
