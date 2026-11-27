# Release security setup (maintainer action required)

Workflow changes in this repository **do not** configure GitHub's access
controls. Before using either publish workflow, a maintainer must configure:

1. In **Settings → Environments**, create `npm-publish` and
   `vscode-marketplace`. Set required reviewers on both, disable self-review,
   and limit deployment branches/tags to the reviewed release refs. Move
   `NPM_TOKEN` to the `npm-publish` environment, and `VSCE_PAT` and `OVSX_PAT`
   to `vscode-marketplace` as environment secrets.
2. Protect `main` and the release tag patterns (`v*` and
   `vscode-extension-v*`) with repository rulesets. Require pull requests,
   CI checks, and code-owner approval for `.github/`, `src/security/`, and
   `src/engine/baseline.ts`. Restrict tag creation and updates to trusted
   maintainers. Confirm `@kztJames01` in `.github/CODEOWNERS` is the intended
   reviewer; replace it if ownership has changed.
3. Restrict who can publish GitHub Releases. Review the release commit, tag,
   package version and tarball before approval. Do not publish an existing npm
   version or move an existing tag.

**Until these settings are applied and checked in GitHub, tag/release triggers
remain capable of starting publishing jobs.** An `environment:` name or a
`CODEOWNERS` file by itself does not enforce a human approval.

The npm workflow requests OIDC only for `npm publish --provenance`; the
extension workflow continues to use marketplace PATs. Publishing requires
separate explicit authorization and is not part of local validation.
