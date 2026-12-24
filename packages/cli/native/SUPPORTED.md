# Supported embedded native platforms

The CLI loads platform artifacts from `packages/cli/native/<platform>-<arch>/`
for the current Node `process.platform` and `process.arch`:

- `libssri_ckb_vm.{so,dylib}` (or `ssri_ckb_vm.dll` on Windows) for in-process CKB-VM
- `ckb-cinnabar` (or `ckb-cinnabar.exe` on Windows) for `cid process deploy` and `cid process migrate`

A published `@ckb-cid/cli` layout must include both artifacts for each platform
below. `cid --help` alone does not prove the VM or Cinnabar binary loads.
`CID_CINNABAR_BIN` can override the embedded Cinnabar executable for development
and tests. Deploy and migrate do not look up `ckb-cinnabar` on `PATH`.

| Key (`<platform>-<arch>`) | OS | CPU | CKB-VM library | Cinnabar binary |
| --- | --- | --- | --- | --- |
| `linux-x64` | Linux | x86-64 | `libssri_ckb_vm.so` | `ckb-cinnabar` |
| `darwin-arm64` | macOS | Apple Silicon (ARM64) | `libssri_ckb_vm.dylib` | `ckb-cinnabar` |

Other combinations (for example `darwin-x64`, `linux-arm64`, `win32-x64`) are
**not** supported in the shipped npm layout until both artifacts are added here
and listed in `src/ckb/native-platforms.ts`.

The embedded Cinnabar revision is pinned in `packages/cinnabar-bin/PIN.json`.

## Producing artifacts

Host build (copies only the current platform and leaves the other committed
platform directory unchanged). `@ckb-cid/cinnabar-bin` reuses a staged host
`ckb-cinnabar` when it is already present; pass `--force`, set
`CID_REBUILD_CINNABAR=1`, or run `pnpm --filter @ckb-cid/cli run build:cinnabar`
to rebuild:

```bash
pnpm --filter @ckb-cid/ssri-ckb-vm run build
pnpm --filter @ckb-cid/cinnabar-bin run build
```

Cross-build Darwin ARM64 SSRI from Linux (requires Zig + `cargo-zigbuild` and
`rustup target add aarch64-apple-darwin` for the crate toolchain):

```bash
pnpm --filter @ckb-cid/ssri-ckb-vm run build:darwin-arm64
```

When `SSRI_NATIVE_TARGET` / `CINNABAR_NATIVE_TARGET` is set, the copy scripts
only search that target's output directory and verify the file format
(Mach-O / ELF / PE). They do **not** fall back to a host artifact.

Build every supported SSRI library from a Linux x86-64 host:

```bash
pnpm --filter @ckb-cid/ssri-ckb-vm run build:supported
```

Cinnabar uses `reqwest` with `native-tls`. A Linux host build needs OpenSSL
development headers (`libssl-dev` on Debian/Ubuntu). The staged Linux binary
links `libssl.so.3` and `libcrypto.so.3` at runtime.

### Darwin ARM64 Cinnabar

`packages/cli/native/darwin-arm64/ckb-cinnabar` is a Mach-O ARM64 executable
built on macOS ARM64 from the pinned revision. A Linux `cargo-zigbuild` of that
crate cannot link Apple frameworks (`Security`, `SystemConfiguration`,
`CoreFoundation`) without MacOSX.sdk, so Linux host builds and `pnpm pack` /
`prepack` copy only the Linux Cinnabar binary and keep the committed Darwin
binary in place.

`@ckb-cid/cinnabar-bin` has no Linux `build:darwin-arm64` / `build:supported`
script for Cinnabar. On macOS ARM64, from the repository root:

```bash
rustup toolchain install 1.100.1
pnpm --filter @ckb-cid/cinnabar-bin run build:force
```

That host build copies a Mach-O ARM64 `ckb-cinnabar` into
`packages/cli/native/darwin-arm64/`. The Darwin binary links macOS system
frameworks only (`Security`, `SystemConfiguration`, `CoreFoundation`,
`libiconv.2.dylib`, `libSystem.B.dylib`).

## Clean-install smoke check

After packing or copying `bin/`, `dist/`, `native/`, and `package.json` into a
fresh install directory (with `koffi` available), run a real guest — for example
the fixtures under `packages/ssri-ckb-vm/fixtures/` via `Process.init_state` —
on each supported host, and confirm `native/<platform>/ckb-cinnabar --help`
works. Do not treat `cid --help` as sufficient.
