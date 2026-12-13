# @ckb-cid/cli

TypeScript monorepo for a globally installable **CID** developer CLI. The binary name is `cid`.

Phase 1 focuses on **Intention encode / send / status** with a generic payload interface accepting opaque bytes, plus **`cid process new`** to scaffold a generic Process project. Other Process / state / sequencer commands are wired into help but stubbed.

## Packages

| Package | Role |
|---------|------|
| `@ckb-cid/cli` | `cid` binary |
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
on-chain verify expectations, build/test). Intention payload remains opaque
`--payload-hex` — the scaffold does **not** add a payload encoder.

**Overwrite policy:** creates `./<name>` (or `--dir`) if missing; allows an
existing **empty** directory; **refuses** a non-empty target so local work is
not clobbered.

Still stubbed: `process init|build|deploy|migrate|list`, `state *`, `sequencer *`,
`register`, `unregister`.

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

## Command surface (v1)

Implemented for real: `intention encode|send|status`, `process new`, `doctor`, full `--help` wiring.

Stubbed (help visible, exit non-zero): `process init|build|deploy|migrate|list`, `state *`, `sequencer *`, `register`, `unregister`.

Out of scope / not implemented: state topup, Cinnabar consume, mainnet `intention send`.

## Protocol assumptions

- Encoding matches [CKBCID/ckb-common-intention-dispatcher](https://github.com/CKBCID/ckb-common-intention-dispatcher) `protocol/` (`serde_molecule` tables, `CID_VERSION = 0`).
- Payload bytes are opaque to the CLI core. Process-specific payload formats are handled by separate libraries (e.g., `@ckb-cid/payload-blindbox` for Spore blindbox).
- Built-in TYPE_ID code hash is 25 zero bytes + ASCII `TYPE_ID` (no trailing NUL).
- Default testnet `cidLock.codeHash` is the published CID v0.1.4 Type ID from the dispatcher deployment record; refresh `cidLockDep` after migrates.
