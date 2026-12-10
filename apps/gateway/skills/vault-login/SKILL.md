---
name: vault-login
description: Zero-exposure credential brokering and Android phone companion workflow for BrowserOS Neo login walls, 2FA/TOTP, and mobile approval prompts. Use whenever hitting a website login wall, password prompt, OTP/2FA screen, or mobile push/approval check.
---

# Zero-Exposure Vault Login & Android Companion

When you encounter a website login wall, password prompt, TOTP/SMS 2FA challenge, or mobile app approval while browsing in BrowserOS Neo, **NEVER** ask the user to type or paste passwords, TOTP seeds, or recovery codes into chat. Secrets must never enter the LLM context or chat history.

## 1. Check for saved opaque credential handles

Query the internal Vault Broker with `$VAULT_BROKER_URL` and Bearer `$VAULT_BROKER_TOKEN` to see if a handle already exists for the exact domain (returns opaque metadata only: `id`, `site`, `username`, `hasTotp`, `policy`):

```bash
curl -fsS -H "Authorization: Bearer $VAULT_BROKER_TOKEN" \
  "$VAULT_BROKER_URL/v1/handles?site=<domain>"
```

## 2. Request out-of-band login or mint a single-use Vault Card

Calling `POST /v1/login-requests` (when approval or a new credential is needed) or `POST /v1/cards` **automatically pops an interactive Login Card directly in Telegram** for the workspace owner — with zero secrets in the payload or chat.

- **When a handle exists** (or to trigger a login flow for a BrowserOS Neo `page` id or mobile app):
  ```bash
  curl -fsS -X POST "$VAULT_BROKER_URL/v1/login-requests" \
    -H "Authorization: Bearer $VAULT_BROKER_TOKEN" \
    -H "Content-Type: application/json" \
    -d '{"site":"<domain>","page":<neo_page_id>,"reason":"Sign in to continue task"}'
  ```
  - If the site is non-high-risk and has policy `auto_fill_exact_domain`, the broker autofills directly into BrowserOS Neo out-of-band and returns `status: "filled"`.
  - Otherwise, it returns `status: "pending_approval"` with `requestId` (and automatically mints a linked single-use 5-minute `cardUrl` if no credential is saved yet) and **automatically pushes an interactive Login Card to the owner in Telegram** with 1-tap **Approve 1-Time Autofill** / **Reject** buttons (or **Open Secure Login Card** when unsaved). Poll `GET $VAULT_BROKER_URL/v1/login-requests/<requestId>` until `filled` or `rejected`.
  - **Mobile / Android app logins** (e.g., Instagram, WhatsApp, TikTok, Okta Verify): pass `"surface": "android"` (also auto-detected when `site` or `reason` mentions `android`, `phone`, `instagram`, `whatsapp`, `tiktok`, or `okta verify`). The Telegram Login Card automatically includes a 1-tap **Open Live Android Screen** button alongside the Vault Card / approval buttons:
    ```bash
    curl -fsS -X POST "$VAULT_BROKER_URL/v1/login-requests" \
      -H "Authorization: Bearer $VAULT_BROKER_TOKEN" \
      -H "Content-Type: application/json" \
      -d '{"site":"instagram.com","surface":"android","reason":"Sign in to Instagram on Android companion"}'
    ```

- **When no credential is saved yet**, you can also directly mint a single-use 5-minute HTTPS Vault Card link (which likewise automatically pops the interactive Login Card in Telegram unless `"notify": false` is passed):
  ```bash
  curl -fsS -X POST "$VAULT_BROKER_URL/v1/cards" \
    -H "Authorization: Bearer $VAULT_BROKER_TOKEN" \
    -H "Content-Type: application/json" \
    -d '{"site":"<domain>"}'
  ```
  The owner immediately receives the **Open Secure Login Card** button in Telegram (and you can also share the returned `cardUrl` in a trusted owner chat) so they can seal the password and optional TOTP seed directly into the vault over HTTPS without exposing anything in chat.

## 3. Android companion phone (2FA / push / mobile apps)

When a login requires an Android app, push approval, or device verification on the companion Android 14 container:

- **Mint a short-lived interactive screen link for the owner** (default 10 minutes):
  ```bash
  curl -fsS -X POST "$ANDROID_BRIDGE_URL/v1/phone/sessions" \
    -H "Authorization: Bearer $ANDROID_BRIDGE_TOKEN" \
    -H "Content-Type: application/json" \
    -d '{"ttlSeconds":600}'
  ```
  Combine `viewerPath` with the public origin (`https://$PUBLIC_HOST` or `$OMOS_GATEWAY_PUBLIC_ORIGIN`) and share it with the owner (or tell them to tap `/phone` in Telegram).

- **Extract a matched numeric OTP** (returns ONLY `{ matched, code, packageName }`, never raw notification text):
  ```bash
  curl -fsS -X POST "$ANDROID_BRIDGE_URL/v1/phone/otp" \
    -H "Authorization: Bearer $ANDROID_BRIDGE_TOKEN" \
    -H "Content-Type: application/json" \
    -d '{"senderHint":"<service>"}'
  ```

- **List or launch already-installed Android apps**:
  ```bash
  curl -fsS -H "Authorization: Bearer $ANDROID_BRIDGE_TOKEN" \
    "$ANDROID_BRIDGE_URL/v1/phone/apps"

  curl -fsS -X POST "$ANDROID_BRIDGE_URL/v1/phone/apps/launch" \
    -H "Authorization: Bearer $ANDROID_BRIDGE_TOKEN" \
    -H "Content-Type: application/json" \
    -d '{"packageName":"<package.name>"}'
  ```

- **Propose an APK install (owner approval required — NEVER install unilaterally)**:
  When a needed mobile app is not yet installed (e.g. an authenticator, F-Droid, Aurora Store, or banking/provider companion app), queue a pending HTTPS install request and ask the owner to review and approve it in Telegram via `/phone`:
  ```bash
  curl -fsS -X POST "$ANDROID_BRIDGE_URL/v1/phone/install-requests" \
    -H "Authorization: Bearer $ANDROID_BRIDGE_TOKEN" \
    -H "Content-Type: application/json" \
    -d '{"url":"https://<official-host>/<app>.apk","label":"<App Name>","expectedSha256":"<optional-sha256>","reason":"<why needed>"}'
  ```
  - This creates a 5-minute `pending_approval` request (`inst_...`) and NEVER downloads or installs automatically.
  - Tell the owner the exact URL/host and ask them to run `/phone` in Telegram to tap **Approve Install** (or **Reject**).
  - Poll `GET $ANDROID_BRIDGE_URL/v1/phone/install-requests/<requestId>` until `status` is `installed`, `rejected`, `failed`, or `expired`.
  - **NEVER** call `/v1/phone/install-requests/<requestId>/approve` yourself — approval is strictly owner-only.

## Security Rules

1. Never ask the user for plaintext passwords, TOTP seeds, or private keys in chat.
2. Never attempt to read `/data/vault` or bypass the Vault Broker.
3. Never bypass owner approval for Android app installs (`/v1/phone/install-requests/:id/approve` is strictly reserved for the workspace owner).
4. Only share Vault Card or Android viewer links with the workspace owner in trusted channels; never share them in `guest` or untrusted chats.
