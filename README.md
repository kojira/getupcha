# GetupCha!（ゲラっちゃ！）

Live audio rooms in the browser (Mirrativ-style): one host, a few speakers,
10–30 listeners, text chat and raise hand — with no servers of our own.

- **Try it:** https://getupchat.app/
- Signalling goes over Nostr relays as encrypted, ephemeral events (defaults:
  `wss://r.kojira.io`, `wss://x.kojira.io`, `wss://n.kojira.io`; change them in
  Settings; NIP-42 AUTH is answered with the throwaway call key). Media
  goes directly between browsers over WebRTC (DTLS-SRTP).
- No account needed (guest is the default). You can optionally log in with
  **Nostr** or **Bluesky** to show your account's name and picture — see below. Each call uses throwaway keys. The room secret lives only in the
  link's `#fragment`, which browsers never send to a server.
- No TURN, no SFU, no media servers — ever. If two people cannot reach each
  other directly, the app says so.

- Listeners get the host's mix straight from the host's browser (one Opus
  stream each, ~32–40 kbps). The host's upload grows with each listener: about
  1–1.2 Mbps for 30.

> Audio is peer-to-peer; relays only see encrypted signalling. Listening: your
> IP is visible to the host only. Speaking: also to the other speakers.

## How to use

**Host**

1. Open the page, optionally give the room a **name** (shown to listeners
   before they join and as the page title), type your name, choose **who sees names** (fixed for the
   room), press **Start a room (host)**. You start **muted**: the microphone is
   asked for only when you first tap the mic button.
   - **Named – the host sees names** (default): listeners' names reach you only.
   - **Named – everyone sees the list**: everyone sees who is listening, and
     chat shows "X joined".
   - **Anonymous until posting**: nobody's name is sent until they chat or
     raise a hand; you see "N anonymous listeners".
   Listeners see the mode (and the room name) on the join screen before
   joining: it reads them from your signed hello on the room relays. In every mode the host can see listeners' IP
   addresses (audio goes directly). The modes are enforced by the app, not by
   cryptography against a malicious host: a host cannot see names that were
   never sent, but it can log IP addresses.
   - **Private** (default): only people you send the link to can join.
     **Public**: the room is listed on **Browse live rooms** (`/#/live`)
     while you are live, with its room mode shown, and anyone can join from
     there as a guest with no login (in *Anonymous until posting* rooms
     straight away; in rooms that show names, after typing a name on the
     join screen). Public rooms keep whichever mode you pick.
     The listing (room name, start time, the link) is a Nostr event on the
     room relays that expires after 15 min unless refreshed (every 10 min);
     leaving removes it, and **Make private** in the ⓘ sheet takes it off the
     list while the room goes on.
2. Press the **share** icon in the top bar and send the invite link — a
   short one, `https://getupchat.app/#<secret>.<host-key fingerprint>`
   (old, longer links keep working).
   Optionally pick a **room background**: **Set background** on the create
   screen, or the **image** button in your controls during the broadcast —
   both open the same sheet. After choosing a picture you **crop** it first
   (drag the frame or its corners; Free / Screen / 1:1 / 16:9 / 9:16;
   Reset = the whole picture); **Crop** re-crops later without choosing
   again. Then pick how the cropped picture is shown — **Show it whole (keep
   ratio)** (letterboxed in its edge colour), **Fill the screen (keep
   ratio)** (with a focus: upper / middle / lower), **Stretch** or **Tile**
   (small / medium / large) — and how strong the overlay is (light / medium /
   strong). On the create screen a small preview shows how the room will
   look; in the room you see each change behind the sheet at once, and
   everyone sees the same. Only the cropped part is shrunk in your browser
   (≤ 1280 px, ~150 KB, metadata removed) and sent directly to everyone in
   the room — never through the relays; the original stays on your device.
   **Remove background** clears it for everyone.
