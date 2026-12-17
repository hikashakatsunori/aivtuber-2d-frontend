/**
 * Idle behavior driver for Live2D Cubism companions: everything that keeps
 * her alive between interactions. Cubism models ship with their own
 * internal update pipeline (motions → expressions → eye-blink → focus →
 * physics → pose); this driver writes STANDARD Cubism parameter IDs
 * (ParamAngleX/Y/Z, ParamEyeBallX/Y, ParamEyeLOpen/ROpen, ...) through the
 * core model with additive layering, so whatever the rig actually owns
 * moves, and missing parameters are simply no-ops.
 *
 * What it does:
 *
 * - Always-on signs of life: a soft breathing bob (ParamBreath when the rig
 *   has it, else a body-rise), a slow micro sway through ParamBodyAngleX/Z,
 *   and two slow incommensurate head micro-drifts, so she is never
 *   perfectly still. Blinks always close BOTH eyes together from a single
 *   shared value — the driver never closes one eye on its own.
 * - Reactions to being poked (clicked on): a quick giggle, startled
 *   double-take, curious head tilt, or a little hop.
 *
 * Gaze: with mouse tracking enabled she follows the cursor (in-window
 * positions arrive through the renderer's own mousemove — zero latency —
 * and out-window ones through the main-process cursor stream) and even
 * steals the occasional glance away so she doesn't stare; with it disabled
 * the cursor is ignored entirely and she wanders around on her own using
 * saccade-like hops between resting spots. The head follows the gaze with
 * a damped lag — eyes lead, head follows (ParamEyeBallX/Y carry the eyes,
 * ParamAngleX/Y the head). At rest the head sits LEVEL: resting gaze spots
 * center on her own eye line, so she looks straight at the viewer instead
 * of dipping her chin.
 */

// ---- timing constants -------------------------------------------------------

const BLINK_CLOSE_MS = 90;
const BLINK_HOLD_MS = 50;
const BLINK_OPEN_MS = 190;
// How long the model keeps looking at the cursor's last position after it
// stops moving, before she starts glancing around on her own.
const WANDER_AFTER_MS = 3500;
// When a poke interrupts an action, the interrupted action keeps
// contributing while it decays over this window (crossfaded with the
// reaction), so nothing ever snaps in a single frame.
const POKE_FADE_MS = 280;

// Cursor tracking — parity with the official Cubism viewer / SDK sample
// (LAppModel.update): the cursor is normalized to [-1, 1] around the
// WINDOW center (center = 0,0; +1 = right/top edge), smoothed with the
// sample's exponential easing (0.15 per frame at 60 fps, expressed as a
// rate so the feel is identical at any refresh rate), then ADDED to the
// parameters after the motion update with the sample's gains:
//   ParamAngleX     += mouseX * 30
//   ParamAngleY     += mouseY * 30
//   ParamBodyAngleX += mouseX * 10
//   ParamEyeBallX   += mouseX * 1
//   ParamEyeBallY   += mouseY * 1
// Every write is has()-gated (only IDs the rig owns) and the core clamps
// each write to the parameter's own min/max.
const MOUSE_SMOOTH_RATE = -Math.log(1 - 0.15) * 60; // ≈9.73/s == 0.15/frame @60fps
const HEAD_YAW_GAIN = 30; // deg at mouseX = ±1 (viewer gain)
const HEAD_PITCH_GAIN = 30; // deg at mouseY = ±1
const BODY_YAW_GAIN = 10; // torso lean at mouseX = ±1
// The head follows the smoothed cursor directly (same responsiveness as the
// official Cubism viewer's look target); the cursor smoothing above already
// provides the eased motion, so no extra head damping is needed.
// Smooth cursor engagement (0..1): ramps up while the pointer is being
// updated and back down after it goes stale, so the follow <-> wander
// boundary is a gradual ease instead of a discrete boolean switch (which
// snapped the head the instant the cursor stopped or resumed).
const FOLLOW_ENGAGE_RATE = 2.5; // exponential ramp rate (1/s)
// Neutral head pitch: exactly LEVEL.
const NEUTRAL_HEAD_PITCH = 0;
// Hard limits for the composed head rotation — gestures may overshoot the
// tracking range; the core clamps per-parameter anyway.
const HEAD_PITCH_HARD_MIN = -30;
const HEAD_PITCH_HARD_MAX = 30;
const HEAD_YAW_HARD_MAX = 30;
// Non-pointer gaze targets (idle wander) run through the same pipeline
// scaled down, so rest reads calm instead of sweeping.
const GAZE_WANDER_SCALE = 0.35;

function smoothstep(a, b, t) {
  const x = Math.min(1, Math.max(0, (t - a) / (b - a)));
  return x * x * (3 - 2 * x);
}

