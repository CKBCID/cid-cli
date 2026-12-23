# CID CLI

Build a **Sponsor** button for Mina’s open-source project on CKB Testnet. A supporter enters 600 CKB, reviews the total in your app and signs in their wallet. Your app then follows the payment from a locked request to a verified payout.

[Start with an AI agent](#1-create-the-sponsor-project) · [Deploy](#3-deploy-the-contract-on-testnet) · [Connect React](#6-connect-the-button-to-your-process) · [Try offline](#encode-an-intention-offline) · [CLI reference](packages/cli/README.md)

<picture>
  <source media="(max-width: 680px)" srcset="docs/sponsor-mobile.svg">
  <img src="docs/sponsor.svg" alt="An AI agent helps you cap sponsorships, test and deploy a Process. Its state ID connects the sequencer and React app. A supporter signs a 600 CKB Intention for Mina. The sequencer builds the payment and CKB verifies it.">
</picture>

[Common Intention Dispatch (CID)](https://github.com/CKBCID/ckb-common-intention-dispatcher) separates what a user requests from how an app fulfills it. `cid` is the CLI you use to build and operate that app.

| Part | In Mina’s app |
| --- | --- |
| **Process** | Your Rust code chooses valid sponsorships and checks that each payout goes to the requested recipient. A state cell identifies one running instance. |
| **Intention** | A supporter locks CKB in a cell for that instance. Its payload says who should receive the CKB. |
| **Sequencer** | A service runs your Process, assembles a payment and submits it for CKB to verify. It needs no user keys. |

**You can stop after step 2 without a wallet.** Steps 3–5 set up your own instance on testnet. If someone already runs this sponsor Process, ask them for its state ID and accepted amounts, then [start with the frontend](#6-connect-the-button-to-your-process).

## 1. Create the sponsor project

Use Bash or zsh, Node.js 22.19, npm, Git, Rust via [rustup](https://rustup.rs/), Make and a RISC-V capable Clang (tested with Clang 16). The walkthrough pins the [CLI](https://www.npmjs.com/package/@ckb-cid/cli) so your scaffold matches the examples.

```bash
npm install -g @ckb-cid/cli@0.1.7
cid --version
cid process new sponsor
cd sponsor
cargo test -p sponsor-policy
```

You now have a 16-file Rust starter and 12 passing policy tests. The starter already pays the full amount to a beneficiary specified in the payload. It accepts pure CKB deposits of **at least 600 CKB**. Mina wants a **1,000 CKB maximum per sponsorship**. The first test you’ll add exposes the gap at 1,001 CKB.

| Open this file | What to look for |
| --- | --- |
| `AGENTS.md` | Project layout, methods the sequencer can call and how to build. If your agent reads `CLAUDE.md`, run `cp AGENTS.md CLAUDE.md` in this new folder. |
| `crates/sponsor-policy/src/lib.rs` | Shared eligibility rules and tests. Start here for the cap. |
| `contracts/sponsor/src/ssri.rs` | `Process.handle` selects requests, `Process.assemble` builds the payment and `Process.init_state` supplies initial state data. |
| `contracts/sponsor/src/verify.rs` | The on-chain checks on state transitions and payouts. |

## 2. Develop the rule with your agent

Open the **sponsor** folder in your preferred coding agent. Give it the business rule and a way to demonstrate that the rule works. Paste this prompt.

```text
Read AGENTS.md. Work only in this project. Do not access wallets or keys,
deploy, sign or broadcast. Show me how handle, assemble and Verify use
the shared policy before changing code.

For each pure CKB Intention, keep the 600 CKB minimum and add a 1,000 CKB
maximum, inclusive. Compare capacity in shannons (1 CKB = 100,000,000).
Preserve the beneficiary lock-script payload, refunds and xUDT behavior.

First add four classification tests for 599, 600, 1,000 and 1,001 CKB.
Show the failure at 1,001. Also check one shannon above the cap.
Then update ckb_deposit_capacity_ok and classification in sponsor-policy.
Map a distinct over-limit reason in classify.rs and main.rs. Keep the
off-chain selection and on-chain verification consistent.

Run cargo test -p sponsor-policy and cid process build. Show me the diff,
test results and path to the compiled contract. Stop for my review.
```

Review the diff. For a pure CKB request the shared check should be equivalent to `(60_000_000_000..=100_000_000_000).contains(&capacity)`. The policy must still work when someone bypasses your form. Other clients can create out-of-range Intentions, but this Process skips them. Skipped requests do not automatically refund.

```bash
cargo test -p sponsor-policy
cid process build
wc -c < build/release/sponsor
```

Expect 599 and 1,001 to fail **eligibility** and 600 and 1,000 to pass. With four new tests, all **16 tests** should pass. The build prepares the RISC-V target and writes **`build/release/sponsor`**. The last command prints its size in bytes for estimating deployment capacity.

> **CLI 0.1.7 build fix** — If Rust reports `E0382` for moved `inputs` in `contracts/sponsor/src/ssri.rs`, change only the first `.inputs(inputs.pack())` inside `let sized` to `.inputs(inputs.clone().pack())`. Keep the final packing call intact and rerun the build.

## 3. Deploy the contract on testnet

Use Linux x64 or macOS arm64 for the [embedded VM](packages/cli/native/SUPPORTED.md) in step 4. Install [ckb-cli v2](https://github.com/nervosnetwork/ckb-cli/releases) on your PATH. In **terminal A**, stay in `sponsor/`.

```bash
cargo install --git https://github.com/ashuralyk/ckb-cinnabar --locked
ckb-cli account list
printf 'network: testnet\nrpcUrl: https://testnet.ckb.dev/rpc\n' > cid.yaml
export CID_CONFIG="$PWD/cid.yaml"
cid doctor --json
```

- If the list is empty, run `ckb-cli account new`. Use a dedicated standard secp256k1 testnet account. Check the **first account with a key** in the list, since the CLI selects it as payer. Fund its `ckt1…` address with testnet CKB from the [Pudge faucet](https://faucet.nervos.org/).
- Budget roughly one CKB per byte of contract code **plus** cell overhead, the state cell, fees and change. Our build was 172,496 bytes. The 600 CKB sponsorship is a separate user payment.
- Check the `rpc` entry in `doctor` for a reachable testnet endpoint, even if the command exits successfully. Look for `chain=ckb_testnet`. A missing `process_type_hash` is expected here. Use an RPC with indexer support (`get_cells`).

**Deploy and state creation both sign and broadcast testnet transactions.** Run these yourself after reviewing the code. Keep the same working directory and `CKB_CLI_HOME` through step 5.

```bash
cid --network testnet process deploy --contract sponsor --tag v0.1.0
cid process list --contract sponsor --network-filter testnet
```

The deployment writes `deployment/testnet/sponsor.json`. Find the row for `sponsor` and **`v0.1.0`**. The tag selects the exact version for the next command. `list` reads local records, including spent cells. Check the deployment transaction hash in the [CKB testnet explorer](https://pudge.explorer.nervos.org/) and wait for confirmation before continuing.

## 4. Create a state cell and save its ID

Keep the matching binary in place. The CLI checks the live deployment and runs `Process.init_state` to initialize this instance. Empty state data is expected for this starter.

```bash
cid --network testnet process state create --contract sponsor --tag v0.1.0
```

Save the transaction hash and copy the full **`type id`** (`typeId` in JSON). This is the state cell’s TYPE_ID **script hash**. It stays with the instance as its state changes. Wait for confirmation, then paste the hash at the prompt.

```bash
printf 'Process state ID > ' && read -r STATE_TYPE_ID &&
cid --network testnet process state show "$STATE_TYPE_ID"
```

Check that the first line shows the ID you copied. The CLI also saves the instance in `~/.ckb-cli/cid/state-type-ids.json` by default. If submission was uncertain, look up its transaction hash before retrying.

| Value | Use |
| --- | --- |
| State `type id` | Pass this same hash to `sequencer register`, `intention send` and the SDK’s `processTypeHash`. |
| State `type id args` | Arguments inside the state’s TYPE_ID script. Keep these separate from its script hash. |
| Process code Type ID | Identifies the deployed Rust executable. Multiple instances can share this code. |
| CID lock code outpoint | Locates the shared CID lock dependency for the wallet. Step 6 looks this up. |

## 5. Run the sequencer

Open **terminal B** in the same `sponsor/` directory with no signing keys in its environment. The CLI reads YAML. The daemon reads TOML. The fixed arguments below identify the public testnet **CID lock code**, shared by all instances using this lock.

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

Wait for `genesis.verified` and `registry.api.listen`. Leave this terminal running. Back in **terminal A**, check that both the health endpoint on port 9100 and registry on 9101 respond, then register your instance.

```bash
cid sequencer status
cid sequencer register --state-type-id "$STATE_TYPE_ID"
curl -fsS "http://127.0.0.1:9101/v1/processes/$STATE_TYPE_ID"
```

Look for the matching identity in the registry. The sequencer can now find requests for your Process. Keep the registry on localhost.

## 6. Connect the button to your Process

Use the [TypeScript SDK](packages/intention-ccc/README.md) and a CCC wallet connector in your React app. For a new app, run these commands in terminal A from `sponsor/`. For an existing React TypeScript app, run just the last command in its root. Use an ES2022 target. If you skipped deployment, install `@ckb-cid/cli@0.1.7` as in step 1. The CLI defaults to testnet when no configuration file is present.

```bash
npm create vite@7.1.3 web -- --template react-ts --no-interactive
cd web
npm install @ckb-cid/intention-ccc@0.1.0 @ckb-ccc/connector-react@2.3.3 @ckb-ccc/core@1.25.1
```

### Find the live CID code cell

A wallet needs the **current** location of the CID lock code. In the web project, use the TYPE_ID arguments from `cid.toml`. The CLI’s `state show` also supports exact lookup by TYPE_ID arguments. This reads the testnet indexer, checks the lock identity and writes just its transaction hash and output index to `src/cid-lock.json`.

```bash
CID_ARGS=0xdfe0a1416c7373e8aaae5257445e940b6ff08e9cbc62ebca8541d28997370f25
cid --network testnet --json process state show "$CID_ARGS" | node -e '
  const fs = require("node:fs")
  const { typeId, outPoint } = JSON.parse(fs.readFileSync(0, "utf8"))
  if (typeId !== "0xf3f8a56c2594030f99f05b09ff1b6a1b07e6e07ed04309c1c4e246561faad326")
    throw Error("Unexpected testnet CID lock")
  const dep = { txHash: outPoint.tx_hash, index: Number(outPoint.index) }
  fs.writeFileSync("src/cid-lock.json", JSON.stringify(dep) + "\n")
  console.log(dep)
'
```

After a CID lock code migration, repeat the lookup and rebuild your app.

<details>
<summary>Optional · Send a separate 600 CKB test to yourself with the CLI</summary>

This checks the Process before wiring up the button. Skip it if you want to sign only through the browser. Use a separate shell in `web/` with a testnet CLI config. Prepare a dedicated test account with about 700 pure testnet CKB for capacity, fee and change.

Enter your own testnet **recipient address** at the prompt. The payload for this Process is the serialized recipient lock script. The amount travels separately in shannons. The CLI derives the refund lock from the sender.

```bash
printf 'Process state ID > ' && read -r STATE_TYPE_ID
printf 'My test address > ' && read -r MY_ADDRESS
MY_LOCK_HEX=$(node --input-type=module - "$MY_ADDRESS" <<'JS'
import { ccc } from "@ckb-ccc/core"
const owner = ccc.ClientPublicTestnet.open()
try {
  const { script } = await ccc.Address.fromString(process.argv[2], owner.value)
  console.log(ccc.hexFrom(script.toBytes()))
} finally {
  await owner.dispose()
}
JS
)
printf '%s\n' "$MY_LOCK_HEX"
```

Check for a nonempty `0x…` payload. The next command **signs and broadcasts immediately**. At the hidden prompt enter only the disposable test account’s 32-byte hex private key. The subshell limits `CID_INTENTION_PRIVKEY` to the send step. Keep keys out of command arguments, files, your agent, the sequencer and the browser app.

```bash
TX_HASH=$(
  printf 'Testnet sender key > ' >&2
  read -r -s CID_INTENTION_PRIVKEY || exit 1
  export CID_INTENTION_PRIVKEY
  cid --network testnet intention send \
    --process-type-hash "$STATE_TYPE_ID" \
    --payload-hex "$MY_LOCK_HEX" \
    --capacity 60000000000
) && printf '\n%s\n' "$TX_HASH"
```

Save the returned transaction hash. Repeat **only this query** to follow its first output.

```bash
cid --network testnet intention status "${TX_HASH}#0"
```

`pending` means awaiting confirmation. `live` means the cell remains unspent. For `spent_unknown`, inspect the spending transaction to distinguish payment from refund or timeout. This test has its own transaction hash. Continue with your original Process state ID in React.

</details>

### Add the React form

Replace `src/App.tsx` with the following component. Set `recipient` to a verified, full `ckt1…` address you control for Mina’s role and `processTypeHash` to **the state ID from step 4**. These are public values. If your app already has a `ccc.Provider`, mount `<Sponsor />` inside it.

The SDK receives the signer, lock config, state ID, **recipient script bytes** and **amount in shannons**. `script.toBytes()` serializes the lock in Molecule format. The signer supplies the separate refund lock. This starter lets the sender choose the beneficiary. The page supplies Mina’s address. To enforce a fixed beneficiary across all clients, add that rule to the Process as well.

```tsx
import { useState } from "react"
import { ccc } from "@ckb-ccc/connector-react"
import outPoint from "./cid-lock.json"
import {
  DEFAULT_TESTNET_CID_LOCK, estimateIntentionCost, getIntention, sendIntention,
  type CidConfig, type SendIntentionResult,
} from "@ckb-cid/intention-ccc"

const testnet = "0x10639e0895502b5688a6be8cf69460d76541bfa4821629d86d62ba0aae3f9606"
const recipient = "PASTE_MINAS_TESTNET_ADDRESS"
const processTypeHash = "PASTE_STATE_TYPE_ID"
const config: CidConfig = {
  cidLock: DEFAULT_TESTNET_CID_LOCK,
  cidLockDep: { outPoint, depType: "code" },
}

export default function App() {
  return <ccc.Provider><Sponsor /></ccc.Provider>
}

function Sponsor() {
  const { open, client: provider } = ccc.useCcc()
  const signer = ccc.useSigner()
  const client = signer?.client ?? provider
  const [amount, setAmount] = useState("600")
  const [busy, setBusy] = useState(false)
  const [sent, setSent] = useState<SendIntentionResult>()
  const [status, setStatus] = useState("")
  const valid = /^[1-9]\d{2,3}$/.test(amount) && Number(amount) >= 600 && Number(amount) <= 1000

  async function act() {
    if (busy || !valid) return
    if (!sent && !signer) return open()
    setBusy(true)
    try {
      if ((await client.getHeaderByNumberNoCache(0))?.hash !== testnet) {
        throw Error("Switch to CKB Testnet")
      }
      if (sent) {
        const cell = await getIntention(client, config, sent.txHash, sent.intentionOutPoint.index)
        if (cell?.status === "spent") {
          return setStatus([cell.settlementHop ?? "unknown", cell.spentTxHash].join(" ").trim())
        }
        return setStatus(cell?.status ?? "Not found")
      }
      if (!signer || !await signer.isConnected()) throw Error("Reconnect your wallet")
      if (!/^0x[\da-f]{64}$/i.test(processTypeHash) || /^0x0+$/i.test(processTypeHash)) {
        throw Error("Check the Process state ID")
      }
      const code = await client.getCellLive(outPoint, false, true)
      if (code?.cellOutput.type?.hash() !== config.cidLock.codeHash) throw Error("Check CID code cell")
      const { script } = await ccc.Address.fromString(recipient, client)
      const capacity = BigInt(amount) * 100_000_000n
      const args = [signer, config, processTypeHash, script.toBytes(), capacity] as const
      const from = await signer.getRecommendedAddress()
      const total = await estimateIntentionCost(...args)
      const review = [
        `Testnet • ${amount} CKB`, `From ${from}`, `To ${recipient}`,
        `Process ${processTypeHash}`, `Estimated total ${ccc.fixedPointToString(total)} CKB`,
      ].join("\n")
      if (!window.confirm(review)) return
      if (from !== await signer.getRecommendedAddress()) throw Error("Account changed")
      setSent(await sendIntention(...args))
      setStatus("Submitted")
    } catch (e) {
      setStatus(String(e))
    } finally {
      setBusy(false)
    }
  }

  return <main style={{ overflowWrap: "anywhere" }}>
    <h1>Support Mina</h1>
    <label>CKB <input disabled={busy || !!sent} value={amount}
      onChange={e => setAmount(e.target.value)} /></label>
    {!valid && <p>Enter 600 to 1,000 whole CKB.</p>}
    <button disabled={busy || !valid} onClick={act}>
      {sent ? "Check status" : signer ? "Review sponsorship" : "Connect wallet"}
    </button>
    {sent && <p>{sent.txHash}#{sent.intentionOutPoint.index}</p>}
    <p role="status">{status}</p>
  </main>
}
```

**Integrating into an existing app?** Give your agent the component above and this prompt.

```text
Find the creator page and reuse our wallet provider. Adapt Sponsor to take
the creator address, Process state ID and CID code outpoint as public props.
Keep fee review and signing separate. Persist the returned txHash and index
so a reload can resume status checks. Mock the wallet and RPC. Demonstrate
that 1,001 CKB never reaches the wallet, cancelling sends nothing, and
checking status twice after approval still produces just one send.
Do not connect a real wallet or broadcast. Show me the diff and test output.
```

Start the Vite app from `web/`.

```bash
npm run dev
```

## 7. Send a sponsorship and verify the result

1. Open the local URL. Enter **1001**. The button is disabled before a wallet opens. This page accepts whole CKB only. The Process compares shannons.
2. Change it to **600**. Connect a funded testnet wallet and choose **Review sponsorship**. Check the sender, recipient, Process and estimated total including fees. Cancelling here sends nothing.
3. Approve the review, verify the actual transaction in the wallet and sign. `sendIntention` returns a transaction hash and output index. **Save both**. This demo keeps them in memory, so reloading clears them.
4. Choose **Check status**. This calls `getIntention` without sending again. In terminal B look for `submit.ok`, `pending.committed` and `pending.settled`. The payout has a different hash from the supporter’s submission.

| Form result | What happened |
| --- | --- |
| `pending` → `live` | The request is waiting for confirmation, then locked on CKB. Mina is still waiting for payment. |
| `digest_ok` | The SDK saw a spent Intention and recognized a normal Process transition. Open the displayed spending transaction in a testnet explorer and verify the output pays **600 CKB to Mina’s lock** before issuing a receipt. |
| `digest_incompatible` / `timeout_burn` | The request was refunded or reclaimed after timeout. Neither counts as a sponsorship. |
| `unknown`, `Not found` or an error | Check the network, original output and wallet history before retrying. If the cell stays live, check registration, payload and sequencer logs. |

When you finish testing and all requests are accounted for, run `cid sequencer unregister --state-type-id "$STATE_TYPE_ID"` and `cid sequencer stop` in terminal A. Stopping the local service leaves the deployed cells on-chain.

### Make it your own

For a different app, describe one valid request, one invalid request and the outputs or state change you expect. Ask your agent to update the shared policy, assembly, verification and tests together. If your payload changes, change the browser encoder too. The CLI passes payload bytes through unchanged. For changed code, build and deploy a fresh tag. To run another instance of the same code, reuse the deployed tag, create a new state cell, register its ID and update the frontend. For an existing deployment, review [Process migration](packages/cli/README.md#process-migrate).

## CLI quick reference

<picture>
  <source media="(max-width: 680px)" srcset="docs/capabilities-mobile.svg">
  <img src="docs/capabilities.svg" alt="Use cid to create and deploy a Process, create its state cell, run a sequencer, encode an Intention, send it on testnet, track its status, and check your setup.">
</picture>

Add `--help` to any command for arguments, for example `cid process state create --help`. Use [`process init`](packages/cli/README.md#process-init) to add missing files to an existing project. For configuration see [examples/config.yaml](examples/config.yaml) and [network selection](packages/cli/README.md#global-options).

## Encode an Intention offline

After installing `cid`, try this example with a fictional Process and user lock. You can run it from any directory without a node, wallet, private key, or testnet CKB.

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

`0xabcd` is a dummy payload. For a sponsorship, use the recipient’s serialized lock from step 6. The CLI copies your bytes unchanged. `--plugin` only sets a label. For example, a Spore blindbox app can use [`@ckb-cid/payload-blindbox`](packages/payload-blindbox/README.md) to prepare the bytes.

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
