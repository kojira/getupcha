// Call engine: Nostr signalling, the speakers' WebRTC mesh, and the host's
// direct audio feed to each listener.
import { finalizeEvent, generateSecretKey, getPublicKey, verifyEvent } from 'nostr-tools/pure';
import type { Event } from 'nostr-tools/core';
import * as nip44 from 'nostr-tools/nip44';
import { Mixer } from './mixer';
import { RelayPool, type RelayStatus } from './relays';
import { SIGNAL_KIND, decryptSignal, encryptSignal, pairKey, type RoomKeys } from './room';
import {
  EventDeduper,
  RateLimiter,
  Roster,
  cleanChatText,
  effectiveRole,
  isPolite,
  linkKind,
  offersFirst,
  parseSealed,
  parseSignal,
  withinReplayWindow,
  type LinkKind,
  type Profile,
  type Role,
  type SignalMessage,
} from './signal';

export const STUN_SERVERS: RTCIceServer[] = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun.cloudflare.com:3478' },
];

export const HELLO_INTERVAL_MS = 10_000;
export const PEER_TIMEOUT_MS = 30_000;
/** A pair that is not connected after this long is reported as "no direct path". */
export const CONNECT_TIMEOUT_MS = 30_000;
/** A non-offerer that has had no offer for this long nudges the offerer. */
const NUDGE_AFTER_MS = 12_000;
/** Local ICE candidates are collected this long and sent as one event. */
const ICE_BATCH_MS = 250;
/** Opus bitrate of the mixed feed to each listener. */
export const FEED_MAX_BITRATE = 40_000;
const FEED_STATS_MS = 5_000;
/** A listener link losing more than this fraction of packets counts as weak. */
const WEAK_LOSS = 0.05;
/**
 * Bandwidth estimate below this (bps) on a listener link counts as weak. Audio
 * alone barely probes the path, so the estimate sits low; only flag it when it
 * cannot even carry one feed.
 */
const WEAK_BANDWIDTH = FEED_MAX_BITRATE;
const HEX64 = /^[0-9a-f]{64}$/;

export type PeerState = 'new' | 'connecting' | 'connected' | 'failed';

export interface PeerView {
  pubkey: string;
  profile: Profile;
  role: Role;
  /** the WebRTC link we have (or want) with this peer; null = none (e.g. listener ↔ speaker) */
  link: LinkKind | null;
  state: PeerState;
  stream: MediaStream | null;
  hasVideo: boolean;
}

export interface ChatMessage {
  id: string;
  from: string;
  name: string;
  role: Role;
  text: string;
  ts: number;
  mine: boolean;
}

export interface Hand {
  pubkey: string;
  profile: Profile;
}

export interface SelfView {
  role: Role;
  /** the host has approved us but we have not turned the mic on yet */
  approved: boolean;
  handRaised: boolean;
  /** what the host says about the room (listeners only learn it from the host hello) */
  listenerCount: number;
}

export interface FeedStats {
  listeners: number;
  connected: number;
  /** total audio we send to listeners, kbps */
  uploadKbps: number;
  /** worst packet loss fraction reported by a listener */
  worstLoss: number;
  /** lowest bandwidth estimate on a listener link, bps (null = unknown) */
  minBandwidth: number | null;
  weak: boolean;
}

export interface CallOptions {
  keys: RoomKeys;
  hostPubkey: string;
  /** our per-call secret key; generated if absent */
  secretKey?: Uint8Array;
  profile: Profile;
  /** 'host' (pinned key) or 'listener'; nobody starts as speaker */
  role: 'host' | 'listener';
  relays: string[];
  /** the host's mic; listeners have none until they start speaking */
  localStream: MediaStream | null;
  /** used by the host to mix the listener feed */
  audioCtx?: AudioContext;
  iceServers?: RTCIceServer[];
}

export interface CallEvents {
  onPeersChanged(peers: PeerView[]): void;
  onRelayStatus(statuses: { url: string; status: RelayStatus }[]): void;
  onSelfChanged?(self: SelfView): void;
  onChat?(m: ChatMessage): void;
  onHands?(hands: Hand[]): void;
  /** listeners: who the host says is speaking (sent over the feed's data channel) */
  onSpeaking?(pubkeys: string[]): void;
  onFeedStats?(s: FeedStats): void;
}

