# Publishing @ckb-cid packages to npm

This document describes how to publish the `@ckb-cid/*` packages to npm.

## Prerequisites

1. You must be a member of the `@ckb-cid` npm organization
2. You must be authenticated: `npm login`
3. All tests must pass: `pnpm test`
4. All packages must be built: `pnpm build`

## Package Dependencies

The packages have the following dependency chain:

```
@ckb-cid/intention (no internal deps)
  ↓
@ckb-cid/payload-blindbox (depends on intention)
  ↓
@ckb-cid/cli (depends on intention + payload-blindbox)
```

## Publish Order

**IMPORTANT**: Packages must be published in dependency order to ensure `workspace:*` protocol dependencies are properly resolved to real versions on npm.

### 1. Publish `@ckb-cid/intention` first

```bash
cd packages/intention
npm publish
```

### 2. Update `payload-blindbox` dependency and publish

```bash
cd ../payload-blindbox
# Edit package.json: change "@ckb-cid/intention": "workspace:*" to "@ckb-cid/intention": "0.1.0"
npm publish
# Revert package.json: restore "workspace:*" for local development
```

### 3. Update `cli` dependencies and publish

```bash
cd ../cli
# Edit package.json: change both workspace:* deps to real versions:
#   "@ckb-cid/intention": "0.1.0"
#   "@ckb-cid/payload-blindbox": "0.1.0"
npm publish
# Revert package.json: restore "workspace:*" for local development
```

## Automated Publish with pnpm

Alternatively, use pnpm's built-in publish workflow which handles `workspace:*` → version conversion automatically:

```bash
# From repo root, publish all packages in dependency order
pnpm publish -r --access public --no-git-checks
```

**Notes:**
- `-r` publishes all workspace packages recursively in dependency order
- `--access public` ensures scoped packages are publicly accessible
- `--no-git-checks` skips git checks (useful for CI)
- pnpm automatically converts `workspace:*` to the actual version during publish

## Post-publish

After publishing, verify the packages on npm:

```bash
npm view @ckb-cid/intention
npm view @ckb-cid/payload-blindbox
npm view @ckb-cid/cli
```

## Version Bumping

Before publishing a new version:

1. Update version in each package's `package.json`
2. Follow the publish order above
3. Tag the release: `git tag v0.1.0 && git push origin v0.1.0`

## Troubleshooting

### "workspace:* is not a valid version"

This means you tried to publish without converting `workspace:*` to a real version. Either:
- Use `pnpm publish -r` which handles this automatically, or
- Manually edit package.json to replace `workspace:*` with the real version before publishing

### "Package not found" during publish

Ensure you've published dependencies first. For example, `@ckb-cid/cli` cannot be published until both `intention` and `payload-blindbox` are available on npm.

### "403 Forbidden" or "You must be logged in"

Run `npm login` to authenticate, and ensure you're a member of the `@ckb-cid` npm organization.
