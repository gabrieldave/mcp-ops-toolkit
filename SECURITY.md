# Security Policy

## Supported Versions

Security fixes are maintained for the latest minor/patch release on the `1.x` line of `@byblackeye/mcp-ops-toolkit`.

| Version | Supported |
| ------- | --------- |
| `1.x`   | Yes       |
| `< 1.0` | No        |

## Reporting a Vulnerability

Please **do not** report security vulnerabilities through public GitHub issues, discussions, or pull requests.

Instead, send a responsible disclosure report directly to:

- **Email:** `security@byblackeye.com`
- **Subject:** `[SECURITY] @byblackeye/mcp-ops-toolkit — <brief summary>`

Please include as much of the following information as possible to help us reproduce and resolve the issue quickly:

1. Affected package version (`@byblackeye/mcp-ops-toolkit`) and Node.js runtime version.
2. Component or tool involved (e.g., HTTP/SSE transport auth, SSRF/DNS/redirect validation, `fetch_external_api_metrics`, `append_structured_sheet_row`, or `send_ops_alert`).
3. Clear reproduction steps or a minimal proof-of-concept (without live credentials or third-party production secrets).
4. Impact assessment and any suggested mitigation.

## Disclosure Process & Response Timeline

- **Acknowledgment:** Within 48 hours of receiving your report.
- **Triage & Assessment:** Within 5 business days, including severity classification and remediation plan.
- **Fix & Advisory:** Coordinated patch release to npm (`@byblackeye/mcp-ops-toolkit`) and GitHub Releases once validated.

## Security Hardening Scope

`@byblackeye/mcp-ops-toolkit` enforces defense-in-depth defaults for untrusted agent inputs:

- **Fail-closed HTTP transport:** Refuses to start in HTTP mode without `MCP_HTTP_AUTH_TOKEN` unless `ALLOW_UNAUTHENTICATED_HTTP=true` is explicitly configured for local testing.
- **Outbound SSRF protection:** Blocks plain HTTP, private/RFC1918/CGNAT/loopback/cloud-metadata IP ranges (including IPv4-mapped IPv6), DNS responses resolving to private IPs, and HTTP `3xx` redirects.
- **Credential indirection:** Secrets are referenced by environment variable name (`authEnvVar`, `webhookEnvVar`), with a built-in denylist of sensitive runtime variables and optional allowlists (`ALLOWED_AUTH_ENV_VARS`, `ALLOWED_WEBHOOK_ENV_VARS`).
- **Spreadsheet formula injection defense:** Uses `valueInputOption=RAW` for Google Sheets API v4 and neutralizes leading formula characters (`=`, `+`, `-`, `@`, `\t`, `\r`).
