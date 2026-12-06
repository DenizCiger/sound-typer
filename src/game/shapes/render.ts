import type { Hit } from '../../audio/driver';
import { HealthPips, prepareCanvas, sectionIndexAt, Shake, SHAKE_MAX_PX } from '../common';
import { drawLyrics } from '../lyrics';
import type { EffectSettings } from '../types';
import { geometry, lastPulse, playArea, rocketFlight, type Geo, type Hazard } from './chart';
import { PLAYER_SIZE, type ShapesSim, type ShapesStep } from './sim';

const BG = '#0b0a10';
const PINK = '255, 36, 112';
const CYAN = '64, 224, 255';
const STREAKS = 70;

interface Particle {
  x: number;
  y: number;
  vx: number;
  vy: number;
  life: number;
  max: number;
  color: string;
  size: number;
}

interface Toast {
  text: string;
  age: number;
}

function tracePath(ctx: CanvasRenderingContext2D, g: Geo, u: number, reach: number) {
  ctx.beginPath();
  switch (g.type) {
    case 'circle':
      ctx.arc(g.x * u, g.y * u, Math.max(0, g.r * u), 0, Math.PI * 2);
      break;
    case 'rect':
      ctx.save();
      ctx.translate(g.x * u, g.y * u);
      ctx.rotate(g.rot);
      ctx.rect(-g.hw * u, -g.hh * u, g.hw * 2 * u, g.hh * 2 * u);
      ctx.restore();
      break;
    case 'line': {
      const c = Math.cos(g.angle), s = Math.sin(g.angle);
      const nx = -s * g.hw * u, ny = c * g.hw * u;
      const x = g.x * u, y = g.y * u;
      ctx.moveTo(x - c * reach + nx, y - s * reach + ny);
      ctx.lineTo(x + c * reach + nx, y + s * reach + ny);
      ctx.lineTo(x + c * reach - nx, y + s * reach - ny);
      ctx.lineTo(x - c * reach - nx, y - s * reach - ny);
      ctx.closePath();
      break;
    }
  }
}

export class ShapesRenderer {
  private particles: Particle[] = [];
  private trail: { x: number; y: number; age: number }[] = [];
  private toasts: Toast[] = [];
  private shake = new Shake();
  private pips = new HealthPips();
  private flash = 0;
  private pulse = 0;
  private time = 0;
  /** Smoothed music intensity, drives the background's speed and brightness. */
  private intensity = 0;
  /** Camera punch-in on strong hits. */
  private zoom = 0;
  /** Bass thump flash. */
  private thump = 0;
  private spin = 0;
  /** Background speed streaks, in world units. */
  private streaks = Array.from({ length: STREAKS }, () => ({ x: Math.random(), y: Math.random(), z: 0.4 + Math.random() * 0.6 }));
  private streakAngle = Math.PI * 0.6;
  /** Hazard colour, easing toward the current part's; `col` is it as "r, g, b". */
  private rgb = [255, 36, 112];
  private col = '255, 36, 112';
  private section = -1;
  /** Colour wash over the screen when a new part starts, strongest on drops. */
  private sweep = 0;
  /** How far into a build we are, 0..1: the background winds up toward the drop. */
  private charge = 0;
  /** How still the world is, 0..1: everything stops and dims while the music rests. */
  private still = 0;
  private resting = false;

  reset() {
    this.particles = [];
    this.trail = [];
    this.toasts = [];
    this.shake = new Shake();
    this.pips.reset();
    this.flash = 0;
    this.pulse = 0;
    this.zoom = 0;
    this.thump = 0;
    this.section = -1;
    this.sweep = 0;
    this.charge = 0;
    this.still = 0;
    this.resting = false;
  }

  private burst(x: number, y: number, n: number, color: string, speed: number, life: number) {
    for (let i = 0; i < n; i++) {
      const a = Math.random() * Math.PI * 2;
      const v = speed * (0.3 + Math.random() * 0.7);
      this.particles.push({ x, y, vx: Math.cos(a) * v, vy: Math.sin(a) * v, life, max: life, color, size: 0.4 + Math.random() * 0.6 });
    }
  }

