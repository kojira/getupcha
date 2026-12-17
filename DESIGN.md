# GetupCha!（ゲラっちゃ！） design (v2: audio broadcast)

Browser-to-browser group voice calls (camera optional). No servers of our own:
static files on GitHub Pages, signalling over public Nostr relays, media over
direct WebRTC (DTLS-SRTP).

**Principle: no relay or forwarding servers, ever.** No TURN, no SFU, no media
server — not now and not later. Media only flows directly between browsers.
Scaling comes from browsers forwarding to browsers, never from a server.

v2 is a Mirrativ-style live **audio broadcast**: one host, a handful of
speakers, 10–30 listeners, text chat, raise hand → speaker. The host and the
speakers talk in a small full mesh (v1's call); the host mixes everything and
sends it straight to each listener. See "Next" for what is still open.

## Room

The app is served at **https://getupchat.app/** (root path; GitHub Pages
custom domain, `public/CNAME`, Vite `base: '/'`). The old
`https://kojira.github.io/getupcha/…` URLs redirect there (GitHub does it;
the browser keeps the `#fragment` across the redirect, so old invite links
still open the room).

### Short links (v2, the default)

- "Start a room" makes a random **16-byte room secret** and a per-call host
  keypair. The link is
  `https://getupchat.app/#<secret>.<fp>` — 22 + 1 + 12 characters:
  - `secret`: the 16 bytes, base64url (22 chars);
  - `fp`: the **host-key fingerprint**, the first 9 bytes (72 bits) of
    SHA-256 of the host's 32-byte pubkey, base64url (12 chars)
    (`hostFingerprint` in `src/room.ts`).
  No host pubkey, mode or room name is in the link. Browsers never send the
  fragment to a server. The link is the invitation; anyone who has it can join.
- From the secret (HKDF-SHA256, salt **`getupcha/v2`**):
  `info="tag"` → 16 bytes, hex → **room tag**; `info="enc"` → 32 bytes →
  **room key** (as below). The salt differs from v1's, so a v1 and a v2 room
  never share a tag or a key.
- **Host identity.** Participants learn the host pubkey from the host's
  signed hello: the first hello with `role: host` whose signer's fingerprint
  equals `fp` is **pinned** (`HostPin`). Hellos claiming the host role from
  any other key are ignored, and once pinned nothing changes it. From then on
  the trust model is as before: approvals, revokes, the roster, the mode, the
  room name and the background are believed only from the pinned key.
  Impersonating the host needs a key whose SHA-256 starts with the same 72
  bits — a **second preimage on 72 bits** (~2^72 work per room, while the
  room lives), which is ample for short-lived rooms whose link is shared
  privately anyway. (Anyone with the link can already listen and chat.)
- **Mode and name** come from the host's signed hello only (it is
  authoritative for v2 links; there is no link value to compare against).
  Until a listener has seen it, the client treats the room as `anonymous`
  (sends no name), so nothing leaks if someone joins before the host's hello.
- The host's tab keeps `{ secret key, mode, room name }` in
  `sessionStorage` under the fingerprint, so a reload stays host with the
  same settings.

### Old links (v1, still accepted)

- `#<base64url 32-byte secret>.<host pubkey hex>[.m=<mode>][.n=<name>]`.
  HKDF salt `nostr-call/v1` (kept from the first project name). The host's
  pubkey is pinned by the link; the mode/name rules below (stricter mode
  wins, the hello wins on the name) still apply to v1 links. No new v1 links
  are made.

### Room tag and key (both versions)

- `info="tag"` → 16 bytes, hex → **room tag**. Signalling events carry
  `["t", roomTag]` and we subscribe with `#t`. Relays only learn a random
  looking string, not the secret.
- `info="enc"` → 32 bytes → **room key**, used directly as a NIP-44 v2
  conversation key. All signalling content is NIP-44 encrypted with it.

### Room info before joining (the join screen)

- Opening a link subscribes **read-only** to the room tag on the room relays
  (`RoomPeek` in `src/peek.ts`): it publishes nothing (no hello, no other
  room message). NIP-42 AUTH, where a relay demands it, is answered with a
  throwaway key used for nothing else.
- It decrypts hellos with the room key, takes the signed host hello whose
  pubkey matches `fp` (v2) or equals the link's pubkey (v1), and shows the
  room name, the mode badge and sentence, and the host's typed name (what
  that hello already carries for everyone with the link). No background
  thumbnail (the image comes over WebRTC only after joining).
- "Connecting…" until it arrives; after `hostGoneMs` (20 s; test override
  `nostr-call:timeouts`) with no host hello, the join screen shows "This
  broadcast has ended or hasn't started yet" with **Keep waiting** and **Back
  to top**. **Join** is still possible.
- Joining closes the subscription and hands its result (host pubkey, mode,
  name) to the room, so a listener can talk to the host at once.
- Privacy: opening a link now contacts the **room relays** (only those) before
  you press Join, so they see your IP address and the room tag. The Info sheet
  on the join screen says so.

## Room visibility mode (v2.1)

Chosen by the host on the create screen and **fixed for the room** (there is
no UI to change it during a broadcast):

| mode | link | names |
| --- | --- | --- |
| Named, host only (default) | `.m=n-h` | each listener's name goes to the host only (sealed, below) |
| Named, everyone | `.m=n-e` | as above, and the host relays a compact list `people: [[id16, name], …]` in its hello; everyone sees who listens and chat shows "X joined" |
| Anonymous until posting | `.m=a` | a listener sends **no** name on join; its name first goes out with a chat message (to everyone with the link, like any chat) or a raised hand (to the host only) |

- The host announces the mode in its signed hello (`mode`); the join screen
  reads it before joining (see "Room info before joining"). Short (v2) links
  carry no mode: the hello is authoritative.
