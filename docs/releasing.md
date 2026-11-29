# Releasing

The release workflow reads the Unreleased section of [the changelog](CHANGELOG.md) on master
and updates the open release PR. Automated releases stay on 3.x. Run `node scripts/release.mjs next`
to preview the proposed version. See [the versioning policy](semver.md) for changes to stable APIs.

Merging the release PR updates the package version on master and starts
[the publish workflow](../.github/workflows/publish.yaml). It runs `npm run check` through
`prepublishOnly` and publishes to npm with provenance.

## One-time setup

The workflow authenticates with npm trusted publishing (OIDC), so no npm token is stored.
On npmjs.com, open the `genaicode` package, then Settings → Trusted publishing, and add a
GitHub Actions publisher:

- Organization or user: `gtanczyk`
- Repository: `genaicode`
- Workflow filename: `publish.yaml`
- Environment: `npm`

The `npm` environment also exists in the repository's Settings → Environments, where it can
require a reviewer or restrict which tags may deploy.
