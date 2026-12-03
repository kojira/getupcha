// Host-side mix for listeners: the host's mic + every speaker's remote audio,
// summed by WebAudio into one track that is fanned out to each listener.

export class Mixer {
  private dest: MediaStreamAudioDestinationNode;
  private sources = new Map<string, { trackId: string; node: MediaStreamAudioSourceNode }>();

  constructor(private ctx: AudioContext) {
    this.dest = ctx.createMediaStreamDestination();
  }

  /** The mixed stream; its single audio track is what listeners receive. */
  get stream(): MediaStream {
    return this.dest.stream;
  }

  get track(): MediaStreamTrack {
    return this.dest.stream.getAudioTracks()[0];
  }

  /** Adds (or replaces) the audio of `key`; no-op if the same track is already mixed. */
  set(key: string, track: MediaStreamTrack) {
    const cur = this.sources.get(key);
    if (cur?.trackId === track.id || this.ctx.state === 'closed') return;
    cur?.node.disconnect();
    const node = this.ctx.createMediaStreamSource(new MediaStream([track]));
    node.connect(this.dest);
    this.sources.set(key, { trackId: track.id, node });
  }

  remove(key: string) {
    this.sources.get(key)?.node.disconnect();
    this.sources.delete(key);
  }

  keys(): string[] {
    return [...this.sources.keys()];
  }
}
