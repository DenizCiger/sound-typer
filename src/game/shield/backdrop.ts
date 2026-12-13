import type { TrackAnalysis } from '../../audio/analysis';
import { sample, sectionIndexAt } from '../common';
import type { ShieldChart } from './chart';

/**
 * A backdrop for each run of the song, in the Shield's flat pixel look, dim enough that
 * the spears stay what you read. Each of Shapes' themes gets a motif that plays what that part of
 * the music does, so a new part looks different, and a repeat (same theme) looks the same again:
 * - field: squares pop up on the hits and shrink away
 * - bars: the accents slam bars across, turning each time
 * - steps: a diamond band steps out from the core on every beat
 * - grid: a checkerboard, one half flashing on the downbeat, the other half on beat 3
 * - rain: every hit falls as a streak, the bright ones (hats) heavier, faster where it's intense
 * - spinner: a pair of beams turning a sixteenth of a turn every half beat while the sound holds
 * - a build (whatever its theme): diamonds closing in on the core, faster towards the drop
 * Everything is a pure function of song time (seeking needs nothing), drawn in cells around the
 * centre, so it breathes with the groove like the rest.
 */
export interface BackdropView {
  /** The border's reach and the screen's half extent, cells. */
  far: number;
  span: number;
  /** "r, g, b" */
  color: string;
  intensity: number;
}

/** Strongest alpha of a motif. */
const ALPHA = 0.24;
const POP_TIME = 0.4;
const BAR_TIME = 0.45;
const BAR_ACCENT = 0.55;
const RAIN_TIME = 2.2;
/** Hits this bright (hats, cymbals) fall as heavy drops; every hit from RAIN_MIN falls. */
const RAIN_BRIGHT = 0.45;
const RAIN_MIN = 0.2;

/** First index with arr[i] >= t. */
function lower(arr: Float32Array, t: number) {
  let a = 0, b = arr.length;
  while (a < b) { const m = (a + b) >> 1; if (arr[m] < t) a = m + 1; else b = m; }
  return a;
}

