# Changelog

All notable changes to `magpie-plugin-today` are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and [Semantic Versioning](https://semver.org/).

## [0.4.3] - 2027-01-02

### Fixed
- **Streamed tool-call usage reporting** (#1, thanks `@bandaoworld`): emit a `usage` SSE chunk before `finish_reason: "tool_calls"` when `stream_options.include_usage` is enabled.
- **Reset-card payload & subscription renew mapping** (#1, thanks `@bandaoworld`): parse `/v1/pricing/resets` in its current `{ items, totalCount, paging }` shape (keeping backwards compatibility with `{ remaining }` / `{ count }` and ignoring the `2199-12-31` never-expires sentinel), and report `renew: "auto"` only for `active` / `trialing` / `renewing` subscriptions.

## [0.4.2] - 2027-01-01

### Fixed
- **International (`today-global`) one-click Google sign-in**: `today.ai/login` migrated its web buttons to desktop-only `window.WebExtendedAPI.account.signInWithOAuth`, causing standalone browsers to show "This feature is currently unavailable". One-click sign-in for `today-global` now calls `POST auth.today.ai/api/auth/sign-in/social` directly, seeds the returned PKCE state cookie via CDP `Storage.setCookies`, and navigates straight to Google OAuth.
- **Browser one-click sign-in retry bug**: `waitForBrowserLogin` previously blacklisted a cookie permanently on its first failed exchange (e.g., transient TLS reset or mid-redirect cookie), causing a 5-minute timeout. It now retries after a short cooldown and surfaces the last exchange error if it still times out.
- **Bare 401 session preservation**: Inspired by `workbuddy` `0.2.104`, empty/HTML/codeless 401 responses and transient token-exchange network failures no longer mark a healthy sign-in as `x-magpie-sign-in: expired` (`x-magpie-sign-in: kept` is returned instead).
- **OpenCode 2.x compatibility**: Synced `opencode2.mjs` with the latest upstream adapter so `chat.headers` (`x-today-session`) and model variant settings reach requests on OpenCode 2.x.

### Changed
- Aligned `User-Agent` (`TodayDesktop/2.0.0 (web)`) with `APP_VERSION` (`2.0.0`) across all endpoints and added a 10-minute cooldown in `TokenKeeper` for already-refused session cookies to avoid hammering `/api/token`.
- Synced `CLIENT_CAPABILITIES` with the latest Today AI web client capabilities while keeping `pricing.model_options.v2` isolated to `/v1/model-services/*`.

## [0.4.0] - 2026-12-07

### Added
- **Dual-site native tool calling (Device Tools / Function Calling)** for both China (`today`) and International (`today-global`):
  - Registers or idempotently reuses a deterministic `linux-connector` device per `(site, account)` (no extra disk state, resilient to 115s JWT rotation).
  - Uploads OpenAI `tools[]` to `PUT /registry/devices/{id}/tools` after WebSocket handshake.
  - Handles `invocation.request` → `invocation.ack` + `client.received` → suspends the WebSocket run and returns standard OpenAI `tool_calls` (streaming, non-streaming, and chained multi-step tool loops).
  - Resumes the exact same WebSocket run via `invocation.result` when the agent returns `role: "tool"`, with pop-on-resume and timeout cleanup to prevent leaks.
  - Declares `capabilities.toolcall: true` by default (configurable via plugin option `tools: false`).
- **Redesigned bilingual documentation**: split into `README.md` (English) and `README.zh-CN.md` (简体中文) with centered hero logo, badges, Mermaid architecture diagram, and compact feature/privacy tables.
- Added `CHANGELOG.md`.

### Fixed
- Used explicit `iterator.next()` instead of `for await ... break` when suspending a tool call so reasoning/thinking frames emitted before `invocation.request` never prematurely close the WebSocket.

## [0.3.0] - 2026-12-07

### Added
- **`reasoning_content` passthrough**: streams and aggregates Today AI thinking parts as standard OpenAI `reasoning_content` (enabled by default; disable with `reasoning: false`).
- **First-turn `system` / `developer` prompt preservation**: preserves system instructions on the first turn of each isolated task conversation without repeating them on subsequent turns.
- **Upstream `429 Retry-After` forwarding**: passes upstream rate-limit `Retry-After` headers through to Magpie / agents.
- **Concurrent `/api/token` deduplication**: `TokenKeeper` shares in-flight token exchange promises per `(site, account)`.
- **Optional `TODAY_BROWSER_PROFILE` env var**: lets users opt in to a dedicated isolated browser profile directory while keeping the default ephemeral `mkdtempSync` temp directory deleted immediately on close.

## [0.2.3] - 2026-12-07

### Security
- **SSRF prevention for image attachments**: restricted `attachmentsOf()` and `buildAttachmentParts()` to accept `data:image/*;base64,...` data URLs only, removing all remote/localhost `http(s)` image fetching.

### Changed
- Added explicit `"Unofficial, at your own risk"` disclaimer to registry metadata and README; merged into `magpie-community/plugins` (PR #2101).

## [0.2.2] - 2026-12-06

### Fixed
- **Eliminated concurrent multi-model switching race**: extended per-account `modeLocks` across both model-switch `PUT` and `POST /v1/messages` via `serializeSend`.
- **No silent model fallback on 403**: returns a clear 403 error without falsely marking the session expired when the account tier lacks access to the requested model.
- **Polling resilience**: fast-fails on `401`/`403` during HTTP polling fallback and detects assistant `state: "failed"` / `"error"`.
- **Request compatibility**: honors `init.signal` and `init.headers` when `fetch` is called with a string URL; sets `signIn: "expired"` on `auth.refresh` auth failures.

## [0.2.1] - 2026-12-06

### Added
- **Model Services v2 catalog & selection**: supports `GET /v1/model-services/catalog`, `GET/PUT /v1/model-services/selection`, and `GET /v1/model-services/custom-models/configs` with seamless fallback to `/v1/pricing/status` (fixes International `today-global` showing only 1 model).

## [0.2.0] - 2026-12-06

### Added
- **One-click isolated browser sign-in (CDP)** for both `today` and `today-global`: launches a temporary Chrome/Edge/Chromium/Brave window on `127.0.0.1` CDP, reads `HttpOnly` session cookies with strict site-domain allowlist, and deletes the temporary profile immediately on close.

## [0.1.0] - 2026-12-06

### Added
- Initial dual-site Today AI provider plugin (`today` for `todayai.cn`, `today-global` for `today.ai`) for Magpie and OpenCode 1.x / 2.x.
- Phone SMS OTP (CN), Email OTP (Global), Cookie/Bearer paste, WebSocket streaming + HTTP polling fallback, per-session task isolation, image uploads, and usage quota reporting.
