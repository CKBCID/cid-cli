# @ckb-cid/cli

Globally installable **CID** developer CLI. The binary name is `cid`.

The CLI covers **Intention encode / send / status**, Process lifecycle (`new`, `init`, `build`, `deploy`, `migrate`, `list`, and `state`), the keyless sequencer (`start`, `status`, `stop`, `register`, `unregister` via `cid-backend-daemon`), and `doctor`.

Intention payload bytes are **opaque**. Pass them with `--payload-hex`. The CLI does not generate or encode payloads, and `cid process new` does not add a payload encoder. Encode process-specific bytes with a separate tool (for example `@ckb-cid/payload-blindbox` for a Spore blindbox payload), then pass the hex here.

## Install

Requires **Node.js 18** or newer.

```bash
npm install -g @ckb-cid/cli@0.1.10
cid --version
cid --help
```

`cid --version` must print `0.1.10` (or newer). Use `cid process state create --help` to confirm optional `--payer-address` (defaults to the deployed contract owner), and `cid doctor` to confirm `ok  embedded_cinnabar:` for the shipped binary.

`cid --help` lists the top-level commands. `cid help <command>` (or `cid <command> --help`) lists that command's flags. Top-level options `--config`, `--network`, and `--json` are accepted before or after the subcommand.

`cid --version` and `cid --help` do not load the embedded CKB-VM. `cid process state create` does. `cid process deploy` and `cid process migrate` run the embedded `ckb-cinnabar` binary for the current platform.

## Supported platforms

The npm package ships an embedded CKB-VM library and an embedded `ckb-cinnabar` binary for these platforms (matched to the Node process that runs `cid`):

| Key | OS | CPU | CKB-VM library | Cinnabar binary |
| --- | --- | --- | --- | --- |
| `linux-x64` | Linux | x86-64 | `libssri_ckb_vm.so` | `ckb-cinnabar` |
| `darwin-arm64` | macOS | Apple Silicon (ARM64) | `libssri_ckb_vm.dylib` | `ckb-cinnabar` |

Other combinations (for example `darwin-x64`, `linux-arm64`, `win32-x64`) are not in the shipped npm layout. The same list is in `native/SUPPORTED.md` inside the package. Set `CID_CINNABAR_BIN` only when you need to override the embedded Cinnabar executable. The Linux `ckb-cinnabar` binary needs OpenSSL 3 (`libssl.so.3` / `libcrypto.so.3`). The Darwin ARM64 `ckb-cinnabar` binary is a Mach-O executable built on macOS ARM64; see `native/SUPPORTED.md`.

## Config

Default path: `~/.cid/config.yaml`.

Resolution order:

1. `--config <path>`
2. otherwise `CID_CONFIG`
3. otherwise `~/.cid/config.yaml`

Relative paths are resolved from the current working directory. The file is YAML, or JSON when the contents start with `{`.

When Intention, `doctor`, `sequencer register`, `sequencer unregister`, `process state create`, or `sequencer start` loads this file and it is missing, testnet uses built-in defaults: RPC `https://testnet.ckb.dev/rpc`, the `cidLock` below, and intention capacity `60000000000` (600 CKB). `processTypeHash`, `cidLockDep`, and `sequencerUrl` stay unset. Those commands error on mainnet until the file supplies `cidLock`. An empty file is an error. `process deploy` and `process migrate` do not load this file. `process state show` still queries the public RPC for the network it selected.

```yaml
network: testnet
rpcUrl: https://testnet.ckb.dev/rpc

# CID lock identity = Type-ID script hash of the CID code cell
cidLock:
  codeHash: "0xf3f8a56c2594030f99f05b09ff1b6a1b07e6e07ed04309c1c4e246561faad326"
  hashType: type

cidLockDep:
  txHash: "0xaf8b5f1097dcbd4686156ffad14f68827d2423e1c8d187ba193627141aab98fb"
  index: 0

# Required for encode/send — Process state TYPE_ID script hash (not Process code hash).
# Omit or comment until set; send rejects missing / malformed / all-zero placeholders.
# processTypeHash: "0x…"

sequencerUrl: http://127.0.0.1:9101
# defaultPlugin: <plugin-id>  # optional plugin identifier
intentionCapacity: "60000000000"
```

