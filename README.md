# nostr-call

Group voice calls in the browser (camera optional), with no servers of our own.

- **Try it:** https://kojira.github.io/nostr-call/
- Signalling goes over Nostr relays as encrypted, ephemeral events (defaults:
  `wss://r.kojira.io`, `wss://x.kojira.io`, `wss://n.kojira.io`; change them in
  Settings; NIP-42 AUTH is answered with the throwaway call key). Media
  goes directly between browsers over WebRTC (DTLS-SRTP).
- No accounts. Each call uses throwaway keys. The room secret lives only in the
  link's `#fragment`, which browsers never send to a server.
- No TURN, no SFU, no media servers — ever. If two people cannot reach each
  other directly, the app says so.

> Calls are peer-to-peer. Relays only see encrypted signalling. Your IP is
> visible to the other participants.

## How to use

1. Open the page, type your name, press **New call**. Allow the microphone.
2. Press **Copy invite link** and send the link to the others.
3. They open the link and press **Join call**.

Works best with up to about 5 people (full mesh).

## Develop

```sh
npm install
npm run dev        # http://localhost:5173/nostr-call/
npm test           # unit tests (vitest)
npm run test:e2e   # 3 headless Chromium pages over a local in-process relay
npm run build      # -> dist/
```

See [DESIGN.md](DESIGN.md) for the design and what comes next.
