// Speaking indicator: RMS level of a stream's audio via a WebAudio analyser.

const SPEAKING_RMS = 0.02;
const HOLD_MS = 300;

export class SpeakingMeter {
  private source: MediaStreamAudioSourceNode | null = null;
  private analyser: AnalyserNode;
  private buf: Float32Array<ArrayBuffer>;
  private lastLoud = 0;
  private trackId: string | null = null;

  constructor(private ctx: AudioContext, private stream: MediaStream) {
    this.analyser = ctx.createAnalyser();
    this.analyser.fftSize = 512;
    this.buf = new Float32Array(this.analyser.fftSize);
    this.refresh();
  }

  /** (Re)attach when the stream's audio track appears or changes. */
  refresh() {
    const track = this.stream.getAudioTracks()[0];
    if (!track || track.id === this.trackId || this.ctx.state === 'closed') return;
    this.source?.disconnect();
    this.trackId = track.id;
    this.source = this.ctx.createMediaStreamSource(new MediaStream([track]));
    this.source.connect(this.analyser);
  }

  isSpeaking(): boolean {
    if (!this.source) return false;
    this.analyser.getFloatTimeDomainData(this.buf);
    let sum = 0;
    for (const v of this.buf) sum += v * v;
    const rms = Math.sqrt(sum / this.buf.length);
    const now = performance.now();
    if (rms > SPEAKING_RMS) this.lastLoud = now;
    return now - this.lastLoud < HOLD_MS;
  }

  stop() {
    this.source?.disconnect();
    this.source = null;
  }
}
