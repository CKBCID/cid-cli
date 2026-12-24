# {{PROJECT_NAME}}

Generic **CID Process** project scaffolded by `cid process new`.

Based on the dispatcher example Process
([`cid_process_example`](https://github.com/CKBCID/ckb-common-intention-dispatcher/tree/main/contracts/cid_process_example)
+ [`cid-process-example-policy`](https://github.com/CKBCID/ckb-common-intention-dispatcher/tree/main/crates/cid-process-example-policy)).

## Layout

| Path | Role |
|------|------|
| `Makefile` | Project commands for building contracts, testing the policy and cleaning artifacts |
| `contracts/{{CONTRACT_CRATE}}/` | RISC-V Process **lock** + SSRI (`Process.new_context` / `batch` / `handle` / `assemble` / `init_state`) |
| `crates/{{POLICY_PACKAGE}}/` | Process-owned business policy (deposit floor, fee, classification, lock args) |
| `AGENTS.md` | Guidance for developers and coding agents working in this repo |

## Intention payload

Intention payload is **opaque hex** supplied by the caller (for example
`cid intention encode|send --payload-hex 0x…`). This project does **not** include
a payload encoder; encode bytes with whatever tool matches your Process.

## Build and test

Use stable Rust via rustup, Make and Clang 16 or newer with RISC-V support.
From the project root, install the Rust target once and run the checks.

```bash
make prepare
make check
```

| Command | What it does |
|---|---|
| `make prepare` | Installs the `riscv64imac-unknown-none-elf` Rust target. |
| `make` or `make build` | Builds the contracts and writes `build/release/{{CONTRACT_CRATE}}`. |
| `make test` | Runs `{{POLICY_PACKAGE}}` tests on the host. |
| `make check` | Runs the policy tests and builds the contracts. |
| `make clean` | Runs `cargo clean` and removes `build/release/`. |

To select a compiler, run `make build CLANG=clang-18`. Once Cargo has
created `Cargo.lock`, use `make check CARGO_ARGS=--locked` to keep it unchanged.

## Next steps

1. Customize `crates/{{POLICY_PACKAGE}}` (deposit minimum, fee rate, asset rules).
2. Adjust SSRI / Verify in `contracts/{{CONTRACT_CRATE}}/src/` as needed.
3. Build with `make build` or `cid process build`. Choose a funded account from
   `ckb-cli account list` to sign and pay for the testnet deployment. By default,
   the payer owns the code cell and controls upgrades. To assign a different owner,
   add `--contract-owner-address` followed by that account's testnet address.

   ```bash
   printf 'Payer testnet address > ' && read -r PAYER_ADDRESS &&
   cid process deploy --contract {{CONTRACT_CRATE}} --tag v0.1.0 \
     --payer-address "$PAYER_ADDRESS"
   ```

4. After confirmation, mint the state cell (`Process.init_state` supplies initial
   data). `--payer-address` is optional and defaults to the deployed contract's
   `contract_owner_address`. Pass a funded account to pay from a different payer:

   ```bash
   cid process state create --contract {{CONTRACT_CRATE}} --tag v0.1.0
   ```

   Point `processTypeHash` / `--process-type-hash` at the printed state TYPE_ID
   script hash.

See **AGENTS.md** for the Process SSRI interface and on-chain verification expectations.
