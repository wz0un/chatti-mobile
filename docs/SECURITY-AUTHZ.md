# Chatti — Authorization hardening (SECURITY-REVIEW.md, 4 HIGH findings)

Status: **IN PROGRESS — Tier 1 backend hardening implemented in `bugfix/security-authz`, pending QA functional validation + CTO/Staff sign-off. NOT DONE.**

Branch: `bugfix/security-authz` (base `origin/dev` `3c3c069`) · PR: _pending_ · Date: 2026-12-22

---

## 1. Scope and constraint

`SECURITY-REVIEW.md` (2026-11-23) records four HIGH authorization findings in `backend/`:

| # | Finding | Original location |
|---|---------|-------------------|
| 1 | Account deletion uses a client-supplied `userId` with no identity/password verification | `backend/src/index.js` (`deleteUser`) |
| 2 | Private/password-protected rooms are not verified before joining or reading data | `backend/src/index.js` (`createRoom`, `joinRoom`), `backend/src/ChatRoom.js` |
| 3 | DM conversations lack participant authorization for HTTP, key exchange and WebSocket operations | `backend/src/DirectMessage.js` |
| 4 | Push-token registration/removal uses client-supplied user/device identities | `backend/src/index.js` (`handleWebPushSubscription`, `handleUpdatePushToken`) |

**Binding constraint:** no deployed client (mobile `src/`, web `shared/`, `web/`) sends an `Authorization` header, session token or password on protected endpoints; `userId` and `deviceId` are client-generated public identifiers (exposed by `/api/users/find`, `/api/users/search`, `/api/users/by-device-id`). `AGENTS.md` prohibits modifying production mobile sources without explicit Staff approval. Therefore a backend-only change **cannot** deliver cryptographic authentication; it can only raise the bar (Tier 1) while preserving the deployed web/mobile contract. Full remediation requires the Tier 2 contract change below.

Per `AGENTS.md` Definition of Done, automated tests are complementary evidence only; these findings remain **open** until QA functional validation and CTO/Staff sign-off.

## 2. Tier 1 — backend-only hardening (`bugfix/security-authz`)

Shared server-side helpers: `backend/src/authHelpers.js` (HMAC-SHA256 room tickets, canonical device binding, canonical DM participant records, response helpers).

