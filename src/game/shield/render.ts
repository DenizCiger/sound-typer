import { PRINT_CHROMA, PRINT_FPS, PRINT_SIZE, type TrackAnalysis } from '../../audio/analysis';
import type { Hit } from '../../audio/driver';
import { HealthPips, prepareCanvas, sectionIndexAt, Shake, SHAKE_MAX_PX } from '../common';
import { drawLyrics } from '../lyrics';
import type { EffectSettings } from '../types';
import { SPEED_STAGES } from '../wave/chart';
import { STAGE_COLORS } from '../wave/render';
import { borderAt, flightDist, localTime, restAt, SHIELD_R, sideAngle, spearPose, type Spear, type Voice } from './chart';
import { drawBackdrop } from './backdrop';
import type { ShieldSim, ShieldStep } from './sim';

/**
 * Chunky pixel look: everything is flat rectangles on a grid of CELL world units, sprites only
 * ever turn by quarters, and nothing glows, so effects flash hard instead. Everything here moves
 * with the music: the arena nods, sways and breathes on the beat grid (the groove), a backdrop per
 * run plays what that part of the music does (`backdrop.ts`), the song's bands grow off the border,
 * kicks send shockwaves out of the core, the border and the screen pump on kicks, spears in flight
 * flash on hits, the dust rushes with the intensity and jumps on the beats, the lanes crawl one
 * step per beat, blocks lurch the camera, parried spears fly back out, and a rest stops it all.
 */
/** Seconds a parried spear takes back out to the border. */
const RICO_TIME = 0.2;
/** Kicks this strong send a shockwave out of the core. */
const WAVE_KICK = 0.35;
const WAVE_TIME = 0.55;
const BANDS = PRINT_SIZE - PRINT_CHROMA;
/** Longest band bar off the border, share of its reach. */
const BAND_LEN = 0.3;

/**
 * The groove: the arena moves on the beat grid, not only on detected hits, so it nods along
 * steadily even where the detector is unsure. How far it nods down (screen px), sways side to side
 * (px, the far end on each beat) and breathes (share of its size), at full intensity.
 */
const NOD = 9;
const SWAY = 7;
const BREATHE = 0.07;
/** A beat with a hit this close to it lands harder. */
const BEAT_SNAP = 0.07;
/** How much harder a bar's downbeat lands. */
const DOWNBEAT = 1.5;

/** How far each band of the song gets at most, so the bars span their range. */
const bandPeaks = new WeakMap<TrackAnalysis, Float32Array>();
function bandLevels(a: TrackAnalysis, t: number, out: Float32Array) {
  let peak = bandPeaks.get(a);
  if (!peak) {
    peak = new Float32Array(BANDS);
    for (let o = 0; o < a.print.length; o += PRINT_SIZE) for (let b = 0; b < BANDS; b++) peak[b] = Math.max(peak[b], a.print[o + PRINT_CHROMA + b]);
    bandPeaks.set(a, peak);
  }
  const n = a.print.length / PRINT_SIZE;
  const f = Math.max(0, Math.min(n - 1.001, t * PRINT_FPS));
  const i = Math.floor(f), k = f - i;
  for (let b = 0; b < BANDS; b++) {
    const v = a.print[i * PRINT_SIZE + PRINT_CHROMA + b] * (1 - k) + a.print[(i + 1) * PRINT_SIZE + PRINT_CHROMA + b] * k;
    // Most of a band's range is its floor: show what's above it
    out[b] = Math.max(0, (v / Math.max(1e-6, peak[b]) - 0.45) / 0.55);
  }
}

interface Ricochet { side: number; voice: Voice; heavy: boolean; color: string; age: number }
interface Ring { r: number; speed: number; age: number; life: number; color: string; alpha: number }

