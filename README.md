# @ckb-cid/cli

TypeScript monorepo for a globally installable **CID** developer CLI. The binary name is `cid`.

The CLI covers **Intention encode / send / status**, Process lifecycle (`new|init|build|deploy|migrate|list|state`), and the keyless sequencer (`start|status|stop|register|unregister` via `cid-backend-daemon`). Intention payload stays opaque `--payload-hex`.

## Packages

| Package | Role |
|---------|------|
| `@ckb-cid/cli` | `cid` binary |
| `@ckb-cid/ssri-ckb-vm` | Embedded CKB-VM SSRI host for `Process.init_state` |
| `@ckb-cid/intention` | Shared `CidArgs` / `CidEntry` molecule encoder |
| `@ckb-cid/intention-ccc` | CCC-based SDK for CID Intentions (browser + Node.js) |
| `@ckb-cid/payload-blindbox` | Separate library: Spore blindbox payload encoder (not a CLI dependency) |

## Install (local / global)

```bash
pnpm install
pnpm build

# run from the workspace
pnpm cid --help

# or link the CLI globally after build
pnpm --filter @ckb-cid/cli exec npm link
cid --help
```

`pnpm build` compiles the embedded SSRI CKB-VM into `packages/cli/native/<platform>-<arch>/` for the current host. The published CLI layout ships artifacts for the platforms listed in [`packages/cli/native/SUPPORTED.md`](packages/cli/native/SUPPORTED.md) (currently `linux-x64` and `darwin-arm64`). From a Linux x86-64 host, `pnpm --filter @ckb-cid/ssri-ckb-vm run build:supported` builds both (Darwin via `cargo-zigbuild`). `cid --help` alone does not prove the VM loads — smoke-test a real guest on each supported host.

Published global install (when packages are on npm):

```bash
npm install -g @ckb-cid/cli
cid --help
```

## Config

Default path: `~/.cid/config.yaml` (override with `--config` or `CID_CONFIG`).

```yaml
network: testnet
rpcUrl: https://testnet.ckb.dev/rpc

# CID lock identity = Type-ID script hash of the CID code cell
cidLock:
  codeHash: "0xf3f8a56c2594030f99f05b09ff1b6a1b07e6e07ed04309c1c4e246561faad326"
  hashType: type

cidLockDep:
  txHash: "0x48ee645be85d43c1b531b43c857c2792ea275c471df58a51066e0adddf7a9e73"
  index: 0

# Required for encode/send — Process state TYPE_ID script hash (not Process code hash).
# Omit or comment until set; send rejects missing / malformed / all-zero placeholders.
# processTypeHash: "0x…"

sequencerUrl: http://127.0.0.1:9101
# defaultPlugin: <plugin-id>  # optional plugin identifier
intentionCapacity: "60000000000"
```

Global flags: `--config <path>`, `--network <testnet|mainnet>` (must match `config.network` when both are set; otherwise config / testnet), `--json`.

## Intention encode (generic payload, no private key)

Lock args layout (CID v0.1):

```text
process_type_hash[32] || molecule(CidEntry { version, user_lock, payload })
```

`process_type_hash` is the **Process state cell TYPE_ID script hash**. Payload bytes are **opaque** to CID core and provided via `--payload-hex`.

Example with generic payload:

```bash
pnpm build
cid intention encode \
  --process-type-hash 0x1234... \
  --user-lock ./user-lock.json \
  --payload-hex 0xabcd... \
  --json
```

`--output lock-args` (default) prints hex lock args. `--output unsigned-tx` prints a JSON skeleton suitable for a wallet to fund/sign.

**Plugin payloads:** To use a specific Process payload format (e.g., Spore blindbox), encode the payload separately using the appropriate library (such as `@ckb-cid/payload-blindbox`), then pass the encoded bytes via `--payload-hex`.

## Intention send (testnet only)

Creates a **normal user-signed CKB transaction** with a CID-locked pure-CKB empty-data Intention output, then broadcasts via RPC.

- Refuses `--network mainnet` / `config.network: mainnet`.
- Reads the signing key **only** from `CID_INTENTION_PRIVKEY` (32-byte hex). Never as a CLI flag. Never printed.
- Requires a funded secp256k1 address on testnet and an RPC that supports indexer `get_cells`.
- Do **not** run against public RPCs in CI with real keys; mock or skip live broadcast tests.

```bash
export CID_INTENTION_PRIVKEY=0x…   # never commit
cid --config ~/.cid/config.yaml intention send \
  --process-type-hash 0x1234... \
  --payload-hex 0xabcd...
```

The sequencer / backend remains **keyless**. This CLI never asks a daemon to hold user keys.

## Intention status

```bash
cid intention status 0x<tx_hash>
cid intention status 0x<tx_hash>#0
```

Best-effort: reports whether the Intention output is pending, live, or spent (digest vs refund/timeout needs the spending tx and is not fully resolved without a sequencer).

## Process new (scaffold)

```bash
cid process new my-process
cid process new my-process --dir ./path/to/my-process
cid --json process new my-process
```

Creates a **generic** CID Process Cargo workspace based on the dispatcher example
(`cid_process_example` + policy crate), including `AGENTS.md` (SSRI interface,
on-chain verify expectations, build/test). Scaffolded SSRI methods are
`Process.new_context` / `batch` / `handle` / `assemble` / `init_state` with
serde_molecule codecs (`handle` replaces the former `filter`). Intention payload
remains opaque `--payload-hex` — the scaffold does **not** add a payload encoder.