| # | Mitigation | Status |
|---|------------|--------|
| 1 | `deleteUser` requires canonical `userId`+`deviceId` binding (`user:id:<userId>`) before any KV deletion; cleanup uses canonical user fields only | Implemented, QA pending |
| 2 | `createRoom` stores `roomauth:<roomId>` with PBKDF2-SHA256 `passwordHash` (no plaintext), `isPrivate`, `ownerUserId` and `enforce` (only true when creator supplies verified owner binding); `POST /api/room/:roomId/ticket` verifies password (401) or owner identity (403) and issues a 15-minute HMAC room-scoped ticket; `joinRoom` and `ChatRoom.fetch` enforce tickets for `enforce=true` rooms; `ChatRoom` defers `history`/`user_list` until after `join` | **Partial — deployed clients send no owner binding or ticket, so their rooms keep legacy behavior; full fix requires Tier 2** |
| 3 | `/api/dm/start` and `acceptContactRequest` write canonical `dm:participants:<conversationId>`; legacy conversations without that key lazily migrate from `dm:conversation:*` metadata (`resolveDmParticipants`); `DirectMessage` gates HTTP endpoints, WS `join`, `encrypted_message`, `key_exchange`, `typing` and `broadcast` on canonical membership; `history` is sent only after authorized `join`; `recipientId` is derived server-side; peer key lookup is scoped to the canonical peer | Implemented with legacy backfill, QA pending |
| 4 | `handleWebPushSubscription` requires canonical device binding before any KV write/delete (+ optional `endpoint` check on remove); `handleUpdatePushToken` verifies binding or adopts an unclaimed `deviceId` (reinstall recovery, never another user's claimed device); `registerUser` always writes the `user:device:` index | **Partial — device rebinding on reinstall cannot be cryptographically proven without Tier 2** |

### Independent review (2026-12-22) and compatibility fixes

An independent read-only review identified 3 HIGH deployed-client regressions and several medium/low issues. Fixes applied in this branch:
- Legacy DMs without `dm:participants:<conversationId>` now migrate lazily from existing `dm:conversation:*` metadata; unauthorized outsiders are still denied (`authz.node.test.js` covers this).
- `deleteUser` no longer deletes the shared `dm:participants:` record, avoiding DoS on the surviving participant.
- Protected-room ticket enforcement is opt-in (`roomauth.enforce === true`, set only when `createRoom` receives a verified `ownerUserId`+`deviceId`), so deployed web/mobile clients keep their existing private/password room behavior until Tier 2 ships.
- `update-push-token` allows adoption of an unclaimed `deviceId` to preserve mobile reinstall/device-rotation recovery, while rejecting a `deviceId` claimed by another user.
- `authz.node.test.js` restores patched `Response`/`fetch` globals in an `after` hook.

### Residual risk (Tier 1, explicitly accepted only after Staff sign-off)

`userId` and `deviceId` remain self-asserted and publicly discoverable. Tier 1 stops arbitrary third parties from guessing/deleting accounts, tokens and DMs, but a participant who knows another user's `userId` **and** `deviceId` can still impersonate that user. Findings **#2 and #4 are NOT fully fixed** by Tier 1 because deployed clients cannot prove password knowledge, room ownership or device possession; they require the Tier 2 contract below. This is **not** full authentication of findings #1–#4.

## 3. Tier 2 — full remediation (requires Staff approval + client contract change)

1. Server-issued opaque session token (or HMAC-signed JWT) returned on `/api/auth/register` and `/api/auth/login`, stored server-side in KV, revocable on logout/device change.
2. Require `Authorization: Bearer <token>` on all protected HTTP routes; derive `userId` exclusively from the verified token, never from body/query.
3. Browser WebSocket authentication via short-lived single-use WS ticket or `Sec-WebSocket-Protocol`, validated before upgrade/101; stop reconnect loops on `4401`/`4403`.
4. Password confirmation for `/api/auth/delete` (only if Staff approves prompt/UX change in both clients).
5. Coordinated updates in `backend/`, `shared/`, `web/` and mobile `src/` (mobile requires explicit Staff approval per `AGENTS.md`).
6. Update `docs/WEB-PUSH.md` and `docs/QA-PR27-TASK22.md` where the current lack of auth on `/api/auth/webpush` is documented "by design".

## 4. Verification evidence (2026-12-22/24, local; QA + CTO sign-off still pending)

- [x] Syntax: `node --check` on `backend/src/authHelpers.js`, `backend/src/index.js`, `backend/src/DirectMessage.js`, `backend/src/ChatRoom.js`, `backend/src/index.test.js`, `backend/src/authz.node.test.js` — pass (exit 0).
- [x] Backend Vitest suite: `corepack pnpm --dir backend test` — **2 files / 36 tests pass** (Vitest 4.1.12 + `@cloudflare/vitest-plugin@1.1.13`, pinned to `vitest ^4.1.0`; `backend/vitest.config.js` excludes the standalone `node:test` suite).
- [x] Node standalone authz suite: `node --test backend/src/authz.node.test.js` — **5/5 pass** (`tests 5, pass 5, fail 0`): device binding + reinstall recovery, password room passwordHash + ticket gate + public/legacy room unchanged, DM canonical participants/legacy lazy migration/no outsider history/peer key only/forged recipient rejected, ChatRoom protected room WS/HTTP denial + no pre-join frames.
- [x] Independent read-only review of the full diff completed; HIGH compatibility regressions fixed as documented in §2, residual items tracked for Tier 2.
- [x] Web regression (`corepack pnpm --dir web typecheck`, `lint`, `test`) — pass: `tsc -b --pretty false` exit 0, `eslint .` exit 0, `vitest run` **9 files / 125 tests passed**.
- [x] `git diff --check` — pass (no whitespace errors). `corepack pnpm --dir backend install --frozen-lockfile` — pass.
- [x] PR CI (PR #71, head `89f841b`): `Test Workers backend` PASS, `Workers Builds: chatti-web` PASS, `Workers Builds: chatti-workers` PASS.
- [x] Delegated QA (T3 Code, read-only; temp evidence outside repo): [#1/#4 functional](t3-thread://v2/92cae25a-acba-4886-8b78-572f92458c24/thread:delegated-task:command%3Amcp%3Aa038bd79-9547-47d7-a7d0-d6f0a40c64b8%3Adelegate-task%3A886ca7f7-1f95-479b-8ce2-4b3c2ee66f58) — **23/23 PASS** (real worker handlers, in-memory KV/DO/WS stubs): register/login rotation, delete forged/cross-user/canonical cleanup, webpush forged/subscribe/mismatch-endpoint/remove, update-push-token forged/canonical/reinstall-unclaimed/missing/unknown, deployed client payload shapes. [#2/#3 functional](t3-thread://v2/92cae25a-acba-4886-8b78-572f92458c24/thread:delegated-task:command%3Amcp%3Aa038bd79-9547-47d7-a7d0-d6f0a40c64b8%3Adelegate-task%3A05e2fbdd-1d04-40b9-99ce-a1ad8bb04d57) — **91/91 PASS** (stubs + live local `workerd` via `wrangler dev --local`, no deploy): enforced room hash/no-plaintext/enforce, ticket wrong/missing/correct/forged/expired/wrong-room, room gates 401/200/101, legacy deployed-client room preserved (`enforce=false`), listRooms no auth/index/hash leak, DM canonical participants/legacy migration/outsider 403+4403/no pre-join history/forged recipient rejected/canonical peer key/broadcast exclusion. [Regression/compat audit](t3-thread://v2/92cae25a-acba-4886-8b78-572f92458c24/thread:delegated-task:command%3Amcp%3Aa038bd79-9547-47d7-a7d0-d6f0a40c64b8%3Adelegate-task%3Ad236bfe9-c8f6-406b-a370-2a7559796bec) — no deployed client payload/URL break found; risks limited to legacy KV data shapes and future `enforce=true` rooms needing Tier 2 client contract.
- [ ] QA manual/functional checks on **staging with real Cloudflare runtime + real web/mobile clients**: register→login→delete happy path, cross-user forgery denial, web push toggle, Expo push-token refresh after reinstall, public room WS/HTTP, protected-room denial, DM participant denial — _pending_.
- [ ] Staging data sanity check for legacy records missing `user:device:` or DM participant/metadata migration inputs — _pending_.
- [ ] Re-run independent review on the revised diff (optional, recommended before merge).
- [ ] CTO/Staff technical review + acceptance of Tier 1 residual risk and Tier 2 decision — _pending_.

## 5. Promotion rules

`bugfix/security-authz` → PR to `dev` → QA + CTO/Staff sign-off → merge to `dev` → QA → PR to `master`. Never commit or push directly to `master`/`dev`; never deploy `chatti-workers` from a development branch. Do not mark the four findings as fixed in `SECURITY-REVIEW.md`, `docs/STATUS.md`, Trello or GitHub until both sign-offs exist.
