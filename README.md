# CID CLI

Use `cid` to build and deploy a **Process** for [Common Intention Dispatch (CID)](https://github.com/CKBCID/ckb-common-intention-dispatcher) on CKB. A Process defines which user requests to accept, how to update its state and what CKB must verify. Users send those requests as **Intentions** from your frontend.

[1. Build and deploy a Process](#1-build-and-deploy-a-process) · [2. Run the sequencer](#2-run-the-sequencer-and-register-your-process) · [3. Connect your frontend](#3-connect-your-frontend-with-the-typescript-sdk)

<picture>
  <source media="(max-width: 680px)" srcset="docs/process-flow-mobile.svg">
  <img src="docs/process-flow.svg" alt="Build and deploy a Process with your AI agent. Create its state cell, then use the same state ID for sequencer registration and the frontend SDK’s processTypeHash.">
</picture>

## 1. Build and deploy a Process

### Create the project

Start in **terminal A** with Node.js 22.19, npm, Git, Rust via [rustup](https://rustup.rs/), Make and a RISC-V capable Clang (tested with Clang 16). The commands below use CKB Testnet. You can develop and build locally without a wallet.

```bash
npm install -g @ckb-cid/cli@0.1.10
cid --version
cid process state create --help
cid doctor
```

Confirm `cid --version` prints `0.1.10` (or newer). `@ckb-cid/cli@0.1.8` was published before `process state create --payer-address` and the embedded `ckb-cinnabar` ship, and its `deploy --help` already listed `--payer-address`, so that check alone cannot tell 0.1.8 from 0.1.10. On a current release, `cid process state create --help` must list `--payer-address`, and `cid doctor` must report `ok  embedded_cinnabar:` with an embedded path (not a missing binary). Soft `!!` lines for a missing config file, unreachable RPC, or missing `ckb-cli` are fine at this step.

<details>
<summary>If the version is older than 0.1.10, use the CLI from this checkout</summary>

With pnpm 9, run these commands from the root of the [cid-cli repository](https://github.com/CKBCID/cid-cli). The shell function uses the local build from any directory in terminal A.

```bash
pnpm install --frozen-lockfile
pnpm --filter '@ckb-cid/cli...' exec tsc -p tsconfig.json
CID_CLI_JS="$PWD/packages/cli/bin/cid.js"
cid() { node "$CID_CLI_JS" "$@"; }
cid --version
cid process state create --help
cid doctor
```

</details>

Create a Process in your usual projects directory.

```bash
cid process new my-process
cd my-process
```

`my-process/` is a Rust workspace with sample logic, tests and an `AGENTS.md` guide. Open this directory in your preferred AI coding agent. If it reads `CLAUDE.md`, run `cp AGENTS.md CLAUDE.md` in the new workspace.

| Where to work | What to define |
| --- | --- |
| `crates/my-process-policy/src/lib.rs` | Shared rules for valid requests and tests for the boundaries. |
| `contracts/my_process/src/ssri.rs` | `Process.init_state` sets the initial data. `Process.handle` selects Intentions and `Process.assemble` builds the transaction. |
| `contracts/my_process/src/verify.rs` | Checks CKB must enforce on the transaction’s inputs, outputs and state changes. |

### Develop the rules with your AI agent

Replace the bracketed lines with your requirements. Give the agent one valid request and one that must fail, so you can check the result before deploying.

```text
Read AGENTS.md. Explain which starter behavior to keep and which to replace.

User action and payload fields: [fields, types, units and encoding]
Initial state: [what to store before the first request]
Valid request: [input, expected outputs and next state]
Invalid request: [input, reason and expected handling]

Write tests first. Implement the shared policy, state initialization,
request selection, transaction assembly and on-chain verification.
Show how verification rejects an invalid transaction even if it bypasses the UI.

Provide a TypeScript encodeRequest(input) function returning Uint8Array.
Use the same test input in Rust and TypeScript and compare the encoded bytes.
Run the tests and build. Show the diff and results. Leave wallet access,
signing and deployment to me.
```

Review the diff and check that the Process decodes exactly the bytes produced by `encodeRequest`. Save the encoder for your frontend. Run the following from the project root.

```bash
cargo test -p my-process-policy
cid process build
```

The tests exercise your rules. The build produces **`build/release/my_process`**, the RISC-V executable you will deploy.

Projects generated from the [Process template in this checkout](packages/cli/templates/process/README.md#build-and-test) also include a root Makefile. In those projects, `make prepare` installs the Rust target and `make check` runs both steps above.

> **CLI 0.1.7** — If Rust reports `E0382` for moved `inputs` in `contracts/my_process/src/ssri.rs`, change only the first `.inputs(inputs.pack())` inside `let sized` to `.inputs(inputs.clone().pack())` and rebuild.

### Deploy the code and create an instance

Use Linux x64 or macOS arm64 for [state creation](packages/cli/native/SUPPORTED.md). Install [ckb-cli v2](https://github.com/nervosnetwork/ckb-cli/releases) on your PATH. `@ckb-cid/cli` ships an embedded `ckb-cinnabar` for those platforms, so a separate Cinnabar install is not required.

```bash
ckb-cli account list
printf 'network: testnet\nrpcUrl: https://testnet.ckb.dev/rpc\n' > cid.yaml
export CID_CONFIG="$PWD/cid.yaml"
```

Choose a standard secp256k1 account from the list (`ckb-cli account new` creates one). Fund its `ckt1…` address with [testnet CKB](https://faucet.nervos.org/). Budget roughly one CKB per byte of the executable, plus cell overhead, state capacity, change and fees.

**Deployment and state creation each sign and broadcast a testnet transaction.** Deployment requires `--payer-address` to select the account that signs and pays. State creation uses `--payer-address` when you pass it, and otherwise pays from the deployed contract's `contract_owner_address`.

The payer owns the code cell by default. To give another account control over upgrades, set `OWNER_ADDRESS` to its testnet address and append `--contract-owner-address "$OWNER_ADDRESS"` to the command below. Choose an owner that can sign future migrations with `ckb-cli`.

```bash
printf 'Payer testnet address > ' && read -r PAYER_ADDRESS &&
cid --network testnet process deploy --contract my_process --tag v0.1.0 \
  --payer-address "$PAYER_ADDRESS"
```

Check `payer_address` and `contract_owner_address` in `deployment/testnet/my_process.json` and wait for the deployment transaction to [confirm](https://pudge.explorer.nervos.org/). Keep the binary in place. Reuse the tag to create a state cell initialized by `Process.init_state`.

`process state create` defaults `--payer-address` to the deployed contract's `contract_owner_address`. Omit the flag to pay from that owner, or pass a funded `ckt1…` account that should pay for the state cell and fees.

```bash
cid --network testnet process state create --contract my_process --tag v0.1.0
```

To pay from a different account:

```bash
cid --network testnet process state create --contract my_process --tag v0.1.0 \
  --payer-address "$PAYER_ADDRESS"
```

Copy the full **`type id`** (`typeId` in JSON). This is the state cell’s TYPE_ID script hash. Choose the field labeled `type id` and leave `type id args` alone. Each instance gets its own ID, even when several instances share the same deployed code.

After the state transaction confirms, paste the ID at the prompt and verify the returned state. Keep terminal A open.

```bash
printf 'Process state ID > ' && read -r STATE_TYPE_ID &&
cid --network testnet process state show "$STATE_TYPE_ID"
```

## 2. Run the sequencer and register your Process

The sequencer finds Intentions for registered instances, runs the Process and submits the assembled transactions for CKB to verify. It needs no signing keys.

### Start the service

Open **terminal B** in `my-process/`. The CLI reads `cid.yaml`. The daemon reads `cid.toml`. The fixed values below identify the testnet and its shared CID lock. Keep your Process state ID for registration.

```bash
cargo install --git https://github.com/CKBCID/ckb-cid-backend-server --locked --bin cid-backend-daemon
cat > cid.toml <<'TOML'
[network]
name = "ckb-testnet"
genesis_hash = "0x10639e0895502b5688a6be8cf69460d76541bfa4821629d86d62ba0aae3f9606"
validate_genesis = true

[rpc]
url = "https://testnet.ckb.dev/rpc"

[cid_lock]
type_id_args = "0xdfe0a1416c7373e8aaae5257445e940b6ff08e9cbc62ebca8541d28997370f25"
type_id = "0xf3f8a56c2594030f99f05b09ff1b6a1b07e6e07ed04309c1c4e246561faad326"
TOML
cid --config ./cid.yaml --network testnet sequencer start --daemon-config ./cid.toml
```

Wait for `genesis.verified` and `registry.api.listen`. Leave this terminal running.

### Register the instance

Return to **terminal A**. Registration uses the local record from `state create`, so keep the same `CKB_CLI_HOME`. Check that both health and API return 200, then register the ID you saved.

```bash
cid sequencer status
cid sequencer register --state-type-id "$STATE_TYPE_ID"
curl -fsS "http://127.0.0.1:9101/v1/processes/$STATE_TYPE_ID"
```

The registry should return your instance. Keep the registry on localhost. Your frontend sends Intentions through the user’s wallet and does not need access to this API.

## 3. Connect your frontend with the TypeScript SDK

In your existing frontend, install the [CID SDK](packages/intention-ccc/README.md). Target ES2022 and connect a [CCC wallet](https://docs.ckbccc.com/en/docs/guides/connect-wallets) on CKB Testnet.

```bash
npm install @ckb-cid/intention-ccc
```

For a transaction review screen, use the [unsigned builders](packages/intention-ccc/README.md#7-review-an-unsigned-transaction) in SDK 0.1.1 or later.

Use your app’s existing wallet connection. In React with `@ckb-ccc/connector-react`, call `ccc.useSigner()` inside a component under `ccc.Provider`. If there is no signer yet, use `open` from `ccc.useCcc()` to show the wallet selector.

| Input | Where it comes from |
| --- | --- |
| `signer` | The connected wallet’s CCC signer. The wallet handles signing. |
| `processTypeHash` | The **same state ID** you passed to `sequencer register --state-type-id`. |
| `payload` | `encodeRequest(formValues)` from step 1. The SDK passes these bytes to your Process unchanged. |
| `capacity` | The amount to lock in shannons as a `bigint`. One CKB equals 100,000,000 shannons. |

### Resolve the CID lock and submit an Intention

Add the following helper to `src/cid.ts`. Set `processTypeHash` to your instance’s public ID. The helper uses the CID lock arguments from `cid.toml` to find the current code cell, so you can use it across CID code migrations that preserve the Type ID.

```ts
import {
  ccc, DEFAULT_TESTNET_CID_LOCK, estimateIntentionCost, sendIntention,
  type CidConfig,
} from "@ckb-cid/intention-ccc"

const processTypeHash = "PASTE_YOUR_PROCESS_STATE_ID"
const genesis = "0x10639e0895502b5688a6be8cf69460d76541bfa4821629d86d62ba0aae3f9606"
const lockArgs = "0xdfe0a1416c7373e8aaae5257445e940b6ff08e9cbc62ebca8541d28997370f25"

async function testnetConfig(client: ccc.Client): Promise<CidConfig> {
  if ((await client.getHeaderByNumberNoCache(0))?.hash !== genesis) {
    throw Error("Switch your wallet to CKB Testnet")
  }
  const type = await ccc.Script.fromKnownScript(client, ccc.KnownScript.TypeId, lockArgs)
  const code = await client.findSingletonCellByType(type, false)
  const live = code && await client.getCellLive(code.outPoint, false, true)
  if (live?.cellOutput.type?.hash() !== DEFAULT_TESTNET_CID_LOCK.codeHash) {
    throw Error("Check the CID lock deployment and your RPC indexer")
  }
  const { txHash, index } = live.outPoint
  return {
    cidLock: DEFAULT_TESTNET_CID_LOCK,
    cidLockDep: { outPoint: { txHash, index: Number(index) }, depType: "code" },
  }
}

export async function submitRequest(
  signer: ccc.Signer, payload: Uint8Array, capacity: bigint,
) {
  const config = await testnetConfig(signer.client)
  const args = [signer, config, processTypeHash, payload, capacity] as const
  const from = await signer.getRecommendedAddress()
  const total = await estimateIntentionCost(...args)
  const review = [
    "CKB Testnet", from, processTypeHash,
    `Lock ${ccc.fixedPointToString(capacity)} CKB`,
    `Estimated total ${ccc.fixedPointToString(total)} CKB`,
  ].join("\n")
  if (!window.confirm(review)) return
  if (from !== await signer.getRecommendedAddress()) throw Error("Account changed")
  return sendIntention(...args)
}
```

### Wire up your form

Import `submitRequest` from `./cid` and your `encodeRequest` function. Validate the form against your Process rules, show the request to the user and disable repeat submissions while the wallet is open. In the submit handler for a pure CKB request, pass the validated capacity in shannons.

```ts
const payload = encodeRequest(formValues)
const result = await submitRequest(signer, payload, capacity)
if (result) {
  const { txHash, intentionOutPoint } = result
  const requestId = `${txHash}#${intentionOutPoint.index}`
  console.log("Intention submitted", requestId)
}
```

The estimate includes fees. Approval opens the wallet to sign and broadcast. Save the transaction hash and output index to track the submitted Intention. Use [`getIntention`](packages/intention-ccc/README.md#query-functions) to check it without sending again. A live cell is still waiting for processing. Verify the spending transaction’s outputs against your Process rules before showing success.

---

For diagnostics, offline encoding, CLI submission and upgrades, see the [command reference](packages/cli/README.md) or run `cid --help`.

## Video walkthrough

When following the video, add `--payer-address` to the [deployment command](#deploy-the-code-and-create-an-instance). State creation can omit `--payer-address` and pay from the deployed contract owner. The recording predates the explicit deployment payer.

[![Play the CID CLI walkthrough on Google Drive](docs/cid-cli-walkthrough.png)](https://drive.google.com/file/d/1IovM8CtnkQ6wM_jVmBaOJRctFus_HAUF/view?usp=drivesdk)

[Watch on Google Drive](https://drive.google.com/file/d/1IovM8CtnkQ6wM_jVmBaOJRctFus_HAUF/view?usp=drivesdk) · 3:06 · English narration with English and Chinese subtitles
