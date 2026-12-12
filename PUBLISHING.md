# Publishing @ckb-cid packages to npm

This document describes how to publish the `@ckb-cid/*` packages to npm.

## Prerequisites

1. You must be a member of the `@ckb-cid` npm organization
2. You must be authenticated: `npm login`
3. Working directory must be clean (committed changes on `main`)
4. All tests must pass: `pnpm test`
5. All packages must be built: `pnpm build`

## Package Dependencies

The packages have the following dependency chain:

```
@ckb-cid/intention (no internal deps)
  ↓
  ├─ @ckb-cid/cli (depends on intention only)
  ├─ @ckb-cid/intention-ccc (depends on intention)
  └─ @ckb-cid/payload-blindbox (depends on intention, separate library)
```

The CLI is independent of any specific Process payload plugin. `@ckb-cid/intention-ccc` is a CCC-based SDK for CID Intentions (browser + Node.js). `@ckb-cid/payload-blindbox` is a separate library that users can install and use to encode blindbox payloads before passing them to the CLI.

## Publishing from a Clean Build

**Use pnpm's recursive publish** — it automatically handles `workspace:*` → version conversion and publishes in dependency order:

```bash
# From repo root on main branch with clean working tree
git checkout main
git pull
pnpm install
pnpm build
pnpm test
pnpm publish -r --access public
```

**What this does:**
- `-r` publishes all workspace packages recursively in dependency order
- `--access public` ensures scoped packages are publicly accessible  
- pnpm automatically converts `workspace:*` to the actual version during publish
- Each package's `prepack` builds that package, not its workspace dependencies

**WARNING**: Do NOT use `npm publish` directly — npm does not rewrite `workspace:*` dependencies and will ship broken packages. Always use `pnpm publish -r`.

## CI / Detached HEAD

For CI environments or detached HEAD states where git checks would fail,
verify that the checkout is the intended release revision. Build the entire
workspace first: recursive publish skips package versions already on npm,
but their local build outputs are still needed when compiling dependents.

```bash
pnpm install --frozen-lockfile && pnpm build && pnpm test &&
  pnpm publish -r --access public --no-git-checks
```

Only use `--no-git-checks` when necessary — the default git checks prevent accidental publishes from dirty trees.

## Post-publish

After publishing, verify the packages on npm:

```bash
npm view @ckb-cid/intention
npm view @ckb-cid/intention-ccc
npm view @ckb-cid/payload-blindbox
npm view @ckb-cid/cli
```

## Version Bumping

Before publishing a new version:

1. Update version in each package's `package.json` to the new version
2. Commit: `git commit -am "Bump version to X.Y.Z"`
3. Tag: `git tag vX.Y.Z && git push origin main --tags`
4. Publish: `pnpm publish -r --access public`

## Troubleshooting

### "Package not found" during publish

Ensure you've published dependencies first. `pnpm publish -r` handles this automatically by publishing in dependency order (intention first, then cli, intention-ccc, and payload-blindbox in parallel).

### "403 Forbidden" or "You must be logged in"

Run `npm login` to authenticate, and ensure you're a member of the `@ckb-cid` npm organization.

### Missing `dist/` directory

Each package's `prepack` script runs `pnpm build` automatically. If you see errors about missing files, ensure TypeScript compilation succeeds first.
