// Call engine: Nostr signalling, the speakers' WebRTC mesh, and the host's
// direct audio feed to each listener.
import { finalizeEvent, generateSecretKey, getPublicKey, verifyEvent } from 'nostr-tools/pure';
import type { Event } from 'nostr-tools/core';
import * as nip44 from 'nostr-tools/nip44';
import {
  BG_CHANNEL,
  BgAssembler,
  MAX_BG_SENDS_PER_PEER,
  chunkBytes,
  hostBgAnnounce,
  parseBgControl,
  sameBg,
  bgKey,
  type BgAnnounce,
  type BgImage,
} from './background';
import { DEFAULT_CONNECT_TIMEOUTS, connectVerdict, type ConnectTimeouts } from './connect';
import { IdentityVerifier, type IdentityProof, type VerifiedIdentity } from './identity';
import { Mixer } from './mixer';
import { feedVideoBitrate, feedVideoScale, type HostVideo } from './video';
import { RelayPool, type RelayStatus } from './relays';
import { ZAP_RECEIPT_KIND, sameTipTarget, validateZapReceipt, type TipClaim, type TipTarget, type ZapReceipt } from './tips';
import { HostPin, SIGNAL_KIND, decryptSignal, encryptSignal, pairKey, stricterMode, type RoomKeys, type RoomLink, type RoomMode } from './room';
import {
  EventDeduper,
  MAX_PEOPLE,
  RateLimiter,
  Roster,
  anonymousTag,
  cleanChatText,
  effectiveRole,
  isPolite,
  linkKind,
  offersFirst,
  parseSealed,
  parseSignal,
  personId,
  profilePlacement,
  stageMemberState,
  stageState,
  inviteStale,
  withinReplayWindow,
  INVITE_STALE_MS,
  STAGE_TROUBLE_MS,
  type LinkKind,
  type Profile,
  type Role,
  type SignalMessage,
  type StageMemberState,
  type StageState,
} from './signal';

export const STUN_SERVERS: RTCIceServer[] = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun.cloudflare.com:3478' },
];

export const HELLO_INTERVAL_MS = 10_000;
export const PEER_TIMEOUT_MS = 30_000;
/** A non-offerer that has had no offer for this long nudges the offerer. */
const NUDGE_AFTER_MS = 12_000;
/** How often links that are not up are checked against `connectVerdict`. */
const CONNECT_CHECK_MS = 1_000;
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
/** The host pauses a background transfer while this much is queued on the channel. */
const BG_BUFFER_HIGH = 256 * 1024;
const BG_BUFFER_LOW = 64 * 1024;
/** A receiver asks the host for the announced background at most this often. */
const BG_WANT_EVERY_MS = 5_000;
/** Verified backgrounds kept in memory, by hash. */
const BG_CACHE_SIZE = 4;

export type PeerState = 'new' | 'connecting' | 'connected' | 'failed';

export interface PeerView {
  pubkey: string;
  /** for a listener who has not sent a name (anonymous room): a local-only label from `anonymousLabel` */
  profile: Profile;
  /** false = no name has been sent to us; `profile.name` is the local anonymous label */
  named: boolean;
  role: Role;
  /** peer rooms: whether its mic is off, as its hello says (undefined = not said) */
  muted?: boolean;
  /** the WebRTC link we have (or want) with this peer; null = none (e.g. listener ↔ speaker) */
  link: LinkKind | null;
  state: PeerState;
  /** the first attempt gave up and we are retrying once on our own ("Still connecting…") */
  retrying: boolean;
  stream: MediaStream | null;
  hasVideo: boolean;
  /**
   * On stage (host-approved): `invited` (not started speaking yet),
   * `connecting` (claims speaker, audio not through yet), `live`. null = not
   * on stage (the host, or a listener). With a mesh link it follows our own
   * link; without one (listeners) the host's hello `live` list.
   */
  stage: StageMemberState | null;
  /** host only: invited for INVITE_STALE_MS and still not started ("Not started yet") */
  inviteStale: boolean;
  /**
   * An approved person we have no peer entry for (listeners only hello the
   * host): a tile from the host-signed roster only. Named only if the room
   * mode lets us know the name (named-everyone `people`), else `listenerLabel`.
   */
  placeholder: boolean;
}

/** Who is listening, as far as we may know (see the room mode). */
export interface Audience {
  names: string[];
  /** listeners who have sent no name (host, anonymous room) */
  anonymous: number;
}

export interface ChatMessage {
  id: string;
  from: string;
  name: string;
  /** set once the author's identity proof has been checked by us (may arrive later: `onVerified`) */
  verified?: { source: string; handle: string };
  role: Role;
  text: string;
  ts: number;
  mine: boolean;
}

/**
 * A tip as the chat shows it: a zap once its receipt is on the room relays
 * (`confirmed`), or the sender's own word for a plain LNURL-pay (`claimed`).
 */
export interface TipLine {
  /** the zap request id (zaps) or the tip message's event id (plain) */
  id: string;
  from: string;
  name: string;
  verified?: { source: string; handle: string };
  sats: number;
  comment?: string;
  status: 'confirmed' | 'claimed';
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
  /** the room mode: v1 link: from the link, or the stricter one if the host's hello says otherwise; v2: from the host's hello */
  mode: RoomMode;
  /** after Start speaking: connecting → live (host link up) or trouble (not after 20 s) */
  stage: StageState;
  /** the room name ('' = none): from the link (v1) or the join screen, replaced by the host's hello */
  roomName: string;
  /** the host's camera and layout: our own for the host, else what the host's hello says ('off' until it says) */
  hostVideo: HostVideo;
}

export interface FeedStats {
  listeners: number;
  connected: number;
  /** total audio and video we send to listeners, kbps */
  uploadKbps: number;
  /** worst packet loss fraction reported by a listener */
  worstLoss: number;
  /** lowest bandwidth estimate on a listener link, bps (null = unknown) */
  minBandwidth: number | null;
  weak: boolean;
}

