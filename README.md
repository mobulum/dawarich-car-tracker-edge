# Dawarich Car Tracker — Cloudflare Edge Worker

Minimal Cloudflare Worker mounted in front of a Cloudflare Tunnel (or proxied origin) at `dawarich.example.com/*`.

- **Public Internet (via Cloudflare):** Exposes **only** the API endpoints required by `dawarich-car-tracker-android` / Overland, OwnTracks (HTTP mode), and Traccar Client v9+ (JSON) with native Cloudflare rate limiting, header sanitization, and payload checks. All web UI routes (`/`, `/users/sign_in`, `/setup/new`, `/sidekiq`) and other API endpoints return `404`/`405` at the edge without hitting the origin tunnel.
- **Local LAN (optional split-horizon DNS):** Resolve the same hostname directly to your local reverse proxy to bypass Cloudflare completely, keeping full access to the web UI, admin panel, `/sidekiq`, and the entire Dawarich API.

## Allowlisted Endpoints

| Method | Path | Tier / Limit | Auth | Max Body |
| :--- | :--- | :--- | :--- | :--- |
| `POST` | `/api/v1/overland/batches` | `ingest` (120/min/IP) | `Bearer` or `?api_key` | 512 KB |
| `POST` | `/api/v1/owntracks/points` | `ingest` (120/min/IP) | `Bearer` or `?api_key` | 64 KB |
| `POST` | `/api/v1/traccar/points` | `ingest` (120/min/IP) | `Bearer` or `?api_key` | 64 KB |
| `GET` | `/api/v1/users/me` | `ingest` (120/min/IP) | `Bearer` | 0 |
| `POST` | `/api/v1/auth/login` | `auth` (5/min/IP, gated by `ALLOW_PUBLIC_AUTH`) | None | 8 KB |
| `POST` | `/api/v1/auth/otp_challenge` | `auth` (5/min/IP, gated by `ALLOW_PUBLIC_AUTH`) | None | 8 KB |

## Client Configuration

- **Overland / `dawarich-car-tracker-android`:** `POST https://dawarich.example.com/api/v1/overland/batches` using either `Authorization: Bearer <YOUR_API_KEY>` or `?api_key=<YOUR_API_KEY>`.
- **OwnTracks (HTTP mode):** Set URL to `https://dawarich.example.com/api/v1/owntracks/points?api_key=<YOUR_API_KEY>` and disable HTTP Basic Auth in OwnTracks settings.
- **Traccar Client (v9+ only):** Set Server URL to `https://dawarich.example.com/api/v1/traccar/points?api_key=<YOUR_API_KEY>`. Only **Traccar Client v9.0+** (modern JSON `POST` protocol) is supported; the legacy OsmAnd query-string protocol (`< v9`) is **not** supported.

> **Note:** When clients authenticate via `?api_key=...`, the query string (including the API key) may appear in `wrangler tail` output.

## Commands

```bash
# Copy example config and set your domain/zone in wrangler.toml (gitignored)
cp wrangler.example.toml wrangler.toml

pnpm install
pnpm typecheck
pnpm test

# Deploy with current wrangler.toml defaults (ALLOW_PUBLIC_AUTH="true")
pnpm deploy

# Disable public /api/v1/auth/* endpoints after signing in your devices
pnpm deploy:auth-off

# Temporarily re-enable public /api/v1/auth/* endpoints (e.g. new device)
pnpm deploy:auth-on

# Stream live edge logs
pnpm tail
```

## Release & Verification Checklist

1. Run `pnpm typecheck && pnpm test`.
2. Commit and push changes to `origin main`.
3. Deploy explicitly (`pnpm deploy`, `pnpm deploy:auth-off` recommended after onboarding devices, or `pnpm deploy:auth-on`).
4. Verify live Cloudflare Edge responses:
   - `GET /users/sign_in` returns `404` with `x-edge-blocked: disallowed-path`.
   - `GET /api/v1/users/me` with an invalid Bearer token returns `401`.
   - Confirm `custom_domain` stays disabled in `wrangler.toml` so the Cloudflare Tunnel CNAME stays intact.
