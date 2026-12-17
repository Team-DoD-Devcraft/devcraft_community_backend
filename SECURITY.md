# Security Policy

## Reporting a Vulnerability (Private Only)

Never open a public GitHub issue for security vulnerabilities or credential exposures.
Report issues privately using GitHub **Security -> Advisories -> Report a vulnerability** (Private Vulnerability Reporting) or contact the service maintainers directly.

## Security Baseline

- Only `main` is actively maintained.
- Protected endpoints verify `RS256` JWTs (`iss`, `aud`, `exp`, `nbf`, `sub`); never trust unverified user identifiers in request bodies.
- Security CI enforces secret-hygiene scanning and blocking `npm audit --omit=dev --audit-level=high`.