interface Peer {
  pubkey: string;
  profile: Profile;
  /** the role the peer claims in its hello */
  claim: unknown;
  role: Role;
  lastSeen: number;
  /** when the current link attempt began (first sight, or last rebuild) */
  attemptStart: number;
  lastNudge: number;
  link: LinkKind | null;
  pc: RTCPeerConnection | null;
  polite: boolean;
  makingOffer: boolean;
  ignoreOffer: boolean;
  pendingIce: RTCIceCandidateInit[];
  outgoingIce: RTCIceCandidateInit[];
  iceFlushTimer: ReturnType<typeof setTimeout> | null;
  stream: MediaStream | null;
  state: PeerState;
  connectTimer: ReturnType<typeof setTimeout> | null;
  videoSender: RTCRtpSender | null;
  feedSender: RTCRtpSender | null;
  dc: RTCDataChannel | null;
  bytesSent: number;
  bytesSentAt: number;
}

export class Call {
  readonly pubkey: string;
  private sk: Uint8Array;
  private peers = new Map<string, Peer>();
  private deduper = new EventDeduper();
  private pool: RelayPool;
  private helloTimer: ReturnType<typeof setInterval>;
  private sweepTimer: ReturnType<typeof setInterval>;
  private statsTimer: ReturnType<typeof setInterval> | null = null;
  private videoTrack: MediaStreamTrack | null = null;
  private left = false;
  private readonly startedAt = Math.floor(Date.now() / 1000);
  private claim: Role;
  private localStream: MediaStream | null;
  readonly roster: Roster;
  private mixer: Mixer | null = null;
  private hands = new Map<string, Hand>();
  private handRaised = false;
  private hostListenerCount = 0;
  private chatLimiter = new RateLimiter(3, 1000);
  /** inbound flood guard per sender (more generous than our own send limit) */
  private chatInLimits = new Map<string, RateLimiter>();
  private pairKeys = new Map<string, Uint8Array>();
  private lastSpeaking = '';
  private lastSpeakingSent = 0;

  constructor(private opts: CallOptions, private events: CallEvents) {
    this.sk = opts.secretKey ?? generateSecretKey();
    this.pubkey = getPublicKey(this.sk);
    this.claim = opts.role;
    this.localStream = opts.localStream;
    this.roster = new Roster(opts.hostPubkey);
    if (this.claim === 'host') {
      if (!opts.audioCtx) throw new Error('the host needs an AudioContext to mix the listener feed');
      this.mixer = new Mixer(opts.audioCtx);
      const mic = this.localStream?.getAudioTracks()[0];
      if (mic) this.mixer.set('self', mic);
      this.statsTimer = setInterval(() => void this.pollFeedStats(), FEED_STATS_MS);
    }
    this.pool = new RelayPool(
      opts.relays,
      // Ephemeral events are not stored; `since` keeps relays from replaying anything old.
      { kinds: [SIGNAL_KIND], '#t': [opts.keys.tag], since: this.startedAt - 10 },
      (ev) => this.onEvent(ev),
      (s) => {
        events.onRelayStatus(s);
        // Say hello as soon as a relay opens so joining is quick.
        if (s.some((r) => r.status === 'open')) this.helloSoon();
      },
      // NIP-42 AUTH is answered with the same throwaway per-call key.
      (tmpl) => finalizeEvent(tmpl, this.sk),
    );
    this.helloTimer = setInterval(() => this.sendHello(), HELLO_INTERVAL_MS);
    this.sweepTimer = setInterval(() => this.sweep(), 5_000);
  }

  /** Our effective role: speaker needs the host's approval and our own mic. */
  get role(): Role {
    return effectiveRole(this.claim, this.pubkey, this.opts.hostPubkey, this.roster);
  }

  get isHost(): boolean {
    return this.claim === 'host';
  }

  selfView(): SelfView {
    const role = this.role;
    return {
      role,
      approved: role === 'listener' && this.roster.has(this.pubkey),
      handRaised: this.handRaised,
      listenerCount: this.isHost ? this.listenerCount() : this.hostListenerCount,
    };
  }

  private listenerCount(): number {
    let n = 0;
    for (const p of this.peers.values()) if (p.role === 'listener') n++;
    return n;
  }

  private helloPending = false;
  private helloSoon() {
    if (this.helloPending) return;
    this.helloPending = true;
    setTimeout(() => {
      this.helloPending = false;
      this.sendHello();
    }, 300);
  }

  /**
   * Host: broadcast with the roster and listener count. Speakers: broadcast.
   * Listeners: directed to the host only (nobody else needs to know them).
   */
  private sendHello(extra: Partial<SignalMessage> = {}) {
    if (this.left) return;
    const role = this.role;
    if (role === 'host') {
      this.send({ type: 'hello', role, speakers: this.roster.list(), listeners: this.listenerCount(), ...extra });
    } else if (role === 'speaker') {
      this.send({ type: 'hello', role, ...extra });
    } else {
      this.send({ type: 'hello', role, to: this.opts.hostPubkey, hand: this.handRaised, ...extra });
    }
  }

