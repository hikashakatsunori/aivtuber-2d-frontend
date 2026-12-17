import { CubismMotionQueueEntry } from 'pixi-live2d-display/cubism4';

/**
 * MotionDirector — calm, synchronized playback of the model's OWN authored
 * motions (no procedural/fake motions).
 *
 * Design (for Hiyori's 9 Idle motions + TapBody):
 *
 *   1. Continuous idle playlist: every Idle motion plays in full, in shuffled
 *      cycles (all Idle motions appear once per cycle so none are starved).
 *      Before a motion ends the next one starts, so the outgoing motion fades
 *      out while the incoming one fades in — a true overlapping crossfade with
 *      no gap, freeze frame or hard cut.
 *
 *   2. Short Idle clips are paced apart by long motions (never two short clips
 *      back to back), so the idle never feels like it is rapidly switching.
 *
 *   3. TapBody is layered on top on click/poke with a quick fade-in and a long
 *      fade-out; clicking again retriggers it with a crossfade while the idle
 *      keeps animating underneath.
 *
 *   4. Playback runs on a dedicated director clock scaled by MOTION_SPEED so
 *      the authored curves move at a calm desktop-companion pace while
 *      remaining perfectly synchronized to real time.
 */

// Playback pace: slightly slower than raw authored speed so the idle reads as
// calm but still lively (0.7 felt sluggish, 1.0 felt hurried).
const MOTION_SPEED = 0.85;
// Crossfade length per motion: 30% of the clip (so even short clips reach full
// weight and hold their pose), capped for the long motions.
const FADE_RATIO = 0.3;
const FADE_MAX_S = 1.35;
// Clips shorter than this count as "short" and are spread apart in the cycle.
const SHORT_MOTION_S = 3;
const TAP_FADE_IN_S = 0.4;
const TAP_FADE_OUT_S = 0.9;