export interface CallOptions {
  keys: RoomKeys;
  /** the invite link: names the host (v1: its pubkey; v2: its fingerprint) */
  link: RoomLink;
  /** the host pubkey if already known (we are the host, or the join screen pinned it from a matching hello) */
  hostPubkey?: string;
  /** our per-call secret key; generated if absent */
  secretKey?: Uint8Array;
  profile: Profile;
  /** 'host' (pinned key) or 'listener'; nobody starts as speaker */
  role: 'host' | 'listener';
  /**
   * from the create screen (host), the link (v1) or the host hello seen on the
   * join screen (v2); fixed for the room. A v2 joiner that has not seen the
   * hello yet passes `anonymous` (nothing about us goes out before the host
   * is pinned, and its hello then sets the mode).
   */
  mode: RoomMode;
  /** as `mode`; the host's hello wins */
  roomName?: string;
  /** local-only label for a listener who has sent no name, from the first 4 hex of its pubkey */
  anonymousLabel?: (tag: string) => string;
  /** neutral label for an approved person whose name we may not know, e.g. "Listener" */
  listenerLabel?: string;
  relays: string[];
  /** the host's mic; listeners have none until they start speaking */
  localStream: MediaStream | null;
  /** our proof binding this call key to an account (Nostr/Bluesky login); absent = guest */
  identity?: IdentityProof | null;
  /** fetch used to verify Bluesky proofs (plc.directory, the PDS, the public AppView); default `fetch` */
  fetch?: (url: string, init?: RequestInit) => Promise<Response>;
  /** used by the host to mix the listener feed */
  audioCtx?: AudioContext;
  iceServers?: RTCIceServer[];
  /** false = a text-only room (音声なし): no WebRTC links at all, only the signalling (hello, chat) */
  media?: boolean;
  /**
   * A peer room (from a waiting room): no host and no roles. Everyone is a
   * speaker on a full mesh (with `media`), hellos are broadcast with the mic
   * state, and no host is ever pinned, so nobody can claim one.
   */
  peer?: boolean;
  /** when a link counts as failed (tests shorten these); default DEFAULT_CONNECT_TIMEOUTS */
  connectTimeouts?: ConnectTimeouts;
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
  /** `named-everyone` rooms: a listener joined (from the host's participant list) */
  onJoined?(name: string): void;
  /** we checked someone's identity proof: show the account name/icon (handle in the tooltip) */
  onVerified?(pubkey: string, profile: Profile): void;
  /** anonymous room: we chatted or raised a hand for the first time, so our identity may go out now */
  onRevealed?(): void;
  /** the room background to show (verified against the host's announce), or null for none */
  onBackground?(bg: BgImage | null): void;
  /** where tips go changed (our own as host, or the host's hello); null = no tips */
  onTipTarget?(target: TipTarget | null): void;
  /** a tip to show in the chat */
  onTip?(tip: TipLine): void;
}

/** Zap announcements and receipts are matched for this long. */
const TIP_MATCH_MS = 15 * 60_000;
/** Zap receipts up to this old are fetched when the subscription starts (a receipt may beat our subscription). */
const RECEIPT_LOOKBACK_SEC = 600;

interface Peer {
  pubkey: string;
  /** null = no name sent to us (anonymous room) */
  profile: Profile | null;
  /** the role the peer claims in its hello */
  claim: unknown;
  role: Role;
  /** peer rooms: the mic state from its hello */
  muted: boolean | undefined;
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
  /** the current attempt is a retry (automatic or the Retry button): if it gives up, show it */
  retried: boolean;
  /** the automatic retry is running (cleared on connect, on failure and on a manual Retry) */
  autoRetrying: boolean;
  /** when the last remote ICE candidate arrived (0 = none in this attempt) */
  lastRemoteIce: number;
  /** a getStats check of this peer is running */
  checking: boolean;
  videoSender: RTCRtpSender | null;
  feedSender: RTCRtpSender | null;
  /** host: the feed's video sender, negotiated with the feed (no track while the camera is off; replaceTrack switches it) */
  feedVideoSender: RTCRtpSender | null;
  dc: RTCDataChannel | null;
  /** reliable channel for the room background (links with the host only) */
  bgDc: RTCDataChannel | null;
  /** host: a background transfer to this peer is running */
  bgSending: boolean;
  /** host: how often the current background was sent to this peer */
  bgSends: number;
  bgSendsHash: string;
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
  private connectTimer: ReturnType<typeof setInterval>;
  private readonly timeouts: ConnectTimeouts;
  private videoTrack: MediaStreamTrack | null = null;
  /** host: with the camera on, the full-screen layout (true, the default each time the camera turns on) or a stage tile */
  private videoFull = true;
  /** others: what the host's hello says about its video */
  private hostVideoHeard: HostVideo = 'off';
  private left = false;
  private readonly startedAt = Math.floor(Date.now() / 1000);
  private claim: Role;
  private localStream: MediaStream | null;
  readonly roster: Roster;
  private mixer: Mixer | null = null;
  private hands = new Map<string, Hand>();
  private handRaised = false;
  private hostListenerCount = 0;
  /** peer rooms: our mic is off (said in our hello) */
  private micMuted = true;
  private chatLimiter = new RateLimiter(3, 1000);
  /** inbound flood guard per sender (more generous than our own send limit) */
  private chatInLimits = new Map<string, RateLimiter>();
  private pairKeys = new Map<string, Uint8Array>();
  private lastSpeaking = '';
  private lastSpeakingSent = 0;
  private mode: RoomMode;
  private roomName: string;
  /** the host's pubkey: from a v1 link, or the first hello matching a v2 link's fingerprint */
  private hostPin: HostPin;
  /** anonymous room: we have chatted or raised a hand, so the host may know our name */
  private revealed = false;
  /** when the current "Start speaking" attempt began (or the host link dropped) */
  private stageSince = 0;
  private stageTimer: ReturnType<typeof setTimeout> | null = null;
  /** listeners: speakers the host says are connected to it; null = the host did not say */
  private hostLive: Set<string> | null = null;
  /** listeners: the host's participant list (`named-everyone`); null = not received yet */
  private people: Map<string, string> | null = null;
  /** listeners, `named-everyone`: ids ever seen in the host's list (a speaker stepping down is not "joined") */
  private everListed = new Set<string>();
  /** host, `named-everyone`: listeners already announced as joined */
  private announced = new Set<string>();
  /** since when each approved person has been `invited` (not started speaking) */
  private invitedSince = new Map<string, number>();
  private identity: IdentityProof | null;
  private verifier: IdentityVerifier;
  /** identities we have verified ourselves, by call pubkey */
  private verified = new Map<string, VerifiedIdentity>();
  /** host: the background we announce and send; null = none */
  private bg: BgImage | null = null;
  /** others: what the host's signed hello announces (undefined = not heard yet) */
  private bgAnnounce: BgAnnounce | null | undefined = undefined;
  /** verified backgrounds by hash, so a repeat (or a role change) needs no new transfer */
  private bgCache = new Map<string, Uint8Array>();
  private bgAssembler: BgAssembler | null = null;
  private bgLastWant = 0;
  private bgShown: string | null = null;
  private bgShownKey: string | null = null;
  private bgShownAnnounce: BgAnnounce | null = null;
  /** host: where tips go (our own setting); others: what the host's hello says. null = no tips */
  private tipTo: TipTarget | null = null;
  /** zap announcements waiting for their receipt, by zap request id (first one wins) */
  private zapsPending = new Map<string, { at: number; line: TipLine }>();
  /** valid receipts not yet matched to an announcement, by zap request id */
  private zapReceipts = new Map<string, { at: number; receipt: ZapReceipt }>();
  /** zap request ids already shown */
  private zapsShown = new Set<string>();
  private receiptsSub: { key: string; close: () => void } | null = null;

