import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const platform = `${process.platform}-${process.arch}`;
const staged = join(root, "..", "cli", "native", platform, "ckb-cinnabar");

if (!existsSync(staged)) {
  console.error(`expected staged host binary at ${staged}`);
  process.exit(1);
}

const result = spawnSync(process.execPath, [join(here, "build.mjs")], {
  cwd: root,
  encoding: "utf8",
  env: { ...process.env, CID_REBUILD_CINNABAR: "" },
});
if (result.status !== 0) {
  console.error(result.stderr || result.stdout);
  process.exit(1);
}
if (!/using staged/.test(result.stdout + result.stderr)) {
  console.error("expected skip message when staged binary exists:", result.stdout, result.stderr);
  process.exit(1);
}
if (/Compiling|cargo/.test(result.stdout + result.stderr)) {
  console.error("skip path should not invoke cargo:", result.stdout, result.stderr);
  process.exit(1);
}

console.log("cinnabar build skip ok");
