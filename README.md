# @ckb-cid/cli

TypeScript monorepo for a globally installable **CID** developer CLI. The binary name is `cid`.

Phase 1 focuses on **Intention encode / send / status** with a plugin-extensible payload path. The first Process payload plugin is Spore **blindbox** (`beneficiary Script` + inventory `OutPoint`). Process / state / sequencer commands are wired into help but stubbed.

## Packages

| Package | Role |
|---------|------|
| `@ckb-cid/cli` | `cid` binary |
| `@ckb-cid/intention` | Shared `CidArgs` / `CidEntry` molecule encoder |
| `@ckb-cid/intention-ccc` | CCC-based SDK for CID Intentions (browser + Node.js) |
| `@ckb-cid/payload-blindbox` | Blindbox payload plugin |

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
defaultPlugin: blindbox
intentionCapacity: "60000000000"
```

Global flags: `--config <path>`, `--network <testnet|mainnet>` (must match `config.network` when both are set; otherwise config / testnet), `--json`.

## Intention encode (blindbox, no private key)

Lock args layout (CID v0.1):

```text
process_type_hash[32] || molecule(CidEntry { version, user_lock, payload })
```

`process_type_hash` is the **Process state cell TYPE_ID script hash**. Payload bytes are opaque to CID core; the blindbox plugin supplies:

```text
molecule(BlindboxPayload { beneficiary: Script, box_out_point: { tx_hash, index } })
```

Documented fixture (matches serde_molecule golden vectors under `fixtures/blindbox-encode`):

```bash
pnpm build
node packages/cli/bin/cid.js --config fixtures/blindbox-encode/config.yaml intention encode \
  --plugin blindbox \
  --user-lock fixtures/blindbox-encode/user-lock.json \
  --beneficiary fixtures/blindbox-encode/beneficiary.json \
  --box-tx 0xcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd \
  --box-index 7 \
  --json
```

`--output lock-args` (default) prints hex lock args. `--output unsigned-tx` prints a JSON skeleton suitable for a wallet to fund/sign.

## Intention send (testnet only)

Creates a **normal user-signed CKB transaction** with a CID-locked pure-CKB empty-data Intention output, then broadcasts via RPC.

- Refuses `--network mainnet` / `config.network: mainnet`.
- Reads the signing key **only** from `CID_INTENTION_PRIVKEY` (32-byte hex). Never as a CLI flag. Never printed.
- Requires a funded secp256k1 address on testnet and an RPC that supports indexer `get_cells`.
- Do **not** run against public RPCs in CI with real keys; mock or skip live broadcast tests.

```bash
export CID_INTENTION_PRIVKEY=0x…   # never commit
cid --config ~/.cid/config.yaml intention send \
  --plugin blindbox \
  --beneficiary ./beneficiary.json \
  --box-tx 0x… \
  --box-index 0
```

The sequencer / backend remains **keyless**. This CLI never asks a daemon to hold user keys.

## Intention status

```bash
cid intention status 0x<tx_hash>
cid intention status 0x<tx_hash>#0
```

Best-effort: reports whether the Intention output is pending, live, or spent (digest vs refund/timeout needs the spending tx and is not fully resolved without a sequencer).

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

Encoding tests assert lock-args / blindbox bytes against serde_molecule golden vectors (no live chain, no keys).

## Command surface (v1)

Implemented for real: `intention encode|send|status`, `doctor`, full `--help` wiring.

Stubbed (help visible, exit non-zero): `process *`, `state *`, `sequencer *`, `register`, `unregister`, `blindbox *`.

Out of scope / not implemented: state topup, Cinnabar consume, mainnet `intention send`.

## Protocol assumptions

- Encoding matches [CKBCID/ckb-common-intention-dispatcher](https://github.com/CKBCID/ckb-common-intention-dispatcher) `protocol/` (`serde_molecule` tables, `CID_VERSION = 0`).
- Blindbox payload matches [CKBCID/cid-spore-blindbox](https://github.com/CKBCID/cid-spore-blindbox) `BlindboxPayload` (nested `BoxOutPoint` is a molecule **table**, not the blockchain.mol OutPoint struct).
- Built-in TYPE_ID code hash is 25 zero bytes + ASCII `TYPE_ID` (no trailing NUL).
- Default testnet `cidLock.codeHash` is the published CID v0.1.4 Type ID from the dispatcher deployment record; refresh `cidLockDep` after migrates.