- Old (v1) links carry it too: `#<secret>.<host pubkey>.m=<a|n-h|n-e>` (the
  table's "link" column). Old links without `.m=` are Named/host only. An
  unknown code reads as anonymous. If a v1 link and the hello ever disagree,
  the client uses the **stricter** one (anonymous > named-host >
  named-everyone) and shows that one.
- The join screen and the room show a badge plus a sentence ("In this room,
  the host can see your name." / "…everyone in the room…" / "Nobody sees your
  name until you chat or raise your hand.") and, in every mode, "The host can
  see your network address (IP address), because audio is sent directly."
- Where the profile goes (`profilePlacement` in `src/signal.ts`): chat always
  carries it in the room layer; host and speakers (on stage) always do; a
  listener's hello/lower carry it only **sealed to the host** (pairKey,
  like SDP), and not at all in an anonymous room until the listener has
  chatted or raised a hand; `raise` always carries it sealed; listener
  offer/answer/ice/bye never carry it. So in named rooms other listeners no
  longer learn a listener's name from the room layer (v2 sent it in clear).
- A guest who leaves the name field empty (join screen or start step) is
  named **ななしさん** ("Anonymous" in English); the field shows it as its
  placeholder, so joining takes one tap. A logged-in user keeps the account's
  name.
- An anonymous listener gets a **local-only** label "ななしさん #a1b2" /
  "Anonymous #a1b2" (first
  4 hex of its throwaway pubkey) for disambiguation; the host's card shows
  "N anonymous listeners" plus the names it has been sent.
- **Enforcement is client-side by design.** A host (or a modified host
  client) cannot see a name that was never sent — that is the point of the
  anonymous mode. But nothing stops a listener's own modified client from
  sending its name, and a malicious host can still log listeners' IP
  addresses (it must have them to send audio directly), timing, and anything
  posted in chat. In named/everyone, everyone trusts the host's list.

## Room name (v2.3)

Optional, set by the host on the create screen (at most 60 code points, one
line, control characters dropped; `cleanRoomName`). The host sends it in its
signed hello (`roomName`, `''` = none); the join screen shows it before
joining (read from that hello); in the room it is the heading and
`document.title`. Rendered with `textContent` only. Short (v2) links do not
carry it. Old (v1) links may (`….n=<base64url UTF-8>`); the **host's hello
wins** over such a link (someone could have edited it). Links without a
name and names that do not decode show the default title.

## Room background (v5, fit and scrim v7, crop and tile size v8)

The **host** may pick an image as the room background, on the create screen
or during the broadcast. Both places open the **same** 「背景」 bottom sheet
(`backgroundSheet`, `src/main.ts`): thumbnail, 画像を選ぶ/Choose,
切り抜く/Crop, 背景を外す/Remove, fit, focal point (for 画面いっぱい), tile
size (for 並べる) and scrim strength. On the create screen it is opened from a
compact 「背景画像」 row (a small thumbnail once picked + 背景を設定/"Set
background"), so the screen still fits a phone; the sheet there also shows a
phone-shaped preview of the room look (the background with its fit and scrim,
a fake stage and chat). In the room the real room behind the sheet is the
preview: every change shows at once and goes out in the next hello.
Everyone in the room sees it behind the stage and the chat, rendered the same
way; participants cannot change it.

- **Crop first** (`cropEditor`, `src/crop.ts`): picking a file opens the crop
  editor, a full-screen dialog showing the original image with a crop frame
  (drag the frame to move it, a corner to resize it — 32 px hit areas — with
  mouse or touch; arrow keys move it, Shift+arrows resize it). Aspect presets
  自由 / 画面の比率 (the current viewport) / 1:1 / 16:9 / 9:16 and リセット
  (the whole image). Cancel after a new pick keeps the whole image; 適用/Apply
  encodes the crop. The original file and the last crop and preset stay in the
  host's memory only (never sent, gone when the tab closes), so 切り抜く
  re-crops without picking again.
- **Host side** (`encodeBackground`, `src/background.ts`): only a user-picked
  `image/*` file. It is decoded and re-encoded in the browser with a canvas:
  **only the crop rectangle** (original pixels, rounded to whole pixels; the
  whole image if none) is drawn, aspect ratio kept, scaled down (never up) to
  fit within 1280 px on the long side, WebP (JPEG where the browser cannot
  encode WebP) at quality 0.7, lowering quality (0.6…0.4) and then the size
  (960, 720 px) until it is ≤ 150 KB (`TARGET_BG_BYTES`); if it still exceeds
  512 KB it is refused. Re-encoding drops EXIF/GPS and any other metadata.
  Then SHA-256 of the bytes. **Receivers only ever get the cropped image**;
  `w`/`h` in the announce are its size. A new crop = new bytes = a new hash
  and a new transfer; a change of fit, focal point, tile size or scrim keeps
  the bytes and the hash. While encoding, the host also computes the
  letterbox colour `fill`: the average of the edge pixels of a 32×32 copy of
  the crop (alpha-weighted), as `#rrggbb`. It is computed on the host, not by each
  receiver, so everyone uses exactly the same colour.
- **Announce**: the host's signed hello carries
  `bg: {hash, size, mime, w, h, fit, pos, scrim, tile, fill?} | null` (null = no
  background). `fit` ∈ `cover | contain | stretch | tile`, `pos` ∈
  `top | center | bottom` (focal point for `cover`), `scrim` ∈
  `light | medium | strong`, `tile` ∈ `small | medium | large` (v8, tile
  width for `tile`), `fill` = `#rrggbb` (lowercase). These view fields
  are optional: a missing or unknown value means `cover` / `center` /
  `medium` / `medium` (and no fill), so announces from older hosts still work and a bad
  view value never drops the image. Changing only the view keeps the hash:
  receivers redraw from their verified copy, no new transfer. It is
  authenticated like the roster: only a hello from the pinned host key counts
  (`hostBgAnnounce`); a `bg` field in anyone else's hello is ignored. A
  malformed announce (bad hash, `size` > 512 KB, a type other than
  WebP/JPEG, odd dimensions) is dropped. Late joiners learn it from the next
  hello like everything else. Removing the background = announcing `null`.
- **Bytes, peer to peer only**: a reliable, ordered data channel labelled
  `bg` on every link with the host — the host→listener feed and the host↔speaker
  mesh link (the offerer of the link opens it). A receiver that has the
  announce but not the image sends `{bgWant: hash}` when the channel opens and
  again (at most every 5 s) on later hellos while it is still missing. The
  host answers with `{bgStart: {hash, size}}` and the bytes in 16 KB binary
  chunks, pausing while more than 256 KB is queued (`bufferedAmountLowThreshold`
  64 KB). It sends one image to one peer at most 5 times. Images never go
  through the relays.
- **Receiver**: accepts a transfer only from the host, only for the announced
  hash and size; drops it as soon as it exceeds the announced size (or
  512 KB); after the last byte it checks the SHA-256 and shows the image only
  if it matches. A corrupted or substituted image is dropped (the next hello
  asks again). It is shown via a `blob:` URL as a CSS background (never
  HTML). Verified images are kept in memory by hash (last 4), so switching
  back, or a listener becoming a speaker (new link), needs no new transfer.
- **Display** (`bgStyle`, `setRoomBackground`): the fixed layer `.room-bg`
  behind the room view, per the host's `fit`, always applied to the
  (cropped) image everyone received (the wire values are unchanged since v7;
  only the labels changed in v8):
  - `contain` 「全体を表示（比率そのまま）」/"Show it whole (keep ratio)":
    `contain`, centred, no repeat, the rest filled with `fill` (letterbox);
  - `cover` 「画面いっぱい（比率そのまま）」/"Fill the screen (keep ratio)":
    `background-size: cover`, `background-position: center <pos>` (the part
    that does not fit the screen's shape is hidden; the focal point 上/中央/下
    picks which band stays). This was labelled 「切り抜き」 before v8 — the real
    crop is now the crop editor;
  - `stretch` 「引き伸ばし」: `100% 100%` (distorts to the viewport);
  - `tile` 「並べる」: repeated, each tile 20 / 33.333 / 50 % of the viewport
    width for `tile` = small / medium / large (`20vw auto` …; the create
    screen's preview frame uses the same share of its own width).
  Over it a scrim in the theme's surface colour whose opacity is the host's
  `scrim`: light / medium / strong = 25 / 45 / 82 % (light theme), 30 / 50 /
  78 % (dark theme) — medium is much lighter than v5's 82 / 78 %, so the
  picture stays recognisable; strong is the old strength. The chat area keeps
  its own surface tint (light 60 %, dark 55 %) with a 2 px backdrop blur, and
  names/states on the stage get a soft surface-coloured text shadow. With
  `prefers-reduced-transparency: reduce` the scrim is 90 % surface whatever
  the host chose and the chat is opaque.
- **Privacy**: the background is visible to everyone in the room (everyone
  with the link who joins). Do not pick a picture you would not show to all
  listeners. The host's IP is already known to everyone it sends to; nothing
  new leaks, and relays only see the encrypted announce.

## Theme (v5)

Light and dark M3 schemes (full colour-role token sets in `src/style.css`,
`:root[data-theme=light|dark]`). The default follows the OS
(`prefers-color-scheme`, live). An icon button in the top bar (start screen
and room) cycles **system → light → dark** (`brightness_auto` / `light_mode`
/ `dark_mode`), labelled in ja/en, remembered in `localStorage`
(`getupcha:theme`; system = nothing stored). A tiny inline script in
`index.html` applies it before the first paint; `<meta name="theme-color">`
follows the resolved scheme. Text colours were checked for WCAG AA (≥ 4.5:1)
in both schemes: body and secondary text, chat names, chips, the verified
badge, warnings and error chips, dialogs — and, with a background image, over
black/white/saturated images through the scrim.

## App mark and the way home (v6)

The mark (`src/logo.ts`) matches the OG image: a round purple→mint gradient
disc with a raised hand inside a mint ring (the speaking ring). It sits at the
left of every top bar (start screen, room, after leaving), 36 px in a 48 px
target, labelled "Home"/「トップへ」. It goes to the top page: the start
screen in create mode with no room in the address bar (`history.replaceState`).
In a room it first asks (the M3 confirm dialog, "Leave and go to the top
page?") and then does the normal leave. `public/favicon.svg`,
`apple-touch-icon.png` (180) and `icon-192/512.png` are rendered from the same
SVG by `scripts/render-icons.mjs` (Playwright chromium, not shipped); a minimal
`manifest.webmanifest` lists them (start_url `/`, standalone).

**Ended broadcasts.** Listeners and speakers (not the host) see "This
broadcast has ended or hasn't started yet" with **Back to top** (filled) and
**Keep waiting** (text) when no host hello has arrived for `hostGoneMs`
(20 s) since joining or since Keep waiting, and at once when a host they had
leaves (its bye, or the 30 s hello timeout). The host appearing clears it.
The join screen of a link does not contact relays before Join, so an old link
is only recognised after Join; the logo there always leads home. Tests shorten
`hostGoneMs` via localStorage `nostr-call:timeouts`.

## Speaker "connecting" feedback (v2.1)

`SelfView.stage` after **Start speaking** (`stageState`):

- `idle` — not speaking;
- `connecting` — mic on, our mesh link to the host is not connected yet. The
  button turns into a disabled "Connecting…" with a CSS spinner;
- `live` — the mesh link to the host is connected, so our audio reaches the
  host and its mix: "You're on stage", the button disappears;
- `trouble` — still not connected 20 s (`STAGE_TROUBLE_MS`) after Start
  speaking (or after the host link dropped): "Having trouble connecting" +
  **Retry**, which rebuilds every mesh link that is not up (the existing
  per-peer retry) and restarts the 20 s clock.

Others: the host and speakers see the new speaker's tile as "Connecting…"
with a spinner from their own mesh link state. Listeners have no link to the
speaker, so the host's hello carries `live` (speakers whose mesh link with the
host is connected; sent soon after any change) and the tile shows
"Connecting…" until the speaker is in it. The host's mix only gets a speaker's
track when its mesh audio arrives, so nothing changes for listeners before.

### Stage member states (v2.2)

The stage shows the host plus **everyone the host approved**, from the moment
the approve is sent (host) or received (everyone else), not only people who
already claim `speaker`. Each stage member has `PeerView.stage`
(`stageMemberState`):

- `invited` — in the host-signed roster, not claiming speaker yet (has not
  tapped Start speaking). Host tile: "Approved — waiting for them to start" /
  「許可しました・話しはじめるのを待っています」 with **Remove**; everyone else:
  "Joining the stage…" / 「壇上に上がる準備中…」. After 60 s
  (`INVITE_STALE_MS`) the host's tile says "Not started yet" /
  「まだ話しはじめていません」; nothing automatic happens, Remove still revokes.
- `connecting` — claims speaker, audio not through yet: the existing
  "Connecting…" spinner (own mesh link state, or the host's `live` list for
  listeners).
- `live` — connected.

Listeners only hello the host, so others usually have no peer entry for an
invited listener. They render a **placeholder tile** from the roster alone
(no new wire field: invited = roster minus whoever claims speaker). Its label
is the name only if the room mode already tells it to them (named/everyone:
the host's `people` list); otherwise the neutral 「リスナー」/"Listener". In
named/host-only and anonymous rooms no name leaks. Once the person starts
speaking their (public, speaker) hello replaces the placeholder.

The approved person's own view: the "You can speak now" toast, a pulsing
**Start speaking** button, and their own pending tile on the stage ("Tap
'Start speaking' to go on stage", with a second Start speaking button on the
tile). Then the existing Connecting… → on-stage flow.

## Roles

- `host` (room creator; pubkey pinned in the link), `speaker`, `listener`.
- Anyone else who opens the link joins as a **listener** (old v1 links too).
  Nobody can make themselves a speaker.
- **Roster**: the set of approved speakers. Only messages signed by the pinned
  host key change it: `approve {to}` adds, `revoke {to}` removes, and every
  host `hello` carries the full list (`speakers: [...]`) so late joiners and
  lost messages converge. Newer host messages win (by `ts`), so a delayed
  hello cannot undo a later approve. A forged approve (another key, or a
  message claiming `from: host` signed by someone else) is dropped — the event
  signature must match `from`, and `from` must be the pinned key.
- A peer's role = `host` if it is the pinned key; `speaker` if it is in the
  roster **and** its own hello says `speaker` (it has turned its mic on);
  otherwise `listener` (`effectiveRole`).
- Links per pair (`linkKind`): host/speaker ↔ host/speaker = `mesh` (two-way
  voice, optional camera); host ↔ listener = `feed` (one-way mixed audio);
  speaker ↔ listener and listener ↔ listener = nothing.
- **Raise hand**: a listener sends `raise` (or `lower`) to the host; its
  directed hello also carries `hand: true|false`, which repairs a lost one.
  The host lists hands with Approve / Dismiss (dismiss sends `lower` back).
  Approve → the listener gets a toast "You can speak now" and a **Start
  speaking** button; the mic is requested inside that tap (iOS needs a user
  gesture), then it says hello as `speaker` and joins the mesh. The host can
  **Remove** a speaker (= `revoke`); the speaker stops its mic and falls back
  to the feed. Remove (a small, secondary person-remove icon under the tile)
  asks first in an M3 dialog — 「○○さんをステージから降ろしますか？」 /
  "Remove ○○ from the stage?", 「リスナーに戻ります」, Cancel / **Remove**
  (error colour); Esc or a tap on the scrim cancels. Dismissing a raised hand
  is not destructive and does not ask. A speaker can also step down by itself.
- A speaker who leaves (bye / 30 s silence) is dropped from the roster.

## Identity

- Each participant makes a **throwaway Nostr keypair per call** (K,
  `generateSecretKey`), kept only in memory. It signs signalling events and is
  the participant id inside the call. The user never sees it.
- The display name is typed once and kept in `localStorage`.
- **Guest (name only) is the default** and always works. Logging in is
  optional, per device, and only adds a verified ✓ (below).

## Linked identities (v3: Nostr and Bluesky)

`src/identity.ts` (proofs and verification), `src/login.ts` (logins).

**Binding.** A login attaches an `identity` proof that binds K to an account
for **this room**:
`{source: 'nostr'|'bluesky', subject: <pubkey hex | DID>, proof, roomTagHash, expiresAt}`.

- `roomTagHash = sha256("getupcha/bind-room" ‖ roomKey)` — a keyed hash of the
  room key (not the relay `t` tag), so a proof names one room and means
  nothing without the link.
- `expiresAt` = now + 12 h (`BINDING_TTL_SEC`); receivers reject expired
  proofs and ones claiming more than 12 h (+5 min clock slack).
- The proof travels **exactly where the profile goes** (`profilePlacement`):
  clear in chat and in host/speaker hellos, sealed to the host in listener
  hello/raise/lower, and in an anonymous room **not at all until the first
  chat or raised hand**. A proof without a profile is dropped.
- Receivers check it themselves and only then set `verified`, `handle`,
  `source` and the account's name/icon on their copy of the profile
  (`Profile.verified/handle` from a sender are always dropped). Results are
  cached per (K, source, subject) (`IdentityVerifier`); failures are retried
  after 30 s. The UI shows ✓ + handle on stage tiles, chat names (also lines
  shown before the check finished) and the host's hands list.

**Nostr (NIP-07 or NIP-46).** The account signs a binding event, kind
`27333`, tags `["k", K]`, `["room", roomTagHash]`, `["expiration", expiresAt]`.
It is **never published**; it is only sent inside the encrypted room
messages. Receivers check the event signature (on a fresh copy, not a cached
"verified" mark), kind, `pubkey == subject`, that `k` is the sender's K, the
room and the expiry. Signers:

- NIP-07: "Log in with Nostr" → "Use browser extension" when `window.nostr`
  exists (`getPublicKey`, `signEvent`).
- NIP-46 (nostr-tools `BunkerSigner`): paste a `bunker://…` URI (its relays
  are used for the signer traffic), or "Connect a signer app (QR)" which shows
  a `nostrconnect://` URI/QR over **the room relays only**. The client key and
  the bunker pointer (with its connection secret) stay in this device's
  `localStorage` (`getupcha:login`) until **Disconnect**; they are never sent
  anywhere else. NIP-42 AUTH on the signer relays is answered with the
  throwaway NIP-46 client key.

The profile (name, picture) is the account's **kind 0**, fetched **only from
the room relays** (`REQ kinds [0] authors [pubkey] limit 1`, 4 s timeout,
through the existing relay client, AUTH included). If none is found, the ✓
shows the short npub next to the typed name.

**Bluesky (atproto OAuth from the browser).** `@atproto/oauth-client-browser`
(PKCE + DPoP, tokens in the browser's IndexedDB). `client_id` =
`https://getupchat.app/client-metadata.json` (static file in
`public/`, served by Pages as `application/json`), `redirect_uris` = the app
URL, `application_type: web`, `dpop_bound_access_tokens: true`,
`token_endpoint_auth_method: none`, scope
`atproto repo:io.github.kojira.getupcha.binding` — the narrowest scope that
lets us write our one collection (granular scopes; bsky.social accepts it).
Local development uses atproto's loopback client (`http://127.0.0.1`).

- Login redirect: the room link (`#fragment`) is saved in `sessionStorage`
  and removed from the address bar **before** leaving, then restored after the
  callback. The OAuth `state` is a constant; the room secret is never in the
  state nor in any URL the provider sees. Handle → DID goes through the public
  AppView (`public.api.bsky.app`).
- When our name may go out (at once in named rooms; in anonymous rooms at the
  first chat/raise), we write **one record** in
  `io.github.kojira.getupcha.binding` with
  `{key: sha256("getupcha/bind-key" ‖ roomKey ‖ K), room: roomTagHash, expiresAt}`
  and `rkey` = first 16 hex of `key`, so repeat logins with the same K
  overwrite. The fields are **blinded with the room key**: someone reading the
  public repo cannot link the record to K, the relay events or the room
  without the link. Deleted on leave (best effort); expired leftovers are
  deleted at the next login use.
- Proof sent to others: `{did, handle, uri, cid}`. Receivers (no servers of
  ours): DID doc from `plc.directory` (did:plc) or `https://<host>/.well-known/did.json`
  (did:web) → PDS (https only) → `com.atproto.repo.getRecord` for our
  collection/rkey directly from the PDS (public, CORS `*` — checked) → recompute
  the blinded key for the sender's K and compare key, room and expiry →
  `app.bsky.actor.getProfile` from `public.api.bsky.app` for displayName,
  avatar and the handle (the AppView checks handle ↔ DID both ways; if it does
  not vouch, the DID is shown instead of the claimed handle).

**Icons.** Only `https:` URLs, `<img referrerpolicy="no-referrer">`, fixed
64 px by CSS, removed on error. *Accepted and documented*: loading an icon
reveals the **viewer's** IP address to the image host.

### What ✓ means (threat model)

- ✓ = "the account (Nostr key / Bluesky DID) signed or wrote, within the last
  12 h, that the call key sending these messages speaks for it **in this
  room**". The name/icon next to it come from that account.
- Replay: a proof names one K and one room. Copying it into another room, or
  sending it from another key, fails (other `roomTagHash`, or `k`/blinded key
  ≠ the sender). Within the same room and 12 h only K's holder can use it
  (messages must be signed by K).
- Not covered: someone who controls the account (or the user's Nostr signer /
  Bluesky PDS) can of course produce proofs; the PDS and AppView are trusted
  for the Bluesky record and the handle; the room relays are trusted only for
  *which* kind 0 they return (it is still signature-checked, but a relay may
  hide a newer one).
- **Third-party fetches (the only non-relay network calls of the app)**:
  plc.directory (or the did:web host), the user's PDS and public.api.bsky.app
  when someone in the room uses Bluesky; the account's image host for icons;
  for the Bluesky user only, the OAuth server; and, for a tip, the receiver's
  Lightning wallet provider (see "Lightning tips"). They see the **viewer's
  IP address** and which DID/handle is looked up (not the room).
- Residual for Bluesky: the record's **existence and time** are public (the
  repo/firehose shows that this DID used getupcha around then), even though
  its content cannot be linked to the room without the link.
- A logged-in user in an anonymous room is anonymous until the first chat or
  raise, like any name; after that the host (raise) or everyone (chat) can
  see the account.

## Transport (signalling)

- **Ephemeral events**, kind `21333`, tags `[["t", roomTag]]`, content =
  NIP-44(roomKey, JSON message):
  `{ v:1, type, from, to?, profile: {name}, identity?, role?, ts, … }`
  with `type` one of `hello`, `offer`, `answer`, `ice`, `bye`, `chat`,
  `raise`, `lower`, `approve`, `revoke`, `tip`. Extra fields: `link: "mesh"|"feed"`
  (offer/answer/ice), `sealed` (see below), `text` (chat), `speakers` and
  `listeners` (host hello), `hand` (listener hello), `retry` (hello: please
  rebuild our link), `mode`, `live`, `people` (host hello, v2.1), `roomName`
(host hello, v2.3), `bg` (host hello, v5: the room background announce; v7 adds `fit`, `pos`, `scrim`, `fill`; v8 adds `tile`), `tipTo` (host hello, v13) and
  the `tip` type with `tip: {sats, zap?, comment?}` (v13, see "Lightning tips"). `profile`
  is optional since v2.1 (see the room visibility mode); chat and tip must have it.
- `from` must equal the event `pubkey` (the event is signed by that key), and
  the event signature is verified. Messages with `to` set to someone else are
  ignored — except `approve`/`revoke`, where `to` names the subject and
  everyone applies them.
- **Sealed SDP/ICE**: offer/answer/ice carry `sealed` =
  NIP-44(pairKey(sender, recipient), `{sdp?, candidates?}`) inside the room
  layer. SDP and candidates contain IP addresses; sealing them per pair means
  a listener's IP reaches only the host, not everyone holding the link.
- Default relays: `wss://r.kojira.io`, `wss://x.kojira.io`,
  `wss://n.kojira.io` (owner decision; no other public relays by default).
  Editable in Settings (stored in `localStorage`). Publish to all, subscribe
  to all, dedupe by event id. Reconnect with backoff.
- **NIP-42 AUTH** (`n.kojira.io` requires it; any key works): on
  `["AUTH", challenge]` we sign a kind `22242` event with the per-call
  throwaway key (tags `relay`, `challenge`) and send `["AUTH", event]`. When
  the relay accepts it, we resend the REQ that was `CLOSED` and the events
  that got `OK false "auth-required: …"`. The AUTH reveals nothing beyond the
  throwaway pubkey the relay already sees on our events.
- **Replay protection:** drop events whose `created_at` (and message `ts`) is
  more than 120 s old or more than 120 s in the future; drop event ids seen
  before (kept for the replay window).

## Mesh (host + speakers) and feed (host → listeners)

- Mesh: one `RTCPeerConnection` per other speaker. Practical up to ~5 on
  stage; the UI warns beyond that.
- Hello every 10 s. Host and speakers broadcast it; **listeners send it to the
  host only** (`to: host`), so nobody else learns about listeners. When we
  hear a `hello` from someone new we answer with one `hello` (debounced
  300 ms), so the newcomer learns about us quickly; listeners only answer the
  host.
- **Offer role:** mesh — the peer with the lexicographically smaller pubkey
  makes the first offer; feed — always the host. The other side creates its
  connection when the offer arrives.
- **Feed**: a separate `RTCPeerConnection` per listener with ONE `sendonly`
  audio transceiver carrying the host's mix (`maxBitrate` 40 kbps through
  `sendEncodings`, set again with `RTCRtpSender.setParameters` once connected)
  plus a tiny unreliable data channel on which the host tells listeners who is
  speaking (for the speaking ring; the host has the level meters). The
  listener answers `recvonly`; it never sends media.
- **Mix**: WebAudio `MediaStreamAudioDestinationNode` with the host mic and
  every speaker's received mesh audio (`src/mixer.ts`). The same track goes to
  every listener.
- **Video**: the camera toggle (host/speakers) adds video to the mesh links.
  The **host's** camera also goes to every listener (v12, below); speakers'
  cameras stay in the mesh.
- Later renegotiation (camera on/off) may come from either side, so we use
  **Perfect Negotiation**: the larger pubkey is the "polite" peer.
- Trickle ICE over the same channel, batched (candidates gathered within
  250 ms go in one event) because public relays rate-limit bursts.
- Lost messages: an offerer resends an unanswered offer after 12 s; a
  non-offerer that has had no offer sends a directed `hello` to nudge the
  offerer. A rejected offer from a rebuilt peer resets our side.
- A relay that answers `OK false` with a rate-limit reason gets no events from
  us for 60 s (the other relays carry the signalling). Candidates that arrive before the remote
  description (relays may reorder) are queued.
- `bye` on leave/page hide. Peers silent for 30 s are dropped.
- **No TURN**: public STUN only (`stun.l.google.com:19302`,
  `stun.cloudflare.com:3478`). When a link counts as failed, see below.

### Connect timing (v4)

Over real relays on phones, signalling alone can take tens of seconds (relay
latency, rate limits, mobile networks waking up), and a fixed 30 s timeout
showed "couldn't connect" for links that then worked. So the decision is the
pure function `connectVerdict` (`src/connect.ts`), checked every second per
link that is not up (and at once on `connectionState === 'failed'`):

- **First attempt** gives up only if `connectionState` is `failed`, or after
  **60 s** (`giveUpMs`) with no candidate pair in `succeeded` (getStats) — and
  not while ICE is still `checking` with a remote candidate in the last
  **10 s** (`recentCandidateMs`): that is progress, keep waiting.
- A **non-offerer** that has had no offer (despite the 12 s nudges) gives up
  after **60 s** (`noOfferMs`).
- Giving up the first time is quiet: an **automatic retry**, the same as the
  Retry button (a fresh `RTCPeerConnection`, or a nudge to the offerer), with
  its own **30 s** window (`retryMs`, same rules). The tile says
  "Still connecting…" / 「まだ接続中…」.
- Only when the retry gives up too: "Having trouble connecting to <name>" /
  「○○さんとつながりにくい状態です」 as an error chip and on the tile, with
  **Retry** (another 30 s window). The connection is kept: if it still
  reaches `connected`, the chip, the tile text and the Retry button go away
  at once. A link that drops after being up gets a fresh clock and a fresh
  automatic retry.
- Tests (or debugging) may override the values with
  `localStorage['nostr-call:timeouts']` = JSON with any of `giveUpMs`,
  `retryMs`, `noOfferMs`, `recentCandidateMs` (like `nostr-call:ice`).

## Media

- `getUserMedia({audio: {echoCancellation, noiseSuppression, autoGainControl}})`
  — for the host at its **first unmute** (the room starts muted on a
  disabled, silent WebAudio track, so the links and the listener mix exist
  from the start; `Call.setMicTrack` then swaps the real mic into the mesh
  senders with `replaceTrack` and into the mix); for a listener when it taps
  **Start speaking** after approval. Everyone joins the stage **muted**
  (`setMuted(true)`, track disabled) and taps the mic to talk.
- Camera toggle adds/removes a video track on every mesh link (renegotiates).
- Per-peer tile: name, speaking indicator (WebAudio analyser level), connection
  state, video when present. Buttons: mute, camera, copy link, leave.

## UI layout (v3.1, mobile first, Material 3)

- Plain CSS tokens for the M3 light and dark color roles (see "Theme"), the 8dp grid, the type scale
  and shapes (`src/style.css`); no component library. Buttons: filled for the
  primary action, tonal/text for secondary, 48dp icon buttons with a state
  layer and a focus ring; `prefers-reduced-motion` turns motion off; safe-area
  insets on the bars.
- Icons: Material Symbols (Apache 2.0) as inline SVG paths
  (`src/icon-paths.ts`, `src/icons.ts`), no font or network request. Every
  icon button has `aria-label` + `title` from i18n.
- The room is one screen (no page scroll at 390×844): a top bar (room name,
  listener count, mode icon, hands with a count (host), share (host), ⓘ),
  the **stage at the top** (compact, at most 45% of the height; a solo
  member is a larger avatar, centred horizontally but still at the top), the
  **chat inline** in all the space between the stage and the bottom bar, and
  a bottom bar (hand / Start speaking, camera, mic, leave). The chat log is
  always visible and only it scrolls (normal touch scrolling); the input sits
  just above the bottom bar. New lines (incoming, our own, system lines)
  scroll it to the bottom after the DOM update (`requestAnimationFrame`) while
  the reader is within 80 px of the bottom; scrolled further up, the position
  is kept and a 「新しいメッセージ ↓」 / "New messages ↓" pill appears (tap =
  scroll down); back at the bottom, auto-scroll resumes. Our own message
  always scrolls to it. No chat sheet or overlay; the only unread badge is on the
  eye button in clear view (see "Clear view"). The room's
  height follows `visualViewport` (iOS keyboard), so the input stays visible.
  Long texts (share hint, mode sentence, IP note, chat note, logged-in line,
  audience, upload, relays) live in the **Info** bottom sheet; raised hands
  are a bottom sheet too (drag handle, scrim, Esc).
  Errors are snackbars; persistent warnings are one-line chips.
- Stage member: the round avatar (speaking ring, status dot, muted badge),
  then below it the name (one line), role chips and ✓ + handle, then the
  connection state. Nothing covers the avatar. A solo member is large and
  centred horizontally, at the top. Video tiles show the video first (the self view mirrored), with
  the label at the bottom edge over a scrim; a solo video fills the stage,
  with 2+ members videos take two columns and the others shrink to circles.
  Tapping a video toggles an in-page full screen. The host's video in the
  full-screen layout: see "Video broadcast (v12)".
- The join screen: name, Guest/Account, mode, Join without scrolling; the
  relays are behind the settings icon, the long notes behind ⓘ.
- iOS Safari: `playsinline`, audio started from the Join tap; if autoplay is
  still blocked, a **Tap to listen** button appears.
- Host stats (every 5 s, `getStats` on the feed links): upload = sum of
  `outbound-rtp` audio bytes; loss = worst `remote-inbound-rtp.fractionLost`;
  bandwidth = lowest nominated `candidate-pair.availableOutgoingBitrate`. A
  banner warns when loss > 5 % or a link's estimate is below one feed (40 kbps).

## Clear view (v9)

Each viewer can hide the comment layer to see the room background clearly.
It is **local only**: nothing is sent, and the host, speakers and listeners
each choose for themselves.

- **Entering and leaving it:** the eye button, the first button in the bottom
  bar (`#clear-view`, visibility_off / visibility, 「背景をはっきり見る」 /
  「コメントを表示」, `aria-pressed`). The **h** key also toggles it when focus
  is not in a field and no sheet or dialog is open. A **short tap** on an empty
  part of the chat section toggles it too: less than 10 px of movement, under
  300 ms, the log did not scroll, no text is selected, and the tap is not on a
  message, the input, a button or a tile. In clear view, the same kind of tap
  anywhere in the empty middle brings the chat back. Scrolling the chat never
  toggles it.
- **While it is on:** the whole chat section (log, input, pill) fades out in
  0.2 s (no fade with `prefers-reduced-motion`). The section keeps its space, so
  the stage does not jump, and it is `inert`. If focus was in the chat, it moves
  to the eye button. The scrim opacity goes to 0. A solo avatar shrinks a
  little. The bottom bar loses its surface and is 60% opaque until it is hovered
  or focused. The top bar gets a soft fade in the surface colour so it stays
  legible. A 「タップでコメントを表示」 chip shows for about 2 s. Incoming chat
  lines (not our own) count in a badge on the eye button; it never leaves clear
  view by itself. When the chat comes back, it scrolls to the bottom if the
  reader was there.
- It works without a background image too (it just hides the chat). Leaving the
  room resets it.

## Chat

- `chat {text}` broadcast under the room tag and key, same replay/dedupe rules.
  Everyone, listeners included, can chat. Names come from the profile;
  host/speaker get a badge.
- Text: trimmed, control characters dropped (newlines kept), at most 500 code
  points (`cleanChatText`). Rendered with `textContent` only — never as HTML.
- Send limit: token bucket, burst 3 then 1/s. Receivers also drop a sender
  beyond burst 5, 1/s (flood guard). Only the last 200 lines are kept on screen.
- Nothing is stored (ephemeral events; relays do not keep them). Late joiners
  only see new messages; the chat card says so.

## Public rooms and the live list (v16)

Owner decisions: a getupcha-specific event kind (not NIP-53, so other apps do
not show our rooms as broken broadcasts), host opt-in, off by default
(private is the default), gone when the broadcast ends.

- **Start step**: 公開 / 非公開 (Public / Private), default **非公開**. Private
  is exactly the room as before (link only, nothing is listed). Public shows
  "Anyone can find and join it from the live list".
- **Public rooms keep the host's room mode** (Anonymous until posting,
  Names: everyone or Names: host only — the same picker as a private room;
  公開 does not change or lock it). The listing carries the mode, and the
  list shows it with the room's own badge (icon + label), so visitors know
  before joining whether a name will be sent.
- **Listing event**: kind **31333** (parameterized replaceable; not in the
  registry of kinds; 21333 is our signalling kind), signed by the per-call
  host key, `src/live.ts`:
  - tags: `["d", roomTag]`, `["expiration", created_at + 900]` (NIP-40,
    15 min), `["alt", "GetupCha! public live room listing"]`;
  - content (JSON): `{"v":1,"status":"live","name":<room name>,"mode":<room mode>,"started_at":<unix s>,"url":"https://getupchat.app/#<secret>.<fp>"}`.
    Publishing the join URL (with the secret) is the point of a public room.
  - The host publishes it once a room relay is open (the same signed event
    again to a relay that opens later, which relays dedupe), then a new
    version **every 10 min** while live. Nothing else: no heartbeat, no
    ephemeral events.
  - **End** (leave, the Home logo, a launched link to another room) and
    **非公開にする** (Info sheet, host, with a confirm): a replacement
    `{"v":1,"status":"ended"}` (no room data) with a 2 min expiration, plus
    a NIP-09 kind 5 with `["e", <last live id>]`, `["a", "31333:<pubkey>:<roomTag>"]`,
    `["k","31333"]` and a 15 min expiration. A tab closed without ending stops
    refreshing; its listing expires within 15 min. 非公開にする keeps the room
    going; people who already have the link can still join.
  - A reload of the host tab lists it again (`sessionStorage` keeps the
    choice and `started_at`).
- **The list (配信を見る / Browse live rooms)**: from the top screen and at
  `/#/live` (a hash route: the service worker's `/` navigation covers it, and
  room fragments never start with `/`). One `REQ` on the room relays:
  `{"kinds":[31333],"since":now-900,"limit":50}`, kept open (new listings,
  refreshes and ended markers arrive on it; no polling). It publishes nothing
  (NIP-42 AUTH with a throwaway key). A local 30 s clock only redraws the
  elapsed time and drops expired entries. Newest first (`started_at`):
  room name, elapsed time, the mode badge, 参加.
- **Checks** (`parseListing`): kind, signature, `d` = 32 hex, an
  `expiration` in the future and at most 15 min after `created_at`, not
  created in the future (120 s skew), content ≤ 1 KB and well-formed,
  `mode` known, `started_at` sane, the URL a v2 room link whose fingerprint
  names the signer (only the host can list its room) and whose secret derives
  the `d` tag (`listingMatchesRoom`). The name goes through `cleanRoomName`
  (60 code points, one line) and is rendered with `textContent`. The newest
  version per `pubkey:d` wins; `ended` hides the room. Only the fragment of
  the URL is used, so a listing cannot send visitors to another site.
- **Joining from the list** never asks for a login:
  - an *Anonymous until posting* room: 参加 goes straight into the room as a
    listener, as a guest (no join screen; the tap also starts audio on iOS).
    The saved or default name is only used if the visitor chats or raises a
    hand;
  - a room whose mode sends names (Names: everyone / host only): 参加 opens
    the normal join screen for that link, where a guest types a name and
    joins; login stays optional under 詳細設定, exactly as for a shared link.
- **Relay load**: per public room ≈ 6 listing events/h plus 2 at the end;
  per list viewer one subscription. Strfry (r/x) and n.kojira.io advertise
  NIP-09 and NIP-40.
- **Privacy**: a public room's link, name, start time and host key are on the
  relays until the listing expires or is deleted (relays may keep copies
  they were sent; that is the nature of a public listing). The list's
  viewers' IPs are seen by the relays. Moderation is the host's: make the
  room private, or end it and start a new one (a new link).

## Random matching (ランダム, v18)

The top screen has a second big entry, ランダム (tonal, under 配信をはじめる).
It opens the chooser at `/#/random`: five large cards, each with an icon and
one line. Each card has its own deep link:

| Card | Route | What it does |
|---|---|---|
| 配信中の部屋にランダムに入る | `/#/random/live` | A live public room (31333) at random |
| 音声 | `/#/random/voice` | Voice waiting room, up to **6** |
| テキスト | `/#/random/text` | Chat-only waiting room, up to **10** |
| 音声 1on1 | `/#/random/voice1` | Voice, **2** |
| テキスト 1on1 | `/#/random/text1` | Chat only, **2** |

No login is needed; guests are named ななしさん. There is no server: waiters
coordinate only on the room relays.

**Where the code lives**
- `src/random.ts`: the events, the grouping, the handshake and the coordinator rule.
- `src/main.ts`:
  - `showRandomChooser`, `showRandomLive` and `showRandomWait` wire these to one subscription each.
  - `startPeerRoom` / `showPeerRoom` is the room.

### Chooser
- One REQ: waiter presences (31334) plus the live list's filter. It is used only to show
  「n人待機中」/「n件配信中」 on each card. Nothing is published.

### 配信中の部屋にランダムに入る
- One REQ with the live list's filter.
- After a 2.5 s first look it picks a live room at random. The room just left
  (もう一度) is excluded.
- It goes straight in as a guest, into the **normal broadcast room**: stage, feed and ⚡ tips unchanged.
- If none is live, it says 「今は配信中の部屋がありません」 and keeps the same REQ open.
  It goes in when a listing arrives. There is no polling, and キャンセル returns to the chooser.

### Waiting rooms
The screen shows the chosen kind (card), the number waiting for that kind and
キャンセル. There is no voice/text toggle any more.

**Kinds never mix**
- A waiter sees only presences of its own kind (`sameKindWaiters`).
- It is offered only rooms of its kind (`openRoomsFor`).
- It accepts only invites of its kind (`MatchCore`).

**Event kinds** (getupcha-only, next to 31333/21333, not in the registry)
- **31334: waiter presence**
  - Parameterized replaceable, `d` = `getupcha-random`.
  - NIP-40 expiration +110 s, refreshed every **50 s** while waiting.
  - Content `{"v":2,"status":"waiting","type":"voice"|"text"|"voice1"|"text1"}`.
    v1 presences (the old host-centred random rooms) are ignored.
  - On cancel, match or pagehide:
    - a `gone` replacement (60 s expiration). Its `room` = the tag of the room it went to, so others count that place.
    - a NIP-09 deletion.
  - Key: a fresh throwaway key per visit.
- **31335: peer-room listing** (group kinds only; 1on1 rooms are never listed, so never refilled)
  - Published by the room's **coordinator** (see below) with its per-call key. `d` = room tag.
  - Expiration +150 s, refreshed every 60 s and when the member count changes (at most every 10 s).
  - Content `{"v":2,"status":"open","type","n":<people>,"cap":6|10,"url":<join URL>}`.
  - The secret in the URL must derive `d`, so the signer knows the room. The signer is not tied to the link
    fingerprint, because the coordinator changes.
  - When a coordinator stops coordinating (it left, or a lower key arrived), it publishes
    an `ended` replacement of *its* address plus a NIP-09 deletion.
  - Waiters take the newest open listing per room tag, whoever signed it.
  - /#/live never reads this kind.
- **21334: handshake** (ephemeral)
  - `invite` / `accept` / `go` / `cancel`, NIP-44 sealed to the one recipient, from the waiter keys.
  - A `go` must name a room link whose fingerprint is the sender's waiter key.

**One REQ** with three filters:
- 31334 (`#d`, since now−120 s, limit 300)
- 31335 (since now−150 s, limit 100)
- 21334 `#p` = us (since now−10 s)

**Plan** (`planFor`): once a second, local arithmetic only, after a 2.5 s first look.
1. Rooms of our kind with space come first. Space = cap − n − waiters already gone into it.
   Spaces go to the first waiters by the shared rank `sha256(pubkey:bucket)`, with 30 s buckets.
   The room just left (次の人へ) is excluded.
2. Otherwise the waiters are cut into ceil(n / cap) groups of near-equal size.
   For 1on1 that means pairs; an odd one waits. The first member of each group invites the others.
3. Otherwise wait.

**Handshake** (`MatchCore`): unchanged, race-safe.
- An invitee accepts one invite at a time.
- The opener sends `go` with a new v2 link. Late accepts get `cancel`.
- Two who both think they open: the lower pubkey keeps opening.

### Peer rooms
A room made from a waiting room has no host and no roles. Everyone is equal.

**Engine:** `Call` runs with `peer: true`.
- Everyone claims and is treated as `speaker`.
- No host is ever pinned, so a hello claiming host changes nothing.
- There is no roster or approval.
- Hellos are broadcast, so everyone knows everyone. In voice rooms they carry `muted`, the mic state.
- Mode `named-everyone`: the typed name (or ななしさん) goes with each hello.

**Voice:** a full WebRTC mesh between all members (≤ 6, so ≤ 5 links each).
- Everyone joins on a silent placeholder track. The mic is asked for at the first unmute, then swapped in with `replaceTrack`.
- Text rooms run with `media: false`: no WebRTC at all.

**Coordinator** (`peerCoordinator`, hidden): the lowest call pubkey among the members each person sees.
- Only the coordinator lists the room (31335, with the count).
- The first 3 s in a room are a settle time, so a newcomer does not list the room as if alone.
- When it leaves (bye, or a 30 s timeout), the next lowest sees itself as coordinator and lists the room.
  The room therefore stays listed and survives its creator. It ends only when everyone has left.
- If a lower key arrives, the old coordinator withdraws its listing.

**UI** (`showPeerRoom`, separate from the broadcast room view):
- **Top bar:** the kind and the head count.
- **Voice:** a grid of tiles with avatar, name, speaking ring, mic-off badge and connection state.
- **Text:** a member strip and the chat as the main area.
- **1on1:** the two members big.
- **Controls:** mic (voice), 「次の人へ」 (back to the same waiting room, not this room) and 退出.
  After 退出: 次の人へ or トップへ.
- **Left alone:** 「みんな退出しました…」 is shown and 次の人へ is highlighted.
- **Not shown:** stage, raise hand, kick, mute others, end for all, listener count, 配信/LIVE wording and Lightning/zap UI.
- **Reload:** this tab goes back into the same peer room. A sessionStorage mark (fragment → kind) does this.

## Signalling load (estimates, 30 listeners + 3 speakers + host)

Steady state, events published per minute (hello every 10 s each):

| who | events/min |
| --- | --- |
| host (broadcast hello with roster + count) | 6 |
| 3 speakers (broadcast hello) | 18 |
| 30 listeners (hello to the host only) | 180 |
| **total** | **≈ 204/min (≈ 3.4/s)** |

Plus chat (≤ 1/s per person by the client limit, usually far less) and the
speaking indicator, which goes over the data channel, not the relays.

Joining: a listener costs about 6–8 events (hello, the host's debounced hello
answer, offer, answer, 2–4 batched ICE events). 30 listeners joining in the
same minute ≈ 240 more events, spread over 30 pubkeys, so per-pubkey rate
limits are not hit; the host publishes ≈ 30 offers + ≈ 60 ICE batches in that
minute (≈ 1.5/s), which public relays tolerate; if a relay still rate-limits,
we pause that relay for 60 s and the others carry it.

Every subscriber receives all events under the room tag (relays cannot filter
by the encrypted `to`), so each client downloads ≈ 3.4 small events/s and
drops the ones not for it after decrypting. Fine for 30; it grows with N.

## Video broadcast (v12)

- **Capture**: portrait 720×1280 when the screen is portrait (phones), else
  1280×720, with an `aspectRatio` hint; front camera by default. The
  broadcaster can flip front/back (touch devices) or pick a device from the
  camera list (`enumerateDevices`); the choice is kept in localStorage
  (`nostr-call:camera`). Only a front (or desktop) camera's self view is
  mirrored. Switching cameras is a `replaceTrack` on every sender (mesh and
  feed): no renegotiation, audio untouched.
- **Listener feeds**: each feed has its own `sendonly` video transceiver,
  negotiated with the feed from the start (no track while the camera is off),
  so the camera on/off and switches are `replaceTrack` only. Bitrate: 4 Mbps
  in total split between the listeners, clamped to 120–400 kbps per feed
  (`feedVideoBitrate`), recomputed when listeners come or go; encoded at most
  540×960 (`scaleResolutionDownBy`).
- **Layout**: the host's signed hello says `video: off | tiles | full`. With
  `full` (the default each time the camera turns on) everyone shows the host's
  video filling the room behind the top bar, the chat and the controls
  (dark-scheme overlays on gradient scrims); other stage members are small
  circles/tiles over it. A portrait video on a wide screen is shown whole with
  black bars (`contain`), not stretched. The host's fullscreen button switches
  to `tiles` (the normal stage tile) and back. Clear view leaves only the video
  and the eye button. Audio-only rooms are unchanged.

## Lightning tips (v13)

Listeners and speakers can send the host a tip in sats. **No servers of our
own and no new relays**: the payer's browser talks to the receiver's wallet
provider (its LNURL-pay server) directly, and zap receipts are read from the
room relays only. `src/tips.ts` (LNURL, zap requests, receipt checks),
`Call.setTipTarget` / `sendTip`, the ⚡ sheet in `src/main.ts`.

- **Receiving (host opt-in, off by default).** The host's ⚡ button (next to
  the chat input) opens 「投げ銭（Lightning）」 with a switch 「投げ銭を受け付ける」.
  - A host logged in with **Nostr** is offered the `lud16` (else `lud06`)
    of its own kind 0, read from the room relays and signature-checked
    (`profileLightning`); zaps then go to the account's pubkey.
  - **Any host** (guest, Bluesky, or Nostr with another wallet) can type a
    Lightning address (`name@domain`, or a bech32 `lnurl1…`); it is
    remembered on the device (`getupcha:tip-address`), but tips stay off
    until switched on in each room. Without a Nostr login, zaps go to the
    host's throwaway call key.
  - Turning it on fetches the host's own LNURL-pay endpoint (LUD-16
    `https://<domain>/.well-known/lnurlp/<name>`, or the LUD-06 URL). If it
    says `allowsNostr` with a `nostrPubkey`, tips are **zaps** (NIP-57) and
    that key is the **zapper**; otherwise plain LNURL-pay.
  - The host's signed hello carries `tipTo: {ln, p, zapper?} | null`
    (`parseTipTarget`; only the pinned host's hello counts), so everyone gets
    the address **peer to peer through the room**, not from any server.
- **Paying.** ⚡ appears for listeners and speakers while the host's hello has
  a `tipTo`. The sheet has 100 / 500 / 1,000 / 5,000 sats (one tap), another
  amount, and an optional comment (≤ 100 code points, **public** in a zap
  receipt). `prepareTip`:
  1. GET the LNURL-pay endpoint (CORS is the wallet provider's; a network or
     CORS failure, an `ERROR` reply, an amount outside
     `minSendable`…`maxSendable` each get a clear toast);
  2. zap (the server's `nostrPubkey` equals the announced zapper): build the
     **zap request** (kind 9734) with only the tags NIP-57 needs —
     `relays` (the room relays), `amount` (msat), `lnurl`, `p` — and the
     comment as content. **No room link, tag, secret or call key.** It is
     signed by the tipper's Nostr login (NIP-07 / NIP-46, `sign_event:9734`
     is now in the nostrconnect permissions); without one, or if the signer
     refuses, by a fresh **throwaway key** (an anonymous zap). Plain
     LNURL-pay sends the comment (LUD-12) instead;
  3. GET the callback with `amount` (and `nostr` + `lnurl` for a zap) and
     check the returned BOLT 11 **before paying**: mainnet `lnbc`, the exact
     amount, and the description hash = SHA-256 of the zap request (zap) or
     of the metadata (plain). A mismatch is refused ("nothing was paid").
  Then pay: **WebLN** (`window.webln.enable()` + `sendPayment`) when present,
  one tap; otherwise (or if WebLN fails) the invoice as a QR (the same
  `qrcode-generator` as the nostrconnect QR; `LIGHTNING:<INVOICE>` in upper
  case, alphanumeric mode) with **Copy** and **Open in wallet**
  (`lightning:` link). NWC is not done.
- **Showing.** A factual chat line for everyone, 「⚡ ゆうと が 1,000 sats
  送りました」 / "⚡ yuto sent 1,000 sats" (plus the comment), no thank-you text.
  The payer's client sends a signed room message `tip {sats, zap?, comment?}`
  (named like chat, same send limit and flood guard; in an anonymous room it
  reveals the name like a chat line).
  - **Zap**: the message names the zap request id and goes out before paying;
    nobody shows it yet. While the host's `tipTo` has a zapper, every client
    keeps a subscription on the room relays for
    `kinds [9735] #p [p] since now-10 min` (`RelayPool.subscribe`, re-sent
    after reconnects, closed on leave). A receipt counts only if
    (`validateZapReceipt`, NIP-57 appendix F) it is signed by the zapper, its
    `p` is the recipient, SHA-256 of its `description` (the zap request) is
    the bolt11's description hash, the zap request is a valid signed kind
    9734 to the same `p`, and its `amount` equals the bolt11 amount. The line
    appears, marked confirmed, when the receipt and the announcement with
    the same id and amount are both here (either order, 15 min window; each
    zap once).
  - **Plain LNURL-pay**: after WebLN succeeds, or when the payer taps
    「支払いました」 under the QR, the message goes out without `zap` and
    everyone shows it as the **payer's claim**: a muted line with an
    「未確認」/"unconfirmed" chip.
  - The host's tip sheet shows a **running total** for the room
    (confirmed sats, and unconfirmed claims apart).
- **Privacy.** A **zap receipt is public** on the room relays (and wherever
  the wallet provider also sends it): it shows the recipient (`p`), the
  amount, the comment and the zap request's signer (the tipper's Nostr
  account, or a throwaway key), but nothing that names the room. The host's
  Lightning address goes to everyone in the room. Paying contacts the
  receiver's wallet provider, which sees the payer's IP address; WebLN or
  the wallet app pays the invoice. Plain LNURL-pay lines are not verified by
  anyone (a modified client could claim a tip it did not pay); zaps trust
  the receiver's wallet provider to sign receipts only for paid invoices.