  update(sim: ShapesSim, res: ShapesStep, hits: Hit[], dt: number, fx: EffectSettings) {
    this.time += dt;
    const p = sim.player;
    for (const h of hits) {
      if (fx.screenshake && h.strength >= fx.shakeThreshold) {
        this.shake.kick(SHAKE_MAX_PX * fx.screenshakeMultiplier * Math.pow(h.strength, 1.5) * (0.5 + 0.5 * h.lowness));
      }
      this.pulse = Math.max(this.pulse, h.strength);
      if (fx.screenshake && h.strength >= fx.shakeThreshold * 0.8) {
        this.zoom = Math.max(this.zoom, 0.035 * fx.screenshakeMultiplier * h.strength * h.strength);
      }
      if (h.lowness > 0.5) this.thump = Math.max(this.thump, h.strength);
      // Big hits swing the streaks around, so the background changes direction with the music
      if (h.strength > 0.85) this.streakAngle += (Math.random() < 0.5 ? -1 : 1) * (0.4 + Math.random() * 0.6);
    }
    // Each part has its colour (unless that's turned off: always pink): ease into it, wash the
    // screen in it when the part starts (a drop hits hard), and jump straight to it after a
    // rewind or seek
    const { sections } = sim.chart;
    const si = sectionIndexAt(sections, sim.position);
    const sec = sections[si];
    const target = (fx.partColors ? sec.color : PINK).split(',').map(Number);
    if (si !== this.section) {
      if (si < this.section || this.section < 0) this.rgb = target;
      else {
        this.sweep = sec.role === 'drop' ? 1 : 0.4;
        if (sec.role === 'drop' && fx.screenshake) this.shake.kick(SHAKE_MAX_PX * 1.2 * fx.screenshakeMultiplier);
      }
      this.section = si;
    }
    this.rgb = this.rgb.map((v, k) => v + (target[k] - v) * (1 - Math.exp(-dt / 0.25)));
    this.col = this.rgb.map(Math.round).join(', ');
    this.charge = sec.role === 'build' ? Math.min(1, Math.max(0, (sim.position - sec.start) / (sec.end - sec.start))) : this.charge * Math.exp(-dt / 0.1);

    // Follow the music quickly on the way up, ease off on the way down
    const goal = sim.intensityAt(sim.position);
    this.intensity += (goal - this.intensity) * (1 - Math.exp(-dt / (goal > this.intensity ? 0.08 : 0.35)));
    // A rest stops the world dead; the music coming back snaps it into motion with a flash
    const resting = sim.chart.rests.some(([s0, s1]) => sim.position >= s0 && sim.position < s1);
    if (this.resting && !resting && !res.rewound) {
      this.sweep = Math.max(this.sweep, 0.8);
      if (fx.screenshake) this.shake.kick(SHAKE_MAX_PX * 1.2 * fx.screenshakeMultiplier);
    }
    this.resting = resting;
    this.still += ((resting ? 1 : 0) - this.still) * (1 - Math.exp(-dt / (resting ? 0.04 : 0.12)));
    const motion = 1 - this.still;
    this.spin += dt * motion * (0.04 + 0.5 * this.intensity * this.intensity + 2.5 * this.charge * this.charge);
    const streakSpeed = motion * (0.05 + 2.2 * this.intensity * this.intensity); // arena lengths per second
    for (const st of this.streaks) {
      st.x = (st.x + Math.cos(this.streakAngle) * streakSpeed * st.z * dt + 1) % 1;
      st.y = (st.y + Math.sin(this.streakAngle) * streakSpeed * st.z * dt + 1) % 1;
    }
    if (res.hit) {
      this.flash = 1;
      if (fx.screenshake) this.shake.kick(SHAKE_MAX_PX * 1.6 * fx.screenshakeMultiplier);
      this.burst(p.x, p.y, 30, CYAN, 50, 0.6);
    }
    if (res.died) this.toasts.push({ text: 'REWIND', age: 0 });
    if (res.checkpoint) this.toasts.push({ text: 'CHECKPOINT', age: 0 });
    if (res.dodges) this.burst(p.x, p.y, 10 * res.dodges, CYAN, 30, 0.35);
    if (res.rewound) this.trail = [];

    if (sim.dashing || this.trail.length) {
      if (sim.dashing) this.trail.push({ x: p.x, y: p.y, age: 0 });
      for (const t of this.trail) t.age += dt;
      this.trail = this.trail.filter((t) => t.age < 0.2);
    }
    for (const q of this.particles) {
      q.life -= dt;
      q.x += q.vx * dt;
      q.y += q.vy * dt;
      q.vx *= Math.exp(-dt * 4);
      q.vy *= Math.exp(-dt * 4);
    }
    this.particles = this.particles.filter((q) => q.life > 0);
    for (const t of this.toasts) t.age += dt;
    this.toasts = this.toasts.filter((t) => t.age < 1.4);
    this.flash *= Math.exp(-dt / 0.2);
    this.sweep *= Math.exp(-dt / 0.3);
    this.pulse *= Math.exp(-dt / 0.15);
    this.thump *= Math.exp(-dt / 0.2);
    this.zoom *= Math.exp(-dt / 0.12);
    this.shake.step(dt);
    this.pips.update(sim.hp, dt);
  }