3. The **hand** icon in the top bar shows how many hands are raised; it opens
   a sheet where **Approve** puts someone on stage and **Dismiss** lowers the
   hand. The person-remove icon on a speaker's tile sends them back to
   listening. The headphones chip shows how many people listen; the **ⓘ**
   sheet has the invite text, the room mode, the IP note, who is listening and
   your upload. Warnings (weak connection, no path) show as small chips.

**Listener**

0. Or, without a link: **Browse live rooms** on the top page lists the
   public rooms that are live now; **Join** goes straight in as a guest.
1. Open the link: the page shows the room name, the mode and the host (or
   "ended or not started yet" if the host is not there), read from the room
   relays without sending anything — the relays do see your IP. Type your
   name, press **Join and listen**. No microphone is
   needed. If you hear nothing, press **Tap to listen**.
2. The latest chat lines float above the bottom bar; the **chat** icon (with
   an unread count) opens the chat (only messages sent after you joined;
   nothing is saved).
3. Press the **hand** icon to ask to speak. When the host approves, you get
   "You can speak now": press **Start speaking** and allow the microphone.
   You join the stage **muted**; tap the mic to talk.
   The button shows "Connecting…" until your audio reaches the host, then
   "You're on stage". After about 20 s without a connection it says "Having
   trouble connecting" with **Retry**. **Back to listening** leaves the stage.

**Lightning tips (optional)**

The host can accept tips in sats: press **⚡** next to the chat input and
switch on **Accept tips**. Logged in with Nostr, the Lightning address
(`lud16`) of your Nostr profile is offered; anyone can type a Lightning
address instead (`name@your-wallet`). Tips are off until you switch them on
in each room. Listeners and speakers then see **⚡**: pick 100 / 500 / 1,000 /
5,000 sats or another amount, add a comment if you like, and pay with a
WebLN wallet (one tap, e.g. the Alby extension) or by scanning the invoice QR
with any Lightning wallet. Guests can tip too.

The chat shows a plain line for everyone, "⚡ yuto sent 1,000 sats". If the
host's wallet supports **zaps** (NIP-57), the line appears once the zap
receipt reaches the room relays (confirmed); otherwise it is the sender's own
word and marked **unconfirmed**. The host's ⚡ sheet shows the total.

No servers of ours: your browser asks the host's wallet provider for the
invoice directly (it sees your IP address). **Zap receipts are public on the
relays**: the amount, the comment and the tipper's Nostr account (or, without
a Nostr login, a throwaway key) — never the room link. Details: DESIGN.md,
"Lightning tips".

**Clear view**

Press the **eye** button in the bottom bar (or **h** on a keyboard), or tap
an empty part of the chat, to hide the chat and the overlay and see the
background clearly. Tap anywhere in the empty middle (or press the button
again) to bring the chat back. Messages that arrive while the chat is hidden
show as a count on the button. This only changes your own screen.

**Theme**

Light and dark; it follows your system by default. The theme icon in the top
bar cycles system → light → dark and is remembered on this device.

**Home**

The round logo at the top left goes back to the top page (in a room it asks
before leaving). If a broadcast has ended, or its host has not started it yet,
the room says so after about 20 s with **Back to top** and **Keep waiting**.

**Log in (optional)**

On the start screen, open **Log in with Nostr / Log in with Bluesky** under
"Join as". Logging in shows your account's name and picture, after the others
check the account themselves (the account itself is in the name's tooltip; no
✓ is shown, since anyone can make an account in seconds); **Guest (name only)** stays the default and anonymous listening
always works. In an anonymous room your account is shown only when you chat
or raise your hand, like your name.

- **Nostr, browser extension (NIP-07)**: with nos2x, Alby, etc. installed,
  press **Use browser extension**. Your extension signs a short binding (never
  published). Others see the name/picture from your
  kind 0 profile on the room relays (if there is none, your typed name).