/** Dice for an onset: the same every time it's drawn. */
function hash(i: number, k: number) {
  let h = Math.imul(i ^ 0x9e3779b9, 0x85ebca6b) ^ Math.imul(k + 1, 0xc2b2ae35);
  h ^= h >>> 13;
  h = Math.imul(h, 0x27d4eb2f);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

/** Fills a diamond band between radii r0 (inside, excluded) and r1, cells. */
function diamondBand(ctx: CanvasRenderingContext2D, r0: number, r1: number) {
  for (let y = -r1; y <= r1; y++) {
    const outer = r1 - Math.abs(y);
    const inner = r0 - Math.abs(y);
    if (inner < 0) ctx.fillRect(-outer, y, 2 * outer + 1, 1);
    else {
      ctx.fillRect(-outer, y, outer - inner, 1);
      ctx.fillRect(inner + 1, y, outer - inner, 1);
    }
  }
}

export function drawBackdrop(ctx: CanvasRenderingContext2D, a: TrackAnalysis, c: ShieldChart, t: number, v: BackdropView) {
  const { far, span, color } = v;
  const style = (alpha: number) => { ctx.fillStyle = `rgba(${color}, ${Math.max(0, Math.min(1, alpha))})`; };
  const sec = c.sections[sectionIndexAt(c.sections, t)];
  const beats = a.beatTimes;
  const bi = lower(beats, t + 1e-6) - 1;
  const beatLen = bi >= 0 && bi + 1 < beats.length ? beats[bi + 1] - beats[bi] : 0.5;
  const phase = bi >= 0 ? Math.min(1, (t - beats[bi]) / beatLen) : 0;
  const level = 0.4 + 0.6 * v.intensity;

  if (sec.role === 'build') {
    // Closing in, faster and brighter towards the drop
    const k = Math.min(1, Math.max(0, (t - sec.start) / (sec.end - sec.start)));
    const speed = 0.4 + 2.6 * k * k;
    const gap = Math.max(6, Math.round(far / 3));
    const shift = ((t - sec.start) * speed * gap) % gap;
    style(ALPHA * (0.5 + 0.9 * k));
    for (let r = span * 1.5 - shift; r > 4; r -= gap) diamondBand(ctx, Math.round(r) - 2, Math.round(r));
    return;
  }

  const run = c.runs[sectionIndexAt(c.runs, t)];
  if (!run || t < run.start || t >= run.end) return;
  const on = a.onsetTimes, str = a.onsetStrength;

  switch (run.theme) {
    case 'field': {
      for (let i = Math.max(lower(on, run.start), lower(on, t - POP_TIME)); i < on.length && on[i] <= t; i++) {
        if (str[i] < 0.3) continue;
        const age = (t - on[i]) / POP_TIME;
        const size = Math.round((2 + 7 * str[i]) * (1 - age));
        if (size < 1) continue;
        const ang = hash(i, 1) * Math.PI * 2, d = far * 0.35 + hash(i, 2) * span;
        style(ALPHA * 1.4 * (1 - age) * level);
        ctx.fillRect(Math.round(Math.cos(ang) * d) - size, Math.round(Math.sin(ang) * d) - size, 2 * size, 2 * size);
      }
      break;
    }
    case 'bars': {
      for (let i = Math.max(lower(on, run.start), lower(on, t - BAR_TIME)); i < on.length && on[i] <= t; i++) {
        if (str[i] < BAR_ACCENT) continue;
        const age = (t - on[i]) / BAR_TIME;
        const thick = Math.max(1, Math.round((2 + 8 * str[i]) * (1 - age * 0.6)));
        const at = Math.round((hash(i, 3) * 2 - 1) * span * 0.8);
        style(ALPHA * 1.6 * (1 - age) * level);
        if (i & 1) ctx.fillRect(-span, at - (thick >> 1), 2 * span, thick);
        else ctx.fillRect(at - (thick >> 1), -span, thick, 2 * span);
      }
      break;
    }
    case 'steps': {
      if (bi < 0) break;
      // A band per beat of the bar, stepping outward; the downbeat's is the brightest
      const pos = a.beatInBar[bi];
      const band = Math.max(4, Math.round((span * 1.2) / 4));
      style(ALPHA * (pos === 0 ? 1.5 : 1) * (1 - 0.6 * phase) * level);
      diamondBand(ctx, Math.round(far * 0.3 + pos * band), Math.round(far * 0.3 + (pos + 1) * band) - 2);
      break;
    }
    case 'grid': {
      if (bi < 0) break;
      // Each half lights on its beat and dims through the next two
      const pos = a.beatInBar[bi];
      const half = pos < 2 ? 0 : 1;
      const since = (pos % 2) + phase;
      const cell = Math.max(4, Math.round(far / 4));
      style(ALPHA * 0.85 * Math.max(0, 1 - since / 2) * level);
      const n = Math.ceil(span / cell) + 1;
      for (let gy = -n; gy < n; gy++) for (let gx = -n; gx < n; gx++) {
        if (((gx + gy) & 1) === half) ctx.fillRect(gx * cell + 1, gy * cell + 1, cell - 2, cell - 2);
      }
      break;
    }
    case 'rain': {
      const bright = a.onsetBrightness;
      for (let i = Math.max(lower(on, run.start), lower(on, t - RAIN_TIME)); i < on.length && on[i] <= t; i++) {
        if (str[i] < RAIN_MIN) continue;
        const heavy = bright[i] >= RAIN_BRIGHT;
        const age = t - on[i];
        const fall = (0.5 + 0.9 * sample(a.level, a.fps, on[i])) * span * age;
        const x = Math.round((hash(i, 4) * 2 - 1) * span);
        const len = Math.round((heavy ? 8 : 4) + 14 * str[i]);
        style(ALPHA * (heavy ? 1.6 : 0.9) * (1 - age / RAIN_TIME) * level);
        ctx.fillRect(x, Math.round(-span + fall), heavy ? 2 : 1, len);
      }
      break;
    }
    case 'spinner': {
      // Only while the sound holds; turns in hard sixteenth steps on the half beats
      const tonal = sample(a.tonal, a.fps, t);
      if (tonal < 0.3 || bi < 0) break;
      const runBeat = lower(beats, run.start);
      const steps = 2 * (bi - runBeat) + (phase >= 0.5 ? 1 : 0);
      const ang = (steps * Math.PI) / 8 * (run.seed & 1 ? 1 : -1);
      style(ALPHA * 1.4 * Math.min(1, (tonal - 0.3) / 0.3) * level);
      const dx = Math.cos(ang), dy = Math.sin(ang);
      // Steps of two cells with 2×2 dots: overlapping dots would stack their alpha
      for (let d = far * 0.5; d < span * 1.5; d += 2) {
        for (const sgn of [1, -1]) ctx.fillRect(Math.round(sgn * dx * d) - 1, Math.round(sgn * dy * d) - 1, 2, 2);
      }
      break;
    }
  }
}