const CELL = 0.75;
const BG = '#000';
const INK = '255, 255, 255';
const HEAVY = '255, 48, 72';
const REVERSE = '255, 190, 30';
const LANCE = '40, 220, 190';
/** Sparks per second off a lance being held. */
const HOLD_SPARKS = 40;
const BLAST_TIME = 0.16;
/** Where the border's tips sit on the screen, share of the shorter side from the centre. */
const BORDER_SCREEN = 0.46;
const TOAST_TIME = 1.2;
const DUST = 70;
/** How hard a block lurches the camera, screen pixels, by what it played. */
const LURCH: Record<Voice, number> = { kick: 6, snare: 4, hat: 1.5 };
const LURCH_HEAVY = 12;

interface Run { x: number; y: number; w: number }
interface Sprite { len: number; runs: Run[] }

/** A sprite from rows of text, tip at x = 0 pointing at the centre, the middle row on the axis. */
function sprite(rows: string[]): Sprite {
  const runs: Run[] = [];
  const mid = (rows.length - 1) / 2;
  rows.forEach((row, r) => {
    for (const m of row.matchAll(/#+/g)) runs.push({ x: m.index, y: r - mid, w: m[0].length });
  });
  return { len: rows[0].length, runs };
}

/** What you see is what you hear: a blunt kick, a snare spear, a thin hat dart. */
const SPRITES: Record<Voice, Sprite> = {
  kick: sprite([
    '..###.....',
    '.####.....',
    '##########',
    '##########',
    '##########',
    '.####.....',
    '..###.....',
  ]),
  snare: sprite([
    '..#.......',
    '.##.......',
    '##########',
    '.##.......',
    '..#.......',
  ]),
  hat: sprite([
    '.#.....',
    '#######',
    '.#.....',
  ]),
};

const HEAVY_SPRITE = sprite([
  '.......###..........##',
  '.....#####..........##',
  '...#######..........##',
  '.#########.....#######',
  '######################',
  '######################',
  '######################',
  '.#########.....#######',
  '...#######..........##',
  '.....#####..........##',
  '.......###..........##',
]);

const colorOf = (s: Spear) => (s.kind === 'lance' ? LANCE : s.kind === 'reverse' ? REVERSE : s.heavy ? HEAVY : INK);

/** The quarter turn taking +x onto an angle. */
const quarterOf = (angle: number) => ((Math.round(angle / (Math.PI / 2)) % 4) + 4) % 4;
const COS = [1, 0, -1, 0];
const SIN = [0, 1, 0, -1];

interface Particle { x: number; y: number; vx: number; vy: number; life: number; color: string; size: number }

export class ShieldRenderer {
  private particles: Particle[] = [];
  private shake = new Shake();
  private pips = new HealthPips();
  private blockFlash = 0;
  private blockColor = INK;
  private hurtFlash = 0;
  private screenFlash = 0;
  private thump = 0;
  private flash = 0;
  private holding = false;
  private holdSparks = 0;
  /** Lane lit up by a heavy spear landing. */
  private blast: { side: number; left: number } | null = null;
  /** Speed stage; -1 until the first step. */
  private stage = -1;
  /** The border's reach, world units; the camera follows it. */
  private border = 34;
  private view = 1;
  private color = STAGE_COLORS[0];
  /** The colour of what this part of the song does, for the screen's wash. */
  private wash = STAGE_COLORS[0];
  private stageFlash = 0;
  private toast: { text: string; color: string; age: number } | null = null;
  private intensity = 0;
  /** Each lane's flash: a block on it. */
  private lanes = [0, 0, 0, 0];
  /** Camera lurch from blocks, screen pixels. */
  private lurchX = 0;
  private lurchY = 0;
  private resting = false;
  /** How far the dust has rushed out, in screen-lengths. */
  private rush = 0;
  private ricochets: Ricochet[] = [];
  private rings: Ring[] = [];
  private parryFlash = 0;
  /** The current beat's push, 0..~1.5, its index, and how far through it the music is. */
  private groove = 0;
  private beatIndex = 0;
  private beatPhase = 0;
  /** How hard each beat of the chart lands, from the hits on it. */
  private accents: { chart: unknown; a: Float32Array } | null = null;
  private bands = new Float32Array(BANDS);
  private shownBands = new Float32Array(BANDS);

  reset() {
    this.particles = [];
    this.shake = new Shake();
    this.pips.reset();
    this.blockFlash = 0;
    this.hurtFlash = 0;
    this.screenFlash = 0;
    this.thump = 0;
    this.flash = 0;
    this.holding = false;
    this.holdSparks = 0;
    this.blast = null;
    this.stage = -1;
    this.stageFlash = 0;
    this.toast = null;
    this.lanes.fill(0);
    this.lurchX = 0;
    this.lurchY = 0;
    this.resting = false;
    this.ricochets = [];
    this.rings = [];
    this.parryFlash = 0;
    this.groove = 0;
    this.shownBands.fill(0);
  }

  /** Per beat, the strongest hit on it (0 if none). */
  private beatAccents(sim: ShieldSim) {
    if (this.accents?.chart === sim.chart) return this.accents.a;
    const { beatTimes: beats, onsetTimes: on, onsetStrength: str } = sim.analysis;
    const a = new Float32Array(beats.length);
    let j = 0;
    for (let i = 0; i < beats.length; i++) {
      while (j < on.length && on[j] < beats[i] - BEAT_SNAP) j++;
      for (let k = j; k < on.length && on[k] <= beats[i] + BEAT_SNAP; k++) a[i] = Math.max(a[i], str[k]);
    }
    this.accents = { chart: sim.chart, a };
    return a;
  }

  /** Where the music is on the beat grid, and how hard the current beat pushes. */
  private stepGroove(sim: ShieldSim, t: number) {
    const beats = sim.analysis.beatTimes;
    let a = 0, b = beats.length;
    while (a < b) { const m = (a + b) >> 1; if (beats[m] <= t) a = m + 1; else b = m; }
    const i = a - 1;
    if (i < 0 || i + 1 >= beats.length || this.resting) { this.groove = 0; return; }
    this.beatIndex = i;
    this.beatPhase = (t - beats[i]) / (beats[i + 1] - beats[i]);
    const acc = this.beatAccents(sim)[i];
    // Every beat nods a little once the music has some drive; hits on it, and the downbeat, harder
    const push = (0.35 + 0.65 * acc) * (sim.analysis.beatInBar[i] === 0 ? DOWNBEAT : 1) * (0.25 + 0.75 * this.intensity);
    this.groove = push * (1 - this.beatPhase) ** 3;
  }

  /** Sparks flying off the shield on a side. */
  private sparks(side: number, n: number, color: string, speed: number, size = 1) {
    const angle = sideAngle(side);
    const x = Math.cos(angle) * SHIELD_R, y = Math.sin(angle) * SHIELD_R;
    for (let i = 0; i < n; i++) {
      const a = angle + (Math.random() - 0.5) * 2;
      const v = speed * (0.3 + Math.random() * 0.7);
      this.particles.push({ x, y, vx: Math.cos(a) * v, vy: Math.sin(a) * v, life: 0.15 + Math.random() * 0.2, color, size });
    }
  }

  update(sim: ShieldSim, res: ShieldStep, hits: Hit[], dt: number, fx: EffectSettings) {
    const c = sim.chart;
    const t = sim.position;
    for (const h of hits) {
      if (fx.screenshake && h.strength >= fx.shakeThreshold) {
        this.shake.kick(SHAKE_MAX_PX * 0.4 * fx.screenshakeMultiplier * Math.pow(h.strength, 1.5) * (0.5 + 0.5 * h.lowness));
      }
      if (h.lowness > 0.5) this.thump = Math.max(this.thump, h.strength);
      this.flash = Math.max(this.flash, h.strength);
      // Hits under a held note rattle the shield
      if (this.holding) this.sparks(sim.side, 3 + Math.round(6 * h.strength), LANCE, 45);
      // The kicks send shockwaves out of the core
      if (h.lowness > 0.5 && h.strength >= WAVE_KICK) {
        this.rings.push({ r: SHIELD_R * 0.5, speed: (this.border * 1.7) / WAVE_TIME, age: 0, life: WAVE_TIME, color: this.wash, alpha: 0.25 + 0.5 * h.strength });
      }
    }
    // Parried: right on the beat, the spear goes back where it came from
    for (const s of res.parries) {
      this.ricochets.push({ side: s.side, voice: s.voice, heavy: s.heavy, color: colorOf(s), age: 0 });
      this.parryFlash = 1;
      this.rings.push({ r: SHIELD_R, speed: 120, age: 0, life: 0.18, color: INK, alpha: 0.9 });
      if (fx.screenshake) this.shake.kick(SHAKE_MAX_PX * (s.heavy ? 0.8 : 0.35) * fx.screenshakeMultiplier);
    }

    for (const s of res.blocks) {
      const color = colorOf(s);
      this.blockFlash = 1;
      this.blockColor = color;
      this.lanes[s.side] = 1;
      if (fx.screenshake) {
        // Knocked back along the spear's way in
        const a = sideAngle(s.side);
        const push = (s.heavy ? LURCH_HEAVY : LURCH[s.voice]) * fx.screenshakeMultiplier;
        this.lurchX -= Math.cos(a) * push;
        this.lurchY -= Math.sin(a) * push;
      }
      if (s.heavy) {
        this.sparks(s.side, 34, HEAVY, 110, 2);
        this.blast = { side: s.side, left: BLAST_TIME };
        this.screenFlash = 1;
        if (fx.screenshake) this.shake.kick(SHAKE_MAX_PX * 1.6 * fx.screenshakeMultiplier);
      } else {
        this.sparks(s.side, s.voice === 'hat' ? 3 : 8, color, 45);
      }
    }
    if (res.hit !== null) {
      this.hurtFlash = 1;
      this.sparks(res.hit, 24, HEAVY, 70);
      if (fx.screenshake) this.shake.kick(SHAKE_MAX_PX * 1.3 * fx.screenshakeMultiplier);
    }
    this.holding = res.holding;
    if (this.holding) {
      this.holdSparks += dt * HOLD_SPARKS;
      const n = Math.floor(this.holdSparks);
      this.holdSparks -= n;
      if (n > 0) this.sparks(sim.side, n, LANCE, 35);
    }

    const resting = restAt(c.rests, t);
    // Back from a rest: everything comes on at once
    if (this.resting && !resting && !res.jumped) this.screenFlash = 1;
    this.resting = resting;

    // Speed changes: the border and the camera open up or close in, and the colour changes at once
    const { stage } = c.parts[sectionIndexAt(c.parts, t)];
    const sec = c.sections[sectionIndexAt(c.sections, t)];
    if (stage !== this.stage) {
      // Only announce changes that were played through, not ones from seeking
      if (this.stage >= 0 && !res.jumped) {
        this.toast = { text: `${stage > this.stage ? 'FASTER' : 'SLOWER'}  ${SPEED_STAGES[stage]}×`, color: STAGE_COLORS[stage], age: 0 };
        this.stageFlash = 1;
      }
      if (this.stage < 0) this.border = borderAt(c, t);
      this.stage = stage;
    }
    // A build wears its own colour, and tightens; the drop after it bursts open at once
    this.color = sec.role === 'build' ? sec.color : STAGE_COLORS[stage];
    this.wash = sec.color;
    const reach = borderAt(c, t);
    if (res.jumped) this.border = reach;
    this.border += (reach - this.border) * (1 - Math.exp(-dt / (reach > this.border ? 0.06 : 0.25)));
    this.view = 1 + ((BORDER_SCREEN * 100) / this.border - 1) * fx.cameraZoom;
    if (this.toast) {
      this.toast.age += dt;
      if (this.toast.age >= TOAST_TIME) this.toast = null;
    }

    const target = sim.intensityAt(t);
    this.intensity += (target - this.intensity) * (1 - Math.exp(-dt / (target > this.intensity ? 0.08 : 0.35)));
    this.stepGroove(sim, t);
    // The dust jumps out on every beat
    if (!resting) this.rush += dt * (0.04 + 0.5 * this.intensity + 1.2 * this.groove);

    const decay = (v: number, tau: number) => v * Math.exp(-dt / tau);
    this.stageFlash = decay(this.stageFlash, 0.15);
    this.flash = decay(this.flash, 0.12);
    this.blockFlash = decay(this.blockFlash, 0.07);
    this.hurtFlash = decay(this.hurtFlash, 0.2);
    this.screenFlash = decay(this.screenFlash, 0.05);
    this.thump = decay(this.thump, 0.1);
    this.lurchX = decay(this.lurchX, 0.05);
    this.lurchY = decay(this.lurchY, 0.05);
    for (let i = 0; i < 4; i++) {
      this.lanes[i] = decay(this.lanes[i], 0.07);
    }
    if (this.blast) {
      this.blast.left -= dt;
      if (this.blast.left <= 0) this.blast = null;
    }
    this.parryFlash = decay(this.parryFlash, 0.08);
    for (const r of this.ricochets) {
      const was = r.age;
      r.age += dt;
      // It bursts on the border
      if (was < RICO_TIME && r.age >= RICO_TIME) {
        const a = sideAngle(r.side);
        const x = Math.cos(a) * this.border, y = Math.sin(a) * this.border;
        const n = r.heavy ? 40 : r.voice === 'hat' ? 8 : 16;
        for (let i = 0; i < n; i++) {
          const ang = (i / n) * Math.PI * 2;
          const v = (r.heavy ? 90 : 55) * (0.6 + 0.4 * Math.random());
          this.particles.push({ x, y, vx: Math.cos(ang) * v, vy: Math.sin(ang) * v, life: 0.2 + Math.random() * 0.25, color: r.color, size: r.heavy ? 2 : 1 });
        }
        this.flash = Math.max(this.flash, r.heavy ? 1 : 0.6);
      }
    }
    this.ricochets = this.ricochets.filter((r) => r.age < RICO_TIME);
    for (const r of this.rings) { r.age += dt; r.r += r.speed * dt; }
    this.rings = this.rings.filter((r) => r.age < r.life);
    if (!this.resting) {
      bandLevels(sim.analysis, t, this.bands);
      for (let b = 0; b < BANDS; b++) {
        const v = this.bands[b], cur = this.shownBands[b];
        this.shownBands[b] = cur + (v - cur) * (1 - Math.exp(-dt / (v > cur ? 0.02 : 0.12)));
      }
    }
    this.shake.step(dt);
    this.pips.update(sim.hp, dt);
    for (const p of this.particles) {
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      p.life -= dt;
    }
    this.particles = this.particles.filter((p) => p.life > 0);
  }

  /** Which of the 4 steps of a beat the music is on, for the lanes' crawl. */
  private beatStep(sim: ShieldSim) {
    const { beats } = sim.chart;
    const t = sim.position;
    let a = 0, b = beats.length;
    while (a < b) { const m = (a + b) >> 1; if (beats[m] <= t) a = m + 1; else b = m; }
    if (a === 0 || a >= beats.length) return 0;
    return Math.floor(((t - beats[a - 1]) / (beats[a] - beats[a - 1])) * 4);
  }

  draw(canvas: HTMLCanvasElement, sim: ShieldSim, fx: EffectSettings) {
    const prep = prepareCanvas(canvas);
    if (!prep) return;
    const { ctx, w, h, dpr } = prep;
    const fill = (color: string, alpha: number, x: number, y: number, rw: number, rh: number) => {
      ctx.fillStyle = `rgba(${color}, ${alpha})`;
      ctx.fillRect(x, y, rw, rh);
    };
    ctx.fillStyle = BG;
    ctx.fillRect(0, 0, w, h);
    // The screen pumps on the kicks, harder the more intense the music
    const pump = this.thump * (0.03 + 0.14 * this.intensity);
    if (pump > 0.01) fill(this.wash, pump, 0, 0, w, h);
    if (this.hurtFlash > 0.05) fill(HEAVY, 0.3 * this.hurtFlash, 0, 0, w, h);
    if (this.screenFlash > 0.05) fill(INK, 0.22 * this.screenFlash, 0, 0, w, h);
    if (this.stageFlash > 0.05) fill(this.color, 0.3 * this.stageFlash, 0, 0, w, h);

    // A whole number of device pixels per cell keeps every edge crisp
    const perUnit = (Math.min(w, h) / 100) * dpr * this.view;
    const cell = Math.max(1, Math.round(CELL * perUnit));
    // The groove: the arena breathes out on each beat (its pixels stay the same size), nods
    // down onto it and sways to the far side on every beat, back through the middle in between
    const move = fx.screenshake ? fx.screenshakeMultiplier : 0;
    const cells = (perUnit / cell) * (1 + BREATHE * this.groove * move);
    const swing = !this.resting ? Math.cos(Math.PI * (this.beatIndex + this.beatPhase)) * SWAY * (0.2 + 0.8 * this.intensity) * move : 0;
    const ox = Math.round(canvas.width / 2 + (this.shake.x + this.lurchX + swing) * dpr);
    const oy = Math.round(canvas.height / 2 + (this.shake.y + this.lurchY + NOD * this.groove * move) * dpr);
    /**
     * Draws from then on in cells, from (x, y) cells off the centre, with +x turned to quarter q.
     * Turns around the middle of the centre cell, so a lane on the axis stays on it on all sides.
     */
    const place = (q: number, x = 0, y = 0) => {
      const c = COS[q], n = SIN[q];
      const tx = x + (1 - c + n) / 2, ty = y + (1 - n - c) / 2;
      ctx.setTransform(c * cell, n * cell, -n * cell, c * cell, ox + tx * cell, oy + ty * cell);
    };
    const near = Math.round(SHIELD_R * cells);
    const far = Math.round(this.border * cells) + Math.round(this.thump * 2);
    const t = sim.position;
    const local = localTime(sim.chart.rests, t);
    const spears = sim.chart.spears;

    // Dust rushing out from the middle, with the intensity; it stops dead in a rest
    place(0);
    const span = Math.max(canvas.width, canvas.height) / cell;
    ctx.fillStyle = `rgba(${INK}, ${0.08 + 0.2 * this.intensity})`;
    for (let i = 0; i < DUST; i++) {
      // Unrelated angle and distance per speck, or they line up into a spiral
      const a = i * 2.399963;
      const d = (((Math.abs(Math.sin(i * 12.9898)) * 43758.5453) % 1 + this.rush) % 1) * span * 0.75;
      if (d < near) continue;
      ctx.fillRect(Math.round(Math.cos(a) * d), Math.round(Math.sin(a) * d), 1, 1);
    }

    // What this part of the song does, behind everything; a rest holds it where the music stopped
    place(0);
    const rest = sim.chart.rests.find(([s0, s1]) => t >= s0 && t < s1);
    drawBackdrop(ctx, sim.analysis, sim.chart, rest ? rest[0] : t, { far, span: Math.ceil(span / 2), color: this.wash, intensity: this.intensity });

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    drawLyrics(ctx, w, h, fx, t, { font: 'monospace', color: INK, y: 0.86, height: 0.2 });

    // What's in view lands within the longest lead of now (a heavy flies faster, so it may come
    // into view after a spear that lands before it)
    const inView: Spear[] = [];
    for (let i = sim.cursor; i < spears.length && spears[i].arrive <= t + sim.chart.maxLead; i++) if (spears[i].spawn <= t) inView.push(spears[i]);

    const heavyLane = [false, false, false, false];
    for (const s of inView) if (s.heavy) heavyLane[s.side] = true;

    // The lanes crawl inward a step at a time: a whole dash per beat
    const crawl = this.resting ? 0 : 3 - this.beatStep(sim);
    for (let side = 0; side < 4; side++) {
      place(quarterOf(sideAngle(side)));
      const lane = heavyLane[side] ? HEAVY : INK;
      const alpha = heavyLane[side] ? 0.75 : Math.min(1, (side === sim.side ? 0.3 : 0.14) + 0.6 * this.lanes[side]);
      for (let d = near + 1 + crawl; d < far; d += 4) fill(lane, alpha, d, 0, 2, 1);
    }
    // The border: a diamond with its tips where the lanes come in
    place(0);
    ctx.fillStyle = `rgba(${this.color}, ${Math.min(1, 0.45 + 0.4 * this.flash + this.stageFlash)})`;
    for (let i = 0; i < far; i++) {
      ctx.fillRect(i, far - i, 1, 1);
      ctx.fillRect(i - far, -i, 1, 1);
      ctx.fillRect(far - i, -i, 1, 1);
      ctx.fillRect(-i, far - i, 1, 1);
    }
    // The song's bands grow off the border, the bass in the middle of each edge, the highs out by
    // the tips; shockwaves as diamonds
    place(0);
    ctx.fillStyle = `rgba(${this.color}, ${0.22 + 0.3 * this.flash})`;
    const seg = Math.max(3, Math.floor(far / BANDS));
    for (let i = 1; i < far; i++) {
      if (i % seg === 0) continue;
      const b = Math.min(BANDS - 1, Math.floor((1 - Math.min(i, far - i) / (far / 2)) * BANDS));
      const len = Math.round(this.shownBands[b] ** 1.5 * far * BAND_LEN * (0.55 + 0.45 * this.intensity));
      for (let k = 2; k < len; k++) {
        ctx.fillRect(i + k, far - i + k, 1, 1);
        ctx.fillRect(i - far - k, -i - k, 1, 1);
        ctx.fillRect(far - i + k, -i - k, 1, 1);
        ctx.fillRect(-i - k, far - i + k, 1, 1);
      }
    }
    for (const ring of this.rings) {
      const rr = Math.round(ring.r * cells);
      ctx.fillStyle = `rgba(${ring.color}, ${ring.alpha * (1 - ring.age / ring.life)})`;
      for (let i = 0; i < rr; i++) {
        ctx.fillRect(i, rr - i, 1, 1);
        ctx.fillRect(i - rr, -i, 1, 1);
        ctx.fillRect(rr - i, -i, 1, 1);
        ctx.fillRect(-i, rr - i, 1, 1);
      }
    }
    if (this.blast) {
      place(quarterOf(sideAngle(this.blast.side)));
      fill(HEAVY, this.blast.left / BLAST_TIME, near, -4, far - near, 9);
    }
    // A rest dims the world around the frozen spears
    if (this.resting) {
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      fill('0, 0, 0', 0.55, 0, 0, w, h);
    }

    for (const s of inView) {
      const color = colorOf(s);
      const q = quarterOf(sideAngle(s.side));
      if (s.kind === 'lance') {
        const head = Math.max(near, Math.round(flightDist(s, local) * cells));
        const tail = Math.min(Math.round(s.far * cells), Math.round(flightDist(s, local, s.flyEnd) * cells));
        if (tail <= head) continue;
        place(q);
        fill(color, 0.35, head, -3, tail - head, 7);
        fill(color, 1, head, -1, tail - head, 3);
        continue;
      }
      const dist = Math.max(4, Math.round(flightDist(s, local) * cells));
      const pose = spearPose(s, t);
      place(quarterOf(pose.angle), Math.round(Math.cos(pose.angle) * dist), Math.round(Math.sin(pose.angle) * dist));
      const art = s.heavy ? HEAVY_SPRITE : SPRITES[s.voice];
      // A hit flashes an outline round everything in flight
      if (this.flash > 0.3 && !this.resting) {
        ctx.fillStyle = `rgba(${this.color}, ${Math.min(1, this.flash)})`;
        for (const r of art.runs) {
          const x = pose.backwards ? art.len - r.x - r.w : r.x;
          ctx.fillRect(x - 1, r.y - 1, r.w + 2, 3);
        }
      }
      ctx.fillStyle = `rgb(${color})`;
      // Tail first: mirrored along its length, its tail still leading the way in
      for (const r of art.runs) ctx.fillRect(pose.backwards ? art.len - r.x - r.w : r.x, r.y, r.w, 1);
    }

    // Parried spears fly back out, tumbling a quarter turn at a time
    for (const r of this.ricochets) {
      const k = r.age / RICO_TIME;
      const d = Math.round((near + (far - near) * (1 - (1 - k) * (1 - k))));
      const a = sideAngle(r.side);
      const art = r.heavy ? HEAVY_SPRITE : SPRITES[r.voice];
      place((quarterOf(a) + 2 + Math.floor(r.age / 0.04)) % 4, Math.round(Math.cos(a) * d), Math.round(Math.sin(a) * d));
      ctx.fillStyle = `rgb(${r.color})`;
      for (const run of art.runs) ctx.fillRect(run.x - (art.len >> 1), run.y, run.w, 1);
    }

    // The core: a diamond that kicks with the bass and blinks while it can't be hurt
    if (!(sim.invuln > 0 && Math.floor(t * 14) % 2 === 0)) {
      place(0);
      const r = 5 + Math.round(Math.max(this.thump, this.groove) * 3);
      ctx.fillStyle = `rgb(${this.hurtFlash > 0.1 ? HEAVY : INK})`;
      for (let y = -r; y <= r; y++) ctx.fillRect(Math.abs(y) - r, y, 2 * (r - Math.abs(y)) + 1, 1);
    }

    // Health, between the core and the shield
    place(0);
    const { maxHp } = sim.chart;
    if (fx.showHealth) this.pips.draw(ctx, ((maxHp * 3 - 1) % 2) / 2, 9, sim.hp, maxHp, 2, 1, INK, 1);

    // The shield: holding a lance keeps it in the lance's colour
    const color = this.hurtFlash > 0.2 ? HEAVY : this.holding ? LANCE : this.blockFlash > 0.15 ? this.blockColor : INK;
    const thick = this.parryFlash > 0.2 ? 4 : this.holding || this.blockFlash > 0.15 ? 3 : 2;
    place(quarterOf(sideAngle(sim.side)));
    ctx.fillStyle = `rgb(${color})`;
    ctx.fillRect(near - thick, -9, thick, 19);
    for (const y of [-12, 8]) ctx.fillRect(near - thick - 1, y, thick, 5);
    for (const y of [-15, 13]) ctx.fillRect(near - thick - 3, y, thick, 3);

    place(0);
    for (const p of this.particles) {
      ctx.fillStyle = `rgb(${p.color})`;
      ctx.fillRect(Math.round(p.x * cells), Math.round(p.y * cells), p.size, p.size);
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    if (this.toast) {
      const { text, color: tint, age } = this.toast;
      // Hard blink out at the end, like everything else here
      if (age < TOAST_TIME * 0.7 || Math.floor(age * 16) % 2 === 0) {
        const size = Math.round(Math.min(w, h) * 0.05);
        ctx.font = `700 ${size}px monospace`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillStyle = `rgb(${tint})`;
        ctx.fillText(text, w / 2, h * 0.22);
      }
    }
  }
}
