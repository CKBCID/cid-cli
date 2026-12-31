# AGENTS.md — {{PROJECT_NAME}}

Guidance for developers and coding agents continuing this CID Process project.

This tree was scaffolded by `cid process new` from the generic example Process in
[CKBCID/ckb-common-intention-dispatch](https://github.com/CKBCID/ckb-common-intention-dispatch)
(`contracts/cid_process_example`, `crates/cid-process-example-policy`,
`docs/ssri-backend-interface.md`). It is **not** the Spore blindbox Process.

## Project layout

| Path | Role |
|------|------|
| `Makefile` | Project commands for building contracts, testing the policy and cleaning artifacts |
| `contracts/{{CONTRACT_CRATE}}/Makefile` | RISC-V flags, compiler selection and binary output |
| `contracts/{{CONTRACT_CRATE}}/` | On-chain Process **lock** binary + SSRI handlers |
| `contracts/{{CONTRACT_CRATE}}/src/main.rs` | `cinnabar_main!` entry: Verify root + SSRI method table |
| `contracts/{{CONTRACT_CRATE}}/src/ssri.rs` | `Process.new_context`, `Process.batch`, `Process.handle`, `Process.assemble`, `Process.init_state` |
| `contracts/{{CONTRACT_CRATE}}/src/verify.rs` | On-chain lock verification (Create / Transfer / Burn) |
| `contracts/{{CONTRACT_CRATE}}/src/classify.rs` | Packed-cell wrappers over policy classification |
| `contracts/{{CONTRACT_CRATE}}/src/host.rs` | SSRI host-query SDK (`find_cell_by_out_point`, tip helpers, …) |
| `contracts/{{CONTRACT_CRATE}}/src/deposit.rs` | Re-export of Process deposit minimum |
| `crates/{{POLICY_PACKAGE}}/` | Process-owned policy shared by handle / assemble / Verify |
| `Cargo.toml` | Workspace; pins `cid-protocol` + `cid-intention-filter` from the dispatcher git rev |

Workspace `default-members` is host-only (`{{POLICY_PACKAGE}}`) so plain
`cargo test` does not try to link the RISC-V contract on the host.

## Architecture reminders

| Piece | Role |
|-------|------|
| Process **lock** | This contract (code Type ID, `hash_type=type`) — all app-layer verify |
| Process **type** | Built-in TYPE_ID (identity / Process Type ID) |
| Intention `process_type_hash` | Script hash of that TYPE_ID **type** script (not the Process code hash) |
| CID | Only checks type-hash presence in inputs **and** outputs |
| `Process.assemble` | Returns a molecule `Transaction` for host finalization or empty stdout to skip the round |

**Process lock args** (`ProcessLockArgs` in the policy crate):

```text
cid_code_hash[32] || cid_hash_type[1] || instance_salt[0..]
```

- `cid_code_hash` / `cid_hash_type`: Intention lock identity this Process authenticates
- `instance_salt`: optional bytes so multiple state cells sharing Process code + CID
  identity still have distinct locks (identical locks merge into one group)

## Process SSRI interface

Implementations live in `contracts/{{CONTRACT_CRATE}}/src/ssri.rs`.

Wire codecs use **serde_molecule** (`to_vec` / `from_slice` with `is_struct = false`
for tables) via `cid-intention-filter` helpers (`encode_batch_plan`,
`encode_intention_list`, `encode_handle_result`, …). Context bytes that leave
`Process.new_context` / live inside `HandleResult.context` (and enter
`assemble` as argv) are **raw** Process-owned bytes — not wrapped in an extra
molecule table — so the sequencer can forward them unchanged.

`Process.handle` and `Process.assemble` take **hex-encoded argv** arguments
(Molecule payloads contain `0x00` and cannot round-trip as raw argv). **stdin
is empty** for those methods and must not be read. `Process.init_state` still
uses stdin for the instance salt (CLI `cid process state create`).

### `Process.init_state`

- **stdin:** `instance_salt` (opaque bytes; may be empty)
- **stdout:** initial Process **state cell data only** (no lock/type)
- **Default:** empty data. Replace this when the Process needs a non-empty
  initial state. `cid process state create` runs this method in an embedded
  CKB-VM and writes the returned bytes as the state cell's data.
  `--payer-address` is optional and defaults to the deployed contract's
  `contract_owner_address`.

### `Process.new_context`

- **stdin:** empty
- **stdout:** initial round **context** as raw bytes (Process-internal serde)
- **Default:** empty `RoundContext` (no selected Intentions).
- Does **not** use host queries (executor MockHost). Live Process state is
  resolved later in `assemble`.

### `Process.batch`

- **stdin:** empty
- **stdout:** serde_molecule `BatchPlan` table:
  - `max_intentions: u32` — max Intentions kept in context this round
  - `order: Order` — `Asc` (0) / `Desc` (1), matching CKB indexer order
  - `handle_size: u32` — Intentions per `handle` call (throughput, not a
    tick-level scan cap)
- **Scaffold default:** `max_intentions = 4`, `order = Asc`, `handle_size = 4`

### `Process.handle`

- **argv:** `argv[0]` is the hex SSRI method id; parameters are hex-encoded
  argv slots:
  - `argv[1]` — current opaque context bytes
  - `argv[2]` — molecule `IntentionList` (single-field table wrapping a dynvec
    of `IntentionCell { out_point, output, data, confirmation_block_number }`)
  - **stdin is empty** and is not read
- **stdout:** molecule table `HandleResult { context: Bytes, assemble: u8 }`
  (`is_struct = false`). Helpers: `encode_handle_result` /
  `decode_handle_result`.
  - `assemble = 0`: continue scanning
  - `assemble = 1`: scan unfinished, but context may enter Assemble now
  - any other `assemble` value is invalid
- **Semantics:** Process classifies / selects Intentions and updates context.
  The sequencer is only an engine — it feeds cells and forwards context; it
  does **not** run business classification. After a full scan the host
  assembles even if every handle returned `assemble = 0`. The scaffold always
  returns `assemble = 0`.
- `confirmation_block_number` is the height that confirmed the Intention cell
  (first-order time when payload `order_time` is 0). The sequencer must feed
  it from indexer metadata — never a hardcoded zero.

### `Process.assemble`

- **argv:** `argv[1]` — final opaque context bytes (hex); stdin is not read
- **stdout:** empty = **none** (skip this round); otherwise complete molecule
  `Transaction` (`inputs`, `outputs`, `outputs_data`, `cell_deps`,
  `header_deps`, `witnesses`)
- May spend all, some, or none of the Intentions that were fed this round.
- Locates the live Process state cell via host indexer search (TYPE_ID prefix
  matched to Intention `process_type_hash`). Intention inputs are loaded live;
  a failed lookup aborts the round.
- The scaffold leaves `cell_deps` empty and charges the Process cell for the
  serialized transaction it returns. The host may merge `cell_deps` for CID,
  Process, and any xUDT before submission.
- After merging, the host recalculates the fee from the final transaction size.
  It may reduce the recreated Process cell’s capacity by **only the shortfall**
  between that fee and the existing Process debit. Repeating this check on the
  same transaction leaves capacity unchanged. Preserve all other output fields
  and witnesses.

Host queries used during assemble are wrapped in `host.rs` (ckb-ssri-std syscalls).

## On-chain verification expectations

CKB builds lock groups from **inputs**, so an output-only Process lock on first
mint never runs. Off-chain creation tools must validate Process lock + TYPE_ID;
on-chain Process lock checks run on **spend** (`verify.rs`):

1. **Transfer** (1→1 lock pair): TYPE_ID on both sides with equal type-script hash;
   that TYPE_ID must not appear on non-Process-lock outputs; batch `[1,4]`; unique
   beneficiary / refund assignment; fee budget rules.
2. **Burn** rejected.
3. **Create** path exists for completeness but is not executed for output-only mints.

Representative Process errors (see `main.rs` / dispatcher docs):

| Code | Error |
|------|--------|
| 30 | `ProcessPairInvalid` |
| 31 | `BatchCountInvalid` |
| 32 | `BeneficiaryMissing` |
| 33 | `BeneficiaryAmountMismatch` |
| 34 | `UnsupportedAsset` |
| 35 | `TypeIdInvalid` |
| 36 | `HostQueryFailed` |
| 37 | `CapacityInsufficient` |
| 38 | `UnsupportedFundingLock` |
| 39 | `DepositBelowMinimum` |
| 40 | `CidLockMismatch` |
| 41 | `ProcessLockArgsInvalid` |

## Intention payload (opaque hex)

Payload bytes inside `CidEntry` are **opaque** to CID core and to this scaffold’s
policy beyond “decode as a beneficiary `Script`” for DigestOk.

Callers supply payload as hex, for example:

```bash
cid intention encode \
  --process-type-hash 0x… \
  --user-lock ./user-lock.json \
  --payload-hex 0x… \
  --json
```

**Do not** add a payload-encoder package to this project unless product requirements
explicitly ask for one. How `--payload-hex` is produced is the caller’s job.
`@ckb-cid/intention` only encodes molecule lock args.

## Build and test

Run these commands from the project root with stable Rust, rustup, Make
and Clang 16+ with RISC-V support.

```bash
make prepare  # Install the riscv64imac-unknown-none-elf target once
make build    # Default target. Produce build/release/{{CONTRACT_CRATE}}
make test     # Run {{POLICY_PACKAGE}} tests on the host
make check    # Run the policy tests and build the contracts
make clean    # Run cargo clean and remove build/release/
```

Keep the root targets phony so an existing `build/` directory cannot suppress
compilation. Keep RISC-V settings in the contract Makefiles. The root
`prepare` and `build` targets delegate to `contracts/*/Makefile`, and
`cid process build` also calls the contract Makefiles directly.
Pass compiler overrides with `make build CLANG=clang-18`. A fresh scaffold
has no `Cargo.lock`, so use `make check CARGO_ARGS=--locked` only after the
first Cargo run.

Full FakeRpc / SSRI round-trips live in the dispatcher monorepo (`tests/src/process_example.rs`)
and are not copied here. Wire integration tests when you have a local executor + fixtures.

## Customization checklist

1. Edit `crates/{{POLICY_PACKAGE}}` — `MIN_DEPOSIT_CAPACITY`, `FEE_RATE`,
   `classify_intention*`, `ProcessLockArgs`.
2. Edit `BatchPlan` defaults and assemble behaviour in `ssri.rs` if your Process
   differs from the 1..=4 CKB/xUDT deposit example.
3. Keep Verify, handle, and assemble classification consistent (same policy SoT).
4. Deploy a **new** Process code cell (new code Type ID) when Verify/lock-args change
   incompatibly; do not in-place swap code under an existing Type ID if it would
   strand legacy state cells (see dispatcher `docs/process-example-usage.md`).
5. After deploy, configure `@ckb-cid/cli` `processTypeHash` to the **state** cell
   TYPE_ID script hash.

## Out of scope for this scaffold

- Spore / blindbox-specific payload codecs
- Publishing crates to crates.io / npm