  private pairKeyFor(pubkey: string): Uint8Array {
    let k = this.pairKeys.get(pubkey);
    if (!k) {
      k = pairKey(this.sk, pubkey);
      this.pairKeys.set(pubkey, k);
    }
    return k;
  }

  private send(m: Omit<SignalMessage, 'v' | 'from' | 'profile' | 'ts'>) {
    const full: SignalMessage = { v: 1, from: this.pubkey, profile: this.opts.profile, ts: Date.now(), ...m };
    // SDP and ICE carry IP addresses: seal them for the one recipient.
    if ((full.sdp !== undefined || full.candidates !== undefined) && full.to) {
      full.sealed = nip44.encrypt(JSON.stringify({ sdp: full.sdp, candidates: full.candidates }), this.pairKeyFor(full.to));
      delete full.sdp;
      delete full.candidates;
    }
    const ev = finalizeEvent(
      {
        kind: SIGNAL_KIND,
        created_at: Math.floor(Date.now() / 1000),
        tags: [['t', this.opts.keys.tag]],
        content: encryptSignal(this.opts.keys.key, JSON.stringify(full)),
      },
      this.sk,
    );
    this.deduper.seen(ev.id);
    this.pool.publish(ev);
    return ev;
  }

  private onEvent(ev: Event) {
    if (this.left) return;
    if (ev.kind !== SIGNAL_KIND || ev.pubkey === this.pubkey) return;
    if (!withinReplayWindow(ev.created_at)) return;
    if (this.deduper.seen(ev.id)) return;
    if (!ev.tags.some((t) => t[0] === 't' && t[1] === this.opts.keys.tag)) return;
    if (!verifyEvent(ev)) return;
    let plain: string;
    try {
      plain = decryptSignal(this.opts.keys.key, ev.content);
    } catch {
      return;
    }
    const m = parseSignal(plain, ev.pubkey);
    if (!m) return;
    if (!withinReplayWindow(Math.floor(m.ts / 1000))) return;
    // approve/revoke name their subject in `to` but are meant for everyone.
    const broadcast = m.type === 'approve' || m.type === 'revoke';
    if (!broadcast && m.to !== undefined && m.to !== this.pubkey) return;
    if (m.sealed !== undefined) {
      let inner;
      try {
        inner = parseSealed(nip44.decrypt(m.sealed, this.pairKeyFor(m.from)), m.type);
      } catch {
        return;
      }
      if (!inner) return;
      Object.assign(m, inner);
    } else if (m.type === 'offer' || m.type === 'answer' || m.type === 'ice') {
      return; // v2 only accepts sealed SDP/ICE
    }
    this.handle(m, ev.id).catch((e) => console.warn('signal error', m.type, e));
  }

  private async handle(m: SignalMessage, eventId: string) {
    switch (m.type) {
      case 'bye':
        this.dropPeer(m.from);
        return;
      case 'chat':
        this.onChatMessage(m, eventId);
        return;
      case 'approve':
      case 'revoke':
        if (this.roster.apply(m)) this.onRosterChanged();
        return;
      case 'raise':
      case 'lower':
        this.onHandMessage(m);
        return;
    }
    // Host hellos carry the roster; apply it before working out roles.
    if (m.type === 'hello' && m.from === this.opts.hostPubkey) {
      if (m.listeners !== undefined) this.hostListenerCount = m.listeners;
      if (this.roster.apply(m)) this.onRosterChanged();
      else this.emitSelf();
    }
    let peer = this.peers.get(m.from);
    if (!peer) {
      // Only hello or an offer introduces a new participant.
      if (m.type !== 'hello' && m.type !== 'offer') return;
      peer = this.addPeer(m);
      // Answer a newcomer's hello right away so it learns about us fast.
      // Listeners only answer the host (their hello goes to the host anyway).
      if (m.type === 'hello' && (this.role !== 'listener' || peer.role === 'host')) this.helloSoon();
    }
    peer.lastSeen = Date.now();
    peer.profile = m.profile;
    if (m.type === 'hello') {
      peer.claim = m.role;
      if (this.isHost && peer.role === 'listener' && m.hand !== undefined) this.setHand(peer, m.hand);
      const wasRole = peer.role;
      this.refreshRole(peer);
      if (
        wasRole === peer.role &&
        m.retry &&
        peer.state !== 'connected' &&
        peer.link &&
        offersFirst(peer.link, this.role, this.pubkey, peer.pubkey) &&
        Date.now() - peer.attemptStart > ICE_BATCH_MS * 8
      ) {
        // The other side pressed Retry (or got no offer): rebuild the link from our side.
        this.closePc(peer);
        this.createPc(peer, peer.link);
      }
      this.emit();
      return;
    }
    // A mesh offer from someone the host approved means it has started
    // speaking and its hello is still on the way.
    if (m.type === 'offer' && (m.link ?? 'mesh') === 'mesh' && peer.claim !== 'speaker' && this.roster.has(peer.pubkey)) {
      peer.claim = 'speaker';
      this.refreshRole(peer);
    }
    const wanted = linkKind(this.role, peer.role);
    if (!wanted || (m.link ?? 'mesh') !== wanted) return;
    if (m.type === 'offer' || m.type === 'answer') await this.onDescription(peer, m, wanted);
    else if (m.type === 'ice') for (const c of m.candidates ?? []) await this.onIce(peer, c);
  }

