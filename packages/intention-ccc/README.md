# @ckb-cid/intention-ccc

CCC-based SDK for CID (Common Intention Dispatch) Intention sending and receiving. This package provides a complete, independently usable interface for working with CID Intentions on CKB, powered by [CCC (CKB's Common Chains Connector)](https://github.com/ckb-devrel/ccc).

## Features

- ✅ **Send Intentions**: Build, sign, and broadcast CKB and xUDT Intention cells
- ✅ **Query Intentions**: Find and decode live Intention cells by Process or User Lock
- ✅ **Timeout Reclaim**: Build and send timeout_burn transactions to recover expired Intentions
- ✅ **Browser + Node**: Works in both environments
- ✅ **TypeScript**: Full type definitions included
- ✅ **Independent**: No CLI dependencies, importable by any project

**Requirements**: Query functions (`findIntentionsByProcess`, `findIntentionsByUser`, `getIntention`) and settlement status detection require a CKB RPC node with indexer support (e.g., CKB-Indexer or Mercury). The settlement classification uses `client.findTransactions` to detect spending transactions. Indexer/RPC failures will throw errors (callers should handle network errors); indexer lag (empty result from successful lookup) returns `"unknown"` status.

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
      txHash: "0x48ee645be85d43c1b531b43c857c2792ea275c471df58a51066e0adddf7a9e73",
      index: 0,
    },
    depType: "code",
  },
};
```

For mainnet or custom deployments, provide your own `cidLock` configuration with the correct Type ID code hash.

## Intention Status Semantics

The `getIntention` function returns an `IntentionCell` with a `status` field that indicates the Intention's lifecycle state:

| Status | Meaning | Conditions |
|--------|---------|------------|
| **`"live"`** | Intention is live and unspent | `getCellLive` returns the cell |
| **`"pending"`** | Transaction is in mempool or not yet committed | Transaction status is `"sent"`, `"pending"`, or `"proposed"` |
| **`"spent"`** | Intention has been spent (settled or reclaimed) | Transaction is committed, cell not live, **and** spending transaction found via indexer |
| **`"unknown"`** | Spend status is uncertain | Transaction is committed, cell not live, **but** no spending transaction found (successful lookup with empty result = indexer lag) |
| **`null`** | Intention not found | Transaction doesn't exist, invalid output index, transaction rejected, or the output is not locked by the configured CID lock |
| **throws Error** | Lookup or decode failure | Indexer/RPC network error, or cell has the CID lock but malformed args (not a valid CID Intention) |

**Key distinctions**:
- **`"pending"` vs `"unknown"`**: `"pending"` means the creating transaction is still in mempool (not yet committed). `"unknown"` means the transaction is committed but we cannot determine if the cell is spent due to **indexer lag** (successful lookup found no spending tx).
- **`"unknown"` vs Error**: `"unknown"` is returned when the indexer lookup **succeeds** but finds no spending transaction (lag). If the indexer/RPC lookup **fails** (network error), the function **throws** an error that propagates to the caller.
- **`"spent"` requires proof**: An Intention is only marked `"spent"` when the spending transaction is **actually found** via the indexer. This prevents falsely marking live cells as spent due to indexer lag.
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
  300_000_000_000n, // 300 CKB — above occupied capacity for a typical secp User Lock
  xUdt,
);
```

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
  // Check if timeout has been reached (10800 blocks ~ 36 hours)
  const canReclaim = await isTimeoutReached(client, intention);
  if (canReclaim) {
    console.log("Timeout reached, reclaiming...");
    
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

// Estimate total cost for sending an Intention.
// Takes the signer: occupied capacity is computed from the signer's user lock,
// exactly as sendIntention does, so the same capacity rules apply.
const totalCost = await estimateIntentionCost(
  signer,
  config,
  processTypeHash,
  payloadData,
  60_000_000_000n,
);
console.log(`Estimated total cost: ${totalCost} shannons`);

// Estimate fee for timeout reclaim.
// Size is derived from the actual Intention cell (User Lock args, xUDT type/data)
// and the reclaim transaction shape built by reclaimTimeout.
const reclaimFee = await estimateTimeoutReclaimFee(client, config, intention);
console.log(`Estimated reclaim fee: ${reclaimFee} shannons`);
```

## API Reference

### Send Functions

- `sendIntention(signer, config, processTypeHash, payloadData, intentionCapacity, xUdt?, feeRate?)`: Build and send an Intention cell. `processTypeHash` is the script hash of the Process state cell's TYPE_ID type script.
- `estimateIntentionCost(signer, config, processTypeHash, payloadData, intentionCapacity, xUdt?, feeRate?)`: Estimate total cost from the same Intention output/`sendIntention` would build (payload-sized lock args, CID/xUDT deps, assumed funding inputs, optional xUDT change, and a User Lock change cell). Uses the same occupied-capacity rules as `sendIntention`. `feeRate` defaults to `signer.client.getFeeRate()`.

### Query Functions

- `findIntentionsByProcess(client, config, processTypeHash, limit?)`: Find Intentions by Process type-script hash
- `findIntentionsByUser(client, config, userLock, limit?)`: Find Intentions by User Lock
- `getIntention(client, config, txHash, index)`: Get a specific Intention cell. Returns `null` for non-CID locks; throws on malformed CID args.
- `isTimeoutReached(client, intentionCell)`: Check if timeout has been reached

### Timeout Functions

- `reclaimTimeout(signer, config, intentionCell, options?)`: Build and send a timeout_burn transaction. Ensures an input locked by the embedded User Lock is present (not only AnyoneCanPay).
  - `options.feeRate?: bigint` - Optional fee rate in shannons per KB
  - `options.extraCellDeps?: CellDepLike[]` - Optional cell deps for non-secp user locks
- `estimateTimeoutReclaimFee(client, config, intentionCell, feeRate?, extraCellDeps?)`: Estimate reclaim fee from the actual Intention cell and the reclaim transaction shape built by `reclaimTimeout` (assumes several fee inputs and one change output locked by the User Lock, secp256k1-sized lock witness; includes `extraCellDeps`). `feeRate` defaults to the client's network fee rate
- `canReclaimTimeout(signer, intentionCell)`: Check if signer controls the User Lock

### Types

```typescript
interface CidConfig {
  cidLock: CidLockConfig;
  cidLockDep: CidLockDepConfig;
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
3. **timeout_burn**: User-signed timeout reclaim after 10800 blocks (~36 hours), exact refund

This SDK handles **user-side operations**: sending Intentions and reclaiming timeouts. Process execution (digest_ok, digest_incompatible) is performed by the Process sequencer/SSRI backend, not by end users.

## Protocol Source

- **Protocol Repo**: [CKBCID/ckb-common-intention-dispatcher](https://github.com/CKBCID/ckb-common-intention-dispatcher)
- **Lock Args Format**: `process_type_hash[32] || molecule(CidEntry { version, user_lock, payload })`
- **Timeout**: 10800 blocks
- **Max Refund Fee**: 1,000,000 shannons (0.01 CKB)

## Development

```bash
pnpm install
pnpm build
pnpm test
```

## License

MIT
