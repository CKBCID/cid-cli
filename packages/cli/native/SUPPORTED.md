# Supported embedded CKB-VM platforms

The CLI loads `packages/cli/native/<platform>-<arch>/libssri_ckb_vm.{so,dylib}`
(or `ssri_ckb_vm.dll` on Windows) for the current Node `process.platform` and
`process.arch`. A published `@ckb-cid/cli` layout must include an artifact for
each platform below; `cid --help` alone does not prove the VM loads.

| Key (`<platform>-<arch>`) | OS | CPU | Library name |
| --- | --- | --- | --- |
| `linux-x64` | Linux | x86-64 | `libssri_ckb_vm.so` |
| `darwin-arm64` | macOS | Apple Silicon (ARM64) | `libssri_ckb_vm.dylib` |

Other combinations (for example `darwin-x64`, `linux-arm64`, `win32-x64`) are
**not** supported in the shipped npm layout until an artifact is added here and
listed in `src/ckb/native-platforms.ts`.

## Producing artifacts

Host build (copies only the current platform):

```bash
pnpm --filter @ckb-cid/ssri-ckb-vm run build
```

Cross-build Darwin ARM64 from Linux (requires Zig + `cargo-zigbuild` and
`rustup target add aarch64-apple-darwin` for the crate toolchain):

```bash
pnpm --filter @ckb-cid/ssri-ckb-vm run build:darwin-arm64
```

When `SSRI_NATIVE_TARGET` is set, `copy-native.mjs` only copies that target's
artifact and verifies the file format (Mach-O / ELF / PE). It does **not** fall
back to a host library.

Build every supported platform from a Linux x86-64 host:

```bash
pnpm --filter @ckb-cid/ssri-ckb-vm run build:supported
```

## Clean-install smoke check

After packing or copying `bin/`, `dist/`, `native/`, and `package.json` into a
fresh install directory (with `koffi` available), run a real guest — for example
the fixtures under `packages/ssri-ckb-vm/fixtures/` via `Process.init_state` —
on each supported host. Do not treat `cid --help` as sufficient.
