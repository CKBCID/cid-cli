# {{PROJECT_NAME}}

Generic **CID Process** project scaffolded by `cid process new`.

Based on the dispatcher example Process
([`cid_process_example`](https://github.com/CKBCID/ckb-common-intention-dispatcher/tree/main/contracts/cid_process_example)
+ [`cid-process-example-policy`](https://github.com/CKBCID/ckb-common-intention-dispatcher/tree/main/crates/cid-process-example-policy)).

## Layout

| Path | Role |
|------|------|
| `contracts/{{CONTRACT_CRATE}}/` | RISC-V Process **lock** + SSRI (`Process.batch` / `filter` / `assemble`) |
| `crates/{{POLICY_PACKAGE}}/` | Process-owned business policy (deposit floor, fee, classification, lock args) |
| `AGENTS.md` | Guidance for developers and coding agents working in this repo |

## Intention payload

Intention payload is **opaque hex** supplied by the caller (for example
`cid intention encode|send --payload-hex 0x…`). This project does **not** include
a payload encoder; encode bytes with whatever tool matches your Process.

## Build

```bash
# one-time: RISC-V target + clang 16+
make -C contracts/{{CONTRACT_CRATE}} prepare

# release binary → build/release/{{CONTRACT_CRATE}}
make -C contracts/{{CONTRACT_CRATE}} build
```

Host-side policy tests (no RISC-V link):

```bash
cargo test -p {{POLICY_PACKAGE}}
```

## Next steps

1. Customize `crates/{{POLICY_PACKAGE}}` (deposit minimum, fee rate, asset rules).
2. Adjust SSRI / Verify in `contracts/{{CONTRACT_CRATE}}/src/` as needed.
3. Deploy Process **code** + **state** cells (TYPE_ID identity) with your own tooling —
   `cid process deploy` is not implemented in the CLI yet.
4. Point `processTypeHash` / `--process-type-hash` at the state cell TYPE_ID script hash
   when sending Intentions with `@ckb-cid/cli`.

See **AGENTS.md** for the Process SSRI interface and on-chain verification expectations.