const clamp01 = (x) => Math.min(1, Math.max(0, x));
const easeInQuad = (t) => t * t;
const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));

/** Keep a resting gaze spot (window px y) inside a comfortable vertical
 * range even when the eyes sit near a window edge. */
function clampGazeSpotY(y, h) {
  return Math.min(h * 0.9, Math.max(h * 0.08, y));
}

/** Blend an interrupted action's bucket into the current frame's bucket:
 * every channel the old action wrote becomes old*wOld + current*(1-wOld) —
 * a true crossfade, so the hand-off can never snap. Channels only the new
 * action writes are untouched; channels only the old one wrote decay to 0. */
function mergeBucket(dst, src, wOld) {
  const wNew = 1 - wOld;
  for (const key of Object.keys(src)) {
    const value = src[key];
    if (typeof value !== 'number') continue;
    dst[key] = value * wOld + (dst[key] || 0) * wNew;
  }
}

// Standard parameter id set resolved per model (present ids only).
const P = {
  headX: 'ParamAngleX',
  headY: 'ParamAngleY',
  headZ: 'ParamAngleZ',
  eyeX: 'ParamEyeBallX',
  eyeY: 'ParamEyeBallY',
  eyeLOpen: 'ParamEyeLOpen',
  eyeROpen: 'ParamEyeROpen',
  bodyX: 'ParamBodyAngleX',
  bodyY: 'ParamBodyAngleY',
  bodyZ: 'ParamBodyAngleZ',
  breath: 'ParamBreath',
};

// Secondary motion (hair, ribbons, skirt, ahoge) comes from the model's own
// physics3.json via the SDK physics instance — the single source of truth.