  private addPeer(m: SignalMessage): Peer {
    const peer: Peer = {
      pubkey: m.from,
      profile: m.profile,
      // An offer without a prior hello: a mesh offer comes from a speaker.
      claim: m.type === 'hello' ? m.role : 'speaker',
      role: 'listener',
      lastSeen: Date.now(),
      attemptStart: Date.now(),
      lastNudge: 0,
      link: null,
      pc: null,
      polite: isPolite(this.pubkey, m.from),
      makingOffer: false,
      ignoreOffer: false,
      pendingIce: [],
      outgoingIce: [],
      iceFlushTimer: null,
      stream: null,
      state: 'new',
      connectTimer: null,
      videoSender: null,
      feedSender: null,
      dc: null,
      bytesSent: 0,
      bytesSentAt: 0,
    };
    peer.role = effectiveRole(peer.claim, peer.pubkey, this.opts.hostPubkey, this.roster);
    this.peers.set(m.from, peer);
    this.updateLink(peer);
    return peer;
  }

  private refreshRole(peer: Peer) {
    const role = effectiveRole(peer.claim, peer.pubkey, this.opts.hostPubkey, this.roster);
    if (role === peer.role) return;
    peer.role = role;
    if (role !== 'listener') this.hands.delete(peer.pubkey);
    this.updateLink(peer);
  }

  /** Opens, switches or closes the WebRTC link to a peer depending on both roles. */
  private updateLink(peer: Peer) {
    const wanted = linkKind(this.role, peer.role);
    if (peer.link !== wanted) {
      if (peer.pc) this.closePc(peer);
      peer.link = wanted;
      peer.state = 'new';
      peer.attemptStart = Date.now();
      // Feed: the listener is polite. Mesh: the larger pubkey is.
      peer.polite = wanted === 'feed' ? this.role !== 'host' : isPolite(this.pubkey, peer.pubkey);
    }
    if (wanted && !peer.pc && offersFirst(wanted, this.role, this.pubkey, peer.pubkey)) this.createPc(peer, wanted);
  }

  private onRosterChanged() {
    const me = this.roster.has(this.pubkey);
    if (me) this.handRaised = false;
    if (this.claim === 'speaker' && !me) {
      // Revoked: back to listening. The UI stops the mic.
      this.claim = 'listener';
      this.localStream = null;
      if (this.videoTrack) this.videoTrack = null;
    }
    for (const p of this.peers.values()) {
      this.refreshRole(p);
      // Our own role may have changed too (revoked): re-check every link.
      this.updateLink(p);
    }
    if (this.isHost) this.emitHands();
    this.emitSelf();
    this.emit();
    this.helloSoon();
  }

  // --- roles: host actions -------------------------------------------------

  /** Host: make a participant a speaker (broadcast, signed by the pinned host key). */
  approve(pubkey: string) {
    if (!this.isHost || !HEX64.test(pubkey) || pubkey === this.pubkey) return;
    this.roster.set(pubkey, true);
    this.hands.delete(pubkey);
    this.send({ type: 'approve', to: pubkey });
    this.onRosterChanged();
  }

  /** Host: send a speaker back to listening (also used to remove a speaker). */
  revoke(pubkey: string) {
    if (!this.isHost || !HEX64.test(pubkey)) return;
    this.roster.set(pubkey, false);
    this.send({ type: 'revoke', to: pubkey });
    this.onRosterChanged();
  }

  /** Host: dismiss a raised hand without approving it. */
  dismissHand(pubkey: string) {
    if (!this.isHost || !this.hands.delete(pubkey)) return;
    this.send({ type: 'lower', to: pubkey });
    this.emitHands();
  }

  hostHands(): Hand[] {
    return [...this.hands.values()];
  }

  // --- roles: listener actions ---------------------------------------------

  /** Listener: raise or lower the hand (sent to the host only). */
  setHandRaised(raised: boolean) {
    if (this.role !== 'listener' || this.roster.has(this.pubkey)) return;
    this.handRaised = raised;
    this.send({ type: raised ? 'raise' : 'lower', to: this.opts.hostPubkey });
    this.emitSelf();
  }

