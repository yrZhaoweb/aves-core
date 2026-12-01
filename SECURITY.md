# Security Policy

## Supported Versions

| Version | Supported |
| --- | --- |
| `1.2.x` | Yes |
| `1.1.x` | Security fixes only (upgrade to `1.2.x` recommended) |
| `< 1.1.0` | No |

## Reporting a Vulnerability

Please do **not** open a public GitHub issue for security vulnerabilities.

Instead, report vulnerabilities privately through GitHub Security Advisories on the corresponding repository:

- `@yrzhao/aves-core`: https://github.com/yrZhaoweb/aves-core/security/advisories/new
- `@yrzhao/aves-node`: https://github.com/yrZhaoweb/aves-node/security/advisories/new

Include:

1. Affected package and version.
2. Minimal reproduction steps or proof-of-concept.
3. Potential impact (e.g., auth bypass, DoS, OOM, credential leak).

We aim to acknowledge reports within 48 hours and provide a remediation timeline within 7 days.

## Production Security Baseline

- Always terminate TLS and serve signaling over `wss://`.
- Configure `authHandler` and `authorizeRoomAction` on `AvesServer` for authenticated apps.
- Configure `maxPayload` on `WebSocketServer` to match `AvesServer`'s `maxMessageSize`.
- Enable `trustProxy: true` (or supply a custom `rateLimit.keyGenerator`) behind reverse proxies so rate-limit buckets are not shared across all users.
- Keep `maxReceiveFileSize` bounded on `AvesClient` to guard against browser memory exhaustion.