export class IdleDriver {
  /**
   * @param {import('pixi-live2d-display').Live2DModel} model The loaded model.
   */
  constructor(model) {
    this.model = model;

    // Parameter index/existence cache: resolve each standard id's INDEX
    // once (through the wrapper's getParameterIndex) and reuse it every
    // frame. An index >= getParameterCount() means the rig doesn't have
    // the id (the wrapper hands out "not exist" slots for unknown ids —
    // never write through those). Only ids the rig actually has are
    // cached, so every write through this driver is a guaranteed hit; the
    // core clamps all writes to each parameter's own min/max.
    this._idx = {};
    this._params = new Set(); // ids the rig owns (existence set)
    const core = model.internalModel ? model.internalModel.coreModel : null;
    if (core) {
      const count = core.getParameterCount();
      for (const id of Object.values(P)) {
        const i = core.getParameterIndex(id);
        if (i >= 0 && i < count) {
          this._idx[id] = i;
          this._params.add(id);
        }
      }
    }

    /** Framework auto-behaviors that would fight this driver, disabled —
     * this driver owns them, and layers its parameters ADDITIVELY on top
     * of whatever the framework's own pipeline produces:
     * - CubismEyeBlink: the rig's own blink writes absolute lid values on
     *   the same params as our blink (they would fight every frame).
     * - CubismBreath ("natural movements"): adds its own sway to
     *   ParamAngleX/Y/Z, ParamBodyAngleX and ParamBreath (same channels as
     *   our signs-of-life — doubled sways look wrong).
     * Idle MOTIONS are LEFT ENABLED: the framework auto-plays a random
     * motion from the idle group when none is playing, and motions are
     * what models with authored animations (sways, waves, blinks built
     * into motion files) actually use.
     * PARAMETER LAYERING: the driver cannot write before model.update()
     * (motions would clobber its values) nor in beforeModelUpdate (that
     * fires after physics and its values are discarded by the pipeline's
     * trailing loadParameters() restore). The correct spot — the same one
     * the framework's own expressions use — is after saveParameters()
     * and BEFORE physics.evaluate, so the combined values feed both the
     * physics chains (hair/cloth sway reacts to gaze+motion) and the draw.
     * There is no event there, so the driver wraps physics.evaluate.
     * The internal update pipeline null-checks eyeBlink/breath. */
    const im = model.internalModel;
    if (im) {
      if (im.eyeBlink) im.eyeBlink = null;
      if (im.breath) im.breath = null;
      this._patchPipeline(im);
    }

    /** Eyes' SCREEN position (window px), fed by the renderer after each
     * fit (see setEyeScreen). Resting gaze spots center on it so the head
     * rests level. Defaults to a sensible spot until the first fit. */
    this.eyePx = { x: window.innerWidth / 2, y: window.innerHeight * 0.42 };

    /** Clamped gaze direction of the current frame (eyeX ∈ [-1, 1] units,
     * pitch in deg; yaw+ = her left, pitch+ = up), computed while aiming. */
    this.lookYaw = 0;
    this.lookPitch = 0;

    /** The facial action currently playing, if any. Random scheduled
     * actions were removed by request — only poke reactions use this. */
    this.action = null;

    /** Whole-body pose channel — likewise only fed by poke reactions. */
    this.bodyAction = null;
    /** Whole-body vertical rig offset (px, + = up), fed by the hop/breathing
     * channel and applied by the render loop from the feet anchor. */
    this.poseDy = 0;

    // Poke snap guard: when a poke replaces an action mid-flight, the
    // interrupted action is kept here and its contributions decay over
    // POKE_FADE_MS while the reaction crossfades in (see applyFrame).
    this.fadingFace = null; // { action, t0 }
    this.fadingBody = null; // { action, t0 }

    this.blink = {
      phase: 'open',
      nextAt: performance.now() + 1200 + Math.random() * 2000,
      t0: 0,
      /** Normalized 0..1 lid openness computed for the current frame. */
      open: 1,
    };

    /** Whether the gaze follows the cursor (see setTrackMouse). */
    this.trackMouse = true;

    /** Cursor tracking, viewer-parity: normalized [-1,1] target smoothed
     * toward the pointer (window-center origin) ~0.15/frame. The raw target
     * itself is a local inside updateCursorTracking (see there). */
    this.mouse = { x: 0, y: 0 };

    this.pointer = { x: window.innerWidth / 2, y: window.innerHeight * 0.5, at: 0 };
    // Resting gaze spot used while wandering; retargeted every so often so
    // the eyes make natural saccade hops instead of drifting continuously.
    this.wander = { x: window.innerWidth / 2, y: window.innerHeight * 0.5, nextAt: 0 };
    // Last computed gaze target (window-relative px); actions may offset it.
    // (The blended cursor/wander target itself is derived in
    // updateCursorTracking from this.pointer + this.wander + followAmt.)
    /** Scale applied to the tracking gains this frame (glances/wander run
     * gentler than actual cursor tracking). */
    this.gazeScale = 1;
    /** Smooth cursor engagement (0..1): how much the gaze currently favors
     * the live cursor over the resting/wander spot. Ramps via
     * FOLLOW_ENGAGE_RATE in updateCursorTracking so the follow <-> wander
     * hand-off is a gradual ease, never an instant head snap. */
    this.followAmt = 0;

    // Damped head-follow state (degrees; yaw+ = her left, pitch+ = up).
    // Pitch starts level.
    this.headYaw = 0;
    this.headPitch = NEUTRAL_HEAD_PITCH;

    /** Pitch starts level; yaw starts centered. */
    this.headYaw = 0;
    this.headPitch = NEUTRAL_HEAD_PITCH;

    console.log(
      `[vtuber] idle driver ready (params: ${Object.keys(this._idx).length}; ` +
        `standard set: ${
          Object.keys(P)
            .filter((k) => this.has(P[k]))
            .join(', ') || 'none'
        })`,
    );
  }

  /* ------------------------------------------------------- param write --- */

  has(id) {
    return this._idx[id] !== undefined;
  }

  /** Add `amount` to bucket[id] (creating it). */
  static add(bucket, id, amount) {
    bucket[id] = (bucket[id] || 0) + amount;
  }

  /* -------------------------------------------------------------- blink --- */

  updateBlink(now) {
    const b = this.blink;
    // `open` is a normalized 0..1 lid openness for THIS frame. The state
    // machine always runs a blink to completion (closing → hold → opening) —
    // nothing resets it mid-way, so a blink can never be cut short.
    switch (b.phase) {
      case 'open':
        b.open = 1;
        if (now >= b.nextAt) {
          b.phase = 'closing';
          b.t0 = now;
        }
        break;
      case 'closing': {
        const p = clamp01((now - b.t0) / BLINK_CLOSE_MS);
        b.open = 1 - easeInQuad(p);
        if (p >= 1) {
          b.phase = 'hold';
          b.t0 = now;
        }
        break;
      }
      case 'hold':
        b.open = 0;
        if (now - b.t0 >= BLINK_HOLD_MS) {
          b.phase = 'opening';
          b.t0 = now;
        }
        break;
      case 'opening': {
        const p = clamp01((now - b.t0) / BLINK_OPEN_MS);
        b.open = smoothstep(0, 1, p);
        if (p >= 1) {
          b.phase = 'open';
          // Natural, slightly irregular blink cadence — frequent enough
          // that she never looks like she stopped blinking. Roughly 1 in 8
          // blinks is a quick double.
          const gap = 1800 + Math.random() * 3200;
          b.nextAt = now + (Math.random() < 0.12 ? 220 + Math.random() * 260 : gap);
        }
        break;
      }
    }

    b.closed = 1 - b.open;
    return b.closed;
  }

