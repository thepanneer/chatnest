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

The SQLite file is created at `data/chatnest.sqlite`. Override the directory with `DATA_DIR`.

### Docker

```bash
docker build -t chatnest .
docker run --rm -p 3001:3001 -v chatnest-data:/data chatnest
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
| `DATA_DIR` | Directory for `chatnest.sqlite`. Default `./data` |
| `TRUST_PROXY` | `1` behind a proxy. Secure cookies follow `X-Forwarded-Proto`, and `X-Forwarded-Host` is accepted when `PUBLIC_ORIGIN` is unset |
| `PUBLIC_ORIGIN` | Public origin, for example `https://chat.example.com`. Required when the proxy rewrites `Host` to an internal address. Socket.IO rejects every other `Origin` |
| `COOKIE_SECURE` | Unset: Secure when the request is HTTPS. `1` forces it. `0` keeps cookies usable on plain HTTP |
| `BCRYPT_ROUNDS` | Default `12` |

There is no session secret and no JWT signing key. Session ids are random 256-bit tokens stored in SQLite. Protect that database file: it holds password hashes, the social graph, session tokens, and ciphertext.

Rate limits default to 8 login attempts per username and 40 per IP each 15 minutes, and 12 messages per 10 seconds. Override them with `AUTH_RATE_USER_MAX`, `AUTH_RATE_IP_MAX`, `AUTH_RATE_WINDOW_MS`, `MSG_RATE_MAX`, and `MSG_RATE_WINDOW_MS`. The full list is in `.env.example`.

## What you can do

- Sign up and log in with a username, display name, and password. Passwords are hashed with bcrypt. The session is an `HttpOnly` `SameSite=Lax` cookie, and it is `Secure` when the request is HTTPS.
- Search people by username and start a 1:1 chat.
- Create a group, name it, and add members (the creator is the admin).
- Send and receive text in real time over Socket.IO, with a typing indicator, online / last seen, and sent / delivered / read ticks.
- Send a PNG, JPEG, GIF, or WebP under 900 KB. The file is encrypted the same way as text.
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
   SQLite (users, sessions, chats, ciphertext, wrapped keys, receipts)
```

- `shared/crypto.ts` is the protocol used by the browser and the tests.
- `server/` is Express, Socket.IO, and `better-sqlite3`. It checks membership, size, and shape. It does not decrypt.
- `client/` is React and Vite. The dev server proxies `/api` and `/socket.io` to the API so the app is one origin.

HTTP is used for accounts, the chat list, and history. The socket is used for live messages, typing, presence, and read receipts. State-changing HTTP requests need a double-submit CSRF token (`cn_csrf` cookie plus `X-CSRF-Token`). Socket handshakes must come from the same host as the page and must present the session cookie.

Auth routes are rate limited per IP and per username. Sends are rate limited per user. Inputs are checked with zod. Security headers come from Helmet, and the production build adds a Content-Security-Policy. API responses are `Cache-Control: no-store`.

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

## Tests

`npm test` checks key agreement, tampering, binding, group wrap (including the sender decrypting their own message), swapped envelopes, safety numbers, image sniffing, auth cookies, CSRF, rate limits, and a live ciphertext relay. The flow test also reads the SQLite files and asserts that a known plaintext and password are absent.

`npm run test:e2e` installs nothing extra if Google Chrome is already on `PATH`. It signs up three users in separate browser contexts, exchanges a text and an image with typing and read ticks, compares safety numbers, creates a three-person group, reloads to prove the IndexedDB key still decrypts, and checks the phone-width layout and dark theme.

Screenshots from that run are written to `e2e/screenshots/` when you run it locally.
