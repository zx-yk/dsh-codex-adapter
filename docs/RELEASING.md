# Release checklist

This repository has **two independent release surfaces**. Doing one does not
update the other:

1. **Git tags** (`git push origin vX.Y.Z`) update the Tags page and the code.
2. **GitHub Releases** (`https://github.com/zx-yk/dsh-codex-adapter/releases`)
   are separate objects. They are created by
   `.github/workflows/github-release.yml` on a tag push, or backfilled with
   `npm run github:releases`.

## Normal release

```bash
cd D:\\123\\pc-fix\\dsh-codex-adapter
npm test
npm run verify            # client + process-endpoint checks (all platforms)
npm run verify:guardrails # recursion guard + cwd lock (Phases A/C run on Windows too)
npm run build
npm run smoke:pack
node scripts/bump-version.mjs X.Y.Z
# bump-version rebuilds the bundle and rewrites every README badge; commit the generated files
git add -A
git commit -m "release: vX.Y.Z"
git tag -a vX.Y.Z -m vX.Y.Z
git push origin main
git push origin vX.Y.Z
npm publish --access public --tag latest
```

After the tag push, open **Actions → github-release** and confirm the run
created `vX.Y.Z`. Do not stop at `npm publish`: npm, git tags and GitHub
Releases are three different destinations.

## Release notes

Every release ships a checked-in notes file at `docs/releases/vX.Y.Z.md`.
The `github-release` workflow and `npm run github:releases` publish that file
as the GitHub Release body when it exists, and fall back to the commit list
otherwise.

Write the notes in Chinese for users:

- Describe functional changes only: new features, behavior changes, fixes.
- Do not mention any personal information: names, email addresses, handles,
  machine-specific paths or local environment details.
- Keep the changelog comparison link at the end.

`tests/release-notes.test.mjs` rejects notes containing an email address, an
author line, or a machine-specific path.

## What bump-version and smoke-pack now guard

`bump-version` rewrites the version in `package.json`, the plugin manifest,
`src/server.mjs` **and every README** (15 files), matched through the stable
`<code data-adapter-version>` marker rather than the localized "latest" label.
`smoke-pack` fails when any shipped README's marker disagrees with
`package.json`, so a translation can no longer keep advertising an older
release (README.zh.md once said 0.1.22 while the package was at 0.2.8).

`npm run verify:guardrails` drives the real origin guard, the real cwd lock
and the real bundled server. On POSIX it also dispatches through a fake `agy`
CLI (a shell script). Windows cannot spawn that double, so Phase B is skipped
there with a printed notice while Phases A and C still run — on Windows the
command is a passing gate, not an exit-2 stub. The fake-CLI dispatch paths
remain POSIX-only and are covered on Windows by `tests/cli-workers.test.mjs`.
See [KNOWN-ISSUES.md](./KNOWN-ISSUES.md).

## Missing/backfilled releases

```powershell
$env:GH_TOKEN = "<PAT with Contents: write>"
npm run github:releases
```

The script creates a release for every `v*` tag that has none. It is safe to
run again: existing releases are skipped.

## Why this file exists

A release was published to npm and tagged in git while the GitHub Releases page
still showed an older version. That was not a failed push; it was a missed
third surface. Future releases must verify all three.