## Installable app (PWA, v14)

- **Service worker** (`dist/sw.js`): written at build time by
  `scripts/sw-plugin.ts` (a small Vite plugin, no dependency). It lists the
  app shell: `/` (index.html), the hashed JS/CSS under `assets/`, the icons
  and the manifest. Its version is a hash of those files, so any change to
  the shell makes a new worker. The worker serves those same-origin paths
  cache-first and handles navigations to `/` (offline, the start screen
  opens). Everything else goes to the network untouched and is never cached:
  relay websockets, cross-origin requests (LNURL, wallets, Bluesky, avatars),
  `client-metadata.json` and `og.png`. Room fragments never reach a worker.
  It is registered only in production builds (`import.meta.env.PROD`), so the
  dev server and the main E2E suite run without one.
- **Updates**: a new worker installs and **waits**. The page shows
  "Update available / 更新があります" with **Reload** only when no room is
  open. In a room the prompt waits until you leave. Reload posts
  `skip-waiting`, and only the tab that asked reloads on `controllerchange`.
  A broadcast is never reloaded.
- **Install**: `beforeinstallprompt` is captured, and an install icon shows in
  the start screen's top bar. iOS Safari, when not in standalone mode, shows a
  dismissible "Share → Add to Home Screen" hint (dismissal kept in
  localStorage).
