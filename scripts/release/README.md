# Releasing storage alphas

## Contributing

Use `pnpm exec changeset` for user-facing changes. Select `@supergranular/storage` and describe the impact on callers. Choose patch, minor or major for fixes, improvements or breaking changes. These classifications organize release notes. While in alpha every release advances the numbered prerelease by one. Documentation and test-only changes can omit a changeset.

Run `pnpm release:preview` after `pnpm install --frozen-lockfile`. The preview builds TypeScript, prepares temporary manifests and changelog, inspects the tarball, installs it and opens a database written by the previous published npm version. It needs npm registry access. It leaves the tracked files alone.

## Preparing and approving a release

1. Select **Actions → Prepare alpha → Run workflow** on `main`. The job stops if there are no pending storage changesets.
2. Use the link in the job summary to open or review the PR from `automation/storage-alpha` into `main`. The job owns that branch and refreshes it with a lease. Make corrections through ordinary PRs to main and run preparation again.
3. Review the package versions, Blood install references, changelog and generated `release/storage.json`. Check **Storage integrity**. If main has advanced, rerun preparation before merging. A stale release merge fails verification and requires reverting the release commit before preparing again.
4. **Merging the release PR authorizes npm publication.** Use a human merge or squash merge. Regular PRs and manual tag pushes do not publish.

The first planned version is 0.1.0-alpha.4 because Blood and Git already used alpha.3 while npm shipped alpha.2. Subsequent versions must agree across both package manifests. Storage format versions are independent.

## Publication and recovery

The workflow checks the merged PR identity, reconstructs the expected release from its first parent, and rejects additional changes. The full storage suite runs on the release PR and again on the merged commit. A separate packaging job tests the exact tarball passed to npm. The npm trusted publisher must authorize this repository and `publish.yml`. Only the npm job requests an OIDC token. The GitHub prerelease job creates the tag at the verified commit after verifying the npm integrity, alpha alias and a clean installation.

If an external step fails, inspect the job logs and rerun failed jobs on the same commit. If publication tooling needed a fix, run **Publish storage alpha** on main. This rechecks the latest human release merge and rebuilds its tarball from that commit. A changed package, Blood source or lockfile blocks this retry. An already published version must match the artifact digest. A tag must point at that commit. Stop and investigate conflicts instead of moving a tag or replacing a published version. The workflow only updates the npm alpha channel. Stable promotion requires a separate decision.

GitHub Actions requires branch write access. This process does not need permission to open or approve PRs. Require the **Storage integrity** check in repository rules to enforce it before merging.