  /** After the host's approval: turn the mic on and join the speakers' mesh. */
  startSpeaking(stream: MediaStream) {
    if (!this.roster.has(this.pubkey) || this.claim === 'host') return;
    this.localStream = stream;
    this.claim = 'speaker';
    for (const p of this.peers.values()) this.updateLink(p);
    this.sendHello();
    this.emitSelf();
    this.emit();
  }

  /** A speaker steps down by itself (the host still lists it; it can start again). */
  stopSpeaking() {
    if (this.claim !== 'speaker') return;
    this.claim = 'listener';
    this.localStream = null;
    this.videoTrack = null;
    for (const p of this.peers.values()) this.updateLink(p);
    this.sendHello();
    this.emitSelf();
    this.emit();
  }

  private onHandMessage(m: SignalMessage) {
    if (m.to !== this.pubkey) return;
    if (this.isHost) {
      const peer = this.peers.get(m.from);
      if (peer && peer.role === 'listener') this.setHand(peer, m.type === 'raise');
      else if (!peer && m.type === 'raise') this.setHand({ pubkey: m.from, profile: m.profile } as Peer, true);
    } else if (m.from === this.opts.hostPubkey && m.type === 'lower' && this.handRaised) {
      // The host dismissed our hand.
      this.handRaised = false;
      this.emitSelf();
    }
  }

  private setHand(peer: Pick<Peer, 'pubkey' | 'profile'>, raised: boolean) {
    const had = this.hands.has(peer.pubkey);
    if (raised && !this.roster.has(peer.pubkey)) this.hands.set(peer.pubkey, { pubkey: peer.pubkey, profile: peer.profile });
    else this.hands.delete(peer.pubkey);
    if (had !== this.hands.has(peer.pubkey)) this.emitHands();
  }

  // --- chat ------------------------------------------------------------------

  /** Returns false if the text is empty/too long or we are over the send limit. */
  sendChat(text: string): boolean {
    const clean = cleanChatText(text);
    if (clean === null || this.left) return false;
    if (!this.chatLimiter.take()) return false;
    const ev = this.send({ type: 'chat', text: clean });
    this.events.onChat?.({ id: ev.id, from: this.pubkey, name: this.opts.profile.name, role: this.role, text: clean, ts: Date.now(), mine: true });
    return true;
  }

  private onChatMessage(m: SignalMessage, id: string) {
    let lim = this.chatInLimits.get(m.from);
    if (!lim) {
      lim = new RateLimiter(5, 1000);
      this.chatInLimits.set(m.from, lim);
    }
    if (!lim.take()) return;
    const role = this.peers.get(m.from)?.role ?? effectiveRole(undefined, m.from, this.opts.hostPubkey, this.roster);
    this.events.onChat?.({ id, from: m.from, name: m.profile.name, role, text: m.text!, ts: m.ts, mine: false });
  }

  // --- speaking indicator for listeners -------------------------------------

  /** Host: who is speaking now (from the UI's level meters); relayed to listeners over the feed. */
  setSpeaking(pubkeys: string[]) {
    if (!this.isHost) return;
    const key = pubkeys.slice().sort().join(',');
    const now = Date.now();
    if (key === this.lastSpeaking && now - this.lastSpeakingSent < 2000) return;
    this.lastSpeaking = key;
    this.lastSpeakingSent = now;
    const msg = JSON.stringify({ speaking: pubkeys });
    for (const p of this.peers.values()) {
      if (p.dc?.readyState === 'open') {
        try {
          p.dc.send(msg);
        } catch {
          /* closing */
        }
      }
    }
  }

  private onFeedData(data: unknown) {
    try {
      const x = JSON.parse(String(data));
      if (Array.isArray(x?.speaking) && x.speaking.length <= 64 && x.speaking.every((p: unknown) => typeof p === 'string' && HEX64.test(p))) {
        this.events.onSpeaking?.(x.speaking);
      }
    } catch {
      /* ignore */
    }
  }

  // --- WebRTC ------------------------------------------------------------------

