# CID CLI

`cid` is the command-line tool for [Common Intention Dispatch (CID)](https://github.com/CKBCID/ckb-common-intention-dispatcher) on CKB. Use it to build a **Process**, submit an **Intention**, or run a **sequencer**.

<picture>
  <source media="(max-width: 680px)" srcset="docs/capabilities-mobile.svg">
  <img src="docs/capabilities.svg" alt="Use cid to create and deploy a Process, create its state cell, run a sequencer, encode an Intention, send it on testnet, track its status, and check your setup.">
</picture>

[Try it offline](#encode-an-intention-offline) · [Build a Process](#build-a-process) · [Run a sequencer](#run-a-sequencer) · [Send on testnet](#send-and-track-an-intention) · [Command reference](packages/cli/README.md)

A **Process** defines how to handle requests and update its state on CKB. A user submits a request by locking CKB in an **Intention** cell with a payload for that Process. A **sequencer** runs the Process to assemble and submit transactions for CKB to validate. It needs no user signing keys.

## Install

With Node.js 18 or later, install the [npm package](https://www.npmjs.com/package/@ckb-cid/cli) and check the available commands.

```bash
npm install -g @ckb-cid/cli
cid --version
cid --help
```

For any subcommand in the diagram, add `--help` to see its arguments. Try `cid process state create --help`.

## Encode an Intention offline

This example uses a fictional Process and user lock. You can run it from any directory without a node, wallet, private key, or testnet CKB.

```bash
DEMO=$(mktemp -d)
cat > "$DEMO/config.yaml" <<'YAML'
network: testnet
processTypeHash: "0x0000000000000000000000000000000000000000000000000000000000000042"
YAML

cat > "$DEMO/user-lock.json" <<'JSON'
{
  "code_hash": "0x1111111111111111111111111111111111111111111111111111111111111111",
  "hash_type": "type",
  "args": "0xaabb"
}
JSON

cid --config "$DEMO/config.yaml" --json intention encode \
  --user-lock "$DEMO/user-lock.json" \
  --payload-hex 0xabcd
```

Look for `"ok": true` and `"output": "lock-args"`. The first 32 bytes of `lockArgs` are the Process state ID ending in `0042`. The remaining bytes encode the version, the user's refund lock, and the payload. Add `--output unsigned-tx` to get a transaction skeleton for a wallet to fund and sign.

For a real request, use the payload format your Process expects. The CLI copies your bytes unchanged. `--plugin` only sets a label. For example, a Spore blindbox app can use [`@ckb-cid/payload-blindbox`](packages/payload-blindbox/README.md) to prepare the bytes.

## Choose a Process on testnet

If a Process operator has given you a **state ID** and a valid payload, you can [send an Intention](#send-and-track-an-intention) directly. To run your own Process, [build it](#build-a-process) and create its first state cell.

The state ID connects the user, contract, and sequencer. Each instance has its own state cell, even when several instances share the same code.

| Value | What it identifies | Where to use it |
| --- | --- | --- |
| State cell `TYPE_ID` script hash | A particular Process instance | `processTypeHash`, `--process-type-hash`, and `sequencer register --state-type-id` |
| Code cell `TYPE_ID` script hash | The deployed Process executable | Deployment records and code migrations |
| `cidLock.codeHash` | The CID lock that guards Intention cells | CLI configuration for the chosen network |

Use [examples/config.yaml](examples/config.yaml) as a starting point. The CLI looks for `--config <path>`, then `CID_CONFIG`, then `~/.cid/config.yaml`. With no file it defaults to testnet. If you set `cidLockDep`, check that it points to the live CID code cell after any migration.

```bash
cid doctor --json
```

Inspect the individual checks for the RPC and config. An unreachable RPC can still produce exit code 0. You can run `doctor` without a sequencer. See [network selection](packages/cli/README.md#global-options) for how each command uses `--network`.

## Build a Process

Install Rust with `rustup`. You also need Make and a version of Clang that can target RISC-V (tested with Clang 16). The build prepares the `riscv64imac-unknown-none-elf` target if needed.

```bash
cid process new demo-process
cd demo-process
cargo test -p demo-process-policy
cid process build
```

Edit the rules in `crates/demo-process-policy/` and the contract in `contracts/demo_process/`. The generated `AGENTS.md` describes the SSRI methods. The compiled contract is `build/release/demo_process`.

> **Build note for CLI 0.1.7**
>
> If Rust reports `E0382` for a moved `inputs` value in `contracts/demo_process/src/ssri.rs`, change the first `.inputs(inputs.pack())` inside `let sized` to `.inputs(inputs.clone().pack())`. Leave the final packing call unchanged and rerun `cid process build`.

`process new` requires a new or empty directory. In an existing project, use [`cid process init`](packages/cli/README.md#process-init) to add missing files. Running it without a TTY or with `--json` accepts all proposed changes.

## Deploy and create a state cell

**Both deployment and state creation broadcast transactions.** Install [`ckb-cinnabar`](https://github.com/ashuralyk/ckb-cinnabar) and [`ckb-cli`](https://github.com/nervosnetwork/ckb-cli/releases), and fund a testnet payer account in `ckb-cli`. State creation also uses the [embedded CKB-VM](packages/cli/native/SUPPORTED.md), shipped for Linux x64 and macOS arm64.

From the Process directory, deploy the code with its default Type ID and inspect the local deployment record.

```bash
cid --network testnet process deploy --contract demo_process --tag v0.1.0
cid process list --network-filter testnet
```

`list` reads local records, including spent cells. Wait until the deployment is confirmed on-chain. Keep the matching local build in place so the CLI can run `Process.init_state` to generate the initial state.

```bash
cid --network testnet process state create --contract demo_process --tag v0.1.0
```

Copy the **`type id`** value (`typeId` in JSON) from the result. The separate `type id args` field contains the script arguments. Once the state transaction confirms, run the following command and paste the hash at the prompt.

```bash
printf 'Process state ID > ' && read -r STATE_TYPE_ID &&
cid process state show "$STATE_TYPE_ID"
```

The CLI stores identities in `~/.ckb-cli/cid/state-type-ids.json`. Set `CKB_CLI_HOME` to change the base directory. If submission is uncertain, check the transaction hash on testnet before retrying. For later code upgrades, [`cid process migrate`](packages/cli/README.md#process-migrate) keeps the code Type ID by default.

## Run a sequencer

Save the [backend configuration template](https://github.com/CKBCID/ckb-cid-backend-server/blob/main/examples/cid.network.toml.example) as `cid.toml` and fill in the testnet values. Use the CID lock **code cell's** Type ID arguments for `[cid_lock].type_id_args`. Its derived hash must match `cidLock.codeHash` in the CLI configuration.

In a separate terminal with no signing keys in its environment, install the [keyless backend](https://github.com/CKBCID/ckb-cid-backend-server). Start it in the foreground from the directory containing `cid.toml`.

```bash
cargo install --git https://github.com/CKBCID/ckb-cid-backend-server --locked --bin cid-backend-daemon
cid --network testnet sequencer start --daemon-config ./cid.toml
```

Back in the shell where you set `STATE_TYPE_ID`, check the daemon and register the locally stored Process.

```bash
cid sequencer status
cid sequencer register --state-type-id "$STATE_TYPE_ID"
```

The registry defaults to `http://127.0.0.1:9101`. To use another registry, pass `--sequencer-url` to `register` or `unregister`. When finished, run `cid sequencer unregister --state-type-id "$STATE_TYPE_ID"` and `cid sequencer stop`. The stop command targets only the daemon started by this CLI.

## Send and track an Intention

**`intention send` signs and broadcasts a testnet-only transaction.** It creates a pure CKB Intention cell with empty data. The defaults are 600 CKB of capacity and a fee of 100,000 shannons. Allow enough CKB for change and use an RPC with indexer support (`get_cells`).

1. Set `STATE_TYPE_ID` to the real Process state script hash and `PAYLOAD_HEX` to a valid, `0x`-prefixed payload for that Process. Discard the fictional inputs from the offline example.
2. Supply a funded testnet account's 32-byte hex key through `CID_INTENTION_PRIVKEY` only for the sending process. Keep it out of command arguments, files, shell history, and the sequencer environment. The signer supplies the default refund lock.
3. Capture the transaction hash and query its first output.

```bash
TX_HASH=$(cid --network testnet intention send \
  --process-type-hash "$STATE_TYPE_ID" \
  --payload-hex "$PAYLOAD_HEX") &&
cid --network testnet --json intention status "${TX_HASH}#0"
```

Repeat the **status command alone** to refresh the result. `pending` means the transaction is awaiting confirmation. `live` means the cell is still unspent. `spent_unknown` means you need the spending transaction to distinguish settlement from a refund or timeout. The [status reference](packages/cli/README.md#intention-status) also covers output selection and other results.

## Develop from source

From the root of this repository, use pnpm 9.15.0 and the [Rust toolchain for the VM](packages/ssri-ckb-vm/rust-toolchain.toml).

```bash
pnpm install --frozen-lockfile
pnpm build
pnpm cid --help
pnpm test
```

The build compiles the native VM for the current host. To run commands with paths relative to the repository root, use `node packages/cli/bin/cid.js` after building.

| Package | Responsibility |
| --- | --- |
| [`@ckb-cid/cli`](packages/cli/README.md) | The `cid` binary and full command reference |
| [`@ckb-cid/ssri-ckb-vm`](packages/ssri-ckb-vm/) | Native host for `Process.init_state` |
| [`@ckb-cid/intention`](packages/intention/README.md) | Molecule encoding for `CidArgs` and `CidEntry` |
| [`@ckb-cid/intention-ccc`](packages/intention-ccc/README.md) | Browser and Node.js SDK for building and sending Intentions |
| [`@ckb-cid/payload-blindbox`](packages/payload-blindbox/README.md) | Spore blindbox payload encoder |

See [PUBLISHING.md](PUBLISHING.md) for release instructions.
