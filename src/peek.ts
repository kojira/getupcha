// The join screen's read-only look at a room: who hosts it, its name and mode.
import { finalizeEvent, generateSecretKey, verifyEvent } from 'nostr-tools/pure';
import type { Event } from 'nostr-tools/core';
import { RelayPool, type EventSigner } from './relays';
import { HostPin, SIGNAL_KIND, decryptSignal, stricterMode, type RoomKeys, type RoomLink, type RoomMode } from './room';
import { EventDeduper, parseSignal, withinReplayWindow } from './signal';

/** What the host's signed hello says about the room, before we join. */
export interface RoomPreview {
  hostPubkey: string;
  /** v1: the stricter of the link's mode and the hello's; v2: the hello's */
  mode: RoomMode;
  /** '' = no name */
  roomName: string;
  /** the host's typed name, as its hello carries it in the clear (never verified here) */
  hostName: string;
}

/**
 * Reads the room tag on the room relays and reports the host's hello. It only
 * subscribes: it publishes nothing, so nobody in the room learns we looked.
 * NIP-42 AUTH (where a relay demands it) is answered with a throwaway key that
 * is never used for anything else. The relays see our IP address.
 */
export class RoomPeek {
  private pool: RelayPool;
  private pin: HostPin;
  private deduper = new EventDeduper();
  private closed = false;
  preview: RoomPreview | null = null;

  constructor(
    private link: RoomLink,
    private keys: RoomKeys,
    relays: string[],
    private onPreview: (p: RoomPreview) => void,
    /** test hook: the signer for AUTH; default a fresh throwaway key */
    signer?: EventSigner,
  ) {
    this.pin = new HostPin(link);
    const authKey = generateSecretKey();
    this.pool = new RelayPool(
      relays,
      { kinds: [SIGNAL_KIND], '#t': [keys.tag], since: Math.floor(Date.now() / 1000) - 10 },
      (ev) => this.onEvent(ev),
      () => {},
      signer ?? ((tmpl) => finalizeEvent(tmpl, authKey)),
    );
  }

  /** Handles one relay event; exposed for unit tests. */
  onEvent(ev: Event) {
    if (this.closed || ev.kind !== SIGNAL_KIND) return;
    if (!withinReplayWindow(ev.created_at) || this.deduper.seen(ev.id)) return;
    if (!ev.tags.some((t) => t[0] === 't' && t[1] === this.keys.tag)) return;
    if (!verifyEvent(ev)) return;
    let plain: string;
    try {
      plain = decryptSignal(this.keys.key, ev.content);
    } catch {
      return;
    }
    const m = parseSignal(plain, ev.pubkey);
    if (!m || m.type !== 'hello' || m.role !== 'host' || m.sealed !== undefined) return;
    if (!withinReplayWindow(Math.floor(m.ts / 1000))) return;
    this.pin.offer(m);
    if (m.from !== this.pin.pubkey) return;
    const prev = this.preview;
    const linkMode = this.link.v === 1 ? this.link.mode : undefined;
    const helloMode = m.mode ?? prev?.mode ?? linkMode ?? 'anonymous';
    this.preview = {
      hostPubkey: m.from,
      mode: linkMode ? stricterMode(linkMode, helloMode) : helloMode,
      roomName: m.roomName ?? prev?.roomName ?? (this.link.v === 1 ? (this.link.name ?? '') : ''),
      hostName: m.profile?.name ?? prev?.hostName ?? '',
    };
    this.onPreview(this.preview);
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.pool.close();
  }
}