  private createPc(peer: Peer, link: LinkKind): RTCPeerConnection {
    const pc = new RTCPeerConnection({ iceServers: this.opts.iceServers ?? STUN_SERVERS });
    peer.pc = pc;
    peer.link = link;
    peer.state = 'connecting';
    peer.stream = new MediaStream();
    peer.bytesSent = 0;
    peer.bytesSentAt = 0;
    if (link === 'mesh') {
      const local = this.localStream;
      if (local) for (const track of local.getAudioTracks()) pc.addTrack(track, local);
      if (this.videoTrack && local) peer.videoSender = pc.addTrack(this.videoTrack, local);
    } else if (this.role === 'host' && this.mixer) {
      // One send-only Opus track with the mix; the listener sends nothing.
      const tr = pc.addTransceiver(this.mixer.track, {
        direction: 'sendonly',
        streams: [this.mixer.stream],
        sendEncodings: [{ maxBitrate: FEED_MAX_BITRATE }],
      });
      peer.feedSender = tr.sender;
      this.attachDc(peer, pc.createDataChannel('speaking', { ordered: false, maxRetransmits: 0 }));
    } else {
      pc.ondatachannel = (e) => this.attachDc(peer, e.channel);
    }

    pc.ontrack = (e) => {
      const stream = peer.stream!;
      if (!stream.getTracks().includes(e.track)) stream.addTrack(e.track);
      if (e.track.kind === 'audio' && link === 'mesh' && this.mixer) this.mixer.set(peer.pubkey, e.track);
      e.track.onunmute = () => this.emit();
      e.track.onmute = () => this.emit();
      e.track.onended = () => {
        stream.removeTrack(e.track);
        this.emit();
      };
      this.emit();
    };
    pc.onicecandidate = (e) => {
      if (e.candidate) peer.outgoingIce.push(e.candidate.toJSON());
      if (!e.candidate) this.flushIce(peer, pc);
      else if (!peer.iceFlushTimer) peer.iceFlushTimer = setTimeout(() => this.flushIce(peer, pc), ICE_BATCH_MS);
    };
    pc.onnegotiationneeded = async () => {
      try {
        peer.makingOffer = true;
        await pc.setLocalDescription();
        this.send({ type: 'offer', to: peer.pubkey, link, sdp: pc.localDescription!.sdp });
      } catch (e) {
        console.warn('negotiation failed', e);
      } finally {
        peer.makingOffer = false;
      }
    };
    pc.onconnectionstatechange = () => {
      if (peer.pc !== pc) return;
      const s = pc.connectionState;
      if (s === 'connected') {
        peer.state = 'connected';
        if (peer.connectTimer) clearTimeout(peer.connectTimer);
        peer.connectTimer = null;
        if (peer.feedSender) void capBitrate(peer.feedSender);
      } else if (s === 'failed') {
        peer.state = 'failed';
      } else if (s === 'disconnected' || s === 'connecting' || s === 'new') {
        if (peer.state === 'connected') peer.state = 'connecting';
        if (s === 'disconnected') this.armConnectTimer(peer);
      }
      this.emit();
    };
    this.armConnectTimer(peer);
    this.emit();
    return pc;
  }

  private attachDc(peer: Peer, dc: RTCDataChannel) {
    peer.dc = dc;
    dc.onmessage = (e) => this.onFeedData(e.data);
  }

  private flushIce(peer: Peer, pc: RTCPeerConnection) {
    if (peer.iceFlushTimer) clearTimeout(peer.iceFlushTimer);
    peer.iceFlushTimer = null;
    if (peer.pc !== pc || peer.outgoingIce.length === 0) return;
    this.send({ type: 'ice', to: peer.pubkey, link: peer.link ?? undefined, candidates: peer.outgoingIce.splice(0) });
  }

  private armConnectTimer(peer: Peer) {
    if (peer.connectTimer) clearTimeout(peer.connectTimer);
    peer.connectTimer = setTimeout(() => {
      peer.connectTimer = null;
      if (peer.pc && peer.pc.connectionState !== 'connected') {
        peer.state = 'failed';
        this.emit();
      }
    }, CONNECT_TIMEOUT_MS);
  }

  private closePc(peer: Peer) {
    if (peer.connectTimer) clearTimeout(peer.connectTimer);
    peer.connectTimer = null;
    if (peer.iceFlushTimer) clearTimeout(peer.iceFlushTimer);
    peer.iceFlushTimer = null;
    peer.outgoingIce = [];
    peer.attemptStart = Date.now();
    peer.dc?.close();
    peer.dc = null;
    peer.pc?.close();
    peer.pc = null;
    peer.stream = null;
    peer.videoSender = null;
    peer.feedSender = null;
    peer.pendingIce = [];
    peer.state = 'new';
    this.mixer?.remove(peer.pubkey);
  }