- **Paste-a-link join**: a field at the top of the start screen takes a v1 or
  v2 room URL from any origin, or just the fragment. Only the fragment is
  used, and it goes to the address bar's fragment (`pushState`) as with a
  tapped link. It is never put in a query or stored.
- **Links into the installed app**: the manifest has `id`, `handle_links:
  preferred` and `launch_handler.client_mode: ["focus-existing", "auto"]`.
  `navigate-existing` is not used: it would reload a window that is
  broadcasting. `launchQueue` receives the link instead. On the start screen
  it opens the room's join screen. In a room, a different room's link shows
  "Got a link to another room" with **Join**, which asks before leaving.
- **Screen Wake Lock** while in a room. It is re-requested on
  `visibilitychange` (browsers drop it when the page is hidden) and released
  on leave. It is skipped when unsupported.
- Not covered: background broadcast on a locked iPhone, push notifications.

## Upload (host direct fan-out)

Opus at ≤ 40 kbps per listener: measured in the E2E test (4 listeners, fake
mic) ≈ 120 kbps total, ≈ 30 kbps each. Expect 32–40 kbps × N: ~0.5–0.6 Mbps
for 15 listeners, ~1–1.2 Mbps for 30, plus the speaker mesh (~40 kbps per
speaker each way). Most home/4G uplinks handle that; the host UI shows the
current upload (audio and video) and warns on loss.

