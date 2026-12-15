# magpie--Loomy

Fork of the native Loomy provider plugin for magpie. Provider id stays `loomy`. Network-only sign-in, live model catalog, credit routing, rate-limit handling and credential hardening remain unchanged. No MCP tools.

Install:

```powershell
magpie plugin add github:nircikt/magpie--Loomy
magpie provider on loomy
```

Verify with: `magpie plugin list`, `magpie providers`, `magpie provider test loomy`, `magpie models`.

Development: `npm test && npm run check && npm run check:ua`

Provider options: `body_dedupe` (lossless duplicate-message removal, default on). `LOOMY_PROXY` is an optional fallback for intermittent host DNS failures. Sign-in uses SMS or a pasted session; no official desktop client is required. See `docs/internals.md` and `docs/security.md` for protocol and security details.