  // Perfect Negotiation (https://w3c.github.io/webrtc-pc/#perfect-negotiation-example)
  private async onDescription(peer: Peer, m: SignalMessage, link: LinkKind): Promise<void> {
    const pc = peer.pc ?? this.createPc(peer, link);
    const description: RTCSessionDescriptionInit = { type: m.type as 'offer' | 'answer', sdp: m.sdp };
    const offerCollision = description.type === 'offer' && (peer.makingOffer || pc.signalingState !== 'stable');
    peer.ignoreOffer = !peer.polite && offerCollision;
    if (peer.ignoreOffer) return;
    if (description.type === 'answer' && pc.signalingState !== 'have-local-offer') return;
    try {
      await pc.setRemoteDescription(description);
    } catch (e) {
      // An offer from a rebuilt connection on the other side (new DTLS
      // fingerprint) does not fit our old one: start over with a fresh one.
      if (description.type !== 'offer') throw e;
      this.closePc(peer);
      return this.onDescription(peer, m, link);
    }
    for (const c of peer.pendingIce.splice(0)) await this.addIce(pc, peer, c);
    if (description.type === 'offer') {
      await pc.setLocalDescription();
      this.send({ type: 'answer', to: peer.pubkey, link, sdp: pc.localDescription!.sdp });
    }
  }

  private async onIce(peer: Peer, candidate: RTCIceCandidateInit) {
    const pc = peer.pc;
    if (!pc) return;
    if (!pc.remoteDescription) {
      // Relays may deliver ICE before the offer/answer.
      peer.pendingIce.push(candidate);
      return;
    }
    await this.addIce(pc, peer, candidate);
  }

  private async addIce(pc: RTCPeerConnection, peer: Peer, candidate: RTCIceCandidateInit) {
    try {
      await pc.addIceCandidate(candidate);
    } catch (e) {
      if (!peer.ignoreOffer) console.warn('addIceCandidate failed', e);
    }
  }

  private dropPeer(pubkey: string) {
    const peer = this.peers.get(pubkey);
    if (!peer) return;
    this.closePc(peer);
    this.peers.delete(pubkey);
    this.pairKeys.delete(pubkey);
    this.chatInLimits.delete(pubkey);
    if (this.hands.delete(pubkey)) this.emitHands();
    // A speaker who left is no longer on stage; the next host hello says so.
    if (this.isHost && this.roster.has(pubkey)) this.roster.set(pubkey, false);
    this.emit();
    this.emitSelf();
  }

  private sweep() {
    const now = Date.now();
    for (const p of this.peers.values()) {
      if (now - p.lastSeen > PEER_TIMEOUT_MS) {
        this.dropPeer(p.pubkey);
        continue;
      }
      // Our offer got no answer (lost on the relays?): send it again.
      const pc = p.pc;
      if (
        pc &&
        pc.signalingState === 'have-local-offer' &&
        pc.localDescription &&
        now - p.attemptStart > NUDGE_AFTER_MS &&
        now - p.lastNudge > NUDGE_AFTER_MS
      ) {
        p.lastNudge = now;
        this.send({ type: 'offer', to: p.pubkey, link: p.link ?? undefined, sdp: pc.localDescription.sdp });
      }
      // We wait for the offerer but no offer came (lost on the relays?): nudge it,
      // and give up with "no direct path" after the connect timeout.
      if (!p.pc && p.link && !offersFirst(p.link, this.role, this.pubkey, p.pubkey)) {
        const waited = now - p.attemptStart;
        if (waited > CONNECT_TIMEOUT_MS && p.state !== 'failed') {
          p.state = 'failed';
          this.emit();
        } else if (waited > NUDGE_AFTER_MS && now - p.lastNudge > NUDGE_AFTER_MS) {
          p.lastNudge = now;
          this.nudge(p);
        }
      }
    }
    this.deduper.prune(now);
  }

  /** Directed hello asking the offerer to (re)build our link. */
  private nudge(peer: Peer) {
    if (this.role === 'listener') this.sendHello({ retry: true });
    else this.send({ type: 'hello', to: peer.pubkey, role: this.role, retry: true });
  }

  /** Reconnect to a peer that failed (e.g. after a network change). */
  retry(pubkey: string) {
    const peer = this.peers.get(pubkey);
    if (!peer || !peer.link) return;
    this.closePc(peer);
    peer.lastNudge = Date.now();
    if (offersFirst(peer.link, this.role, this.pubkey, peer.pubkey)) this.createPc(peer, peer.link);
    else this.nudge(peer);
    this.emit();
  }

  setMuted(muted: boolean) {
    for (const t of this.localStream?.getAudioTracks() ?? []) t.enabled = !muted;
  }

  /** Adds or removes our camera track on every mesh link (renegotiates). Listeners never get video. */
  setVideoTrack(track: MediaStreamTrack | null) {
    const local = this.localStream;
    if (!local) return;
    const old = this.videoTrack;
    if (old) local.removeTrack(old);
    this.videoTrack = track;
    if (track) local.addTrack(track);
    for (const peer of this.peers.values()) {
      const pc = peer.pc;
      if (!pc || peer.link !== 'mesh' || pc.connectionState === 'closed') continue;
      if (peer.videoSender) {
        pc.removeTrack(peer.videoSender);
        peer.videoSender = null;
      }
      if (track) peer.videoSender = pc.addTrack(track, local);
    }
  }

