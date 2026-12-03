# nostr-call design (v1)

Browser-to-browser group voice calls (camera optional). No servers of our own:
static files on GitHub Pages, signalling over public Nostr relays, media over
direct WebRTC (DTLS-SRTP).

**Principle: no relay or forwarding servers, ever.** No TURN, no SFU, no media
server — not now and not later. Media only flows directly between browsers.
Scaling comes from browsers forwarding to browsers, never from a server.

The end goal is a Mirrativ-style live **audio broadcast** (one host, many
listeners, text chat, raise hand → speaker). v1 builds the core: the speakers'
call (host + speakers in a small full mesh). See "Next" below.

## Room

- "New call" makes a random 32-byte **room secret** and a per-call host
  keypair, and puts both in the URL fragment:
  `https://…/nostr-call/#<base64url secret>.<host pubkey hex>`. Browsers never
  send the fragment to a server. The link is the invitation; anyone who has it
  can join. The creator is the **host**; the host's pubkey is pinned by the
  link, so nobody else can claim the host role. (The host's per-call secret key
  is kept in `sessionStorage` so a reload of the host tab stays host.)
- From the secret (HKDF-SHA256, salt `nostr-call/v1`):
  - `info="tag"` → 16 bytes, hex → **room tag**. Signalling events carry
    `["t", roomTag]` and we subscribe with `#t`. Relays only learn a random
    looking string, not the secret.
  - `info="enc"` → 32 bytes → **room key**, used directly as a NIP-44 v2
    conversation key. All signalling content is NIP-44 encrypted with it.

## Roles

- `host` (room creator; pubkey pinned in the link), `speaker`, `listener`.
- The role travels in the signed `hello`. "host" is only believed from the
  pinned pubkey. Voice links (two-way mesh) exist only between non-listeners
  (`joinsVoiceMesh`); the engine never assumes "everyone meshes with everyone".
- v1 has no approval flow yet: everyone who opens the link joins as `speaker`.

## Identity

- Each participant makes a **throwaway Nostr keypair per call**
  (`generateSecretKey`), kept only in memory. It signs signalling events and is
  the participant id inside the call. The user never sees it.
- The display name is typed once and kept in `localStorage`. No accounts.
- NIP-07 is not used in v1.

## Transport (signalling)

- **Ephemeral events**, kind `21333`, tags `[["t", roomTag]]`, content =
  NIP-44(roomKey, JSON message):
  `{ v:1, type: "hello"|"offer"|"answer"|"ice"|"bye", from, to?, profile: {name, iconUrl?, source?}, role?, sdp?, candidate?, ts }`.
- `from` must equal the event `pubkey` (the event is signed by that key), and
  the event signature is verified. Messages with `to` set to someone else are
  ignored.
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

## Mesh

- Full mesh: one `RTCPeerConnection` per remote participant. Practical up to
  ~5 people; the UI warns when more join.
- On join: send `hello`, then every 10 s. When we hear a `hello` from someone
  new, we answer with one `hello` right away so the newcomer learns about us
  quickly.
- **Offer role:** for each pair, the peer with the lexicographically smaller
  pubkey creates the connection and sends the first offer. The other side
  creates its connection when the offer arrives.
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
  `stun.cloudflare.com:3478`). If a pair reaches `failed` (or is not connected
  after 30 s), the tile shows "Couldn't connect to <name> (no direct path)".

## Media

- `getUserMedia({audio: {echoCancellation, noiseSuppression, autoGainControl}})`.
- Camera toggle adds/removes a video track on every connection (renegotiates).
- Per-peer tile: name, speaking indicator (WebAudio analyser level), connection
  state, video when present. Buttons: mute, camera, copy link, leave.
- iOS Safari: `playsinline`, audio started from the Join tap; if autoplay is
  still blocked, a "Tap to enable audio" button appears.

## Privacy (shown in the UI)

"Calls are peer-to-peer. Relays only see encrypted signalling. Your IP is
visible to the other participants."

Relays see: the room tag, per-call pubkeys, timing, sizes and the client IP.
They do not see names, SDP or ICE candidates.

## Not protected / limits

- Anyone with the link can join and read the signalling. The secret is static
  for the room (no forward secrecy across the room's life, unlike nmesh's
  ratcheting keys) — rooms are meant to be short-lived; make a new call.
- A participant with the link could impersonate a display name.
- Symmetric NAT / strict firewalls on both sides: no connection (by design,
  there is no TURN).
- Mesh upload cost grows with each participant.

## Next (approved order: v1 → chat → raise hand/approve → broadcast)

Target: **10–30 listeners** per room, a handful of speakers.

- **Text chat**: encrypted ephemeral Nostr events under the same room tag and
  room key (new message `type: "chat"`, same replay/dedupe rules). Everyone,
  including listeners, can chat. Nothing is stored on relays.
- **Raise hand / approve**: a listener sends `raise`; the host sends
  `approve {to}` (or `revoke`) signed by the host's pinned key. Others only
  treat someone as `speaker` after seeing a host-signed approve for that
  pubkey; then the speaker joins the voice mesh. Self-declared `speaker` (v1
  behaviour) goes away.
- **Listener audio**: the host mixes itself and all speakers with WebAudio
  (`MediaStreamAudioDestinationNode`) and sends ONE send-only Opus stream to
  each listener over a separate `RTCPeerConnection` (recvonly on the listener).
  Listeners do not join the mesh and never send audio.
- **Upload budget (host direct fan-out first)**: Opus 32–48 kbps per listener,
  so about 32–48 kbps × N: ~0.5–0.7 Mbps for 15 listeners, ~1–1.5 Mbps for
  30 (plus the speaker mesh). Fine for most home/4G uplinks. The UI should
  show the listener count and warn when the host's connection looks too weak.
- **Linked profiles**: participants are a `Profile {name, iconUrl?, source?,
  verified?}` carried in the encrypted messages (v1 fills only `name`), so
  showing a name/icon from Nostr, Bluesky, X, Google, Discord, GitHub… later
  only needs a proof check that sets `verified` on the receiving side.
- **Beyond host fan-out (only if needed)**: listeners re-forward the mixed
  stream to other listeners (a peer cascade / tree), still serverless. Open
  questions: tree building and repair when a forwarder leaves, extra latency
  per hop, the IP exposure between listeners, and trust (a forwarder could
  alter audio; signing is hard for live audio).

## Code layout

- `src/room.ts` – secret, tag/key derivation, encrypt/decrypt.
- `src/signal.ts` – message rules: offer role, replay window, dedupe.
- `src/relays.ts` – tiny multi-relay client (publish all / subscribe all,
  rate-limit backoff, NIP-42 AUTH).
- `src/call.ts` – mesh + WebRTC + Perfect Negotiation.
- `src/ui.ts`, `src/i18n.ts`, `src/main.ts` – UI.
- `test/unit/*` (vitest), `test/e2e/*` (Playwright + in-process relay in
  `test/e2e/relay.ts`, which demands NIP-42 AUTH like `n.kojira.io`).
