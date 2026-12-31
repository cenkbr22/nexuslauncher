import { resolveSidecarUrl } from "./fortniteShaders";
import type { EmoteSoundTrack } from "./types";

interface DecodedTrack {
  mainBuf: AudioBuffer | null;
  loopBuf: AudioBuffer | null;
  startTime: number;
  loop: boolean;
  volume: number;
}

interface ActiveSourceNode {
  src: AudioBufferSourceNode;
  gain: GainNode;
}

export class EmoteAudioPlayer {
  private ctx: AudioContext | null = null;
  private masterGain: GainNode | null = null;
  private bufferCache = new Map<string, AudioBuffer>();
  private activeNodes: ActiveSourceNode[] = [];
  private playToken = 0;
  private muted = false;
  private masterVolume = 0.4;

  private ensureContext(): AudioContext | null {
    if (!this.ctx) {
      const Ctx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext })
          .webkitAudioContext;
      if (Ctx) this.ctx = new Ctx();
    }
    if (this.ctx && !this.masterGain) {
      this.masterGain = this.ctx.createGain();
      this.masterGain.gain.value = this.muted ? 0 : this.masterVolume;
      this.masterGain.connect(this.ctx.destination);
    }
    if (this.ctx && this.ctx.state === "suspended") {
      this.ctx.resume().catch(() => {});
    }
    return this.ctx;
  }

  public setMuted(muted: boolean): void {
    this.muted = muted;
    if (this.masterGain && this.ctx) {
      this.masterGain.gain.setTargetAtTime(
        muted ? 0 : this.masterVolume,
        this.ctx.currentTime,
        0.02
      );
    }
  }

  public setVolume(volume: number): void {
    this.masterVolume = Math.max(0, Math.min(1, volume));
    if (this.masterGain && this.ctx && !this.muted) {
      this.masterGain.gain.setTargetAtTime(
        this.masterVolume,
        this.ctx.currentTime,
        0.02
      );
    }
  }

  private async loadBuffer(url: string): Promise<AudioBuffer | null> {
    const cached = this.bufferCache.get(url);
    if (cached) return cached;
    const ctx = this.ensureContext();
    if (!ctx) return null;
    try {
      const res = await fetch(url);
      if (!res.ok) return null;
      const arr = await res.arrayBuffer();
      const buf = await ctx.decodeAudioData(arr);
      if (this.bufferCache.size > 24) {
        const oldest = this.bufferCache.keys().next().value;
        if (oldest) this.bufferCache.delete(oldest);
      }
      this.bufferCache.set(url, buf);
      return buf;
    } catch {
      return null;
    }
  }

  public async prepareTracks(
    tracks: EmoteSoundTrack[] | undefined,
    baseUrl: string
  ): Promise<DecodedTrack[]> {
    if (!Array.isArray(tracks) || tracks.length === 0) return [];
    const results = await Promise.all(
      tracks.map(async (tr): Promise<DecodedTrack | null> => {
        const chosenRel =
          Array.isArray(tr.variants) && tr.variants.length > 0
            ? tr.variants[Math.floor(Math.random() * tr.variants.length)]
            : tr.url;
        const mainUrl = resolveSidecarUrl(baseUrl, chosenRel);
        const loopUrl = resolveSidecarUrl(baseUrl, tr.loopUrl);

        const [mainBuf, loopBuf] = await Promise.all([
          mainUrl ? this.loadBuffer(mainUrl) : null,
          loopUrl ? this.loadBuffer(loopUrl) : null,
        ]);
        if (!mainBuf && !loopBuf) return null;
        return {
          mainBuf,
          loopBuf,
          startTime: Math.max(0, Number(tr.startTime) || 0),
          loop: Boolean(tr.loop),
          volume:
            typeof tr.volume === "number"
              ? tr.volume
              : tr.isFoley
              ? 0.55
              : 0.78,
        };
      })
    );
    return results.filter((x): x is DecodedTrack => x !== null);
  }

  public startPrepared(decodedTracks: DecodedTrack[]): void {
    this.stop(0.05);
    const myToken = ++this.playToken;
    if (decodedTracks.length === 0) return;

    const ctx = this.ensureContext();
    if (!ctx || !this.masterGain || myToken !== this.playToken) return;

    const t0 = ctx.currentTime + 0.015;
    const started: ActiveSourceNode[] = [];

    for (const tr of decodedTracks) {
      if (tr.mainBuf && tr.loopBuf) {
        // Sample-accurate intro -> seamless loop transition
        const gIntro = ctx.createGain();
        gIntro.gain.value = tr.volume;
        gIntro.connect(this.masterGain);
        const sIntro = ctx.createBufferSource();
        sIntro.buffer = tr.mainBuf;
        sIntro.loop = false;
        sIntro.connect(gIntro);
        sIntro.start(t0 + tr.startTime);
        started.push({ src: sIntro, gain: gIntro });

        const gLoop = ctx.createGain();
        gLoop.gain.value = tr.volume;
        gLoop.connect(this.masterGain);
        const sLoop = ctx.createBufferSource();
        sLoop.buffer = tr.loopBuf;
        sLoop.loop = true;
        sLoop.connect(gLoop);
        sLoop.start(t0 + tr.startTime + tr.mainBuf.duration);
        started.push({ src: sLoop, gain: gLoop });
      } else {
        const buf = tr.mainBuf || tr.loopBuf;
        if (!buf) continue;
        const g = ctx.createGain();
        g.gain.value = tr.volume;
        g.connect(this.masterGain);
        const s = ctx.createBufferSource();
        s.buffer = buf;
        s.loop = tr.loop;
        s.connect(g);
        s.start(t0 + tr.startTime);
        started.push({ src: s, gain: g });
      }
    }

    this.activeNodes = started;
  }

  public async playOneShot(
    track: EmoteSoundTrack | null | undefined,
    baseUrl: string
  ): Promise<void> {
    if (!track || this.muted) return;
    const chosenRel =
      Array.isArray(track.variants) && track.variants.length > 0
        ? track.variants[Math.floor(Math.random() * track.variants.length)]
        : track.url;
    const url = resolveSidecarUrl(baseUrl, chosenRel);
    if (!url) return;
    const buf = await this.loadBuffer(url);
    const ctx = this.ensureContext();
    if (!buf || !ctx || !this.masterGain || this.muted) return;
    try {
      const src = ctx.createBufferSource();
      src.buffer = buf;
      const gain = ctx.createGain();
      gain.gain.value =
        typeof track.volume === "number" ? track.volume : 0.72;
      src.connect(gain);
      gain.connect(this.masterGain);
      src.start(ctx.currentTime);
    } catch {
      // ignore playback interruption
    }
  }

  public stop(fadeSec = 0.08): void {
    this.playToken++;
    const nodes = this.activeNodes;
    this.activeNodes = [];
    if (nodes.length === 0) return;
    const now = this.ctx ? this.ctx.currentTime : 0;
    for (const item of nodes) {
      try {
        if (this.ctx && fadeSec > 0.005) {
          item.gain.gain.cancelScheduledValues(now);
          item.gain.gain.setValueAtTime(item.gain.gain.value, now);
          item.gain.gain.linearRampToValueAtTime(0.0001, now + fadeSec);
          item.src.stop(now + fadeSec + 0.02);
        } else {
          item.src.stop();
        }
      } catch {
        // already stopped
      }
    }
  }

  public dispose(): void {
    this.stop(0);
    this.bufferCache.clear();
    if (this.ctx) {
      try {
        void this.ctx.close();
      } catch {
        // ignore
      }
      this.ctx = null;
      this.masterGain = null;
    }
  }
}
