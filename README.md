# getupcha（ゲラっちゃ）

Live audio rooms in the browser (Mirrativ-style): one host, a few speakers,
10–30 listeners, text chat and raise hand — with no servers of our own.

- **Try it:** https://kojira.github.io/getupcha/
- Signalling goes over Nostr relays as encrypted, ephemeral events (defaults:
  `wss://r.kojira.io`, `wss://x.kojira.io`, `wss://n.kojira.io`; change them in
  Settings; NIP-42 AUTH is answered with the throwaway call key). Media
  goes directly between browsers over WebRTC (DTLS-SRTP).
- No accounts. Each call uses throwaway keys. The room secret lives only in the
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
   room), press **Start a room (host)**. Allow the microphone.
   - **Named – the host sees names** (default): listeners' names reach you only.
   - **Named – everyone sees the list**: everyone sees who is listening, and
     chat shows "X joined".
   - **Anonymous until posting**: nobody's name is sent until they chat or
     raise a hand; you see "N anonymous listeners".
   The mode is in the invite link (`….m=n-h` / `m=n-e` / `m=a`), so listeners
   see it before joining. In every mode the host can see listeners' IP
   addresses (audio goes directly). The modes are enforced by the app, not by
   cryptography against a malicious host: a host cannot see names that were
   never sent, but it can log IP addresses.
2. Press **Copy invite link** and share it.
3. Raised hands appear under **Raised hands**: **Approve** puts someone on
   stage, **Dismiss** lowers the hand. **Remove** on a speaker's tile sends
   them back to listening. The card shows how many people listen and your
   upload; a banner warns if your connection looks too weak.

**Listener**

1. Open the link, type your name, press **Join and listen**. No microphone is
   needed. If you hear nothing, press **Tap to listen**.
2. Chat at the bottom (only messages sent after you joined; nothing is saved).
3. Press **✋ Raise hand** to ask to speak. When the host approves, you get
   "You can speak now": press **Start speaking** and allow the microphone.
   The button shows "Connecting…" until your audio reaches the host, then
   "You're on stage". After about 20 s without a connection it says "Having
   trouble connecting" with **Retry**. **Back to listening** leaves the stage.

Up to about 5 people on stage (they form a full mesh); camera works between
people on stage only.

## Develop

```sh
npm install
npm run dev        # http://localhost:5173/getupcha/
npm test           # unit tests (vitest)
npm run test:e2e   # broadcast, room modes, speaker connecting; headless Chromium, local relay with NIP-42 AUTH
npm run build      # -> dist/
```

See [DESIGN.md](DESIGN.md) for the design and what comes next.