  peerViews(): PeerView[] {
    return [...this.peers.values()].map((p) => ({
      pubkey: p.pubkey,
      profile: p.profile,
      role: p.role,
      link: p.link,
      state: p.state,
      stream: p.stream,
      hasVideo: !!p.stream?.getVideoTracks().some((t) => t.readyState === 'live' && !t.muted),
    }));
  }

  /** Bytes of audio received per connected peer (used by the E2E test and for debugging). */
  async inboundAudioBytes(): Promise<Record<string, number>> {
    const out: Record<string, number> = {};
    for (const p of this.peers.values()) {
      if (!p.pc) continue;
      let bytes = 0;
      (await p.pc.getStats()).forEach((r: any) => {
        if (r.type === 'inbound-rtp' && r.kind === 'audio') bytes += r.bytesReceived ?? 0;
      });
      out[p.pubkey] = bytes;
    }
    return out;
  }

  /** Host: maxBitrate set on each listener feed sender (for the E2E test and debugging). */
  feedBitrates(): (number | undefined)[] {
    return [...this.peers.values()].filter((p) => p.feedSender).map((p) => p.feedSender!.getParameters().encodings?.[0]?.maxBitrate);
  }

  /** Host: whose audio is in the listener mix ('self' = the host's mic). For the E2E test and debugging. */
  mixedSources(): string[] {
    return this.mixer?.keys() ?? [];
  }

  /** Host: upload, loss and bandwidth estimate on the listener links (getStats). */
  async pollFeedStats(): Promise<FeedStats | null> {
    if (!this.isHost || this.left) return null;
    let listeners = 0;
    let connected = 0;
    let bps = 0;
    let worstLoss = 0;
    let minBandwidth: number | null = null;
    for (const p of this.peers.values()) {
      if (p.role !== 'listener') continue;
      listeners++;
      if (!p.pc || p.link !== 'feed' || p.state !== 'connected') continue;
      connected++;
      let sent = 0;
      (await p.pc.getStats()).forEach((r: any) => {
        if (r.type === 'outbound-rtp' && r.kind === 'audio') sent += r.bytesSent ?? 0;
        else if (r.type === 'remote-inbound-rtp' && r.kind === 'audio' && typeof r.fractionLost === 'number') {
          worstLoss = Math.max(worstLoss, r.fractionLost);
        } else if (r.type === 'candidate-pair' && r.nominated && typeof r.availableOutgoingBitrate === 'number') {
          minBandwidth = minBandwidth === null ? r.availableOutgoingBitrate : Math.min(minBandwidth, r.availableOutgoingBitrate);
        }
      });
      const now = Date.now();
      if (p.bytesSentAt > 0 && sent >= p.bytesSent && now > p.bytesSentAt) bps += ((sent - p.bytesSent) * 8 * 1000) / (now - p.bytesSentAt);
      p.bytesSent = sent;
      p.bytesSentAt = now;
    }
    const mb = minBandwidth as number | null;
    const stats: FeedStats = {
      listeners,
      connected,
      uploadKbps: Math.round(bps / 1000),
      worstLoss,
      minBandwidth: mb,
      weak: worstLoss > WEAK_LOSS || (mb !== null && mb < WEAK_BANDWIDTH),
    };
    this.events.onFeedStats?.(stats);
    return stats;
  }

  private emit() {
    if (!this.left) this.events.onPeersChanged(this.peerViews());
  }

  private emitSelf() {
    if (!this.left) this.events.onSelfChanged?.(this.selfView());
  }

  private emitHands() {
    if (!this.left) this.events.onHands?.(this.hostHands());
  }

  leave() {
    if (this.left) return;
    this.send({ type: 'bye' });
    this.left = true;
    clearInterval(this.helloTimer);
    clearInterval(this.sweepTimer);
    if (this.statsTimer) clearInterval(this.statsTimer);
    for (const p of this.peers.values()) this.closePc(p);
    this.peers.clear();
    // Give the bye a moment to reach the relays before closing sockets.
    setTimeout(() => this.pool.close(), 300);
  }
}

/** Some browsers ignore sendEncodings on addTransceiver; set maxBitrate again once connected. */
async function capBitrate(sender: RTCRtpSender) {
  try {
    const p = sender.getParameters();
    if (!p.encodings?.length) return;
    if (p.encodings[0].maxBitrate === FEED_MAX_BITRATE) return;
    p.encodings[0].maxBitrate = FEED_MAX_BITRATE;
    await sender.setParameters(p);
  } catch {
    /* not supported: Opus default (~32 kbps mono for voice) applies */
  }
}