  /**
   * Apply the blink as the FINAL, authoritative word on the lids — called
   * inside the pipeline wrapper, after every motion/driver write has landed.
   * Both eyes are always driven from the one shared `closed` number so they
   * can never desync. The write is multiplicative on the parameter's CURRENT
   * value (a motion's own eye-open animation survives underneath and the lids
   * close over it).
   */
  applyBlinkTo() {
    const closed = Math.min(1, this.blink.closed || 0);
    if (closed <= 0.001) return;
    const core = this.model.internalModel.coreModel;
    const keep = 1 - closed;
    const li = this._idx[P.eyeLOpen];
    if (li !== undefined) {
      core.setParameterValueByIndex(li, core.getParameterValueByIndex(li) * keep);
    }
    const ri = this._idx[P.eyeROpen];
    if (ri !== undefined) {
      core.setParameterValueByIndex(ri, core.getParameterValueByIndex(ri) * keep);
    }
  }

  /* --------------------------------------------------------------- gaze --- */

  /** Enables/disables cursor tracking. While disabled the pointer is neither
   * captured nor followed — she just wanders around on her own. */
  setTrackMouse(enabled) {
    if (this.trackMouse === enabled) return;
    this.trackMouse = enabled;
    if (!enabled) {
      this.pointer.at = 0; // invalidate the last cursor position right away
      this.wander.nextAt = 0; // pick a fresh wander spot on the next frame
    }
  }

  /** Feed a gaze target (window-relative coords): in-window positions come
   * from the renderer's own mousemove (zero latency), out-window ones from
   * the main-process cursor stream — together the eyes follow the pointer
   * everywhere on screen. */
  setPointer(x, y) {
    if (!this.trackMouse) return;
    this.pointer.x = x;
    this.pointer.y = y;
    this.pointer.at = performance.now();
  }

  /** Eyes' SCREEN position (window px) — kept for gaze-spot anchoring. */
  setEyeScreen(px, py) {
    this.eyePx.x = px;
    this.eyePx.y = py;
  }

  /**
   * Cursor tracking: normalize the gaze target to [-1, 1] around the WINDOW
   * center and exponentially smooth toward it each frame (rate-based so it
   * holds at any refresh). The key change from a hard on/off: this.followAmt
   * ramps smoothly between "following the live cursor" and "resting on the
   * wander spot", so the moment the cursor stops moving (or resumes) the head
   * eases across the boundary instead of turning instantly.
   */
  updateCursorTracking(delta, now) {
    const w = window.innerWidth;
    const h = window.innerHeight;

    // The pointer is "fresh" while it keeps being updated (cursor moving or
    // recently stopped within WANDER_AFTER_MS). We treat that as a DESIRED
    // engagement and ease this.followAmt toward it — no discrete jump.
    const pointerFresh = this.pointer.at > 0 && now - this.pointer.at < WANDER_AFTER_MS;
    const want = this.trackMouse && pointerFresh;
    const ek = 1 - Math.exp(-FOLLOW_ENGAGE_RATE * delta);
    this.followAmt += ((want ? 1 : 0) - this.followAmt) * ek;
    if (this.followAmt < 0.001) this.followAmt = 0;
    else if (this.followAmt > 0.999) this.followAmt = 1;

    // NOTE: the former "steal a glance away from the cursor" behavior is
    // REMOVED — it fired every ~9-19 s and made her briefly look away from a
    // cursor the user was actively moving, which read as an unpredictable
    // "auto-unfollow." The gaze now always follows the cursor while engaged
    // (the grace comes from the followAmt blend below, not random glances).

    // Wander spot: hop between resting places (saccade-style) at rest.
    if (now >= this.wander.nextAt) {
      this.wander.x = w * (0.2 + Math.random() * 0.6);
      this.wander.y = clampGazeSpotY(this.eyePx.y + h * (-0.06 + Math.random() * 0.12), h);
      this.wander.nextAt = now + 1900 + Math.random() * 3200;
    }

    // Normalize a window-relative point to [-1, 1] (center = 0,0; +1 =
    // right/top). Y is FLIPPED (screen y+ down; ParamAngleY+ is up).
    const normX = (px) => clamp((px / w) * 2 - 1, -1, 1);
    const normY = (py) => clamp(1 - (py / h) * 2, -1, 1);

    let rawX;
    let rawY;
    let scale;
    {
      // BLEND between the live cursor and the resting spot by followAmt —
      // this is what makes follow-in and follow-out gradual instead of a
      // snap: as followAmt eases 0 -> 1 the target glides from the wander
      // spot onto the cursor (and back on the way out).
      const f = this.followAmt;
      rawX = normX(this.pointer.x) * f + normX(this.wander.x) * (1 - f);
      rawY = normY(this.pointer.y) * f + normY(this.wander.y) * (1 - f);
      // Gain scale blends too: rest reads calm (0.35), live cursor reads
      // full (1) — no scale discontinuity at the boundary.
      scale = GAZE_WANDER_SCALE + (1 - GAZE_WANDER_SCALE) * f;
    }

    // Exponential smoothing toward the blended target (the sample's
    // `current += (target-current)*0.15` at 60fps, as a rate).
    const k = 1 - Math.exp(-MOUSE_SMOOTH_RATE * delta);
    this.mouse.x += (rawX - this.mouse.x) * k;
    this.mouse.y += (rawY - this.mouse.y) * k;

    this.gazeScale = scale;
  }