**Overwrite policy:** creates `./<name>` (or `--dir`) if missing; allows an
existing **empty** directory; **refuses** a non-empty target so local work is
not clobbered.

### process init / build / deploy / migrate / list

```bash
cid process init                  # confirm item-by-item (git, AGENTS.md, missing files)
cid --json process init           # non-interactive: default name, apply every item
cid process build                 # make -C contracts/<crate> build for every Makefile
cid process deploy --contract demo_process --tag v0.1.0
cid process migrate --contract demo_process --from-tag v0.1.0 --to-tag v0.1.1
cid process list                  # reads deployment/<network>/<contract>.json
```

- **init** never overwrites existing files. If `ssri.rs` already exists without `Process.init_state`, it errors. Interactive asks for the project name. When the directory already has a Process scaffold (`Cargo.toml` / `contracts/`), that identity is reused so a second crate is not created from the directory name. `--json` / non-TTY uses the existing or directory default and applies every item.
- **build** auto-runs `make prepare` if `riscv64imac-unknown-none-elf` is missing, continues after a crate failure, and exits non-zero if any crate failed.
- **deploy / migrate** are live on-chain via locally installed [`ckb-cinnabar`](https://github.com/ashuralyk/ckb-cinnabar). `ckb-cli` signs (no env private key). Type ID is the default. Network is **testnet** unless `--network mainnet` is explicit. Missing artifacts error (`cid process build`); missing `ckb-cinnabar` prints the install command (non-interactive does not install). `--from-tag` and `--to-tag` are required for migrate; type-id mode default `keep`.
- **list** reads `deployment/` itself (does not shell out to `ckb-cinnabar list`). Default: every network, including consumed records.

## Process state cells

```bash
cid process state create --contract demo_process --tag v0.1.0
cid process state show
cid process state show 0x<process-type-id>
```

Creates a Process state cell on-chain (testnet unless `--network mainnet`). Official `ckb-cli tx sign-inputs` signs the standard payer inputs. CID verifies the signature and submits the transaction through the same CKB RPC, which supports the custom Process lock. CID records the state OutPoint only if the returned hash matches its locally computed raw transaction hash. If submission is unconfirmed, check that hash on the configured network before retrying. The selected deployment must have live code whose TYPE_ID matches the deployment record; a mismatched local build is rejected. `instance_salt` is generated when omitted. Initial data is the output of embedded CKB-VM `Process.init_state`; occupied capacity includes the init data and state TYPE_ID.

Identity is the state cell **TYPE_ID** (script hash). `process state show` looks up by Type ID on chain (lock, type, and data) even when the identity is not in the local store; a stored identity uses its stored network unless `--network` is passed. The CLI writes identities under the real ckb-cli home **`~/.ckb-cli`** (hyphen; override `CKB_CLI_HOME`), in `cid/state-type-ids.json`. There is no second `_` store.

## Sequencer (official keyless daemon)

The binary is **`cid-backend-daemon`** from [CKBCID/ckb-cid-backend-server](https://github.com/CKBCID/ckb-cid-backend-server). Install:

```bash
cargo install --git https://github.com/CKBCID/ckb-cid-backend-server --locked --bin cid-backend-daemon
```

```bash
cid sequencer start       # foreground; records pid under ~/.ckb-cli/cid/sequencer.pid (does not pass CLI YAML CID_CONFIG)
cid sequencer status      # local /healthz + recorded pid
cid sequencer stop        # only a daemon this CLI started
cid sequencer register    # POST /v1/processes (one stored Type ID auto; many require --state-type-id)
cid sequencer unregister
```

Default registry is `http://127.0.0.1:9101`. Override with `--sequencer-url`. Missing daemon: ask to install; non-interactive errors.

## Doctor

```bash
cid doctor
cid doctor --json
```

Checks config presence, package wiring, and RPC reachability. A running sequencer is **not** required for a partial pass.

## Tests

```bash
pnpm install
pnpm build
pnpm test
```

Encoding tests assert lock-args / blindbox bytes against serde_molecule golden vectors (no live chain, no keys). Scaffold tests write under a temp directory only.

## Command surface

Implemented: `intention encode|send|status`, `process new|init|build|deploy|migrate|list|state`, `sequencer start|status|stop|register|unregister`, `doctor`, `help`.

Out of scope: state topup, Cinnabar consume, mainnet `intention send`. The sequencer remains **keyless**.

## Protocol assumptions

- Encoding matches [CKBCID/ckb-common-intention-dispatcher](https://github.com/CKBCID/ckb-common-intention-dispatcher) `protocol/` (`serde_molecule` tables, `CID_VERSION = 0`).
- Payload bytes are opaque to the CLI core. Process-specific payload formats are handled by separate libraries (e.g., `@ckb-cid/payload-blindbox` for Spore blindbox).
- Built-in TYPE_ID code hash is 25 zero bytes + ASCII `TYPE_ID` (no trailing NUL).
- Default testnet `cidLock.codeHash` is the published CID v0.1.4 Type ID from the dispatcher deployment record; refresh `cidLockDep` after migrates.