- **Nostr, remote signer (NIP-46)**: paste a `bunker://…` URI and press
  **Connect bunker**, or press **Connect a signer app (QR)** and scan the
  `nostrconnect://` QR with your signer app (e.g. Amber; it talks over the room
  relays). The connection stays on this device until **Disconnect**.
- **Bluesky**: type your handle and press **Log in with Bluesky**; approve on
  the Bluesky page; you come back to the same room link. A short,
  non-identifying record is written to your repo while you are in the room
  and deleted when you leave. Others see your display name and avatar.
- **Log out / Disconnect** forgets the account on this device; the next room
  is joined as a guest.

Viewing icons and checking Bluesky accounts contacts the image host,
plc.directory, the account's PDS and public.api.bsky.app, which see your IP
address. Details and limits: DESIGN.md, "Linked identities". Next:
Google, Discord, X, GitHub.

Up to about 5 people on stage (they form a full mesh). Speakers' cameras are
seen on stage only; the **host's camera** goes to every listener too, portrait
and full screen like a live-streaming app (the host can switch it to a stage
tile; clear view shows only the video). The host can flip front/back or pick a
camera. Video adds upload for the host: about 400 kbps per listener, at most
~4 Mbps in total for 10–33 listeners (see DESIGN.md, "Video broadcast").

**Install as an app**: on Android/desktop Chrome, tap the install icon at the
top of the start screen; on iPhone/iPad Safari, Share → **Add to Home
Screen**. The installed app opens the start screen offline. To open a
room, paste its link into the field at the top (an installed app has no
address bar), or tap a link on Android and it opens in the app. While you
are in a room the screen stays on. A new version is offered as "Update
available" and only after you leave the room. It never reloads during a
broadcast.

**Random** (ランダム, the second big button on the top screen, `/#/random`).
No login is needed; guests are named ななしさん / Anonymous. Choose one of five options:

- **Drop into a live room** (`/#/random/live`): a live public room at random. If none is live, it waits until one starts.
- **Voice** (up to 6, `/#/random/voice`)
- **Text** (up to 10, `/#/random/text`)
- **Voice 1on1** (`/#/random/voice1`)
- **Text 1on1** (`/#/random/text1`)

Waiters of the same kind are matched; kinds never mix. A group room with space is filled first; 1on1 rooms are never refilled.

Rooms made this way have no host. Everyone can talk (voice: a full WebRTC mesh) and chat. The room lasts until the last person leaves.

Controls: mic, **Next** (back to the same waiting room) and **Leave**.

How it works: DESIGN.md, "Random matching".

## Develop

```sh
npm install
npm run dev        # http://localhost:5173/
npm test           # unit tests (vitest)
npm run test:e2e   # broadcast, public rooms and the live list, room modes, room name, phone layout (390×844), theme, home logo and ended broadcasts, room background (crop, fit, pre-broadcast settings), short and old links and the room info before joining, clear view (button, tap vs scroll, unread badge), video broadcast (host video to listeners, full screen vs tiles, camera switch), Lightning tips (mocked LNURL server, fake WebLN, zap receipt on the local relay), logins (fake NIP-07, stubbed Bluesky); headless Chromium, local relay with NIP-42 AUTH
npm run test:e2e:pwa  # production build + vite preview: service worker, offline start screen, paste-a-link join, update prompt (none in a room), wake lock, install button, iOS hint
npm run build      # -> dist/ (+ dist/sw.js, written by scripts/sw-plugin.ts)
node scripts/render-icons.mjs  # re-render favicon/app icons from src/logo.ts
```

See [DESIGN.md](DESIGN.md) for the design and what comes next.

## Third-party notices

The UI icons are [Material Symbols](https://github.com/google/material-design-icons)
(Rounded, filled) by Google, used under the Apache License 2.0. Their SVG
paths are bundled in `src/icon-paths.ts`; nothing is loaded from Google at
runtime. See [NOTICE](NOTICE).
