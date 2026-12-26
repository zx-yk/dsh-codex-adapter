# Publishing a release

A release has three parts. The Git tag identifies the source, the GitHub Release carries the notes and installer, and npm serves the package name. The release command checks the installation against the checkout and compares the SHA-512 of both downloads with the tested archive.

## Prepare and verify

Start from an up-to-date main branch with a clean checkout. Run these commands in the repository root, replacing X.Y.Z with the intended version.

```bash
git pull --ff-only origin main
pnpm install --frozen-lockfile
node scripts/bump-version.mjs X.Y.Z
pnpm exec tsc --noEmit -p tsconfig.client.json
pnpm run verify
pnpm run verify:guardrails
```

The version command locates npm, checks the package and plugin manifests and the version marker in every README, then rebuilds both bundles. It restores the edited files and bundles if building fails. The MCP version is embedded from package.json during the build. The Hub reads its version when it loads.

Write the Chinese release notes in `docs/releases/vX.Y.Z.md`. Describe the functional changes, upgrade steps and known limitations. Leave out personal information, machine paths, email addresses and author lines. Review the diff and commit the intended files including both bundles.

```bash
node scripts/release-local.mjs
```

This builds, runs the test suite and smoke tests, packs into `dist/`, installs the tarball in a temporary directory and compares the shipped files with the checkout. On Windows the fake POSIX agy executable is skipped. The real cwd lock, origin guard and MCP checks still run. To select a specific package manager, set `ADAPTER_PM` to `npm` or `pnpm`.

Use the resulting archive for desktop testing. Check the reported runtime versions after restarting DSH and the MCP client. Send tasks to two directories and confirm both the sidebar grouping and their actual working directories. Verify a queue handoff and a continuation.

## Publish the tested archive

Push the tested commit to main first. Set `GH_TOKEN` or `GITHUB_TOKEN` with repository write access. Use an authenticated npm CLI or configure `NODE_AUTH_TOKEN` for npm. Keep credentials out of the repository and command arguments.

```bash
git push origin main
node scripts/release-local.mjs --draft --tag --publish --tarball dist/zoraxylia-dsh-codex-adapter-X.Y.Z.tgz
```

The command stages the verified archive in a GitHub draft, pushes the matching tag, publishes those bytes to npm, downloads the package for comparison, then makes the draft public and checks the public asset. The command waits up to ten minutes for both the npm version and the tarball when the registry returns 404. A different digest for the same version stops the release.

## Resume after an accepted upload

If npm accepted the upload and the readback was interrupted, stay on the tagged commit and reuse the exact tested archive.

```bash
node scripts/release-local.mjs --resume --draft --tarball dist/zoraxylia-dsh-codex-adapter-X.Y.Z.tgz
```

Resume compares the existing GitHub attachment and the npm download with the local file before making the draft public. It skips rebuilding, tagging and uploading. Omit `--draft` to check npm alone. If the original run stopped before the npm upload, rerun the normal publish command with the same archive. A matching release or package is reused.

## Publish through Actions

To delegate npm publishing to GitHub Actions, run the following after pushing main.

```bash
node scripts/release-local.mjs --draft --tag --tarball dist/zoraxylia-dsh-codex-adapter-X.Y.Z.tgz
gh workflow run release.yml --ref vX.Y.Z -f publish=true
```

The manual `release.yml` workflow downloads the draft, verifies it in a fresh checkout, publishes it and checks both downloads. It defaults to verification only. For publishing, configure the npm trusted publisher for this workflow or a repository secret named `NPM_TOKEN`. The tag workflow `github-release.yml` leaves existing drafts intact. A plain tag push without a draft only creates a GitHub listing. Use the full release flow to attach the installer and publish to npm.

Verify the tag commit, GitHub asset and npm dist-tag after publication.

```bash
git rev-list -n 1 vX.Y.Z
gh release view vX.Y.Z --json isDraft,tagName,assets
npm view @zoraxylia/dsh-codex-adapter@latest version dist.integrity
```

## Backfill old releases

With `GH_TOKEN` set, `npm run github:releases` reads the notes for missing GitHub releases and leaves existing ones alone. It does not change npm.
