# @ckb-cid/intention-ccc

CCC-based SDK for CID (Common Intention Dispatch) Intention sending and receiving. This package provides a complete, independently usable interface for working with CID Intentions on CKB, powered by [CCC (CKB's Common Chains Connector)](https://github.com/ckb-devrel/ccc).

## Features

- ✅ **Send Intentions**: Build, sign, and broadcast CKB and xUDT Intention cells
- ✅ **Query Intentions**: Find and decode Intention cells by Process or User Lock (status: live or pending)
- ✅ **Timeout Reclaim**: Build and send timeout_burn transactions to recover expired Intentions
- ✅ **Browser + Node**: Works in both environments
- ✅ **TypeScript**: Full type definitions included
- ✅ **Independent**: No CLI dependencies, importable by any project

**Requirements**: Query functions (`findIntentionsByProcess`, `findIntentionsByUser`, `getIntention`) and settlement status detection require a CKB RPC node with indexer support (e.g., CKB-Indexer or Mercury). The settlement classification uses `client.findTransactions` to detect spending transactions. Indexer/RPC failures will throw errors (callers should handle network errors); indexer lag (empty result from successful lookup) returns IntentionStatus `"unknown"`. Discovery (`findIntentionsByProcess` / `findIntentionsByUser`) resolves each cell's creating-tx status the same way as `getIntention` for collectable cells (`"live"` or `"pending"`), so Intentions still in the mempool / CCC client send cache are not mislabeled as live. Creating transactions whose CCC status is `"rejected"`, `"unknown"`, or any other non-collectable value are skipped (consistent with `getIntention` → `null`), including when a cached `"sent"` / `"pending"` / `"proposed"` response would hide a later null-body reject/`unknown` from the node. Candidates that would be `"live"` are confirmed with `getCellLive` so a spent output still sitting in the CCC client cache is not returned.

## Installation

```bash
npm install @ckb-cid/intention-ccc @ckb-cid/intention @ckb-ccc/core
# or
pnpm add @ckb-cid/intention-ccc @ckb-cid/intention @ckb-ccc/core
# or
yarn add @ckb-cid/intention-ccc @ckb-cid/intention @ckb-ccc/core
```

## Configuration

The SDK requires CID lock configuration (Type ID reference to the deployed CID code cell):

```typescript
import { CidConfig, DEFAULT_TESTNET_CID_LOCK } from "@ckb-cid/intention-ccc";

// Testnet configuration (default)
const config: CidConfig = {
  cidLock: DEFAULT_TESTNET_CID_LOCK,
  cidLockDep: {
    outPoint: {
      txHash: "0xaf8b5f1097dcbd4686156ffad14f68827d2423e1c8d187ba193627141aab98fb",
      index: 0,
    },
    depType: "code",
  },
  // Required for timeout checks and reclaim. Refresh after settlement.
  processStateOutPoint: {
    txHash: "0x...",
    index: 0,
  },
};
```

For mainnet or custom deployments, provide your own `cidLock` configuration with the correct Type ID code hash.

## Intention Status Semantics

The `getIntention` function returns an `IntentionCell` with a `status` field that indicates the Intention's lifecycle state. Discovery (`findIntentionsByProcess` / `findIntentionsByUser`) uses the same creating-tx collectable / non-collectable rules as `getIntention` for cells it yields, and therefore returns IntentionStatus `"live"` or `"pending"` (not IntentionStatus `"spent"` / `"unknown"`, which require a per-outpoint live-cell miss). Creating transactions with CCC status `"rejected"`, `"unknown"`, or any other non-collectable value are omitted from discovery — the same cases where `getIntention` returns `null`. (CCC's creating-tx status `"unknown"` is not IntentionStatus `"unknown"`.) When CCC's cached `"sent"`, `"pending"`, `"proposed"`, or `"committed"` record would hide a node `rejected` / `unknown` reply that has a null transaction body (including after a reorg drops a committed tx), discovery/`getIntention` re-check via the public `ClientJsonRpc.requestor.request("get_transaction", …)` path.

**Lookup order differs for point lookup vs discovery** (so the same outpoint can briefly disagree while a creating tx is still pending but already live on the node):

- **`getIntention` (point lookup):** calls `getCellLive` first. If the cell is live, returns IntentionStatus `"live"` without consulting creating-tx status. Only on a live miss does it resolve creating-tx status (raw re-check) and classify pending / spent / unknown / null.
- **Discovery (`findIntentionsByProcess` / `findIntentionsByUser`):** resolves creating-tx status first for each `findCells` candidate. `"sent"` / `"pending"` / `"proposed"` → IntentionStatus `"pending"` (no `getCellLive`). Candidates that would be `"live"` are then confirmed with `getCellLive` so spent CCC-cache entries are skipped. Non-collectable creating-tx statuses are omitted.

| Status | Meaning | Conditions |
|--------|---------|------------|
| **`"live"`** | Intention is live and unspent | **Point lookup:** `getCellLive` returns the output (checked first; creating-tx status not consulted). **Discovery:** creating-tx status resolves to collectable committed / unresolved, **and** `getCellLive` confirms the outpoint (skips spent CCC-cache yields). |
| **`"pending"`** | Transaction is in mempool or not yet committed | Creating-tx CCC status is `"sent"`, `"pending"`, or `"proposed"` after the raw re-check (including CCC client send-cache cells). **Point lookup:** only after a `getCellLive` miss. **Discovery:** classified from creating-tx status without requiring `getCellLive`. |
| **`"spent"`** | Intention has been spent (settled or reclaimed) | Creating tx is CCC-`committed` after the raw re-check, cell not live, **and** a spending transaction is found via indexer that is still `"committed"` after the same raw re-check (`getIntention` only) |
| **`"unknown"`** | Spend status is uncertain (IntentionStatus) | Creating tx is CCC-`committed` after the raw re-check, cell not live, **but** no *committed* spending transaction is found (empty indexer result, or spender only cached / raw `unknown`/`rejected` after reorg) (`getIntention` only). Not the same as CCC creating-tx status `"unknown"`. |
| **`null`** | Intention not found | Transaction doesn't exist, invalid output index (non-integer / u32 overflow), creating-tx CCC/raw status is `"rejected"` / `"unknown"` / other non-collectable (including a cached `"committed"` that the node now reports as `"unknown"` after a reorg), or the output is not locked by the configured CID lock |
| **throws Error** | Lookup or decode failure | Indexer/RPC network error, or cell has the CID lock but malformed args (not a valid CID Intention), including an embedded User Lock hash-type byte outside `0`/`1`/`2`/`4` |

**Key distinctions**:
- **`"pending"` vs `"unknown"`**: `"pending"` means the creating transaction is still in mempool (not yet committed). `"unknown"` means the transaction is committed but we cannot determine if the cell is spent due to **indexer lag** (successful lookup found no spending tx).
- **`"unknown"` vs Error**: `"unknown"` is returned when the indexer lookup **succeeds** but finds no spending transaction (lag). If the indexer/RPC lookup **fails** (network error), the function **throws** an error that propagates to the caller.
- **`"spent"` requires proof**: An Intention is only marked `"spent"` when a spending transaction is **found via the indexer and still `"committed"` after the raw re-check**. This prevents falsely marking live cells as spent due to indexer lag or a reorg that drops the spender.
- **`null` vs Error**: `null` is returned when the transaction genuinely doesn't exist, the output index is invalid, the transaction was rejected, or the output is **not** locked by the configured CID lock (e.g. a normal secp wallet cell). If the cell **is** locked by the CID lock but has malformed args, the function **throws** an error.

**Settlement hop classification** (when `status === "spent"`):
- `"digest_ok"`: Process pair found (normal settlement)
- `"digest_incompatible"`: No Process pair, refund to User Lock, User Lock not in inputs (refund by Process)
- `"timeout_burn"`: User Lock in inputs, no Process pair, refund to User Lock (timeout reclaim)
- `"unknown"`: Spending transaction structure matches none of the above patterns (fallback for unexpected settlement forms). Note: RPC/network errors throw, not return `"unknown"`.

## Usage

### 1. Send a CKB Intention

```typescript
import { ccc } from "@ckb-ccc/core";
import { sendIntention } from "@ckb-cid/intention-ccc";

// Initialize CCC client and signer
const clientOwner = ccc.ClientPublicTestnet.open(); // or ClientPublicMainnet.open()
const client = clientOwner.value;
const signer = new ccc.SignerCkbPrivateKey(client, "0x..."); // or other signer
// Call `await clientOwner.dispose()` when done

// processTypeHash is the script hash of the Process state cell's TYPE_ID
// type script (not the raw 32-byte TYPE_ID args).
const processTypeHash = "0x" + "42".repeat(32);

// Send a pure CKB Intention
const result = await sendIntention(
  signer,
  config,
  processTypeHash,
  new Uint8Array([1, 2, 3, 4]), // Opaque payload from Process plugin
  60_000_000_000n, // 600 CKB capacity in shannons
);

console.log(`Intention created: ${result.txHash}#${result.intentionOutPoint.index}`);
```

### 2. Send an xUDT Intention

```typescript
import { sendIntention } from "@ckb-cid/intention-ccc";

// Define the xUDT asset
const xUdt = {
  typeScript: ccc.Script.from({
    codeHash: "0x50bd8d6680b8b9cf98b73f3c08faf8b2a21914311954118ad6609be6e78a1b95",
    hashType: "data1",
    args: "0x...", // xUDT owner lock hash
  }),
  amount: 1_000_000n, // Amount to commit in the Intention
};

// Capacity must cover the CID lock + xUDT type + 16-byte amount (≥ ~260 CKB
// for a secp User Lock with a small payload). Occupied capacity is allowed for xUDT.
const result = await sendIntention(
  signer,
  config,
  processTypeHash, // script hash of the Process TYPE_ID type script
  payloadData,
  30_000_000_000n, // 300 CKB — above occupied capacity for a typical secp User Lock
  xUdt,
);
```

Official Data1 xUDT (`XUDT_CODE_HASH`, `hashType: "data1"`) is valid on both
public testnet and public mainnet. For the four testnet Orderbook markets,
pass `XUDT_TESTNET_TYPE_HASH` as `codeHash`, `"type"` as `hashType` and the
exact token script args. The full script hash identifies DOSOPEOPLE, STT,
BTTT or ABC. Each uses 8 decimals, so `123_456_789n` represents 1.23456789
tokens. The SDK handles amounts as raw unsigned integers and preserves the
script on change and reclaim.

The public testnet CID v0.1.5 migration kept `DEFAULT_TESTNET_CID_LOCK`.
Use the live CID code outpoint shown above. When funding testnet Type xUDT
with that identity, the SDK checks the direct code dep against the live
TYPE_ID before estimation and sending. Refresh the outpoint after migration.

CCC 1.24 `KnownScript.XUdt` is network-specific: public testnet clients
expose TYPE_ID xUDT, and public mainnet clients expose Data1. The SDK
resolves that known script's cell deps through the client and attaches them
only when each live code cell satisfies the token script. Data1 matches the
cell data hash; TYPE_ID matches the cell type script hash. The official
testnet xUDT code cell
(`0xbf6fb538763efec2a70a6a3dcb7242787087e1030c4e7d86585bc63a9d337f5f:0`)
satisfies both identities, so a Data1 token on a public testnet client
attaches that same dep. A TYPE_ID token on a mainnet client is rejected
because the mainnet Data1 cell has no matching TYPE_ID. Non-standard xUDT
scripts are rejected.

### 3. Find Intentions by Process

```typescript
import { findIntentionsByProcess } from "@ckb-cid/intention-ccc";

const intentions = await findIntentionsByProcess(
  client,
  config,
  "0x" + "42".repeat(32), // script hash of the Process TYPE_ID type script
  100, // Limit
);

for (const intention of intentions) {
  console.log(`Intention at ${intention.outPoint.txHash}#${intention.outPoint.index}`);
  console.log(`  Capacity: ${intention.capacity} shannons`);
  console.log(`  Status: ${intention.status}`);
  console.log(`  Process: ${intention.processTypeHash}`);
  console.log(`  Payload: ${intention.payload.length} bytes`);

  if (intention.xUdt) {
    console.log(`  xUDT amount: ${intention.xUdt.amount}`);
  }
}
```

### 4. Find Intentions by User Lock

```typescript
import { findIntentionsByUser } from "@ckb-cid/intention-ccc";

const userLock = await signer.getRecommendedAddressObj();
const myIntentions = await findIntentionsByUser(
  client,
  config,
  userLock.script,
  1000, // Result count limit
);

console.log(`Found ${myIntentions.length} Intentions for user`);
```

### 5. Check Timeout and Reclaim

Set `config.processStateOutPoint` to the current live State Cell's
`{ txHash, index }`. Refresh it after settlement. CID v0.1.5 `timeout_burn`
always reads `timeout_blocks` from that matching Process state CellDep.
The SDK verifies the State type script hash against the Intention, reads the
first Molecule field as `timeout_blocks` and includes that Cell as a
dependency when checking, estimating and reclaiming CKB, Data1 and TYPE_ID
Intentions. The four testnet markets default to 25 blocks. Timeout checks
and reclaim require this setting.

```typescript
import {
  getIntention,
  isTimeoutReached,
  reclaimTimeout,
} from "@ckb-cid/intention-ccc";

// Get a specific Intention (config verifies the cell is CID-locked)
const intention = await getIntention(client, config, txHash, 0);
if (!intention) {
  console.log("Intention not found (missing tx, invalid index, or not a CID lock)");
  return;
}

// Check status
if (intention.status === "spent") {
  console.log(`Intention already spent: ${intention.settlementHop}`);
  return;
}

if (intention.status === "pending") {
  console.log("Intention transaction is still pending (sent/pending/proposed)");
  return;
}

if (intention.status === "unknown") {
  console.log("Intention spend status unknown (indexer lag)");
  return;
}

// Only live Intentions can be reclaimed
if (intention.status === "live") {
  // Check the Process-defined timeout from the live State Cell
  const canReclaim = await isTimeoutReached(client, intention, config);
  if (canReclaim) {
    console.log("Timeout reached, reclaiming...");

    // Keep a live CKB fee input under the exact embedded User Lock.
    // For secp256k1 user lock (default)
    const result = await reclaimTimeout(signer, config, intention);
    
    // For non-secp user lock, provide its cell dep
    // const result = await reclaimTimeout(signer, config, intention, {
    //   extraCellDeps: [customUserLockDep]
    // });
    
    console.log(`Reclaimed via timeout_burn: ${result.txHash}`);
  } else {
    console.log("Timeout not reached yet");
  }
}
```

### 6. Estimate Costs

```typescript
import { estimateIntentionCost, estimateTimeoutReclaimFee } from "@ckb-cid/intention-ccc";

// Estimate net CKB cost for sending an Intention (Intention capacity + fee).
// Change returned to the signer is not counted. When a separate CKB change cell cannot be funded, residual CKB can be returned in the existing xUDT change cell. Same collection path as sendIntention.
const totalCost = await estimateIntentionCost(
  signer,
  config,
  processTypeHash,
  payloadData,
  60_000_000_000n,
);
console.log(`Estimated net cost: ${totalCost} shannons`);

// Estimate fee for timeout reclaim.
// Runs the same input collection as reclaimTimeout (no sign/broadcast).
const reclaimFee = await estimateTimeoutReclaimFee(signer, config, intention);
console.log(`Estimated reclaim fee: ${reclaimFee} shannons`);
```

### 7. Review an unsigned transaction

Both builders return a `Promise<ccc.Transaction>`. They use the signer's account,
live cells and transaction preparation, including any witness placeholders.
Signing and broadcasting remain under the caller's control.

```typescript
import {
  buildCompletedIntentionTx,
  buildTimeoutReclaimTx,
} from "@ckb-cid/intention-ccc";

// Preview a placement. Pass an xUdt asset after capacity for a token order.
const placement = await buildCompletedIntentionTx(
  signer, config, processTypeHash, payloadData, capacity,
);
const placementFee = await placement.getFee(signer.client);

// Separately, preview a refund of an existing, expired Intention.
const refund = await buildTimeoutReclaimTx(
  signer, { ...config, processStateOutPoint }, intentionCell,
);
const refundFee = await refund.getFee(signer.client);
```

Before signing, refresh the account and live inputs. If rebuilding changes the
funding, outputs or fee, ask the user to review the new transaction. To submit
the reviewed transaction, call `signer.sendTransaction(tx)` once. The convenience
functions `sendIntention` and `reclaimTimeout` each build a fresh transaction.

## API Reference

### Send Functions

- `buildCompletedIntentionTx(signer, config, processTypeHash, payloadData, intentionCapacity, xUdt?, feeRate?)` returns an unsigned transaction with the Intention at output 0, funding inputs, change, dependencies and fee.
- `sendIntention(signer, config, processTypeHash, payloadData, intentionCapacity, xUdt?, feeRate?)`: Build and send an Intention cell. `processTypeHash` is the script hash of the Process state cell's TYPE_ID type script. Capacity: CKB must be strictly > occupied; xUDT may equal occupied. `feeRate` defaults to `signer.client.getFeeRate()`.
- `estimateIntentionCost(signer, config, processTypeHash, payloadData, intentionCapacity, xUdt?, feeRate?)`: Estimate net CKB cost (`intentionCapacity + fee`) by running the same input collection and fee completion as `sendIntention` (no sign/broadcast), including lock cell deps from `prepareTransaction`. Change returned to the signer is not counted. When a separate CKB change cell cannot be funded, residual CKB can be returned in the existing xUDT change cell. `feeRate` defaults to `signer.client.getFeeRate()`.

### Query Functions

- `findIntentionsByProcess(client, config, processTypeHash, limit?)`: Find Intentions by Process type-script hash. Status is IntentionStatus `"live"` or `"pending"` (aligned with `getIntention` for collectable / just-sent cells); creating txs with CCC status `"rejected"`, `"unknown"`, or other non-collectable values are omitted. `"live"` candidates are confirmed with `getCellLive` so spent CCC-cache entries are skipped.
- `findIntentionsByUser(client, config, userLock, limit?)`: Find Intentions by User Lock (same status rules as `findIntentionsByProcess`).
- `getIntention(client, config, txHash, index)`: Get a specific Intention cell. Returns `null` for non-CID locks, invalid output indexes, or non-collectable creating-tx CCC statuses (`"rejected"`, `"unknown"`, etc.); throws on malformed CID args.
- `isTimeoutReached(client, intentionCell, config)`: Check if timeout has been reached. Requires `config.processStateOutPoint` once the creating transaction is confirmed.

### Timeout Functions

- `buildTimeoutReclaimTx(signer, config, intentionCell, options?)` returns an unsigned refund with the live Intention, fee inputs, CellDeps and confirmation and tip headers. It enforces the same timeout and ownership checks as `reclaimTimeout`. `config` must include `processStateOutPoint`.
- `reclaimTimeout(signer, config, intentionCell, options?)`: Build and send a timeout_burn transaction. Ensures a pure-capacity input locked by the embedded User Lock is present (not only AnyoneCanPay; typed or data-bearing User Lock cells are rejected). `config` must include `processStateOutPoint`.
  - `options.feeRate?: bigint` - Optional fee rate in shannons per KB (default: `signer.client.getFeeRate()`)
  - `options.extraCellDeps?: CellDepLike[]` - Optional cell deps for non-secp user locks
- For diagnostics, queries can still decode cells with a zero xUDT amount or a `data2` embedded User Lock. CID rejects spending those cells; fee estimation and reclaim reject them before signing.
- `estimateTimeoutReclaimFee(signer, config, intentionCell, feeRate?, extraCellDeps?)`: Estimate reclaim fee by running the same fee-input collection as `reclaimTimeout` (no sign/broadcast). `feeRate` defaults to `signer.client.getFeeRate()`; `extraCellDeps` match `reclaimTimeout`. `config` must include `processStateOutPoint`.
- `canReclaimTimeout(signer, intentionCell)`: Check if signer controls the User Lock

### Types

```typescript
interface CidConfig {
  cidLock: CidLockConfig;
  cidLockDep: CidLockDepConfig;
  processStateOutPoint?: OutPointLike;
}

interface CidTimeoutConfig extends CidConfig {
  processStateOutPoint: OutPointLike;
}

interface IntentionCell {
  cell: Cell;
  outPoint: { txHash: string; index: number };
  processTypeHash: string;
  userLock: { codeHash: string; hashType: number; args: Uint8Array };
  payload: Uint8Array;
  capacity: bigint;
  xUdt?: { typeScript: Script; amount: bigint };
  status: "live" | "spent" | "pending" | "unknown";
  settlementHop?: "digest_ok" | "digest_incompatible" | "timeout_burn" | "unknown";
  spentTxHash?: string;
}
```

## Protocol Notes

CID v0.1 defines three settlement paths:

1. **digest_ok**: Process executes the Intention (Process Type ID in both inputs and outputs, no User Lock signature required)
2. **digest_incompatible**: Keyless refund to User Lock (capacity may be shaved by up to 0.01 CKB for miner fee)
3. **timeout_burn**: User-signed timeout reclaim after the applicable timeout, exact refund

This SDK handles **user-side operations**: sending Intentions and reclaiming timeouts. Process execution (digest_ok, digest_incompatible) is performed by the Process sequencer/SSRI backend, not by end users.

## Protocol Source

- **Protocol Repo**: [CKBCID/ckb-common-intention-dispatcher](https://github.com/CKBCID/ckb-common-intention-dispatcher)
- **Lock Args Format**: `process_type_hash[32] || molecule(CidEntry { version, user_lock, payload })`
- **Timeout** is the Process State's `timeout_blocks` field. Timeout checks and reclaim require the live Process state CellDep.
- **Max Refund Fee**: 1,000,000 shannons (0.01 CKB)

## Development

```bash
pnpm install
pnpm build
pnpm test
```

## License

MIT