  constructor(private opts: CallOptions, private events: CallEvents) {
    this.sk = opts.secretKey ?? generateSecretKey();
    this.pubkey = getPublicKey(this.sk);
    this.claim = opts.peer ? 'speaker' : opts.role;
    this.mode = opts.mode;
    this.roomName = opts.roomName ?? '';
    this.identity = opts.identity ?? null;
    this.localStream = opts.localStream;
    this.hostPin = new HostPin(opts.link, opts.hostPubkey);
    this.roster = new Roster(this.hostPin.pubkey);
    if (this.claim === 'host' && opts.media !== false) {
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
    const fetchFn = opts.fetch ?? ((url: string, init?: RequestInit) => fetch(url, init));
    this.verifier = new IdentityVerifier({
      roomKey: opts.keys.key,
      fetch: fetchFn,
      // Profiles come from the room relays only (no other relays, no indexers).
      queryMetadata: (pubkey) => this.queryMetadata(pubkey),
    });
    this.helloTimer = setInterval(() => this.sendHello(), HELLO_INTERVAL_MS);
    this.sweepTimer = setInterval(() => this.sweep(), 5_000);
    this.timeouts = opts.connectTimeouts ?? DEFAULT_CONNECT_TIMEOUTS;
    this.connectTimer = setInterval(() => {
      for (const p of this.peers.values()) void this.checkConnect(p);
    }, CONNECT_CHECK_MS);
  }

  /** Publishes an already-signed event (the public room listing) on the room relays; returns how many took it. */
  publishEvent(ev: Event): number {
    return this.left ? 0 : this.pool.publish(ev);
  }

  /** The newest kind 0 of `pubkey` from the room relays only (no other relays, no indexers). */
  async queryMetadata(pubkey: string): Promise<Event | null> {
    const evs = await this.pool.query({ kinds: [0], authors: [pubkey], limit: 1 }, 4000);
    return evs.filter((e) => e.pubkey === pubkey).sort((a, b) => b.created_at - a.created_at)[0] ?? null;
  }

  /** Our effective role: speaker needs the host's approval and our own mic. */
  get role(): Role {
    return this.roleOf(this.claim, this.pubkey);
  }

  /** A participant's effective role; in a peer room everyone is a speaker. */
  private roleOf(claim: unknown, pubkey: string): Role {
    return this.opts.peer ? 'speaker' : effectiveRole(claim, pubkey, this.hostPin.pubkey, this.roster);
  }

  get isPeerRoom(): boolean {
    return this.opts.peer === true;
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
      mode: this.mode,
      stage: this.claim === 'speaker' && !this.opts.peer ? stageState(true, this.hostLinkUp(), this.stageSince, Date.now()) : 'idle',
      roomName: this.roomName,
      hostVideo: this.hostVideo(),
    };
  }

  /** The host's camera and layout as everyone should show it. */
  hostVideo(): HostVideo {
    if (!this.isHost) return this.hostVideoHeard;
    return this.videoTrack ? (this.videoFull ? 'full' : 'tiles') : 'off';
  }

  /** Host: full-screen layout or a stage tile while the camera is on; announced in the next hello. */
  setVideoFull(full: boolean) {
    if (!this.isHost || this.videoFull === full) return;
    this.videoFull = full;
    this.helloSoon();
    this.emitSelf();
  }

  /** Our mesh link to the host is connected, so our audio reaches the host (and its mix). */
  private hostLinkUp(): boolean {
    const h = this.peers.get(this.hostPin.pubkey ?? '');
    return !!h && h.link === 'mesh' && h.state === 'connected';
  }

  /** (Re)starts the 20 s "Having trouble connecting" clock. */
  private armStageTimer() {
    this.stageSince = Date.now();
    if (this.stageTimer) clearTimeout(this.stageTimer);
    this.stageTimer = setTimeout(() => {
      this.stageTimer = null;
      this.emitSelf();
    }, STAGE_TROUBLE_MS);
  }

  /**
   * Whether our name (and so our identity proof) may go out now: always for
   * the host and in named rooms; in an anonymous room only after we have
   * chatted or raised a hand. Used to write a Bluesky binding record lazily.
   */
  identityWanted(): boolean {
    return this.isHost || this.mode !== 'anonymous' || this.revealed;
  }

  private reveal() {
    if (this.revealed) return;
    this.revealed = true;
    if (this.mode === 'anonymous') this.events.onRevealed?.();
  }

  /** Attach (or clear) our identity proof; it goes out with the profile from the next message on. */
  setIdentity(p: IdentityProof | null) {
    this.identity = p;
    this.selfVerified = null;
    this.helloSoon();
    // Our own tile shows the account's name/icon too: check our own proof the
    // same way the others do (same cache, same rules), then re-render.
    if (p) {
      void this.verifier.verify(p, this.pubkey).then((v) => {
        if (this.left || this.identity !== p || !v) return;
        this.selfVerified = v;
        this.emitSelf();
        this.emit();
      });
    }
  }

  private selfVerified: VerifiedIdentity | null = null;

  /** Our own profile as the others will show it once they checked our proof (typed name until then). */
  selfProfile(typed: Profile): Profile {
    const v = this.selfVerified;
    if (!v || v.expiresAt * 1000 <= Date.now()) return typed;
    const out: Profile = { name: v.name ?? typed.name, source: v.source, verified: true, handle: v.handle };
    if (v.iconUrl) out.iconUrl = v.iconUrl;
    return out;
  }

  /** The profile as we show it: typed name, or the account's name/icon once we verified its proof. */
  private shownProfile(pubkey: string, typed: Profile): Profile {
    const v = this.verified.get(pubkey);
    if (!v || v.expiresAt * 1000 <= Date.now()) return typed;
    const out: Profile = { name: v.name ?? typed.name, source: v.source, verified: true, handle: v.handle };
    if (v.iconUrl) out.iconUrl = v.iconUrl;
    return out;
  }

  /** Check a proof that came with a profile (cached per call key and account). */
  private checkIdentity(from: string, m: SignalMessage) {
    const proof = m.identity;
    if (!proof || !m.profile) return;
    const typed = m.profile;
    void this.verifier.verify(proof, from).then((v) => {
      if (this.left) return;
      if (!v) return;
      const before = this.verified.get(from);
      this.verified.set(from, v);
      if (before && before.subject === v.subject && before.name === v.name && before.iconUrl === v.iconUrl) return;
      const peer = this.peers.get(from);
      const shown = this.shownProfile(from, peer?.profile ?? typed);
      const hand = this.hands.get(from);
      if (hand) {
        hand.profile = shown;
        this.emitHands();
      }
      this.events.onVerified?.(from, shown);
      this.emit();
    });
  }

  /** Who is listening, as far as we may know; null if the room mode does not tell us. */
  audience(): Audience | null {
    if (this.isHost) {
      const names: string[] = [];
      let anonymous = 0;
      for (const p of this.peers.values()) {
        if (p.role !== 'listener') continue;
        if (p.profile) names.push(this.shownProfile(p.pubkey, p.profile).name);
        else anonymous++;
      }
      return { names, anonymous };
    }
    if (this.mode === 'named-everyone' && this.people) return { names: [...this.people.values()], anonymous: 0 };
    return null;
  }

