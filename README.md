# ChatNest

ChatNest is a private messenger you run yourself. It looks like a familiar split-pane chat app — a list of conversations on the left, the thread on the right — but the name, mark, and palette are original. It is not affiliated with WhatsApp.

Messages are encrypted in the browser before they are sent. The server stores and relays ciphertext, never plaintext.

## Run it

You need Node.js 22 or newer.

```bash
npm install
npm run dev
```

Open [http://127.0.0.1:5173](http://127.0.0.1:5173). Web Crypto is only available on localhost or HTTPS, so use that host rather than a raw LAN IP.

Sign up in two different browser profiles (or one normal window and one private window). Search the other person's username, start a chat, and compare the safety number from the lock banner.

| Script | What it does |
| --- | --- |
| `npm run dev` | API on port 3001 and the Vite app on port 5173 |
| `npm test` | Crypto and message-flow tests |
| `npm run test:e2e` | Playwright scenario with two, then three, browser profiles |
| `npm ci && npm run build && npm start` | Production server on one port (default 3001) |
| `npm run typecheck` | Typecheck the server and the client |

### Database

Without `DATABASE_URL`, ChatNest stores everything in SQLite at `$DATA_DIR/chatnest.sqlite` (default `data/chatnest.sqlite`). That file holds users, password hashes, sessions, public keys, conversations, members, ciphertext, wrapped keys, receipts, and profile photos. CSRF tokens are not stored. They are a double-submit cookie (`cn_csrf` plus the `X-CSRF-Token` header).

Set `DATABASE_URL` to use Postgres for all of that persisted data. The schema is created on startup with idempotent `CREATE TABLE IF NOT EXISTS` statements. Leave `DATABASE_URL` unset for local development and the default `npm test` run; those keep using SQLite. When `DATABASE_URL` is set, the server and `npm test` use that database instead, and `DATA_DIR` is not used for storage. The flow test erases Postgres rows only when the database name contains `test`.

On Neon, use the **pooled** connection string (the host contains `-pooler`). Remote connections use TLS and verify the server certificate (`rejectUnauthorized`). A `localhost` or `127.0.0.1` URL stays unencrypted so a Postgres on the same machine works without certificates. Any `sslmode` parameter on the URL is replaced by that rule.

```bash
DATABASE_URL='postgresql://USER:PASSWORD@ep-example-pooler.region.aws.neon.tech/neondb?sslmode=require' \
NODE_ENV=production \
TRUST_PROXY=1 \
PUBLIC_ORIGIN=https://chat.example.com \
npm start
```

Session ids stay random 256-bit tokens. The server still stores only ciphertext, never message plaintext.

### Docker

SQLite, with a volume so the file survives container restarts:

```bash
docker build -t chatnest .
docker run --rm -p 3001:3001 -v chatnest-data:/data chatnest
```

Postgres, for a host whose disk does not keep local files:

```bash
docker run --rm -p 3001:3001 \
  -e DATABASE_URL='postgresql://USER:PASSWORD@ep-example-pooler.region.aws.neon.tech/neondb?sslmode=require' \
  -e TRUST_PROXY=1 \
  -e PUBLIC_ORIGIN=https://chat.example.com \
  chatnest
```

Then open [http://127.0.0.1:3001](http://127.0.0.1:3001).

### Production

`npm start` listens on one port and serves the built frontend, `/api`, and Socket.IO together. Put an HTTPS reverse proxy or tunnel in front of that port. The browser only talks to the public hostname.

```bash
npm ci
npm run build
NODE_ENV=production \
PORT=3001 \
DATA_DIR=/var/lib/chatnest \
TRUST_PROXY=1 \
PUBLIC_ORIGIN=https://chat.example.com \
npm start
```

Point the proxy at `http://127.0.0.1:3001` and forward WebSocket upgrades:

```nginx
proxy_http_version 1.1;
proxy_set_header Host $host;
proxy_set_header X-Forwarded-Proto $scheme;
proxy_set_header X-Forwarded-Host $host;
proxy_set_header Upgrade $http_upgrade;
proxy_set_header Connection "upgrade";
```

Required and common variables:

| Variable | Production |
| --- | --- |
| `NODE_ENV` | `production` so Helmet's Content-Security-Policy is on and the built `dist/` app is served |
| `PORT` | Listen port. Default `3001`. The UI, API, and Socket.IO share it |
| `HOST` | Default `0.0.0.0` |
| `DATABASE_URL` | Postgres connection string for all persisted data. On Neon, use the pooled host (`-pooler`). Remote hosts require TLS with certificate verification. Unset keeps SQLite |
| `DATA_DIR` | Directory for `chatnest.sqlite` when `DATABASE_URL` is unset. Default `./data` |
| `TRUST_PROXY` | `1` behind a proxy. Secure cookies follow `X-Forwarded-Proto`, and `X-Forwarded-Host` is accepted when `PUBLIC_ORIGIN` is unset |
| `PUBLIC_ORIGIN` | Public origin, for example `https://chat.example.com`. Required when the proxy rewrites `Host` to an internal address. Socket.IO rejects every other `Origin` |
| `COOKIE_SECURE` | Unset: Secure when the request is HTTPS. `1` forces it. `0` keeps cookies usable on plain HTTP |
| `BCRYPT_ROUNDS` | Default `12` |
| `ICE_SERVERS` | JSON array of RTCIceServer objects for 1:1 voice calls. Unset uses `stun:stun.l.google.com:19302` and `stun:stun1.l.google.com:19302`. Add a TURN URL, username, and credential when callers are on networks that block direct UDP |
| `OTP_HMAC_SECRET` | Secret for HMAC-SHA256 one-time codes. Set a long random value in production. Unset generates one for the life of the process |
| `OTP_DEMO_MODE` | `1` shows the code on screen, with a demo banner, for each channel that has no real provider. Twilio disables it for SMS. SMTP and Resend disable it for email |
| `SMS_PROVIDER` | `twilio` or `console`. `console` logs the code on the server. Unset, with demo mode, shows the code in the browser |
| `TWILIO_ACCOUNT_SID` | Twilio account SID |
| `TWILIO_AUTH_TOKEN` | Twilio auth token. Never logged |
| `TWILIO_FROM` | Sender number. Use this or `TWILIO_MESSAGING_SERVICE_SID` |
| `TWILIO_MESSAGING_SERVICE_SID` | Twilio Messaging Service instead of a from number |
| `TWILIO_VERIFY_SERVICE_SID` | When set, SMS codes are issued and checked by Twilio Verify |
| `EMAIL_PROVIDER` | `smtp`, `resend`, or `console` |
| `EMAIL_FROM` | From address for SMTP and Resend, for example `ChatNest <codes@example.com>` |
| `SMTP_HOST` | SMTP server. Gmail: `smtp.gmail.com`. Brevo: `smtp-relay.brevo.com` |
| `SMTP_PORT` | Default `587`. Port `465` turns on TLS |
| `SMTP_SECURE` | `1` for TLS. Otherwise inferred from port 465 |
| `SMTP_USER` | SMTP username |
| `SMTP_PASS` | SMTP password, such as a Gmail app password or a Brevo SMTP key |
| `RESEND_API_KEY` | Resend API key. Mail is sent with `POST https://api.resend.com/emails` |
| `OTP_RESEND_MS` | Resend cooldown. Default 45 seconds, clamped to 30–60 seconds |

There is no session secret and no JWT signing key. Session ids are random 256-bit tokens stored in Postgres or SQLite. Protect that database: it holds password hashes, the social graph, session tokens, and ciphertext.

Render's free web service disk is ephemeral, so a restart drops a SQLite file. Set `DATABASE_URL` there. `.github/workflows/keepalive.yml` requests `https://chatnest-61w2.onrender.com/api/health` every five minutes so the free service is less likely to sleep.

Rate limits default to 8 login attempts per username and 40 per IP each 15 minutes, and 12 messages per 10 seconds. Override them with `AUTH_RATE_USER_MAX`, `AUTH_RATE_IP_MAX`, `AUTH_RATE_WINDOW_MS`, `MSG_RATE_MAX`, and `MSG_RATE_WINDOW_MS`. The full list is in `.env.example`.

### Phone and email codes

A code is 6 digits from a cryptographic random number. The server stores HMAC-SHA256 of the code, bound to the channel, address, and purpose, and never the code itself. Phone codes expire in 5 minutes. Email codes expire in 10 minutes. A code is single-use, allows 5 wrong attempts, and cannot be resent for 30–60 seconds (default 45). Sends and checks are rate limited per phone or email and per IP. Wrong codes, expired codes, and codes for an address that has no account all return the same message. Production logs do not include the code unless `SMS_PROVIDER` or `EMAIL_PROVIDER` is `console`.

`OTP_DEMO_MODE=1` is the way to use a channel before its provider is set. The browser shows a banner, "Demo mode: SMS is not configured" or "Demo mode: email is not configured", and the code. Setting `SMS_PROVIDER=twilio` turns that banner off for phone even if demo mode is still on. Setting `EMAIL_PROVIDER` to `smtp` or `resend` does the same for email. Console mode logs the code for development and tests; with demo mode also on, the screen shows it too.

Defaults are 5 sends and 10 checks per address each 15 minutes, and 20 sends and 40 checks per IP. Override them with `OTP_SEND_TARGET_MAX`, `OTP_SEND_IP_MAX`, `OTP_VERIFY_TARGET_MAX`, `OTP_VERIFY_IP_MAX`, and `OTP_RATE_WINDOW_MS`.

Twilio uses the Messages API with `TWILIO_FROM` or `TWILIO_MESSAGING_SERVICE_SID`. If `TWILIO_VERIFY_SERVICE_SID` is set, Twilio Verify issues and checks the SMS instead. Email uses nodemailer for SMTP (Gmail app passwords and Brevo SMTP both work) or the Resend HTTPS API. The message is a short ChatNest text and HTML note with the code and the 10 minute expiry. `SMS_PROVIDER=firebase` is not implemented.

## What you can do

- Sign up and log in with a username, display name, and password. Passwords are hashed with bcrypt. The session is an `HttpOnly` `SameSite=Lax` cookie, and it is `Secure` when the request is HTTPS.
- Sign up or log in with a phone number or an email address and a 6-digit code. Username and password keep working. An existing account can add a phone or email from Profile. Phone numbers are stored in E.164 and emails are stored in lowercase. Each value belongs to one account.
- Search people by username and start a 1:1 chat.
- Create a group, name it, and add members (the creator is the admin).
- Send and receive text in real time over Socket.IO, with a typing indicator, online / last seen, and sent / delivered / read ticks.
- Send a PNG, JPEG, GIF, or WebP under 900 KB. The file is encrypted the same way as text.
- Place a 1:1 voice call from a direct chat. The audio is encrypted by WebRTC (DTLS-SRTP). ChatNest only relays the signaling.
- Set a profile photo. It is cropped to a square in the browser and stored in the database.
- Insert emoji, see timestamps, unread counts, and a chat list ordered by the latest message.
- Search the messages currently loaded in a chat. The server cannot search them, because it cannot read them.
- Switch between light and dark, and use the layout on a phone-width window.
- Open the lock banner to see a safety number for a direct chat, or key fingerprints for a group.

## Architecture

```text
Browser A                         Browser B
  identity key in IndexedDB         identity key in IndexedDB
  AES-GCM encrypt                   AES-GCM decrypt
        |  ciphertext + websocket        ^
        v                                 |
   Express + Socket.IO  ---- relay ----- +
        |
   Postgres when DATABASE_URL is set, otherwise SQLite
   (users, sessions, chats, ciphertext, wrapped keys, receipts)
```

- `shared/crypto.ts` is the protocol used by the browser and the tests.
- `server/` is Express, Socket.IO, and the database (`pg` when `DATABASE_URL` is set, otherwise `better-sqlite3`). It checks membership, size, and shape. It does not decrypt messages. It does store profile photos, which are not message contents.
- `client/` is React and Vite. The dev server proxies `/api` and `/socket.io` to the API so the app is one origin.

HTTP is used for accounts, the chat list, history, profile photos, and the ICE server list. The socket is used for live messages, typing, presence, read receipts, avatar updates, and WebRTC signaling. State-changing HTTP requests need a double-submit CSRF token (`cn_csrf` cookie plus `X-CSRF-Token`). Socket handshakes must come from the same host as the page and must present the session cookie.

Auth routes are rate limited per IP and per username. Sends are rate limited per user. Inputs are checked with zod. Security headers come from Helmet. The production build adds a Content-Security-Policy that allows same-origin media and `stun:` / `turn:` connections, and every response sends `Permissions-Policy: microphone=(self)`. API responses are `Cache-Control: no-store`, except profile photos, which are private and cacheable with an ETag.

## Encryption design

Each account generates a P-256 ECDH key pair in the browser with Web Crypto.

- The private key is re-imported as non-extractable and stored in IndexedDB as a `CryptoKey`. It is not sent to the server.
- The public key is a JWK with only `kty`, `crv`, `x`, and `y`. A private `d` field is rejected.
- A pairwise AES-256-GCM key is derived with HKDF-SHA-256 over the ECDH shared secret. The HKDF salt is the public string `ChatNest-HKDF-salt-v1`. The info string binds the two public keys in sorted order, so both people derive the same key.
- A direct message is that AES-GCM ciphertext. The additional authenticated data is `ChatNest-msg-v1|<conversationId>|<senderId>`, so the server cannot move a ciphertext into another chat or relabel the sender without the decryption failing.
- Inside the plaintext is a small JSON object: version, type, body, sender, conversation, and a random nonce. After decryption the client checks that the sender and conversation match the outer metadata.
- A group message uses a fresh random AES-256-GCM key. That key is wrapped (AES-GCM) separately for every current member, including the sender, under the pairwise key. The wrap's additional data also includes the recipient id, so envelopes cannot be swapped between people.
- The safety number is 60 decimal digits from SHA-256 over the two public keys in sorted order. The key fingerprint is a shorter hex form of one public key. Both are order-stable and meant to be compared out of band.
- Replayed ciphertext is dropped when its inner nonce was already seen. The browser remembers the last 5000 nonces.

Images are the same JSON payload, with the file bytes base64-encoded inside it, then encrypted. After decryption the client checks the magic bytes and will only render PNG, JPEG, GIF, or WebP.

A finished, declined, cancelled, or unanswered voice call is written into the chat as one more encrypted message (`type: "call"`). The plaintext is `Voice call, 2:13` or `Missed call`. The server stores that ciphertext the same way as any other message and does not keep a separate call log. The caller encrypts it when the call ends. If the caller's socket is already gone, the other person encrypts it instead. The audio is not in that message. WebRTC encrypts the media with DTLS-SRTP, and ChatNest does not relay or record it. Signaling (offer, answer, ICE, hangup, decline, busy) is relayed on the existing Socket.IO connection, and only between the two members of a direct chat. The server uses the authenticated socket user as the sender and ignores any user id in the payload.

Profile photos are not encrypted. They are ordinary images: the browser center-crops and scales them to 256×256 WebP or JPEG, and the server checks the type, a 200 KB limit, and the magic bytes before storing the bytes in Postgres (`bytea`) or SQLite (`BLOB`). `GET /api/users/:id/avatar` requires a session, sets `X-Content-Type-Options: nosniff`, and sends an ETag. Any logged-in user who knows the id can fetch the photo. Upload and delete need the CSRF token. A change is pushed to contacts over Socket.IO.

### What the server can and cannot do

The server cannot read a message or edit it without the client showing a decrypt failure. It can see who talks to whom, when, roughly how large a message is, and whether it was a direct chat or a group (groups carry key envelopes). It can withhold messages, reorder them, or show different public keys to each person. That last one is why the safety number exists: if the numbers differ, do not trust the chat.

### Limitations

This is not Signal. Be honest about that if you deploy it.

- **No forward secrecy and no post-compromise security.** There is no Double Ratchet. If a private key leaks, every message that key can decrypt — past and future — is exposed. A new login on a device without the old key publishes a new public key and makes older messages unreadable.
- **One device.** The private key lives in this browser's IndexedDB. Clearing site data destroys it. There is no passphrase backup and no multi-device sync.
- **Trust on first use.** Nothing blocks a conversation you have not verified. A malicious or compromised server can substitute a public key until you compare safety numbers (or fingerprints, in a group).
- **New group members cannot read history.** Their key was not wrapped for older messages. Removing members is not implemented; if it were, they would still hold any keys already wrapped to them.
- **Metadata is visible.** Accounts, membership, timing, online status, message sizes, and the fact that a group message has one wrapped key per member are all stored in the clear. Ciphertext is not padded, so length leaks.
- **The nonce cache is capped** at 5000 entries, and a malicious server can attempt replays outside that window.
- **XSS is still fatal.** A script that runs on this origin can ask Web Crypto to decrypt with the stored key even though the key is non-extractable. The production Content-Security-Policy is there to reduce that risk, not to eliminate a compromised dependency.
- **Availability is the server's to give or take.** Rate limits are in-memory and apply to a single Node process. Password hashing is bcrypt, which truncates at 72 bytes; longer passwords are rejected instead of silently shortened.
- **Search only covers messages the browser has decrypted** (the latest page, plus anything you load with "Load older"). The server cannot build a search index.
- **Read receipts and presence** are visible to the other participants. Delivered means a logged-in client acknowledged the ciphertext. Read means that client had the chat open and the page was visible.
- **Voice calls are 1:1 and audio only.** There is no group call and no video. The default ICE servers are public STUN. A symmetric NAT or a network that blocks peer-to-peer UDP will not connect until `ICE_SERVERS` includes a TURN server. The ring times out after about 30 seconds. One person can be in one call at a time. If both sides disconnect before either device can send the encrypted call-log message, the chat may not show a line for that call. The speaker button uses `setSinkId` when the browser allows it; otherwise playback stays on the default output.
- **Profile photos are visible metadata.** They live in the database because the disk on a host such as Render is ephemeral. They are not end-to-end encrypted.

## Tests

`npm test` checks key agreement, tampering, binding, group wrap (including the sender decrypting their own message), swapped envelopes, safety numbers, image sniffing, call-log encryption, auth cookies, CSRF, rate limits, avatar upload rules, call signaling membership, and a live ciphertext relay. The flow test reads the SQLite files, or the Postgres rows when `DATABASE_URL` names a database whose name contains `test`, and asserts that a known plaintext and password are absent.

`npm run test:e2e` installs nothing extra if Google Chrome is already on `PATH`. It signs up three users in separate browser contexts, exchanges a text and an image with typing and read ticks, compares safety numbers, creates a three-person group, reloads to prove the IndexedDB key still decrypts, and checks the phone-width layout and dark theme. A second scenario uses fake microphone devices: one person sets a profile photo, the other sees it, and they place and accept a voice call until it connects.

Screenshots from that run are written to `e2e/screenshots/` when you run it locally.