function shuffle(list) {
  const out = [...list];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

function motionDuration(motion) {
  const duration = Number(motion?.getLoopDuration?.() ?? motion?.getDuration?.() ?? 0);
  return Number.isFinite(duration) && duration > 0 ? duration : 0;
}

function makeEntry(item, startAt) {
  const entry = new CubismMotionQueueEntry();
  entry._autoDelete = false;
  entry._motion = item.motion;
  return {
    motion: item.motion,
    entry,
    name: item.name,
    startAt,
    duration: item.duration,
    fadeOut: item.fadeOut,
  };
}

function makeItem(name, motion, duration, fadeIn, fadeOut) {
  motion.setIsLoop(false); // one-shot playback; we schedule the next clip ourselves
  motion.setWeight(1);
  motion.setFadeInTime(fadeIn);
  motion.setFadeOutTime(fadeOut);
  return { name, motion, duration, fadeIn, fadeOut };
}

export class MotionDirector {
  /**
   * @param {import('pixi-live2d-display').Live2DModel} model
   */
  constructor(model) {
    this.model = model;
    this.mm = model.internalModel?.motionManager ?? null;
    this.disabled = !this.mm;

    this.idle = []; // active idle entries (current, plus outgoing entries fading out)
    this.taps = []; // active TapBody entries (usually 1)

    this.idlePool = []; // [{ name, motion, duration, fadeIn, fadeOut }]
    this.cycle = []; // remaining items in the current shuffled idle cycle
    this.tapMotion = null;
    this.tapDuration = 0;

    this.lastModelNow = null;
    this.clock = 0; // director playback clock (seconds at MOTION_SPEED)
    this.tapRequested = false;
  }

  /** Load every motion definition and take over the model's motion update. */
  async init() {
    const mm = this.mm;
    if (!mm) return;
    const defs = mm.definitions || {};
    const groups = Object.keys(defs);

    // Load all motions (motionPreload already kicked most of these off).
    const tasks = [];
    for (const group of groups) {
      const list = defs[group] || [];
      for (let i = 0; i < list.length; i++) {
        tasks.push(Promise.resolve(mm.loadMotion(group, i)).catch(() => null));
      }
    }
    await Promise.all(tasks);

    const idleGroup =
      groups.find((g) => g === mm.groups?.idle) ||
      groups.find((g) => g.toLowerCase() === 'idle') ||
      null;
    const tapGroup =
      groups.find((g) => g === 'TapBody') ||
      groups.find((g) => g.toLowerCase() === 'tapbody') ||
      null;

    if (idleGroup) {
      const list = defs[idleGroup] || [];
      for (let i = 0; i < list.length; i++) {
        const motion = mm.motionGroups?.[idleGroup]?.[i];
        const duration = motionDuration(motion);
        if (!motion || !duration) continue;
        const fade = Math.min(FADE_MAX_S, duration * FADE_RATIO);
        const name = String(list[i]?.File ?? `${idleGroup}[${i}]`)
          .split('/')
          .pop()
          .replace('.motion3.json', '');
        this.idlePool.push(makeItem(name, motion, duration, fade, fade));
      }
    }

    if (tapGroup) {
      const tapMotion = mm.motionGroups?.[tapGroup]?.[0];
      const duration = motionDuration(tapMotion);
      if (tapMotion && duration) {
        makeItem(
          String(defs[tapGroup]?.[0]?.File ?? tapGroup).split('/').pop(),
          tapMotion,
          duration,
          TAP_FADE_IN_S,
          TAP_FADE_OUT_S,
        );
        this.tapMotion = tapMotion;
        this.tapDuration = duration;
      }
    }

    // Take over motion evaluation. InternalModel.update calls
    // motionManager.update(coreModel, nowSeconds) every frame inside the
    // proper Cubism pipeline slot (after saveParameters, before physics/pose),
    // and uses the return value to know whether a motion drove eyeBlink.
    mm.update = (coreModel, now) => this.updateMotions(coreModel, now);

    console.log(
      `[motion] ${this.idlePool.length} idle motion(s), tap: ${
        this.tapMotion ? 'TapBody' : 'none'
      }, speed: ${MOTION_SPEED}x, fades: ${this.idlePool
        .map((item) => `${item.name}:${item.fadeIn.toFixed(2)}s`)
        .join(', ')}`,
    );
  }

  /** Request the model's authored tap reaction (called on character click). */
  triggerTap() {
    if (this.tapMotion) this.tapRequested = true;
  }

  /** Per-frame motion mix; called from the model's own update pipeline. */
  updateMotions(coreModel, modelNow) {
    // Advance the director clock at MOTION_SPEED. All motion times, fades
    // and scheduling use this clock, so playback is real-time synchronized
    // and simply runs at a calmer pace than the raw authored speed.
    if (this.lastModelNow === null) this.lastModelNow = modelNow;
    const dt = Math.max(0, Math.min(0.25, modelNow - this.lastModelNow));
    this.lastModelNow = modelNow;
    this.clock += dt * MOTION_SPEED;
    const t = this.clock;

    if (!this.idlePool.length && !this.tapMotion) return false;

    this.scheduleIdle(t);

    if (this.tapRequested) {
      this.tapRequested = false;
      this.startTap(t);
    }

    let updated = false;
    updated = this.applyEntries(coreModel, t, this.idle) || updated;
    updated = this.applyEntries(coreModel, t, this.taps) || updated;
    return updated;
  }

  /* ------------------------------------------------------------- scheduling --- */

  /**
   * Build one shuffled idle cycle containing every Idle motion exactly once,
   * with short clips spread apart (at most one short clip after each long one)
   * so the character never chains several quick clips back to back.
   */
  buildCycle() {
    const longs = shuffle(this.idlePool.filter((item) => item.duration >= SHORT_MOTION_S));
    const shorts = shuffle(this.idlePool.filter((item) => item.duration < SHORT_MOTION_S));

    if (!longs.length) {
      return shorts;
    }

    const slots = shuffle(Array.from({ length: longs.length }, (_, i) => i));
    const after = new Map();
    shorts.forEach((item, i) => {
      if (i < slots.length) after.set(slots[i], item);
    });

    const cycle = [];
    for (let i = 0; i < longs.length; i++) {
      cycle.push(longs[i]);
      if (after.has(i)) cycle.push(after.get(i));
    }
    // More short clips than long clips (unusual): append the rest.
    for (let i = longs.length; i < shorts.length; i++) cycle.push(shorts[i]);
    return cycle;
  }

  nextIdle() {
    if (!this.idlePool.length) return null;
    if (!this.cycle.length) this.cycle = this.buildCycle();
    return this.cycle.shift() || null;
  }

  scheduleIdle(now) {
    if (!this.idlePool.length) return;
    const current = this.idle[this.idle.length - 1];
    if (!current) {
      const next = this.nextIdle();
      if (next) this.idle.push(makeEntry(next, now));
      return;
    }
    // Start the next motion so the outgoing motion's fade-out overlaps the
    // incoming motion's fade-in (no gap, no hard cut).
    if (now >= current.startAt + current.duration - current.fadeOut) {
      const next = this.nextIdle();
      if (next) this.idle.push(makeEntry(next, now));
    }
  }

  startTap(now) {
    if (!this.tapMotion) return;
    // Smoothly fade out a previous TapBody (retrigger) while the idle stream
    // keeps running underneath; the fresh TapBody fades in on top.
    for (const item of this.taps) {
      if (!item.entry.isFinished()) {
        item.entry.startFadeOut(TAP_FADE_OUT_S, now);
      }
    }
    this.taps.push(
      makeEntry(
        {
          motion: this.tapMotion,
          name: 'TapBody',
          duration: this.tapDuration,
          fadeOut: TAP_FADE_OUT_S,
        },
        now,
      ),
    );
  }

  /* ------------------------------------------------------------- evaluation --- */

  applyEntries(coreModel, now, list) {
    let updated = false;
    for (let i = 0; i < list.length; i++) {
      const item = list[i];
      item.motion.updateParameters(coreModel, item.entry, now);
      updated = true;
      if (item.entry.isFinished()) {
        list.splice(i, 1);
        i--;
      }
    }
    return updated;
  }

  /** Debug snapshot (used by tests / diagnostics). */
  getState() {
    const summarize = (list) =>
      list.map((item) => ({
        name: item.name,
        duration: +item.duration.toFixed(2),
        age: +(this.clock - item.startAt).toFixed(2),
        weight: +item.entry.getStateWeight().toFixed(3),
      }));
    return {
      now: +this.clock.toFixed(2),
      idle: summarize(this.idle),
      taps: summarize(this.taps),
    };
  }
}