With the camera on, add the listener video: 400 kbps each up to 10 listeners,
then 4 Mbps shared (≈ 4 Mbps + audio for 10–33 listeners), and 120 kbps each
beyond 33 (≈ 6 Mbps for 50). A weak uplink lowers it further (the browser's
congestion control); the speaker mesh video comes on top.

## Privacy (shown in the UI)

"Audio is peer-to-peer; relays only see encrypted signalling. Listening: your
IP is visible to the host only. Speaking: also to the other speakers."

- Listeners: only the host's feed link; SDP/ICE sealed to the host.
- Speakers: mesh links with the host and the other speakers.
- Chat is visible to everyone with the link (room key). So is the room
  background the host picks (sent directly from the host's browser), and the
  host's Lightning address when it accepts tips. **Zap receipts are public on
  the relays** (recipient, amount, comment, the tipper's Nostr key or a
  throwaway one; no room data). Listener names
  reach the host only (sealed), or everyone in a Named/everyone room, or
  nobody until they post in an anonymous room. Hands go to the host only.

Relays see: the room tag, per-call pubkeys, timing, sizes and the client IP.
They do not see names, SDP or ICE candidates. Opening a room link already
contacts the room relays (read-only, to show the room info), so they see the
IP of everyone who opens it, even without joining.

## Not protected / limits

- Anyone with the link can join and read the signalling. The secret is static
  for the room (no forward secrecy across the room's life, unlike nmesh's
  ratcheting keys) — rooms are meant to be short-lived; make a new call.
- A guest with the link could impersonate a display name (only ✓ names are
  checked).
- Symmetric NAT / strict firewalls on both sides: no connection (by design,
  there is no TURN).
- Mesh upload cost grows with each speaker; the host's upload grows with each
  listener (no forwarding by design).
- The host is a single point of failure: if the host leaves, listeners hear
  nothing (speakers can still talk to each other in the mesh).
- Listeners trust the host's mix and the host's "who is speaking" list.
- Removing someone from the stage does not remove them from the room; anyone
  with the link can still listen and chat. Make a new room to get rid of them.
- Chat rate limits are client-side; a modified client can flood until others'
  per-sender flood guard drops it.

## Next

Done in v2: chat, raise hand/approve/revoke, host fan-out to listeners,
listener count and weak-uplink warning, NIP-42 AUTH. v2.1: room visibility
modes, speaker "connecting" feedback.

- **More linked accounts**: Google, Discord, X, GitHub (Nostr and Bluesky are
  done, see "Linked identities"). They need a proof others can check without
  our servers; open decisions on how they are shown.
- **Speakers' video for listeners**: only the host's camera goes to listeners
  (v12); a speaker's camera would need the host to forward it (more upload).
- **Beyond host fan-out (only if needed, > ~30 listeners or weak uplinks)**:
  listeners re-forward the mixed stream to other listeners (a peer cascade /
  tree), still serverless. Open questions: tree building and repair when a
  forwarder leaves, extra latency per hop, the IP exposure between listeners,
  and trust (a forwarder could alter audio; signing is hard for live audio).
- **Moderation**: kicking someone from chat needs a room key rotation (new
  link); not done.

## Code layout

- `src/room.ts` – secret, tag/key derivation (v1/v2), links, the host-key
  fingerprint and `HostPin`, encrypt/decrypt.
- `src/peek.ts` – the join screen's read-only look at the room (`RoomPeek`).
- `src/live.ts` – public rooms: the kind 31333 listing (build, parse and
  checks, `LiveAnnouncer` refresh/end, `LiveList`, the list's filter).
- `src/random.ts` – ランダム: waiter presence (31334), random-room listing
  (31335), the sealed handshake (21334), grouping (`planFor`) and `MatchCore`.
- `src/signal.ts` – message rules: offer role, replay window, dedupe.
- `src/relays.ts` – tiny multi-relay client (publish all / subscribe all,
  rate-limit backoff, NIP-42 AUTH).
- `src/signal.ts` also holds the Roster (host-signed approve/revoke), link
  kinds, chat validation and the rate limiter.
- `src/call.ts` – roles, mesh + feed links, Perfect Negotiation, chat, hands,
  feed stats.
- `src/mixer.ts` – the host's WebAudio mix for listeners.
- `src/crop.ts` – crop rectangle math for the background crop editor (clamp, move, resize, aspect presets, reset).
- `src/background.ts` – the room background: re-encoding (of the crop), announce parsing,
  chunks, reassembly and hash check; `src/theme.ts` – light/dark theme.
- `src/identity.ts` – identity proofs and their verification;
  `src/login.ts` – Nostr (NIP-07/NIP-46) and Bluesky (OAuth) logins.
- `public/client-metadata.json` – the Bluesky OAuth client metadata.
- `src/tips.ts` – Lightning tips: LNURL-pay, NIP-57 zap requests, BOLT 11
  amount/description hash, zap receipt checks.
- `src/pwa.ts` – service worker registration and update prompt, install prompt, iOS hint, launch queue, screen wake lock;
  `scripts/sw-plugin.ts` – writes `dist/sw.js` (asset list + version) at build time.
- `src/logo.ts` – the app mark (top bar, favicon/app icons via `scripts/render-icons.mjs`).
- `src/main.ts`, `src/i18n.ts`, `src/icons.ts` + `src/icon-paths.ts` (Material Symbols), `src/style.css` – UI.
- `test/unit/*` (vitest), `test/e2e/*` (Playwright + in-process relay in
  `test/e2e/relay.ts`, which demands NIP-42 AUTH like `n.kojira.io`).
