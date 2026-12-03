// Call engine: Nostr signalling + WebRTC mesh between voice participants.
import { finalizeEvent, generateSecretKey, getPublicKey, verifyEvent } from 'nostr-tools/pure';
import type { Event } from 'nostr-tools/core';
import { RelayPool, type RelayStatus } from './relays';
import { SIGNAL_KIND, decryptSignal, encryptSignal, type RoomKeys } from './room';
import {
  EventDeduper,
  effectiveRole,
  isOfferer,
  isPolite,
  joinsVoiceMesh,
  parseSignal,
  withinReplayWindow,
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

export type PeerState = 'new' | 'connecting' | 'connected' | 'failed';

export interface PeerView {
  pubkey: string;
  profile: Profile;
  role: Role;
  state: PeerState;
  stream: MediaStream | null;
  hasVideo: boolean;
}

export interface CallOptions {
  keys: RoomKeys;
  hostPubkey: string;
  /** our per-call secret key; generated if absent */
  secretKey?: Uint8Array;
  profile: Profile;
  role: Role;
  relays: string[];
  localStream: MediaStream;
  iceServers?: RTCIceServer[];
}

export interface CallEvents {
  onPeersChanged(peers: PeerView[]): void;
  onRelayStatus(statuses: { url: string; status: RelayStatus }[]): void;
}

interface Peer {
  pubkey: string;
  profile: Profile;
  role: Role;
  lastSeen: number;
  pc: RTCPeerConnection | null;
  polite: boolean;
  makingOffer: boolean;
  ignoreOffer: boolean;
  pendingIce: RTCIceCandidateInit[];
  stream: MediaStream | null;
  state: PeerState;
  connectTimer: ReturnType<typeof setTimeout> | null;
  videoSender: RTCRtpSender | null;
}

export class Call {
  readonly pubkey: string;
  private sk: Uint8Array;
  private peers = new Map<string, Peer>();
  private deduper = new EventDeduper();
  private pool: RelayPool;
  private helloTimer: ReturnType<typeof setInterval>;
  private sweepTimer: ReturnType<typeof setInterval>;
  private videoTrack: MediaStreamTrack | null = null;
  private left = false;
  private readonly startedAt = Math.floor(Date.now() / 1000);

  constructor(private opts: CallOptions, private events: CallEvents) {
    this.sk = opts.secretKey ?? generateSecretKey();
    this.pubkey = getPublicKey(this.sk);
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
    );
    this.helloTimer = setInterval(() => this.sendHello(), HELLO_INTERVAL_MS);
    this.sweepTimer = setInterval(() => this.sweep(), 5_000);
  }

  get role(): Role {
    return this.opts.role;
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

  private sendHello() {
    if (this.left) return;
    this.send({ type: 'hello', role: this.opts.role });
  }

  private send(m: Omit<SignalMessage, 'v' | 'from' | 'profile' | 'ts'>) {
    const full: SignalMessage = { v: 1, from: this.pubkey, profile: this.opts.profile, ts: Date.now(), ...m };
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
    if (m.to !== undefined && m.to !== this.pubkey) return;
    this.handle(m).catch((e) => console.warn('signal error', m.type, e));
  }

  private async handle(m: SignalMessage) {
    if (m.type === 'bye') {
      this.dropPeer(m.from);
      return;
    }
    let peer = this.peers.get(m.from);
    if (!peer) {
      // Only hello or an offer introduces a new participant.
      if (m.type !== 'hello' && m.type !== 'offer') return;
      peer = this.addPeer(m);
      // Answer a newcomer's hello right away so it learns about us fast.
      if (m.type === 'hello') this.helloSoon();
    }
    peer.lastSeen = Date.now();
    peer.profile = m.profile;
    if (m.type === 'hello') {
      const role = effectiveRole(m.role, m.from, this.opts.hostPubkey);
      if (role !== peer.role) {
        peer.role = role;
        this.updateMeshLink(peer);
      } else if (m.to === this.pubkey && peer.state !== 'connected' && isOfferer(this.pubkey, peer.pubkey)) {
        // The other side pressed Retry: rebuild the link from our side.
        this.closePc(peer);
        this.createPc(peer);
      }
      this.emit();
      return;
    }
    if (!joinsVoiceMesh(this.opts.role, peer.role) && m.type !== 'offer') return;
    if (m.type === 'offer' || m.type === 'answer') await this.onDescription(peer, m);
    else if (m.type === 'ice') await this.onIce(peer, m.candidate ?? null);
  }

  private addPeer(m: SignalMessage): Peer {
    const peer: Peer = {
      pubkey: m.from,
      profile: m.profile,
      // An offer without a prior hello: assume speaker until the hello arrives.
      role: effectiveRole(m.type === 'hello' ? m.role : 'speaker', m.from, this.opts.hostPubkey),
      lastSeen: Date.now(),
      pc: null,
      polite: isPolite(this.pubkey, m.from),
      makingOffer: false,
      ignoreOffer: false,
      pendingIce: [],
      stream: null,
      state: 'new',
      connectTimer: null,
      videoSender: null,
    };
    this.peers.set(m.from, peer);
    this.updateMeshLink(peer);
    return peer;
  }

  /** Opens or closes the voice link to a peer depending on both roles. */
  private updateMeshLink(peer: Peer) {
    const wanted = joinsVoiceMesh(this.opts.role, peer.role);
    if (wanted && !peer.pc && isOfferer(this.pubkey, peer.pubkey)) {
      this.createPc(peer);
    } else if (!wanted && peer.pc) {
      this.closePc(peer);
    }
  }

  private createPc(peer: Peer): RTCPeerConnection {
    const pc = new RTCPeerConnection({ iceServers: this.opts.iceServers ?? STUN_SERVERS });
    peer.pc = pc;
    peer.state = 'connecting';
    peer.stream = new MediaStream();
    for (const track of this.opts.localStream.getAudioTracks()) pc.addTrack(track, this.opts.localStream);
    if (this.videoTrack) peer.videoSender = pc.addTrack(this.videoTrack, this.opts.localStream);

    pc.ontrack = (e) => {
      const stream = peer.stream!;
      if (!stream.getTracks().includes(e.track)) stream.addTrack(e.track);
      e.track.onunmute = () => this.emit();
      e.track.onmute = () => this.emit();
      e.track.onended = () => {
        stream.removeTrack(e.track);
        this.emit();
      };
      this.emit();
    };
    pc.onicecandidate = (e) => {
      this.send({ type: 'ice', to: peer.pubkey, candidate: e.candidate ? e.candidate.toJSON() : null });
    };
    pc.onnegotiationneeded = async () => {
      try {
        peer.makingOffer = true;
        await pc.setLocalDescription();
        this.send({ type: 'offer', to: peer.pubkey, sdp: pc.localDescription!.sdp });
      } catch (e) {
        console.warn('negotiation failed', e);
      } finally {
        peer.makingOffer = false;
      }
    };
    pc.onconnectionstatechange = () => {
      const s = pc.connectionState;
      if (s === 'connected') {
        peer.state = 'connected';
        if (peer.connectTimer) clearTimeout(peer.connectTimer);
        peer.connectTimer = null;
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
    peer.pc?.close();
    peer.pc = null;
    peer.stream = null;
    peer.videoSender = null;
    peer.pendingIce = [];
    peer.state = 'new';
  }

  // Perfect Negotiation (https://w3c.github.io/webrtc-pc/#perfect-negotiation-example)
  private async onDescription(peer: Peer, m: SignalMessage) {
    if (m.type === 'offer' && !joinsVoiceMesh(this.opts.role, peer.role)) return;
    const pc = peer.pc ?? this.createPc(peer);
    const description: RTCSessionDescriptionInit = { type: m.type as 'offer' | 'answer', sdp: m.sdp };
    const offerCollision = description.type === 'offer' && (peer.makingOffer || pc.signalingState !== 'stable');
    peer.ignoreOffer = !peer.polite && offerCollision;
    if (peer.ignoreOffer) return;
    if (description.type === 'answer' && pc.signalingState !== 'have-local-offer') return;
    await pc.setRemoteDescription(description);
    for (const c of peer.pendingIce.splice(0)) await this.addIce(pc, peer, c);
    if (description.type === 'offer') {
      await pc.setLocalDescription();
      this.send({ type: 'answer', to: peer.pubkey, sdp: pc.localDescription!.sdp });
    }
  }

  private async onIce(peer: Peer, candidate: RTCIceCandidateInit | null) {
    const pc = peer.pc;
    if (!pc || !candidate) return;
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
    this.emit();
  }

  private sweep() {
    const now = Date.now();
    for (const p of this.peers.values()) {
      if (now - p.lastSeen > PEER_TIMEOUT_MS) this.dropPeer(p.pubkey);
    }
    this.deduper.prune(now);
  }

  /** Reconnect to a peer that failed (e.g. after a network change). */
  retry(pubkey: string) {
    const peer = this.peers.get(pubkey);
    if (!peer) return;
    this.closePc(peer);
    if (isOfferer(this.pubkey, peer.pubkey)) this.createPc(peer);
    else this.send({ type: 'hello', to: peer.pubkey, role: this.opts.role });
    this.emit();
  }

  setMuted(muted: boolean) {
    for (const t of this.opts.localStream.getAudioTracks()) t.enabled = !muted;
  }

  /** Adds or removes our camera track on every voice link (renegotiates). */
  setVideoTrack(track: MediaStreamTrack | null) {
    const old = this.videoTrack;
    if (old) this.opts.localStream.removeTrack(old);
    this.videoTrack = track;
    if (track) this.opts.localStream.addTrack(track);
    for (const peer of this.peers.values()) {
      const pc = peer.pc;
      if (!pc || pc.connectionState === 'closed') continue;
      if (peer.videoSender) {
        pc.removeTrack(peer.videoSender);
        peer.videoSender = null;
      }
      if (track) peer.videoSender = pc.addTrack(track, this.opts.localStream);
    }
  }

  peerViews(): PeerView[] {
    return [...this.peers.values()].map((p) => ({
      pubkey: p.pubkey,
      profile: p.profile,
      role: p.role,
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

  private emit() {
    if (!this.left) this.events.onPeersChanged(this.peerViews());
  }

  leave() {
    if (this.left) return;
    this.send({ type: 'bye' });
    this.left = true;
    clearInterval(this.helloTimer);
    clearInterval(this.sweepTimer);
    for (const p of this.peers.values()) this.closePc(p);
    this.peers.clear();
    // Give the bye a moment to reach the relays before closing sockets.
    setTimeout(() => this.pool.close(), 300);
  }
}