  /**
   * Cursor-driven head/eye follow. The smoothed cursor already eases the
   * motion; the head tracks it directly (viewer parity) so cursor reactions
   * feel immediate and fluid instead of lagging behind a second damper.
   */
  updateHeadFollow() {
    const s = this.gazeScale || 1;
    this.headYaw = clamp(
      this.mouse.x * HEAD_YAW_GAIN * s,
      -HEAD_YAW_HARD_MAX,
      HEAD_YAW_HARD_MAX,
    );
    this.headPitch = clamp(
      this.mouse.y * HEAD_PITCH_GAIN * s,
      HEAD_PITCH_HARD_MIN,
      HEAD_PITCH_HARD_MAX,
    );
    // Eyes follow the smoothed mouse directly (sample gain 1).
    this.lookYaw = clamp(this.mouse.x * s, -1, 1);
    this.lookPitch = clamp(this.mouse.y * s, -1, 1);
  }

  /* ------------------------------------------------------ idle actions --- */

  /** Smooth 0 -> 1 -> 0 envelope so actions ease in and out. Squared sine
   * gives zero velocity at both ends — movements start and settle like
   * butter instead of snapping in and out. */
  bump(t) {
    const s = Math.sin(Math.PI * t);
    return s * s;
  }

  /**
   * Facial action lifecycle: random scheduled actions were removed by
   * request, so this channel only ever carries poke reactions — it merely
   * retires an action once its duration has elapsed.
   */
  updateAction(now) {
    if (!this.action) return;
    if ((now - this.action.t0) / this.action.duration >= 1) this.action = null;
  }

  /**
   * Whole-body action lifecycle: same story — the poke reaction (hop) is
   * the only source, so this only retires a finished action.
   */
  updateBodyAction(now) {
    if (!this.bodyAction) return;
    if ((now - this.bodyAction.t0) / this.bodyAction.duration >= 1) {
      this.bodyAction = null;
    }
  }

  /** One quick, light two-footed bounce — kept ONLY as a poke reaction
   * (jumps/bounces are otherwise disabled by request). In Live2D the whole
   * model moves up/down (the rig's position.y), so this is a body-rise
   * action. */
  makeHop() {
    const height = 14 + Math.random() * 8; // screen px
    return {
      duration: 850 + Math.random() * 300,
      blocksFace: true,
      apply: (t, pose) => {
        const tLaunch = 0.14; // little dip ends, pop begins
        const tLand = 0.58; // touchdown
        if (t < tLaunch) {
          const p = smoothstep(0, 1, t / tLaunch);
          pose.dy -= 8 * p;
        } else if (t < tLand) {
          const s = (t - tLaunch) / (tLand - tLaunch);
          const arc = 4 * s * (1 - s);
          const dip = 1 - smoothstep(0, 0.3, s);
          pose.dy += height * arc - 8 * dip;
        } else {
          const p = 1 - smoothstep(0, 1, (t - tLand) / (1 - tLand));
          pose.dy -= 8 * p;
        }
      },
    };
  }

  /* ------------------------------------------------------- poke reaction --- */

  /**
   * Double-tap on the character/container: a bigger reaction than a poke —
   * a playful full-body shake, as if she is delighted you noticed her.
   * BODY-ONLY by design: no face writes, no icon, no expression change
   * (the face belongs to the expression system; procedural face writes
   * were the stuck-half-lidded-eyes bug).
   */
  dblGiggle() {
    const now = performance.now();
    const reaction = () => ({
      duration: 1500 + Math.random() * 500,
      apply: (t, frame) => {
        const g = this.bump(t);
        // playful rapid shake: head roll + body roll at ~6 Hz, decaying
        frame.headRoll = (frame.headRoll || 0) + 10 * Math.sin(12 * Math.PI * t) * g;
        frame.bodyRoll = (frame.bodyRoll || 0) + 6 * Math.sin(10 * Math.PI * t) * g;
        frame.headPitch = (frame.headPitch || 0) - 2 * g;
      },
    });
    // crossfade out whatever was playing (same snap guard as poke())
    if (this.action) this.fadingFace = { action: this.action, t0: now };
    this.action = { t0: now, ...reaction() };
  }