`processTypeHash` is the Process **state** cell TYPE_ID script hash. When `cidLockDep` is set, `intention encode --output unsigned-tx` and `intention send` include that outpoint as a cell dep. `defaultPlugin` is an optional label; encode puts it on the JSON result, and it is not part of the lock-args bytes. `sequencerUrl` is the registry origin for `sequencer register` and `sequencer unregister`.

### Global options

From `cid --help`:

| Option | Role |
| --- | --- |
| `--config <path>` | Config file (YAML or JSON). Default `~/.cid/config.yaml`. |
| `--network <testnet\|mainnet>` | Chain selector. Help text: default is the config file, otherwise testnet. Per-command behavior is below. |
| `--json` | Print one JSON object on stdout instead of the human text. Also makes `process init` non-interactive. |
| `-V, --version` | Print the package version. |
| `-h, --help` | Help for the current command. |

`--network` is not applied the same way by every command:

| Commands | How the chain is chosen |
| --- | --- |
| `intention encode`, `intention status`, `doctor`, `sequencer register`, `sequencer unregister` | Omit `--network` to keep `config.network` (testnet defaults when the file is absent). A passed `--network` must match the file. |
| `intention send` | Same config rules, then the command runs only when the network is testnet. |
| `process deploy`, `process migrate` | `--network` when passed, otherwise testnet. These commands leave `config.network` unread. |
| `process state create`, `sequencer start` | `--network` when passed, otherwise testnet. The config file must use that same network, so a mainnet file needs `--network mainnet`. |
| `process state show` | `--network` when passed, otherwise the stored identity's network, otherwise testnet. A config file for the other network does not abort the lookup; the public RPC for the chosen network is used when `config.network` differs. |
| `process list` | `--network-filter`. Default: every network directory under `./deployment`. |
| `process new`, `process init`, `process build` | Local project files. |

## Intention

Lock args layout (CID v0.1):

```text
process_type_hash[32] || molecule(CidEntry { version, user_lock, payload })
```

`process_type_hash` is the Process state cell TYPE_ID script hash. Payload bytes inside `CidEntry` stay opaque and come from `--payload-hex`.

`--plugin <name>` sets that label for one invocation (config `defaultPlugin` when omitted, otherwise `generic`). `--payload-hex` is still required for encode and send.

`--user-lock` is a JSON script file. `code_hash` / `codeHash`, `hash_type` / `hashType` (`data`, `type`, `data1`, `data2`), and `args` are accepted:

```json
{
  "code_hash": "0x…",
  "hash_type": "type",
  "args": "0x…"
}
```

### intention encode

Encode CID Intention lock args. No private key.

```bash
cid intention encode \
  --process-type-hash 0x… \
  --user-lock ./user-lock.json \
  --payload-hex 0x… \
  --json
```

| Option | Role |
| --- | --- |
| `--process-type-hash <hex>` | Process state TYPE_ID script hash. Falls back to `config.processTypeHash`. Required. Must be 32 bytes. |
| `--user-lock <path>` | Refund / timeout user lock JSON. Required. |
| `--payload-hex <hex>` | Opaque payload bytes. Required. |
| `--plugin <name>` | Payload plugin identifier. Optional. |
| `--capacity <shannons>` | Intention capacity. Default `config.intentionCapacity` or `60000000000`. |
| `--output <mode>` | `lock-args` (default) prints hex lock args. `unsigned-tx` prints a JSON skeleton for a wallet to fund and sign. |

### intention send

Sign and broadcast a pure-CKB Intention on **testnet**. The output is a CID-locked capacity cell with empty data.