  private drawHazard(ctx: CanvasRenderingContext2D, hz: Hazard, sim: ShapesSim, u: number, reach: number, fx: EffectSettings) {
    const pos = sim.position;
    const geos = geometry(hz, pos, sim.arena);
    if (pos < hz.hit) {
      // Warning: translucent and blinking faster as the beat approaches
      const k = Math.min(1, Math.max(0, (pos - hz.warn) / Math.max(0.01, hz.hit - hz.warn)));
      const blink = 0.6 + 0.4 * Math.sin(this.time * (10 + 30 * k));
      if (hz.kind === 'rocket') {
        this.drawRocket(ctx, hz, sim, u, k, blink);
        return;
      }
      if (hz.kind === 'shot') {
        const g = geos[0];
        if (g.type !== 'circle') return;
        const [ax, ay, aw, ah] = playArea(sim.arena, pos);
        const x = Math.min(ax + aw - 2, Math.max(ax + 2, g.x)) * u, y = Math.min(ay + ah - 2, Math.max(ay + 2, g.y)) * u;
        ctx.beginPath();
        ctx.arc(x, y, (2 + 3 * (1 - k)) * u, 0, Math.PI * 2);
        ctx.strokeStyle = `rgba(${this.col}, ${0.3 + 0.5 * k})`;
        ctx.lineWidth = 2;
        ctx.stroke();
        return;
      }
      for (const g of geos) {
        tracePath(ctx, g.type === 'line' ? { ...g, hw: Math.max(0.3, g.hw * 0.25) } : g, u, reach);
        ctx.fillStyle = `rgba(${this.col}, ${(0.06 + 0.16 * k) * blink})`;
        ctx.fill();
        ctx.strokeStyle = `rgba(${this.col}, ${(0.25 + 0.5 * k) * blink})`;
        ctx.lineWidth = 1.5;
        ctx.stroke();
      }
      return;
    }
    // Solid: white flash right on the beat, then hot pink
    // What lingers lights up on the music's hits
    const age = pos - hz.hit;
    const throb = pos - (lastPulse(hz, pos) ?? -Infinity);
    const beat = 1 + 0.06 * this.pulse;
    ctx.fillStyle = age < 0.06 ? '#fff' : throb < 0.08 ? `rgb(${this.rgb.map((c) => Math.round(c + (255 - c) * 0.55)).join(', ')})` : `rgb(${this.col})`;
    if (fx.glowIntensity > 0) {
      ctx.shadowColor = `rgba(${this.col}, 0.8)`;
      ctx.shadowBlur = 14 * fx.glowIntensity * (0.4 + 0.6 * this.intensity + 0.5 * this.pulse);
    }
    for (const g of geos) {
      const scaled: Geo = g.type === 'circle' ? { ...g, r: g.r * beat }
        : g.type === 'rect' && hz.kind !== 'bar' && hz.kind !== 'grid' ? { ...g, hw: g.hw * beat, hh: g.hh * beat } : g;
      tracePath(ctx, scaled, u, reach);
      ctx.fill();
    }
    ctx.shadowBlur = 0;
  }

