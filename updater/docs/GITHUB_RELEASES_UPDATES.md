# Updates through GitHub Releases

HitzQMS runs on a local server and database at each branch, with no cloud account. Updates
reach branch servers through **GitHub Releases** of `hitsolutions-soft/qms-universal`. The
`HitzQMS-Updater` service polls GitHub (`UpdateSource: "GitHubReleases"` in
`updater-config.json`) and installs during the night maintenance window.

GitHub is only the delivery channel. Before anything is installed, the updater checks:

1. **The manifest signature.** It must verify against the pinned Ed25519 key
   (`PinnedEd25519PublicKeys`, key id `release-key-prod-2026-v1`).
2. **Product, channel and version.** No downgrades are allowed, and the minimum updater
   version must be met.
3. **The installer.** Its size, SHA-512 and Authenticode publisher must match the signed manifest.
4. **Database backup.** A complete PostgreSQL backup must succeed before the installer runs.
   After installation, the backend and database health checks must pass.

A release that fails any check is not installed. Redirects are followed only to GitHub hosts, and
no credential is sent to GitHub.

## Channels

| Installation channel (`UpdateChannel`) | Takes |
|---|---|
| `pilot` | The newest release, including pre-releases. Drafts are never taken. |
| `stable` (default) | Only the latest full release. |

Each release carries a signed manifest for both channels:

- `release-manifest.pilot.json`, `release-manifest.pilot.sig.b64`, `release-manifest.pilot.keyid`
- the same three files for `stable`
- `HitzQMS-Setup-v<version>-x64.exe`

## Sending an update

1. Bump `version` in `package.json` and merge to `main`. Releases run only from protected branches.
2. In GitHub, open **Actions → QMS Universal Staged Release Pipeline → Run workflow**.
   Choose `action = publish` and enter the version. Approve the `release-pilot` deployment.
   This builds, signs and publishes a **pre-release**, which only `pilot` installations take.
3. Once pilot branches are fine, run the workflow again with `action = promote` and the same
   version. Approve `release-stable`. The release becomes the latest full release, and every
   `stable` branch takes it at its next maintenance window.

To publish and promote in one run, tick `promote_to_stable` when publishing.

## What the pipeline needs

| Name | Where | Status |
|---|---|---|
| `HITZQMS_ED25519_PRIVATE_KEY_B64` | Secret in the `release-pilot` environment | Set |
| `ED25519_SIGNING_KEY_ID`, `ED25519_PINNED_PUBLIC_KEY_B64` | Repository variables | Set |
| `AUTHENTICODE_SIGN_CMD` | Secret in the `release-pilot` environment | Optional: not set yet (see below) |
| `AUTHENTICODE_PUBLISHER_SUBJECT`, `AUTHENTICODE_PUBLISHER_THUMBPRINT_SHA256` | Repository variables | Optional: not set yet |

Branch servers need outbound HTTPS to `api.github.com`, `github.com` and `*.githubusercontent.com`.
Unauthenticated GitHub API calls are limited to 60 an hour per public IP address. The default
polling interval of 60 minutes stays well within that.

## Without a code-signing certificate

Until a certificate is configured, installers are published without an Authenticode signature.
The shipped config sets `RequireAuthenticodeSignature: false`, so branches accept them. They
are still protected by the Ed25519-signed manifest, which pins the installer's exact SHA-512
and size: a swapped or altered installer is rejected. Windows shows "Unknown publisher" if
someone runs such an installer by hand.

Once a certificate exists, add `AUTHENTICODE_SIGN_CMD` and the publisher variables. Then set
`RequireAuthenticodeSignature: true` in the template so branches require the signature again.