- Refuses `--network mainnet` and `config.network: mainnet`.
- Reads the signing key **only** from `CID_INTENTION_PRIVKEY` (32-byte hex, optional `0x` prefix). There is no key flag, and the key is not printed.
- `--user-lock` defaults to the secp256k1 lock derived from that key.
- That address needs enough pure-CKB capacity on testnet (cells with empty data and no type script). `rpcUrl` must answer indexer `get_cells`.
- The RPC chain must be `ckb_testnet`.

```bash
export CID_INTENTION_PRIVKEY=0x…   # never commit
cid --config ~/.cid/config.yaml intention send \
  --process-type-hash 0x… \
  --payload-hex 0x…
```

| Option | Role |
| --- | --- |
| `--process-type-hash <hex>` | Process state TYPE_ID script hash, or `config.processTypeHash`. Required. 32-byte hex. Missing, malformed, and all-zero values are rejected before the key is read. |
| `--payload-hex <hex>` | Opaque payload bytes. Required. |
| `--user-lock <path>` | JSON script. Default: lock derived from `CID_INTENTION_PRIVKEY`. |
| `--plugin <name>` | Payload plugin identifier. Optional. |
| `--capacity <shannons>` | Intention capacity. Default `config.intentionCapacity` or `60000000000`. |
| `--fee <shannons>` | Miner fee. Default `100000`. |

The sequencer stays keyless. `intention send` is the command that signs, and it signs in this process.

### intention status

```bash
cid intention status 0x<tx_hash>
cid intention status 0x<tx_hash>#0
cid intention status 0x<tx_hash>/0
```

`<tx>` is a transaction hash. An optional `#index` or `/index` selects the output (default `0`).

Best-effort, without a running sequencer. The human line starts with one of `pending`, `live`, `spent_unknown`, `not_found`, or `ambiguous`. A live CID Intention is still waiting on digest, refund, or timeout. `spent_unknown` means the cell is no longer live; classifying digest vs refund/timeout needs the spending transaction and is left unresolved here.

## Process

### process new

Scaffold a generic CID Process Cargo project from the dispatcher example (`cid_process_example` plus a policy crate).

```bash
cid process new my-process
cid process new my-process --dir ./path/to/my-process
cid --json process new my-process
```

`<name>` is letters, digits, and hyphens, and must start with a letter. The CLI normalizes it to kebab-case for the project name and snake_case for the contract crate (`my-process` → directory `my-process`, contract `my_process`). `--dir` defaults to `./<normalized-name>` under the current working directory.

Creates the directory when it is missing. An existing empty directory is filled. A non-empty directory is refused.

The scaffold includes `AGENTS.md` and SSRI methods `Process.new_context`, `Process.batch`, `Process.handle`, `Process.assemble`, and `Process.init_state` (`handle` replaces the former `filter`). `Process.handle` / `Process.assemble` take hex-encoded argv (not stdin) and `handle` returns molecule `HandleResult { context, assemble }`. It does not add a payload encoder.

From the generated project root, run `make prepare` once to install the Rust target.
Use `make check` to run the host policy tests and build the contracts, or run
`make test` and `make build` separately. `make clean` runs `cargo clean` and
removes `build/release/`. In an older project, `cid process init` can add a
missing root Makefile and preserves an existing one.

### process init

Initialize Process metadata in the **current directory**: `git init` when the directory is not already a git repo, `AGENTS.md`, and scaffold files that are not already there. Scaffold files that already exist are skipped. An `AGENTS.md` that is missing `Process.init_state` gets that section appended. An existing `ssri.rs` without `Process.init_state` is an error.

If `ssri.rs` is missing and either `cid-protocol` or `cid-intention-filter` pins a different dispatcher revision, init stops before writing files. Update both dependencies to the Git URL and revision shown in the error, then rerun `cid process init`.

```bash
cid process init
cid process init --name my-process
cid --json process init
```

