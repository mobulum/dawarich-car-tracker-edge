# AGENTS.md

## Project Overview

`dawarich-car-tracker-edge` is a public repository containing the Cloudflare Edge Worker mounted in front of a Cloudflare Tunnel (or proxied origin).

- Exposes only the endpoints needed by `dawarich-car-tracker-android` / Overland, OwnTracks (HTTP mode), and Traccar Client v9+:
  - `POST /api/v1/overland/batches` (Bearer or `?api_key` required, `ingest` rate limiter: 120/min/IP)
  - `POST /api/v1/owntracks/points` (Bearer or `?api_key` required, `ingest` rate limiter: 120/min/IP)
  - `POST /api/v1/traccar/points` (Bearer or `?api_key` required, `ingest` rate limiter: 120/min/IP)
  - `GET /api/v1/users/me` (Bearer required, `ingest` rate limiter: 120/min/IP)
  - `POST /api/v1/auth/login` (gated by `ALLOW_PUBLIC_AUTH`, `auth` rate limiter: 5/min/IP)
  - `POST /api/v1/auth/otp_challenge` (gated by `ALLOW_PUBLIC_AUTH`, `auth` rate limiter: 5/min/IP)
- Blocks all web UI routes and other API paths at the edge (`404` / `405`, header `x-edge-blocked`).
- Local LAN traffic can optionally use split-horizon DNS to resolve directly to a local reverse proxy, bypassing Cloudflare completely.

## Security & Configuration Rules

- `wrangler.toml` is gitignored — configure it locally from `wrangler.example.toml`.
- Keep `custom_domain` **disabled** in `wrangler.toml` so the existing Cloudflare Tunnel CNAME record remains intact (use route + `zone_name`).
- NEVER commit real domains/hostnames, internal infrastructure details, Cloudflare API tokens, Wrangler credentials, raw user API keys, or secrets.
- Always strip `Cookie` upstream and `Set-Cookie` / version headers downstream; keep `Cache-Control: no-store`.

## Mandatory Release & Deploy Procedure

1. Run checks locally:
   ```bash
   pnpm typecheck && pnpm test
   ```
2. Audit `git status` and `git diff`, commit, and push to `origin main`.
3. Deploy with the intended public auth setting:
   - Default config (`ALLOW_PUBLIC_AUTH="true"`): `pnpm deploy`
   - Recommended after all devices are signed in: `pnpm deploy:auth-off`
   - Temporarily re-enable for onboarding a new device: `pnpm deploy:auth-on`
4. Verify live edge responses:
   - `GET /users/sign_in` → `404` with `x-edge-blocked: disallowed-path`
   - `GET /api/v1/users/me` (with dummy Bearer token) → `401`
   - Check `pnpm tail` if troubleshooting unexpected blocks or rate-limit responses.
