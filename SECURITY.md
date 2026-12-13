# Security Policy

## Supported Versions

Security fixes are applied to the latest release on `main`.

## Reporting a Vulnerability

Please do **not** open a public GitHub issue for security vulnerabilities.

Instead, report vulnerabilities privately through [GitHub Private Vulnerability Reporting](https://github.com/jorotodorovv/agenthaul/security/advisories/new).

Include as much of the following as you can:

- Affected `agenthaul` version and environment (OS, Node/Bun version, provider/runner)
- Clear reproduction steps or a minimal proof of concept
- Potential impact (for example: credential exposure, command injection, or unintended file upload)

You can expect an acknowledgment within 72 hours. Once confirmed, we will coordinate a fix and disclosure timeline with you.

## Security Model Notes

- **Secrets stay local by default:** `.env*` files, private keys, and local settings are excluded from working-tree uploads. Only environment variables explicitly listed in `forwardEnv` (or cache/sink credentials you configure) are sent to remote machines or services.
- **Pre-upload secret scanning:** `agenthaul check` and `agenthaul run` scan files queued for upload for hardcoded keys and private key blocks before syncing (configurable under `sync.secretScan`).
- **Ephemeral machine lifetimes:** Ephemeral machines carry provider-enforced lifetimes and can be inspected or removed with `agenthaul reap`.
- **Third-party providers:** Vulnerabilities in cloud providers or third-party SDKs (Freestyle, Instabox, Modal, GitHub Codespaces, Codemagic, etc.) should be reported directly to those vendors.