  /**
   * React right away to a poke (a click on her): BODY-ONLY quick
   * responses (rock/tilt/hop) — no face writes (see dblGiggle).
   */
  poke() {
    const now = performance.now();
    const reactions = [];

    // Little happy rock.
    reactions.push(() => ({
      duration: 1600 + Math.random() * 600,
      apply: (t, frame) => {
        const g = this.bump(t);
        frame.bodyRoll = 6 * Math.sin(4 * Math.PI * t) * g;
      },
    }));

    // Startled double-take: head recoils a touch (head only — no brows,
    // no eye writes).
    reactions.push(() => ({
      duration: 1300 + Math.random() * 500,
      apply: (t, frame) => {
        const s = this.bump(t);
        frame.headPitch = (frame.headPitch || 0) - 6 * s;
        frame.gazeY = -window.innerHeight * 0.06 * s;
      },
    }));

    // Curious head tilt (body channel — no blink writes: an
    // action-driven blinkAdd holds the lids and reads as a stuck
    // half-lidded face when it collides with expression eye values).
    reactions.push(() => {
      const amp = Math.random() < 0.5 ? -9 : 9;
      return {
        duration: 1700 + Math.random() * 600,
        apply: (t, frame) => {
          frame.headRoll = amp * this.bump(t);
        },
      };
    });

    // Quick little hop.
    reactions.push(() => ({ kind: 'body', action: this.makeHop() }));

    const make = reactions[Math.floor(Math.random() * reactions.length)];
    const picked = make();
    // Snap guard: the interrupted action is not dropped in a single frame —
    // it fades out over POKE_FADE_MS while the reaction crossfades in.
    // The reaction MUST be stamped with t0 — without it the (now - t0)
    // progress math yields NaN, the reaction never renders, and the
    // finished check never fires, which wedges the whole action channel
    // for the rest of the session.
    if (picked.kind === 'body') {
      if (this.bodyAction) this.fadingBody = { action: this.bodyAction, t0: now };
      this.bodyAction = { t0: now, ...picked.action };
    } else {
      if (this.action) this.fadingFace = { action: this.action, t0: now };
      this.action = { t0: now, ...picked };
    }
  }

  /* ------------------------------------------------- pipeline injection --- */

  /**
   * Inject the driver's parameters into the internal update pipeline at
   * the correct slot: AFTER saveParameters()/motions (so authored animation
   * values are the base the driver adds onto) and BEFORE physics.evaluate
   * (so hair/cloth chains react to the combined values). Done by wrapping
   * the physics object's evaluate — the only seam at that point in the
   * pipeline (no event exists there).
   *
   * Frame discipline: applyFrame() composes a fresh parameter set every
   * frame and parks it in _pendingParams; the pipeline wrapper applies
   * whatever is parked (additive + blink) and clears it. Exactly one
   * application per pipeline run.
   */
  _patchPipeline(im) {
    this._pendingParams = null;
    const physics = im.physics;
    if (physics) {
      const origEvaluate = physics.evaluate.bind(physics);
      physics.evaluate = (model, dt) => {
        this._applyPendingParams();
        origEvaluate(model, dt);
      };
    } else {
      // Model without physics: hook the pipeline's beforeModelUpdate instead
      // (draw-correct; there is no physics to feed anyway).
      im.on('beforeModelUpdate', () => this._applyPendingParams());
    }
  }

  /** Apply the parked parameter composition into the core model (called
   * from the pipeline wrapper each pipeline run). Additive channels use
   * addParameterValueById (an in-flight motion's value survives
   * underneath); the blink is multiplicative on the current lid values, so
   * a motion's own eye-open animation survives and the lids close over it. */
  _applyPendingParams() {
    const pending = this._pendingParams;
    this._pendingParams = null;
    if (!pending) return;
    const core = this.model.internalModel.coreModel;
    for (const [id, amount] of Object.entries(pending.adds)) {
      if (!this._params.has(id)) continue;
      core.addParameterValueById(id, amount, 1);
    }
    this.applyBlinkTo();
  }

  /* -------------------------------------------------------- frame write --- */