On a terminal, init asks for the project name and then confirms each item with `[y/N]`. Only `y` or `yes` applies that item. With `--json`, or when stdin or stdout is not a terminal, the prompts are skipped and every item is applied.

The name is `--name` when you pass it. Otherwise it is the Process identity already in `Cargo.toml` / `contracts/`, or the current directory name when there is no scaffold yet. A directory that already has a Process scaffold keeps that identity; a different `--name` is refused.

### process build

```bash
cid process build
```

Runs `make -C contracts/<crate> build` for every Makefile under `contracts/`. When `rustup` does not list `riscv64imac-unknown-none-elf`, `make prepare` runs first (later crates skip prepare after it succeeds). A failed crate does not stop the rest. The command exits non-zero if any crate failed. Run it from a Process project (`cid process new`); a tree with no contract Makefile errors.

Deploy and migrate expect an existing `build/release/<contract>` and leave the build to you.

### process deploy

Deploy a compiled Process contract with the embedded [`ckb-cinnabar`](https://github.com/ashuralyk/ckb-cinnabar) binary. Choose a funded `ckb-cli` account for each deployment. **`--payer-address` is required**, including when you have only one account. Update older scripts to pass it explicitly.

```bash
ckb-cli account list
printf 'Payer testnet address > ' && read -r PAYER_ADDRESS &&
cid process deploy --contract my_process --tag v0.1.0 \
  --payer-address "$PAYER_ADDRESS"
```

By default, the payer owns the code cell. To separate payment from upgrade authority, set `OWNER_ADDRESS` to the intended owner's address and append `--contract-owner-address "$OWNER_ADDRESS"` to the command above. The payer still signs the deployment. Choose an owner that can sign future migrations with `ckb-cli`. Check both addresses in `deployment/<network>/<contract>.json`.

| Option | Role |
| --- | --- |
| `--contract <name>` | Contract crate / binary name. Required. |
| `--tag <tag>` | Deployment tag, for example `v0.1.0`. Required. |
| `--payer-address <address>` | Required. The account that signs with `ckb-cli` and pays the code cell capacity and transaction fee. |
| `--contract-owner-address <address>` | Optional. Controls the code cell and authorizes later migrations. Defaults to the payer. |
| `--no-type-id` | Deploy without a Type ID. Keep the default Type ID for `process state create`. |

Use testnet addresses (`ckt1…`) by default. For mainnet, pass `--network mainnet` and use mainnet addresses (`ckb1…`). The payer must be able to sign through `ckb-cli` in `~/.ckb-cli` or the directory set by `CKB_CLI_HOME`. Create an account with `ckb-cli account new` if needed. Deployment does not use `CID_INTENTION_PRIVKEY`.

With `cid --json`, deployment reports the selected addresses in `payer` and `contractOwner`. Both deploy and migrate check `ckb-cinnabar --help` before submitting. The `cinnabar` field contains the tool's JSON object when supported or its text output on older builds. CID makes a single deployment or migration attempt.

`ckb-cinnabar` is shipped inside the CLI package for supported platforms; deploy and migrate do not look it up on `PATH` and do not prompt to `cargo install` it. `ckb-cli` is still required for signing and is not auto-installed; put it on `PATH` ([releases](https://github.com/nervosnetwork/ckb-cli/releases)).

### process migrate

Migrate a Process code cell in place via the embedded `ckb-cinnabar` binary. The owner recorded for `--from-tag` signs and pays for the migration, even if another account paid for deployment. The network default and artifact rules match deploy.

```bash
cid process migrate --contract my_process --from-tag v0.1.0 --to-tag v0.1.1
```

| Option | Role |
| --- | --- |
| `--contract <name>` | Contract crate / binary name. Required. |
| `--from-tag <tag>` | Currently deployed tag. Required. |
| `--to-tag <tag>` | Tag for the compiled binary. Required. |
| `--type-id-mode <mode>` | `keep` (default), `remove`, or `new`. |

### process list

```bash
cid process list
cid process list --contract my_process --network-filter testnet
```

Reads `deployment/<network>/<contract>.json` in the current directory, including consumed records, without calling `ckb-cinnabar`. The default is every network directory. `--contract` filters by file name (hyphens and underscores match). `--network-filter` selects the network directory; the global `--network` flag is separate and is not this filter. Each row is network, contract name, tag, operation, and `tx_hash#out_index`, plus the type id when the record has one. An empty tree prints `no deployment records under ./deployment`.

### process state create

Create a Process state cell on-chain. Identity is the state cell **TYPE_ID** (script hash).

`--payer-address` is optional. When omitted, state creation pays from the deployed contract's `contract_owner_address`. If that field is missing or empty, pass `--payer-address <address>`. The payer can differ from the deployment payer or contract owner.

```bash
cid process state create --contract my_process --tag v0.1.0
cid process state create --contract my_process --tag v0.1.0 --instance-salt 0x…
```

To pay from a different account:

```bash
ckb-cli account list
printf 'Payer testnet address > ' && read -r PAYER_ADDRESS &&
cid process state create --contract my_process --tag v0.1.0 \
  --payer-address "$PAYER_ADDRESS"
```

| Option | Role |
| --- | --- |
| `--contract <name>` | Deployed contract name. Required. |
| `--tag <tag>` | Deployment tag. Required. |
| `--payer-address <address>` | Optional. The account that signs with `ckb-cli` and pays the state cell capacity and transaction fee. Defaults to the deployment record's `contract_owner_address`. |
| `--instance-salt <hex>` | Instance salt. Generated when omitted. |

Use testnet addresses (`ckt1…`) by default. For mainnet, pass `--network mainnet` and use mainnet addresses (`ckb1…`). The payer must be a standard secp256k1-blake160 lock that can sign through `ckb-cli` in `~/.ckb-cli` or the directory set by `CKB_CLI_HOME`. With `cid --json`, state creation reports the selected address in `payer`.

Initial data is the stdout of embedded CKB-VM `Process.init_state` (stdin is the instance salt, stdout is state cell data only). This needs the native library for your platform (see [Supported platforms](#supported-platforms)).

`ckb-cli tx sign-inputs` signs the standard payer inputs. CID checks the signature and submits through the configured CKB RPC. The state out point is recorded only when the returned hash matches the locally computed raw transaction hash. If submission is unconfirmed, check that hash on the chosen network before retrying.

The deployment record must point at live Process code whose TYPE_ID matches the record. A local `build/release/<contract>` that disagrees with that code is rejected. A local ELF alone is not enough; deploy first.

Network is testnet unless `--network` is passed, and the config file must be for that network. The new identity is stored at `~/.ckb-cli/cid/state-type-ids.json` (`CKB_CLI_HOME` overrides the ckb-cli home; the directory name uses a hyphen).

### process state show

```bash
cid process state show
cid process state show 0x<process-type-id>
cid process state show --state-type-id 0x<process-type-id>
```

Looks up the cell by Process state TYPE_ID (script hash or TYPE_ID args, 32-byte hex) and prints network, out point, capacity, lock, type, and data. The lookup uses the chain even when the id is not in the local store.

With no argument and no `--state-type-id`, the one stored identity is used. Several stored identities require an id. None stored requires an id. A stored identity is shown on its stored network unless `--network` is passed.

## Sequencer

The binary is **`cid-backend-daemon`** from [CKBCID/ckb-cid-backend-server](https://github.com/CKBCID/ckb-cid-backend-server). It is keyless: these commands have no private-key flag.

```bash
cargo install --git https://github.com/CKBCID/ckb-cid-backend-server --locked --bin cid-backend-daemon
```

On a terminal, `cid sequencer start` asks before running that install. Non-interactive runs print the command and exit.

`cid sequencer start` runs the daemon in the foreground and records the pid at `~/.ckb-cli/cid/sequencer.pid` (`CKB_CLI_HOME`). `cid sequencer stop` signals only that recorded pid.

The CLI config file is YAML. The daemon treats `CID_CONFIG` as TOML. Start therefore drops the CLI `CID_CONFIG` from the daemon environment unless you pass `--daemon-config` (a TOML file, forwarded as `cid-backend-daemon --config`). RPC URL and CID lock hash still come from the CID config, using the network rules in [Global options](#global-options).

```bash
cid sequencer start
cid sequencer status
cid sequencer stop
cid sequencer register
cid sequencer unregister --state-type-id 0x…
```

### sequencer start

| Option | Default |
| --- | --- |
| `--daemon-config <path>` | None. TOML config for the daemon. |
| `--api-bind <host:port>` | `127.0.0.1:9101` |
| `--health-bind <host:port>` | `127.0.0.1:9100` |

### sequencer status

Checks `/healthz`, `/readyz` and `GET /v1/processes` in parallel with a three-second timeout per request. Exit status 0 requires HTTP 200 from all three endpoints, probe bodies of `ok` and `ready` respectively, and a nonempty Process list. Redirects and other failures return exit status 1. The recorded pid is diagnostic only.

Pass an HTTP(S) URL ending in `/healthz` or `/readyz` to `--health-url`. Both probes use the same path prefix and query string. A trailing slash is optional.

Pass the registry's HTTP(S) base URL to `--api-url`. The CLI appends `/v1/processes` to the path, preserves the query string and ignores any fragment. For example, `https://host/registry/?probe=cid` checks `https://host/registry/v1/processes?probe=cid`.

With `--json`, `ok` reports the overall result. Inspect `liveness`, `readiness` and `api.processCount` to identify the failing check. The existing `health` field reports the result for `--health-url`.

| Option | Default |
| --- | --- |
| `--health-url <url>` | `http://127.0.0.1:9100/healthz` |
| `--api-url <url>` | `http://127.0.0.1:9101` |

### sequencer stop

Stops the daemon this CLI started. There is no pid flag. A missing or dead pid file is an error (a dead pid is cleared).

### sequencer register

`POST /v1/processes`. The identity is a Process state Type ID stored by `process state create`. One stored identity is selected automatically. More than one requires `--state-type-id`.

| Option | Role |
| --- | --- |
| `--state-type-id <hex>` | Stored Process state TYPE_ID (script hash or args). |
| `--sequencer-url <url>` | Registry origin. Otherwise `config.sequencerUrl`, otherwise `http://127.0.0.1:9101`. |
| `--code-type-id-args <hex>` | Process code TYPE_ID args when the store does not have them. |
| `--code-type-id <hex>` | Process code TYPE_ID script hash. |

### sequencer unregister

`DELETE /v1/processes/<identity_type_hash>`. Identity selection matches register.

| Option | Role |
| --- | --- |
| `--state-type-id <hex>` | Stored Process state TYPE_ID (script hash or args). |
| `--sequencer-url <url>` | Same default as register. |

`--sequencer-url` belongs to register and unregister. Point `sequencer status` at another daemon with `--health-url` and `--api-url`. `sequencer start` binds with `--api-bind` and `--health-bind`.

## Doctor

```bash
cid doctor
cid doctor --json
```

Checks the config file, `cidLock`, whether `processTypeHash` is set, package resolution for `@ckb-cid/intention` and `@ckb-cid/cli`, the `cid` bin entry, the embedded `ckb-cinnabar` binary, whether `ckb-cli` is on `PATH`, and RPC reachability (`get_tip_block_number` on `rpcUrl`). A sequencer does not have to be running. A missing config file, an unreachable RPC, and a missing `ckb-cli` are reported and still leave exit status 0 when the two packages resolve and the embedded Cinnabar binary runs. Exit status 1 means one of those packages could not be resolved or the embedded Cinnabar binary is missing or failed `--help`.

`processTypeHash` is optional for doctor and required for `intention encode` / `intention send` unless you pass `--process-type-hash`.