  /**
   * A firework in flight: the spot it bursts at and the lines its shots will fly along, shown from
   * the launch, and the rocket rising to it.
   */
  private drawRocket(ctx: CanvasRenderingContext2D, hz: Extract<Hazard, { kind: 'rocket' }>, sim: ShapesSim, u: number, k: number, blink: number) {
    const f = rocketFlight(hz, sim.position, sim.arena);
    const sx = f.spotX * u, sy = f.spotY * u;
    ctx.beginPath();
    ctx.arc(sx, sy, hz.r * u, 0, Math.PI * 2);
    ctx.fillStyle = `rgba(${this.col}, ${(0.06 + 0.16 * k) * blink})`;
    ctx.fill();
    ctx.strokeStyle = `rgba(${this.col}, ${(0.25 + 0.5 * k) * blink})`;
    ctx.lineWidth = 1.5;
    ctx.stroke();
    // The shots' paths, growing longer as the burst nears
    const r0 = (hz.r + 1.5) * u, r1 = (hz.r + 6 + 10 * k) * u;
    ctx.beginPath();
    for (let i = 0; i < hz.n; i++) {
      const a = hz.base + (i * 2 * Math.PI) / hz.n, c = Math.cos(a), s = Math.sin(a);
      ctx.moveTo(sx + c * r0, sy + s * r0);
      ctx.lineTo(sx + c * r1, sy + s * r1);
    }
    ctx.strokeStyle = `rgba(${this.col}, ${0.15 + 0.4 * k})`;
    ctx.lineWidth = 1.5;
    ctx.stroke();
    // The rocket: a bright head with a short trail, a spark once it hangs at the spot
    ctx.beginPath();
    ctx.moveTo(f.tailX * u, f.tailY * u);
    ctx.lineTo(f.x * u, f.y * u);
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.55)';
    ctx.lineWidth = 0.6 * u;
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(f.x * u, f.y * u, (0.9 + 0.5 * k * blink) * u, 0, Math.PI * 2);
    ctx.fillStyle = '#fff';
    ctx.fill();
  }

  draw(canvas: HTMLCanvasElement, sim: ShapesSim, fx: EffectSettings) {
    const c = prepareCanvas(canvas);
    if (!c) return;
    const { ctx, w, h, dpr } = c;
    const u = Math.min(w, h) / 100;
    const level = sim.levelAt(sim.position);
    const reach = Math.hypot(w, h) * 1.5;

    const inten = this.intensity;
    ctx.fillStyle = BG;
    ctx.fillRect(0, 0, w, h);
    // Bass thump: the whole arena breathes pink from the middle
    if (this.thump > 0.02) {
      const g = ctx.createRadialGradient(w / 2, h / 2, 0, w / 2, h / 2, Math.hypot(w, h) / 2);
      g.addColorStop(0, `rgba(${this.col}, ${0.16 * this.thump * (0.5 + inten)})`);
      g.addColorStop(1, `rgba(${this.col}, 0)`);
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, w, h);
    }
    // Punch in on strong hits, around the middle of the arena
    const z = 1 + this.zoom;
    ctx.translate(w / 2 + this.shake.x, h / 2 + this.shake.y);
    ctx.scale(z, z);
    ctx.translate(-w / 2, -h / 2);

    // Speed streaks: crawl in quiet parts, rush when the music is intense
    const streakLen = (0.004 + 0.06 * inten * inten) * Math.max(w, h);
    ctx.lineCap = 'round';
    for (const st of this.streaks) {
      const x = st.x * w, y = st.y * h;
      ctx.strokeStyle = `rgba(255, 255, 255, ${(0.03 + 0.22 * inten) * st.z})`;
      ctx.lineWidth = 1 + st.z;
      ctx.beginPath();
      ctx.moveTo(x, y);
      ctx.lineTo(x - Math.cos(this.streakAngle) * streakLen * st.z, y - Math.sin(this.streakAngle) * streakLen * st.z);
      ctx.stroke();
    }

    // Concentric squares pumping with the loudness, spinning faster when it's intense; a build
    // winds them in tight and bright toward the drop
    ctx.save();
    ctx.translate(w / 2, h / 2);
    ctx.rotate(this.spin);
    const base = Math.min(w, h) * (0.16 + 0.05 * level + 0.04 * this.pulse) * (1 - 0.6 * this.charge);
    for (let i = 1; i <= 4; i++) {
      const s = base * i;
      ctx.strokeStyle = `rgba(${this.col}, ${(0.03 + 0.08 * inten + 0.1 * this.pulse + 0.3 * this.charge) / i})`;
      ctx.lineWidth = 2 + 2 * this.pulse;
      ctx.strokeRect(-s, -s, s * 2, s * 2);
    }
    ctx.restore();

    drawLyrics(ctx, w, h, fx, sim.position, {
      font: 'Inter, system-ui, sans-serif', color: '255, 255, 255', scale: 1 + 0.03 * this.pulse,
    });

    // The background dims while the music rests, so the frozen hazards stand out
    if (this.still > 0.01) {
      ctx.save();
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.fillStyle = `rgba(0, 0, 0, ${0.5 * this.still})`;
      ctx.fillRect(0, 0, w, h);
      ctx.restore();
    }

    // The camera always shows exactly the play area, which grows and shrinks with the music
    const scale = sim.scale;
    ctx.translate(w / 2, h / 2);
    ctx.scale(1 / scale, 1 / scale);
    ctx.translate(-w / 2, -h / 2);
    const [ax, ay, aw, ah] = playArea(sim.arena, sim.position);

    // Arena border glows with the loudness
    ctx.strokeStyle = `rgba(${this.col}, ${0.08 + 0.35 * level * level + 0.3 * this.pulse})`;
    ctx.lineWidth = 2 + 6 * inten * (0.5 + this.pulse);
    ctx.strokeRect(ax * u, ay * u, aw * u, ah * u);

    // Warnings under solids
    for (const hz of sim.active) if (sim.position < hz.hit) this.drawHazard(ctx, hz, sim, u, reach, fx);
    for (const hz of sim.active) if (sim.position >= hz.hit) this.drawHazard(ctx, hz, sim, u, reach, fx);

    for (const q of this.particles) {
      ctx.fillStyle = `rgba(${q.color}, ${q.life / q.max})`;
      const s = q.size * u;
      ctx.fillRect(q.x * u - s / 2, q.y * u - s / 2, s, s);
    }

    // ---- Player: a square leaning into its movement, with afterimages while dashing ----
    const p = sim.player;
    const size = PLAYER_SIZE * u;
    for (const t of this.trail) {
      ctx.fillStyle = `rgba(${CYAN}, ${0.35 * (1 - t.age / 0.2)})`;
      ctx.fillRect(t.x * u - size / 2, t.y * u - size / 2, size, size);
    }
    const blink = p.invuln > 0.06 && Math.floor(this.time * 14) % 2 === 0;
    if (!blink) {
      const speed = Math.hypot(p.vx, p.vy);
      ctx.save();
      ctx.translate(p.x * u, p.y * u);
      ctx.rotate(Math.atan2(p.vy, p.vx) * Math.min(1, speed / 60) * 0.25);
      const stretch = sim.dashing ? 1.35 : 1;
      ctx.fillStyle = `rgb(${CYAN})`;
      if (fx.glowIntensity > 0) {
        ctx.shadowColor = `rgba(${CYAN}, 0.8)`;
        ctx.shadowBlur = 10 * fx.glowIntensity;
      }
      ctx.fillRect((-size / 2) * stretch, -size / 2 / stretch, size * stretch, size / stretch);
      ctx.restore();
    }
    // Dash recharging: a ring that fills back up
    if (p.cooldown > 0 && !sim.dashing) {
      const k = 1 - p.cooldown / sim.dashRecharge;
      ctx.beginPath();
      ctx.arc(p.x * u, p.y * u, size * 1.1, -Math.PI / 2, -Math.PI / 2 + k * Math.PI * 2);
      ctx.strokeStyle = `rgba(${CYAN}, 0.5)`;
      ctx.lineWidth = 2;
      ctx.stroke();
    }

    // Health, just under the player (over its head at the bottom edge)
    const below = p.y + 4.9 < ay + ah;
    if (fx.showHealth) this.pips.draw(ctx, p.x * u, (p.y + (below ? 4 : -4)) * u, sim.hp, sim.chart.maxHp, 1.15 * u, 0.5 * u, '255, 255, 255', 0.35 * u);

    // ---- Overlays ----
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    if (this.sweep > 0.01) {
      ctx.fillStyle = `rgba(${this.col}, ${0.35 * this.sweep})`;
      ctx.fillRect(0, 0, w, h);
    }
    if (this.flash > 0.01) {
      ctx.fillStyle = `rgba(${this.col}, ${0.3 * this.flash})`;
      ctx.fillRect(0, 0, w, h);
    }
    for (const t of this.toasts) {
      const a = Math.min(1, t.age / 0.1) * Math.min(1, (1.4 - t.age) / 0.4);
      ctx.font = `700 ${Math.round(Math.min(w, h) * 0.06)}px Inter, system-ui, sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillStyle = t.text === 'REWIND' ? `rgba(${this.col}, ${a})` : `rgba(255, 255, 255, ${a * 0.85})`;
      ctx.fillText(t.text, w / 2, h * 0.3 - t.age * 12);
    }
  }
}