  /**
   * Compose everything for this frame. Runs in the renderer's ticker BEFORE
   * model.update(): it computes the frame's parameters but does NOT write
   * them yet — they are parked for the pipeline wrapper, which applies them
   * after motions/saveParameters and before physics, so authored animations
   * are the base, the driver's gaze/breath/blink add on top, and physics
   * chains react to the combination.
   */
  applyFrame(delta) {
    const now = performance.now();

    // Degenerate viewport (minimize/restore race, DPI change): the gaze math
    // divides by the window size and would latch NaN into the damped head
    // state — permanently. Hold the last good pose until the real size is
    // back; this is the same predicate fitModel uses.
    const winW = window.innerWidth;
    const winH = window.innerHeight;
    if (!winW || !winH || winW < 8 || winH < 8) return;

    // Retire any finished (poke-reaction) actions.
    this.updateBodyAction(now);
    this.updateAction(now);

    // Whole-body pose bucket: neutral unless a body action is playing.
    // Channels: dy = vertical px offset, bodyX/bodyY/bodyZ = angle params,
    // breath = 0..1 (added onto the rig's own breath param). The driver
    // keeps the signs of life (breath bob, micro sway) — secondary motion
    // (hair/ribbons/cloth) comes from the model's own physics3.json via the
    // SDK physics, driven by these body/head angles.
    const pose = {
      dy: 0,
      bodyX: 0,
      bodyY: 0,
      bodyZ: 0,
      breath: 0,
    };

    // Always-on signs of life: a soft breathing bob with a hint of chest
    // rise, plus a slow micro sway, so she is never perfectly still. The
    // breath sine runs at the SDK sample's FULL 0..1 amplitude (CubismBreath
    // uses offset 0.5, peak 0.5) — viewer parity, and also the drive that
    // keeps breath-input physics chains above the SDK's movement threshold
    // so their segments stay alive. The sway/breath params are themselves
    // physics inputs, so the authored physics reacts to them.
    // Organic multi-tone breathing + sway: each is a dominant tone plus a
    // second incommensurate low-frequency component (periods in a ~3:2 ratio
    // that never align). A single sine loops visibly and the physics chains
    // it drives mirror that flat periodicity; the summed tones read as living
    // motion. The peak amplitude is preserved (0.8+0.2 = 1.0 for breath, so
    // it still normalizes into [0,1] after the 0.5 offset) so the SDK's
    // MovementThreshold stays comfortably exceeded and the physics chains
    // stay alive.
    const breath =
      0.8 * Math.sin(now * ((2 * Math.PI) / 4500)) +
      0.2 * Math.sin(now * ((2 * Math.PI) / 6770) + 1.3);
    const sway =
      0.9 * Math.sin(now * ((2 * Math.PI) / 7300) + 1.7) +
      0.3 * Math.sin(now * ((2 * Math.PI) / 5360) + 0.4);
    pose.dy += 2.2 * breath;
    pose.breath += 0.5 + 0.5 * breath;
    pose.bodyX += 1.1 * sway;
    pose.bodyZ += 0.5 * sway;

    // Reaction bucket (created before the body action runs so big movements
    // can contribute too).
    const frame = {};
    if (this.bodyAction) {
      const t = (now - this.bodyAction.t0) / this.bodyAction.duration;
      if (t < 1) this.bodyAction.apply(t, pose, frame);
    }
    if (this.action) {
      const t = (now - this.action.t0) / this.action.duration;
      if (t < 1) this.action.apply(t, frame);
    }

    // Poke snap guard: an action interrupted by a poke keeps contributing
    // while it decays, crossfaded with the reaction that replaced it.
    if (this.fadingBody) {
      const p = (now - this.fadingBody.t0) / POKE_FADE_MS;
      if (p >= 1) {
        this.fadingBody = null;
      } else {
        const a = this.fadingBody.action;
        const poseOld = {};
        const frameOld = {};
        a.apply(Math.min(1, (now - a.t0) / a.duration), poseOld, frameOld);
        mergeBucket(pose, poseOld, 1 - p);
        mergeBucket(frame, frameOld, 1 - p);
      }
    }
    if (this.fadingFace) {
      const p = (now - this.fadingFace.t0) / POKE_FADE_MS;
      if (p >= 1) {
        this.fadingFace = null;
      } else {
        const a = this.fadingFace.action;
        const frameOld = {};
        a.apply(Math.min(1, (now - a.t0) / a.duration), frameOld);
        mergeBucket(frame, frameOld, 1 - p);
      }
    }

    // --- gaze: viewer-parity cursor tracking — normalize the target to
    // [-1,1] around the window center, smooth it (0.15/frame @60fps), then
    // let the head follow with the sample's gains (actions may offset the
    // gaze — glances, shy looks — through frame.gazeY).
    this.updateCursorTracking(delta, now);
    this.updateHeadFollow();
    // Startled double-take: the reaction's gazeY (window px, + = down on
    // screen) shifts the EYE look vertically so the recoil reads in the
    // eyes too, alongside the head pitch-up from frame.headPitch. It MUST
    // apply here, after updateHeadFollow (which derives lookPitch from the
    // already-smoothed mouse.y). px -> normalized pitch: a change of Δ px
    // in target y = Δ * -2 / h in lookPitch (+ = up).
    const gazeShift = frame.gazeY || 0;
    if (gazeShift) {
      this.lookPitch = clamp(this.lookPitch + (-2 * gazeShift) / window.innerHeight, -1, 1);
    }

    // --- compose the parameter bucket: everything accumulates ADDITIVELY
    // onto the rig's authored motion/defaults, then is written once, so
    // channels blend instead of clobbering each other. Gaze and blink stay
    // authoritative and the driver stays additive on top of the model's own
    // motion curves (the same layering the official Cubism viewer uses).
    const bucket = {};
    // Head: cursor gaze follow + action offsets, split across the head and
    // body so turns feel articulated. Hard clamps guarantee the composed
    // pose can never lock upward (or bow) no matter which action layers are
    // playing. Two slow incommensurate micro drifts keep the head from ever
    // freezing between actions — perfect stillness is the one thing that
    // reads as a mannequin.
    const microYaw = 0.5 * Math.sin(now * ((2 * Math.PI) / 9700) + 0.5);
    const microPitch = 0.4 * Math.sin(now * ((2 * Math.PI) / 11300) + 2.1);
    const microRoll = 0.25 * Math.sin(now * ((2 * Math.PI) / 8900) + 1.1);
    const gazeS = this.gazeScale || 1;
    // Viewer-parity diagonal head tilt: the official look target adds
    // ParamAngleZ = -30 * x * y (clamped by the parameter range).
    const lookRoll = -30 * this.mouse.x * this.mouse.y * gazeS;
    const yaw = clamp(
      this.headYaw + (frame.headYaw || 0) + microYaw,
      -HEAD_YAW_HARD_MAX,
      HEAD_YAW_HARD_MAX,
    );
    const pitch = clamp(
      this.headPitch + (frame.headPitch || 0) + microPitch,
      HEAD_PITCH_HARD_MIN,
      HEAD_PITCH_HARD_MAX,
    );
    const roll = (frame.headRoll || 0) + microRoll + lookRoll;
    // Head angles (viewer gains 30/30), eyes at the sample's gain of 1 on
    // the smoothed mouse.
    if (this.has(P.headX)) IdleDriver.add(bucket, P.headX, yaw);
    if (this.has(P.headY)) IdleDriver.add(bucket, P.headY, pitch);
    if (this.has(P.headZ)) IdleDriver.add(bucket, P.headZ, roll);
    if (this.has(P.eyeX)) IdleDriver.add(bucket, P.eyeX, this.lookYaw);
    if (this.has(P.eyeY)) IdleDriver.add(bucket, P.eyeY, this.lookPitch);

    // Body channels: torso lean follows the cursor at the sample's gain
    // (mouseX * 10) on top of the idle sway lean.
    const bodyLeanX = this.mouse.x * gazeS * BODY_YAW_GAIN;
    if (this.has(P.bodyX)) {
      IdleDriver.add(bucket, P.bodyX, clamp(pose.bodyX + bodyLeanX, -10, 10));
    }
    if (this.has(P.bodyY)) IdleDriver.add(bucket, P.bodyY, clamp(pose.bodyY, -10, 10));
    // Body roll (ParamBodyAngleZ): the idle sway lean (pose.bodyZ) plus the
    // poke "happy rock" / double-take playfulness (frame.bodyRoll).
    if (this.has(P.bodyZ)) {
      IdleDriver.add(bucket, P.bodyZ, clamp(pose.bodyZ + (frame.bodyRoll || 0), -10, 10));
    }
    if (this.has(P.breath)) IdleDriver.add(bucket, P.breath, clamp01(pose.breath));

    this.updateBlink(now);

    // --- park the composed parameters for the pipeline wrapper: applied
    // inside the internal update pipeline after motions/saveParameters and
    // before physics — see _patchPipeline — so authored animations are the
    // base, the driver's gaze/breath/blink add on top, and physics chains
    // react to the combination.
    this._pendingParams = {
      adds: bucket,
    };

    // --- whole-body vertical offset (the hop's rise/dip), pivoting the
    // whole rig around the fit's feet anchor. The position itself is owned
    // by the renderer (fitModel + the render loop apply this offset from
    // the anchor every frame), so nothing accumulates and the offset can
    // never desync from the fit clamps.
    this.poseDy = pose.dy;
  }
}
