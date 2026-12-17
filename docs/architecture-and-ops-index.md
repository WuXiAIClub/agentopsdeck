# AgentOpsDeck Architecture & Operations Index

This index consolidates operational references and cross-links for v1.0.7+ (DOC-05, DOC-06, DOC-07, DOC-08, DOC-10, DOC-11, DOC-12, DOC-14).

## Quick References

- **Installation & Doctor**: Use `aod-doctor` and `create-local-config` for initial setup and diagnostics.
- **Security Hardening**: HTML entry responses enforce `X-Frame-Options: DENY`, `Content-Security-Policy: frame-ancestors 'none'`, and `Referrer-Policy: strict-origin-when-cross-origin`.
- **Protocols**: Supports OSC 7501 rev 0.4 status/query frames and AHP multi-version capability negotiation.
- **Testing & Coverage**: Set `AOD_TEST_COVERAGE=1` with `scripts/run-source-tests.mjs` to collect Node test coverage.