  private anonymousProfile(pubkey: string): Profile {
    const tag = anonymousTag(pubkey);
    return { name: this.opts.anonymousLabel ? this.opts.anonymousLabel(tag) : `Listener #${tag}` };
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
      this.send({
        type: 'hello',
        role,
        speakers: this.roster.list(),
        listeners: this.listenerCount(),
        mode: this.mode,
        roomName: this.roomName,
        bg: this.bg?.announce ?? null,
        live: this.liveSpeakers(),
        video: this.hostVideo(),
        tipTo: this.tipTo,
        ...(this.mode === 'named-everyone' ? { people: this.peopleList() } : {}),
        ...extra,
      });
    } else if (role === 'speaker') {
      this.send({ type: 'hello', role, ...(this.opts.peer && this.opts.media !== false ? { muted: this.micMuted } : {}), ...extra });
    } else if (this.hostPin.pubkey) {
      // Listeners talk to the host only; with a v2 link they wait for the host's hello (its fingerprint pins it).
      this.send({ type: 'hello', role, to: this.hostPin.pubkey, hand: this.handRaised, ...extra });
    }
  }

  /** Host: speakers whose mesh link with us is connected. */
  private liveSpeakers(): string[] {
    const out: string[] = [];
    for (const p of this.peers.values()) if (p.role === 'speaker' && p.link === 'mesh' && p.state === 'connected') out.push(p.pubkey);
    return out;
  }

  /** Host, `named-everyone`: the named listeners, relayed to everyone in the hello. */
  private peopleList(): [string, string][] {
    const out: [string, string][] = [];
    for (const p of this.peers.values()) {
      if (p.role === 'listener' && p.profile && out.length < MAX_PEOPLE) out.push([personId(p.pubkey), p.profile.name]);
    }
    return out;
  }

  /** Host, `named-everyone`: "X joined" the first time a listener's name arrives. */
  private announceJoin(peer: Peer) {
    if (!this.isHost || this.mode !== 'named-everyone' || !peer.profile || peer.role !== 'listener') return;
    if (this.announced.has(peer.pubkey)) return;
    this.announced.add(peer.pubkey);
    this.events.onJoined?.(peer.profile.name);
    this.helloSoon();
  }

  /** Listeners: the host's participant list; announce names never listed before (not those in the first list). */
  private onPeople(people: [string, string][]) {
    const first = this.people === null;
    this.people = new Map(people);
    for (const [id, name] of people) {
      if (this.everListed.has(id)) continue;
      this.everListed.add(id);
      if (!first && id !== personId(this.pubkey)) this.events.onJoined?.(name);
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
    const full: SignalMessage = { v: 1, from: this.pubkey, ts: Date.now(), ...m };
    // The room mode decides whether our name goes in the clear, sealed for the host, or not at all.
    const placement = profilePlacement(this.mode, this.role, full.type, this.revealed);
    const sealProfile = placement === 'sealed' && !!full.to;
    if (placement === 'clear') {
      full.profile = this.opts.profile;
      if (this.identity) full.identity = this.identity;
    }
    // SDP and ICE carry IP addresses: seal them for the one recipient.
    if ((full.sdp !== undefined || full.candidates !== undefined || sealProfile) && full.to) {
      full.sealed = nip44.encrypt(
        JSON.stringify({
          sdp: full.sdp,
          candidates: full.candidates,
          profile: sealProfile ? this.opts.profile : undefined,
          identity: sealProfile && this.identity ? this.identity : undefined,
        }),
        this.pairKeyFor(full.to),
      );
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
    // v2 link: the first signed host hello whose key matches the fingerprint pins the host.
    if (!this.opts.peer && this.hostPin.offer(m)) this.roster.hostPubkey = m.from;
    if (m.identity) this.checkIdentity(m.from, m);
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
      case 'tip':
        this.onTipMessage(m, eventId);
        return;
    }
    // Host hellos carry the roster; apply it before working out roles.
    if (m.type === 'hello' && m.from === this.hostPin.pubkey) {
      if (m.listeners !== undefined) this.hostListenerCount = m.listeners;
      // v1: the link and the host should agree; if not, the stricter mode wins. v2: the link has no mode, the hello says it.
      if (m.mode !== undefined) this.mode = this.opts.link.v === 1 ? stricterMode(this.mode, m.mode) : m.mode;
      if (m.live !== undefined) this.hostLive = new Set(m.live);
      // The host's signed hello is the authority on the room name (a v1 link could have been edited).
      if (m.roomName !== undefined) this.roomName = m.roomName;
      if (m.people !== undefined && this.mode === 'named-everyone') this.onPeople(m.people);
      const bg = hostBgAnnounce(m, m.from);
      if (bg !== undefined) this.onBgAnnounce(bg);
      if (m.tipTo !== undefined && !sameTipTarget(this.tipTo, m.tipTo)) this.applyTipTarget(m.tipTo);
      const video = m.video ?? 'off';
      if (video !== this.hostVideoHeard) {
        this.hostVideoHeard = video;
        this.emit();
      }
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
    if (m.profile) peer.profile = m.profile;
    if (m.type === 'hello') {
      peer.claim = m.role;
      if (m.muted !== undefined) peer.muted = m.muted;
      if (this.isHost && peer.role === 'listener' && m.hand !== undefined) this.setHand(peer, m.hand);
      const wasRole = peer.role;
      this.refreshRole(peer);
      this.announceJoin(peer);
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
    const wanted = this.opts.media === false ? null : linkKind(this.role, peer.role);
    if (!wanted || (m.link ?? 'mesh') !== wanted) return;
    if (m.type === 'offer' || m.type === 'answer') await this.onDescription(peer, m, wanted);
    else if (m.type === 'ice') for (const c of m.candidates ?? []) await this.onIce(peer, c);
  }

  private addPeer(m: SignalMessage): Peer {
    const peer: Peer = {
      pubkey: m.from,
      profile: m.profile ?? null,
      // An offer without a prior hello: a mesh offer comes from a speaker.
      claim: m.type === 'hello' ? m.role : 'speaker',
      role: 'listener',
      muted: m.muted,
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
      retried: false,
      autoRetrying: false,
      lastRemoteIce: 0,
      checking: false,
      videoSender: null,
      feedSender: null,
      feedVideoSender: null,
      dc: null,
      bgDc: null,
      bgSending: false,
      bgSends: 0,
      bgSendsHash: '',
      bytesSent: 0,
      bytesSentAt: 0,
    };
    peer.role = this.roleOf(peer.claim, peer.pubkey);
    this.peers.set(m.from, peer);
    this.updateLink(peer);
    return peer;
  }

  private refreshRole(peer: Peer) {
    const role = this.roleOf(peer.claim, peer.pubkey);
    if (role === peer.role) return;
    peer.role = role;
    if (role !== 'listener') this.hands.delete(peer.pubkey);
    this.updateLink(peer);
  }

  /** Opens, switches or closes the WebRTC link to a peer depending on both roles. */
  private updateLink(peer: Peer) {
    const wanted = this.opts.media === false ? null : linkKind(this.role, peer.role);
    if (peer.link !== wanted) {
      if (peer.pc) this.closePc(peer);
      peer.link = wanted;
      peer.state = 'new';
      peer.attemptStart = Date.now();
      peer.retried = false;
      peer.autoRetrying = false;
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
    if (raised) this.reveal();
    // v2 link, host not pinned yet: our first hello to the host carries the hand.
    if (this.hostPin.pubkey) this.send({ type: raised ? 'raise' : 'lower', to: this.hostPin.pubkey });
    this.emitSelf();
  }

  /** After the host's approval: turn the mic on and join the speakers' mesh. */
  startSpeaking(stream: MediaStream) {
    if (!this.roster.has(this.pubkey) || this.claim === 'host') return;
    this.localStream = stream;
    this.claim = 'speaker';
    this.armStageTimer();
    for (const p of this.peers.values()) this.updateLink(p);
    this.sendHello();
    this.emitSelf();
    this.emit();
  }

  /** "Having trouble connecting" → Retry: rebuild every mesh link that is not up. */
  retryStage() {
    if (this.claim !== 'speaker') return;
    this.armStageTimer();
    for (const p of this.peers.values()) if (p.link === 'mesh' && p.state !== 'connected') this.retry(p.pubkey);
    this.emitSelf();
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
      // A raised hand tells the host who it is (anonymous rooms too).
      if (peer && m.profile && !peer.profile) {
        peer.profile = m.profile;
        this.emit();
      }
      if (peer && peer.role === 'listener') this.setHand(peer, m.type === 'raise');
      else if (!peer && m.type === 'raise') this.setHand({ pubkey: m.from, profile: m.profile ?? null } as Peer, true);
    } else if (m.from === this.hostPin.pubkey && m.type === 'lower' && this.handRaised) {
      // The host dismissed our hand.
      this.handRaised = false;
      this.emitSelf();
    }
  }

  private setHand(peer: Pick<Peer, 'pubkey' | 'profile'>, raised: boolean) {
    const had = this.hands.has(peer.pubkey);
    if (raised && !this.roster.has(peer.pubkey)) {
      this.hands.set(peer.pubkey, {
        pubkey: peer.pubkey,
        profile: peer.profile ? this.shownProfile(peer.pubkey, peer.profile) : this.anonymousProfile(peer.pubkey),
      });
    }
    else this.hands.delete(peer.pubkey);
    if (had !== this.hands.has(peer.pubkey)) this.emitHands();
  }

  // --- chat ------------------------------------------------------------------

  /** Returns false if the text is empty/too long or we are over the send limit. */
  sendChat(text: string): boolean {
    const clean = cleanChatText(text);
    if (clean === null || this.left) return false;
    if (!this.chatLimiter.take()) return false;
    // Chat names its author; in an anonymous room this is where our name first goes out.
    this.reveal();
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
    const peer = this.peers.get(m.from);
    const role = peer?.role ?? this.roleOf(undefined, m.from);
    if (peer && !peer.profile) {
      // An anonymous listener has chatted: from now on it is named.
      peer.profile = m.profile!;
      this.announceJoin(peer);
      this.emit();
    }
    const shown = this.shownProfile(m.from, m.profile!);
    this.events.onChat?.({
      id,
      from: m.from,
      name: shown.name,
      ...(shown.verified ? { verified: { source: shown.source!, handle: shown.handle! } } : {}),
      role,
      text: m.text!,
      ts: m.ts,
      mine: false,
    });
  }

  // --- tips ------------------------------------------------------------------

  /** Where tips go: ours as host, or what the host's hello says; null = the host does not accept tips. */
  tipTarget(): TipTarget | null {
    return this.tipTo;
  }

  /** Host: accept tips at `target` (null = off); announced in the next hello. */
  setTipTarget(target: TipTarget | null) {
    if (!this.isHost || sameTipTarget(this.tipTo, target)) return;
    this.applyTipTarget(target);
    this.helloSoon();
  }

  private applyTipTarget(target: TipTarget | null) {
    this.tipTo = target;
    // Zaps are confirmed by receipts on the room relays: listen for receipts to the zap recipient, signed by the announced zapper.
    const key = target?.zapper ? `${target.p}:${target.zapper}` : '';
    if (this.receiptsSub?.key !== key) {
      this.receiptsSub?.close();
      this.receiptsSub = null;
      if (target?.zapper && !this.left) {
        const close = this.pool.subscribe(
          { kinds: [ZAP_RECEIPT_KIND], '#p': [target.p], since: Math.floor(Date.now() / 1000) - RECEIPT_LOOKBACK_SEC },
          (ev) => this.onZapReceipt(ev),
        );
        this.receiptsSub = { key, close };
      }
    }
    this.events.onTipTarget?.(target);
  }

  /**
   * Tells the room about our tip (signed like chat; it names us like chat).
   * A zap names its zap request and is only shown once its receipt arrives;
   * a plain LNURL-pay is shown at once as our claim. Returns false when rate-limited.
   */
  sendTip(tip: TipClaim): boolean {
    if (this.left || !this.chatLimiter.take()) return false;
    this.reveal();
    const ev = this.send({ type: 'tip', tip });
    this.onTipFrom(this.pubkey, this.opts.profile, tip, ev.id, true);
    return true;
  }

  private onTipMessage(m: SignalMessage, id: string) {
    let lim = this.chatInLimits.get(m.from);
    if (!lim) {
      lim = new RateLimiter(5, 1000);
      this.chatInLimits.set(m.from, lim);
    }
    if (!lim.take()) return;
    const peer = this.peers.get(m.from);
    if (peer && !peer.profile) {
      peer.profile = m.profile!;
      this.announceJoin(peer);
      this.emit();
    }
    this.onTipFrom(m.from, m.profile!, m.tip!, id, false);
  }

  private onTipFrom(from: string, typed: Profile, tip: TipClaim, eventId: string, mine: boolean) {
    const shown = mine ? this.selfProfile(typed) : this.shownProfile(from, typed);
    const line: TipLine = {
      id: tip.zap ?? eventId,
      from,
      name: shown.name,
      ...(shown.verified ? { verified: { source: shown.source!, handle: shown.handle! } } : {}),
      sats: tip.sats,
      ...(tip.comment ? { comment: tip.comment } : {}),
      status: 'claimed',
      mine,
    };
    if (!tip.zap) {
      this.events.onTip?.(line);
      return;
    }
    if (this.zapsPending.has(tip.zap) || this.zapsShown.has(tip.zap)) return;
    this.pruneZaps();
    this.zapsPending.set(tip.zap, { at: Date.now(), line });
    this.matchZap(tip.zap);
  }

  private onZapReceipt(ev: Event) {
    const target = this.tipTo;
    if (this.left || !target?.zapper) return;
    const r = validateZapReceipt(ev, { zapper: target.zapper, p: target.p });
    if (!r || this.zapsShown.has(r.requestId)) return;
    this.pruneZaps();
    this.zapReceipts.set(r.requestId, { at: Date.now(), receipt: r });
    this.matchZap(r.requestId);
  }

  /** A zap is shown once both its announcement (who, in this room) and a valid receipt for the same amount are here. */
  private matchZap(requestId: string) {
    const p = this.zapsPending.get(requestId);
    const r = this.zapReceipts.get(requestId);
    if (!p || !r) return;
    this.zapsPending.delete(requestId);
    this.zapReceipts.delete(requestId);
    if (r.receipt.msat !== p.line.sats * 1000) return;
    this.zapsShown.add(requestId);
    this.events.onTip?.({ ...p.line, status: 'confirmed' });
  }

  private pruneZaps() {
    const old = Date.now() - TIP_MATCH_MS;
    for (const [k, v] of this.zapsPending) if (v.at < old) this.zapsPending.delete(k);
    for (const [k, v] of this.zapReceipts) if (v.at < old) this.zapReceipts.delete(k);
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
      // The host's camera: always negotiated, so turning it on, off or switching it is a replaceTrack (no renegotiation).
      peer.feedVideoSender = pc.addTransceiver(this.videoTrack ?? 'video', {
        direction: 'sendonly',
        streams: [this.mixer.stream],
        sendEncodings: [{ maxBitrate: feedVideoBitrate(this.feedVideoCount() + 1), scaleResolutionDownBy: this.feedVideoScale() }],
      }).sender;
      this.attachDc(peer, pc.createDataChannel('speaking', { ordered: false, maxRetransmits: 0 }));
    }
    // The room background goes over its own reliable channel on links with the
    // host; the offerer opens it so it is part of the first offer.
    const withHost = this.isHost || peer.pubkey === this.hostPin.pubkey;
    if (withHost && offersFirst(link, this.role, this.pubkey, peer.pubkey)) this.attachBgDc(peer, pc.createDataChannel(BG_CHANNEL, { ordered: true }));
    pc.ondatachannel = (e) => {
      if (e.channel.label === BG_CHANNEL) this.attachBgDc(peer, e.channel);
      else if (link === 'feed' && !this.isHost) this.attachDc(peer, e.channel);
      else e.channel.close();
    };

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
        // Also after we gave up: a late success clears the failure at once.
        peer.state = 'connected';
        peer.retried = false;
        peer.autoRetrying = false;
        if (peer.feedSender) void capBitrate(peer.feedSender);
        if (peer.feedVideoSender) this.applyFeedVideo();
      } else if (s === 'failed') {
        void this.checkConnect(peer);
      } else if (s === 'disconnected' || s === 'connecting' || s === 'new') {
        if (peer.state === 'connected') {
          peer.state = 'connecting';
          // A dropped link gets a fresh clock (and a fresh automatic retry).
          peer.attemptStart = Date.now();
          peer.retried = false;
          // Our audio no longer reaches the host: back to "Connecting…" with a fresh clock.
          if (peer.pubkey === this.hostPin.pubkey && link === 'mesh' && this.claim === 'speaker') this.armStageTimer();
        }
      }
      if (link === 'mesh') {
        if (peer.pubkey === this.hostPin.pubkey) this.emitSelf();
        // Host: tell listeners quickly when a speaker's audio starts or stops reaching us.
        if (this.isHost) this.helloSoon();
      }
      this.emit();
    };
    this.emit();
    return pc;
  }

  private attachDc(peer: Peer, dc: RTCDataChannel) {
    peer.dc = dc;
    dc.onmessage = (e) => this.onFeedData(e.data);
  }

  // --- room background ---------------------------------------------------------

  /**
   * The background channel with one peer. Only the host sends images; others
   * accept them from the pinned host only, and only for the hash the host's
   * signed hello announced.
   */
  private attachBgDc(peer: Peer, dc: RTCDataChannel) {
    if (!this.isHost && peer.pubkey !== this.hostPin.pubkey) {
      dc.close();
      return;
    }
    peer.bgDc?.close();
    peer.bgDc = dc;
    dc.binaryType = 'arraybuffer';
    dc.bufferedAmountLowThreshold = BG_BUFFER_LOW;
    dc.onmessage = (e) => {
      if (peer.bgDc !== dc) return;
      if (this.isHost) {
        if (typeof e.data !== 'string') return;
        const c = parseBgControl(e.data);
        if (c && 'bgWant' in c) void this.sendBg(peer, c.bgWant);
      } else void this.onBgData(e.data);
    };
    dc.onopen = () => {
      // A late joiner (or a new link) asks for the background it does not have yet.
      if (!this.isHost) this.requestBg(true);
    };
    if (dc.readyState === 'open' && !this.isHost) this.requestBg(true);
  }

  /** Host: set (or clear with null) the room background, or change how it is shown; announced in the next hello. */
  setBackground(img: BgImage | null) {
    if (!this.isHost) return;
    if (bgKey(this.bg?.announce) === bgKey(img?.announce)) return;
    this.bg = img;
    if (img) this.cacheBg(img.announce.hash, img.bytes);
    this.showBg(img);
    this.helloSoon();
  }

  /** The hash of the background we show (for the E2E test and debugging); null = none. */
  backgroundHash(): string | null {
    return this.bgShown;
  }

  /** The announce of the background we show, view included (for the E2E test and debugging); null = none. */
  backgroundView(): BgAnnounce | null {
    return this.bgShownAnnounce;
  }

  /** Host: send the current background to one peer that asked for it, in chunks, with flow control. */
  private async sendBg(peer: Peer, hash: string) {
    const img = this.bg;
    const dc = peer.bgDc;
    if (!img || img.announce.hash !== hash || !dc || dc.readyState !== 'open' || peer.bgSending) return;
    if (peer.bgSendsHash !== hash) {
      peer.bgSendsHash = hash;
      peer.bgSends = 0;
    }
    if (peer.bgSends >= MAX_BG_SENDS_PER_PEER) return;
    peer.bgSends++;
    peer.bgSending = true;
    // A view change (same image) does not stop the transfer.
    const current = () => peer.bgDc === dc && dc.readyState === 'open' && this.bg?.announce.hash === hash && !this.left;
    try {
      dc.send(JSON.stringify({ bgStart: { hash, size: img.bytes.length } }));
      for (const chunk of chunkBytes(img.bytes)) {
        if (dc.bufferedAmount > BG_BUFFER_HIGH) await bufferedLow(dc);
        if (!current()) return;
        dc.send(chunk as Uint8Array<ArrayBuffer>);
      }
    } catch {
      /* channel closed */
    } finally {
      peer.bgSending = false;
    }
  }

  /** Others: the host's signed hello says which background (or none) the room has, and how to show it. */
  private onBgAnnounce(bg: BgAnnounce | null) {
    if (this.isHost) return;
    if (this.bgAnnounce !== undefined && sameBg(this.bgAnnounce, bg)) {
      // Same image; the host may have changed the fit or the scrim.
      this.bgAnnounce = bg;
      const cached = bg && this.bgCache.get(bg.hash);
      if (bg && cached) this.showBg({ announce: bg, bytes: cached });
      // Still missing (lost transfer)? Ask again now and then.
      this.requestBg(false);
      return;
    }
    this.bgAnnounce = bg;
    this.bgAssembler = null;
    if (!bg) return this.showBg(null);
    const cached = this.bgCache.get(bg.hash);
    if (cached) return this.showBg({ announce: bg, bytes: cached });
    this.requestBg(true);
  }

  /** Others: ask the host for the announced background over our channel with it. */
  private requestBg(now: boolean) {
    const want = this.bgAnnounce;
    if (this.isHost || !want || this.bgCache.has(want.hash)) return;
    const dc = this.peers.get(this.hostPin.pubkey ?? '')?.bgDc;
    if (!dc || dc.readyState !== 'open') return;
    const t = Date.now();
    if (!now && t - this.bgLastWant < BG_WANT_EVERY_MS) return;
    this.bgLastWant = t;
    try {
      dc.send(JSON.stringify({ bgWant: want.hash }));
    } catch {
      /* closing */
    }
  }

  /** Others: a header or a chunk from the host. Shown only once the bytes match the announced hash. */
  private async onBgData(data: unknown) {
    const want = this.bgAnnounce;
    if (!want) return;
    if (typeof data === 'string') {
      const c = parseBgControl(data);
      if (!c || !('bgStart' in c) || this.bgCache.has(want.hash)) return;
      const a = new BgAssembler(want);
      this.bgAssembler = a.start(c.bgStart) ? a : null;
      return;
    }
    const a = this.bgAssembler;
    if (!a || !(data instanceof ArrayBuffer)) return;
    const r = a.push(new Uint8Array(data));
    if (r === 'error') this.bgAssembler = null;
    if (r !== 'complete') return;
    this.bgAssembler = null;
    const bytes = await a.finish();
    // A corrupted or forged image is dropped; the next hello asks again.
    if (!bytes || this.left) return;
    this.cacheBg(a.announce.hash, bytes);
    // Shown with the latest announce (the view may have changed during the transfer).
    if (this.bgAnnounce?.hash === a.announce.hash) this.showBg({ announce: this.bgAnnounce, bytes });
  }

  private cacheBg(hash: string, bytes: Uint8Array) {
    this.bgCache.delete(hash);
    this.bgCache.set(hash, bytes);
    while (this.bgCache.size > BG_CACHE_SIZE) this.bgCache.delete(this.bgCache.keys().next().value!);
  }

  private showBg(img: BgImage | null) {
    const key = bgKey(img?.announce);
    if (key === this.bgShownKey) return;
    this.bgShownKey = key;
    this.bgShown = img?.announce.hash ?? null;
    this.bgShownAnnounce = img?.announce ?? null;
    if (!this.left) this.events.onBackground?.(img);
  }

  private flushIce(peer: Peer, pc: RTCPeerConnection) {
    if (peer.iceFlushTimer) clearTimeout(peer.iceFlushTimer);
    peer.iceFlushTimer = null;
    if (peer.pc !== pc || peer.outgoingIce.length === 0) return;
    this.send({ type: 'ice', to: peer.pubkey, link: peer.link ?? undefined, candidates: peer.outgoingIce.splice(0) });
  }

  /**
   * Gives a link that is not up a verdict (see `connectVerdict`): keep
   * waiting, rebuild it once on our own ("Still connecting…"), or show
   * "having trouble connecting" + Retry. Runs every CONNECT_CHECK_MS and on
   * `failed`.
   */
  private async checkConnect(peer: Peer) {
    if (this.left || !peer.link || peer.checking) return;
    if (peer.state === 'connected' || peer.state === 'failed') return;
    const pc = peer.pc;
    const now = Date.now();
    let pairSucceeded = false;
    if (pc) {
      peer.checking = true;
      try {
        (await pc.getStats()).forEach((r: any) => {
          if (r.type === 'candidate-pair' && r.state === 'succeeded') pairSucceeded = true;
        });
      } catch {
        /* closed */
      } finally {
        peer.checking = false;
      }
      if (peer.pc !== pc) return;
    }
    // The state may have changed while getStats ran.
    const state = peer.state as PeerState;
    if (state === 'connected' || state === 'failed') return;
    const verdict = connectVerdict(
      {
        retried: peer.retried,
        elapsedMs: now - peer.attemptStart,
        hasPc: !!pc,
        connectionState: pc?.connectionState ?? null,
        iceConnectionState: pc?.iceConnectionState ?? null,
        pairSucceeded,
        sinceRemoteCandidateMs: peer.lastRemoteIce ? now - peer.lastRemoteIce : null,
      },
      this.timeouts,
    );
    if (verdict === 'retry') {
      this.retry(peer.pubkey);
      peer.autoRetrying = true;
      this.emit();
    } else if (verdict === 'fail') {
      // Keep the connection: if it still comes up, the failure clears itself.
      peer.state = 'failed';
      peer.autoRetrying = false;
      this.emit();
    }
  }

  private closePc(peer: Peer) {
    peer.lastRemoteIce = 0;
    if (peer.iceFlushTimer) clearTimeout(peer.iceFlushTimer);
    peer.iceFlushTimer = null;
    peer.outgoingIce = [];
    peer.attemptStart = Date.now();
    peer.dc?.close();
    peer.dc = null;
    peer.bgDc?.close();
    peer.bgDc = null;
    peer.bgSending = false;
    peer.pc?.close();
    peer.pc = null;
    peer.stream = null;
    peer.videoSender = null;
    peer.feedSender = null;
    const hadFeedVideo = !!peer.feedVideoSender;
    peer.feedVideoSender = null;
    peer.pendingIce = [];
    peer.state = 'new';
    this.mixer?.remove(peer.pubkey);
    // One listener fewer: the others may get more of the video budget.
    if (hadFeedVideo && !this.left) this.applyFeedVideo();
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
    peer.lastRemoteIce = Date.now();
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
    this.verified.delete(pubkey);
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
      // We wait for the offerer but no offer came (lost on the relays?): nudge it.
      // `checkConnect` gives up after the no-offer timeout.
      if (!p.pc && p.link && !offersFirst(p.link, this.role, this.pubkey, p.pubkey) && p.state !== 'failed') {
        if (now - p.attemptStart > NUDGE_AFTER_MS && now - p.lastNudge > NUDGE_AFTER_MS) {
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

  /**
   * Reconnect to a peer that failed (e.g. after a network change): a fresh
   * connection with its own, shorter window (`retryMs`). Also the automatic
   * retry after the first attempt gives up.
   */
  retry(pubkey: string) {
    const peer = this.peers.get(pubkey);
    if (!peer || !peer.link) return;
    this.closePc(peer);
    peer.retried = true;
    peer.autoRetrying = false;
    peer.lastNudge = Date.now();
    if (offersFirst(peer.link, this.role, this.pubkey, peer.pubkey)) this.createPc(peer, peer.link);
    else this.nudge(peer);
    this.emit();
  }

  setMuted(muted: boolean) {
    for (const t of this.localStream?.getAudioTracks() ?? []) t.enabled = !muted;
    if (this.opts.peer && muted !== this.micMuted) {
      this.micMuted = muted;
      this.helloSoon();
    }
  }

  /** Our mic is sending: a live, enabled local audio track (the host's silent start track is disabled). */
  micEnabled(): boolean {
    return !!this.localStream?.getAudioTracks().some((t) => t.enabled && t.readyState === 'live');
  }

  /**
   * Swaps our audio track everywhere it goes: the local stream, every mesh
   * sender and (host) the listener mix. The host starts with a silent track
   * and asks for the mic only at the first unmute.
   */
  setMicTrack(track: MediaStreamTrack) {
    const local = this.localStream;
    if (!local) return;
    for (const old of local.getAudioTracks()) {
      if (old === track) continue;
      local.removeTrack(old);
      old.stop();
    }
    if (!local.getAudioTracks().includes(track)) local.addTrack(track);
    for (const peer of this.peers.values()) {
      if (!peer.pc || peer.link !== 'mesh' || peer.pc.connectionState === 'closed') continue;
      const sender = peer.pc.getSenders().find((s) => s.track?.kind === 'audio');
      if (sender) void sender.replaceTrack(track).catch(() => {});
      else peer.pc.addTrack(track, local);
    }
    this.mixer?.set('self', track);
  }

  /**
   * Turns our camera on (or off with null) on every mesh link (renegotiates),
   * or switches it to another camera with `replaceTrack` (no renegotiation).
   * The host's camera also goes on each listener feed's own video sender
   * (`replaceTrack`, never renegotiated). Audio senders are not touched.
   */
  setVideoTrack(track: MediaStreamTrack | null) {
    const local = this.localStream;
    if (!local) return;
    const old = this.videoTrack;
    if (old) local.removeTrack(old);
    this.videoTrack = track;
    if (track) local.addTrack(track);
    if (track && !old) this.videoFull = true;
    for (const peer of this.peers.values()) {
      const pc = peer.pc;
      if (!pc || pc.connectionState === 'closed') continue;
      if (peer.feedVideoSender) void peer.feedVideoSender.replaceTrack(track).catch((e) => console.warn('feed video replaceTrack failed', e));
      if (peer.link !== 'mesh') continue;
      if (peer.videoSender && track) {
        const sender = peer.videoSender;
        void sender.replaceTrack(track).catch((e) => console.warn('video replaceTrack failed', e));
        continue;
      }
      if (peer.videoSender) {
        pc.removeTrack(peer.videoSender);
        peer.videoSender = null;
      }
      if (track) peer.videoSender = pc.addTrack(track, local);
    }
    if (this.isHost) {
      this.applyFeedVideo();
      this.helloSoon();
      this.emitSelf();
    }
  }

  /** Host: listener feeds that carry (or will carry) our video. */
  private feedVideoCount(): number {
    let n = 0;
    for (const p of this.peers.values()) if (p.feedVideoSender) n++;
    return n;
  }

  /** scaleResolutionDownBy for the current camera on the feeds (at most 540×960). */
  private feedVideoScale(): number {
    const s = this.videoTrack?.getSettings();
    return feedVideoScale(s?.width, s?.height);
  }

  /**
   * Host: each feed's video gets an equal share of FEED_VIDEO_BUDGET between
   * the listeners (120–400 kbps) at most 540×960; again when listeners come or
   * go, or the camera changes.
   */
  private applyFeedVideo() {
    const n = this.feedVideoCount();
    if (!n) return;
    const maxBitrate = feedVideoBitrate(n);
    const scale = this.feedVideoScale();
    for (const p of this.peers.values()) {
      const sender = p.feedVideoSender;
      if (!sender) continue;
      const params = sender.getParameters();
      const enc = params.encodings?.[0];
      if (!enc || (enc.maxBitrate === maxBitrate && enc.scaleResolutionDownBy === scale)) continue;
      enc.maxBitrate = maxBitrate;
      enc.scaleResolutionDownBy = scale;
      void sender.setParameters(params).catch(() => {
        /* not supported or the link is closing: the browser's own rate control applies */
      });
    }
  }

  /** Host: the video track and encoding on each listener feed (for the E2E test and debugging). */
  feedVideo(): { track: string | null; maxBitrate?: number; scale?: number }[] {
    return [...this.peers.values()]
      .filter((p) => p.feedVideoSender)
      .map((p) => {
        const enc = p.feedVideoSender!.getParameters().encodings?.[0];
        return { track: p.feedVideoSender!.track?.id ?? null, maxBitrate: enc?.maxBitrate, scale: enc?.scaleResolutionDownBy };
      });
  }

  /** The video track on each mesh link (for the E2E test and debugging). */
  meshVideo(): (string | null)[] {
    return [...this.peers.values()].filter((p) => p.link === 'mesh' && p.pc).map((p) => p.videoSender?.track?.id ?? null);
  }

  peerViews(): PeerView[] {
    const now = Date.now();
    const views: PeerView[] = [...this.peers.values()].map((p) => {
      const connected = p.link === 'mesh' ? p.state === 'connected' : this.hostLive === null || this.hostLive.has(p.pubkey);
      return {
        pubkey: p.pubkey,
        profile: p.profile ? this.shownProfile(p.pubkey, p.profile) : this.anonymousProfile(p.pubkey),
        named: p.profile !== null,
        role: p.role,
        ...(p.muted !== undefined ? { muted: p.muted } : {}),
        link: p.link,
        state: p.state,
        retrying: p.autoRetrying && p.state !== 'connected' && p.state !== 'failed',
        stream: p.stream,
        // A feed's video is the host's camera: shown while the host says it is on.
        hasVideo: (p.link !== 'feed' || this.hostVideoHeard !== 'off') && !!p.stream?.getVideoTracks().some((t) => t.readyState === 'live' && !t.muted),
        stage: p.role === 'host' ? null : stageMemberState(this.roster.has(p.pubkey), p.claim === 'speaker', connected),
        inviteStale: false,
        placeholder: false,
      };
    });
    // Approved people we do not know (they only said hello to the host): invited, from the roster alone.
    for (const pk of this.roster.list()) {
      if (pk === this.pubkey || this.peers.has(pk)) continue;
      const name = this.mode === 'named-everyone' ? this.people?.get(personId(pk)) : undefined;
      views.push({
        pubkey: pk,
        profile: { name: name ?? this.opts.listenerLabel ?? 'Listener' },
        named: name !== undefined,
        role: 'listener',
        link: null,
        state: 'new',
        retrying: false,
        stream: null,
        hasVideo: false,
        stage: 'invited',
        inviteStale: false,
        placeholder: true,
      });
    }
    // How long each has been invited; the host's tile says "Not started yet" after INVITE_STALE_MS.
    const invited = new Set<string>();
    for (const v of views) {
      if (v.stage !== 'invited') continue;
      invited.add(v.pubkey);
      let since = this.invitedSince.get(v.pubkey);
      if (since === undefined) {
        since = now;
        this.invitedSince.set(v.pubkey, since);
        if (this.isHost) setTimeout(() => this.emit(), INVITE_STALE_MS + 50);
      }
      v.inviteStale = this.isHost && inviteStale(since, now);
    }
    for (const pk of this.invitedSince.keys()) if (!invited.has(pk)) this.invitedSince.delete(pk);
    return views;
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
        if (r.type === 'outbound-rtp') sent += r.bytesSent ?? 0;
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
    clearInterval(this.connectTimer);
    if (this.stageTimer) clearTimeout(this.stageTimer);
    if (this.statsTimer) clearInterval(this.statsTimer);
    for (const p of this.peers.values()) this.closePc(p);
    this.peers.clear();
    this.receiptsSub?.close();
    this.receiptsSub = null;
    // Give the bye a moment to reach the relays before closing sockets.
    setTimeout(() => this.pool.close(), 300);
  }
}

function bufferedLow(dc: RTCDataChannel): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      dc.removeEventListener('bufferedamountlow', done);
      dc.removeEventListener('close', done);
      resolve();
    };
    dc.addEventListener('bufferedamountlow', done);
    dc.addEventListener('close', done);
  });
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
