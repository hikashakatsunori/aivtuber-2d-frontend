import './styles.css';
// Chromium's CSP blocks `new Function` (script-src 'self'), which PixiJS
// v6 uses for shader/batch codegen — this shim replaces it with a
// CSP-safe path. Must be imported BEFORE any renderer/sprite is created.
import { install } from '@pixi/unsafe-eval';
import * as PIXI from 'pixi.js';
install(PIXI);
import { Live2DModel, CubismPhysics } from 'pixi-live2d-display/cubism4';
import {
  createIcons,
  Pin,
  PinOff,
  Plus,
  Minus,
  X,
  MousePointer,
  MousePointer2Off,
  ScanBox,
  PersonStanding,
  MessageCircleHeart,
} from 'lucide';
import { MotionDirector } from './motion-director.js';
import { setupOverlay } from './overlay.js';
import { setupEditMode } from './edit-mode.js';

createIcons({
  icons: {
    Pin,
    PinOff,
    Plus,
    Minus,
    X,
    MousePointer,
    MousePointer2Off,
    ScanBox,
    PersonStanding,
    MessageCircleHeart,
  },
});

/* ---------------------------------------------------------------- stage --- */
// Transparent WebGL canvas hosted by the frameless overlay window. The
// character is rendered against a fully transparent clear color so only she
// (and the toolbar) is visible on the desktop.

// pixi-live2d-display 0.4.x rides on PixiJS v6. When used as an ESM module
// (no script-tag global), the plugin needs the PIXI global exposed once and
// its ticker registered so `autoUpdate`/`autoInteract` wiring can find the
// Ticker class. The Cubism Core runtime script is loaded by index.html
// BEFORE this module evaluates (window.Live2DCubismCore must exist at
// import time, or the framework import throws).
window.PIXI = PIXI;
Live2DModel.registerTicker(PIXI.Ticker);

/* ------------------------------------------------ error visibility ---
 * An always-on overlay that fails SILENTLY is the worst failure mode: a
 * single unhandled rejection in the render loop freezes the character with
 * no on-screen trace. These window-level handlers turn that invisible
 * freeze into a logged banner; the render-loop guard below keeps the loop
 * alive across a bad frame instead of dying on it. Errors are surfaced via
 * console.error so the main process banner (which forwards renderer console
 * output) shows them too.
 */
window.addEventListener('error', (e) => {
  console.error('[vtuber] uncaught window error:', e?.error || e?.message, e?.error?.stack || '');
});
window.addEventListener('unhandledrejection', (e) => {
  console.error('[vtuber] unhandled promise rejection:', e?.reason);
});

// Throttled logging so a repeating frame error (e.g. a transient model
// glitch) rings loud once instead of spamming thousands of identical lines.
let lastFrameErrorAt = 0;
const FRAME_ERROR_LOG_RATE = 1000; // ms between repeated frame-error logs
function reportFrameError(err) {
  const now = performance.now();
  if (now - lastFrameErrorAt < FRAME_ERROR_LOG_RATE) return;
  lastFrameErrorAt = now;
  console.error('[vtuber] frame error (loop continues):', err, err?.stack || '');
}

const app = new PIXI.Application({
  antialias: true,
  autoDensity: true, // canvas CSS size stays in CSS px, buffer at native DPI
  resolution: window.devicePixelRatio || 1,
  backgroundAlpha: 0, // fully transparent clear — only she is visible
  powerPreference: 'high-performance',
});
document.getElementById('stage-holder').appendChild(app.view);

// The model renders INSIDE this container (a PIXI.Container transform is
// "the rig" — it carries the fitted position/scale, exactly like the
// reference's rig group).
const stage = new PIXI.Container();
app.stage.addChild(stage);

const state = {
  model: null, // Live2DModel instance
  rig: null, // Container carrying the fitted position/scale
  unitBounds: null, // model bounds at unit scale (measured once per load)
  director: null, // MotionDirector (smooth authored-motion mixer)
  scaleMul: 1,
  trackMouse: true, // whether the gaze follows the global cursor
  charRect: null, // screen-space character rect for hit-testing (per frame)
  // User's character offset inside the window, fractions of the window
  // (x+ = right, y+ = down on screen). Default: centered, feet on the
  // window's bottom margin. The window itself is the container the
  // character is fitted into — resizing it re-fits her live.
  charOffset: { x: 0, y: 0 },
};

/* ------------------------------------------------------------------- fit --- */
// Fitting works in window PX exactly like the reference: the model's
// unit-scale bounds (its layout frame in Cubism model space) are scaled so
// she fits the window's safe area with her feet resting just above the
// bottom margin, then shifted by the user's offset and clamped so a visible
// portion always stays in view.

// Safe margins (fractions of the viewport) kept around the character when
// fitting. The top margin is generous so upward moves have headroom and the
// head never clips the top edge; the bottom pad keeps the feet just above the
// window edge.
const FIT_MARGIN_SIDE = 0.04;
const FIT_MARGIN_TOP = 0.1;
const FIT_MARGIN_BOTTOM = 0.02;
const FIT_BOTTOM_PAD = 4;

// Last viewport the fit was computed for — the render loop compares these to
// the live size every frame so a missed/stale resize event (minimize →
// maximize, DPI changes) can never leave the character mis-positioned.
let lastFitW = 0;
let lastFitH = 0;
let lastFitDPR = 0;
// Fitted geometry from the last fitModel run — shared with the character
// drag so it clamps with exactly the same limits the rendering uses.
let lastFitGeometry = null; // { widthPx, heightPx, anchorX, anchorY }

/** Measure the model's bounds at unit scale (once per load). The Live2D
 * display object spans `internalModel.width/height` — the moc3 canvas
 * dimensions in PIXELS (scaled by the model3.json Layout when present).
 * The display frame's origin is top-left; the character's FEET sit at the
 * canvas bottom (Cubism draws upward from y=0). */
function ensureUnitBounds() {
  const model = state.model;
  if (!model) return false;
  if (state.unitBounds) return true;
  const im = model.internalModel;
  if (!im) return false;
  const width = im.width;
  const height = im.height;
  if (!(width > 0) || !(height > 0)) return false;
  state.unitBounds = {
    width,
    height,
  };
  applyRestTransform();
  return true;
}

/** Offset the model inside the rig so her feet's bottom-center sits at the
 * rig's origin — whole-body poses (sways, rises) then pivot around the
 * feet. The Live2DModel display object spans its layout frame top-left to
 * bottom-right in DISPLAY space (y+ down); anchor (0.5, 1) puts the pivot
 * at the bottom-center of the canvas — where the feet are. */
function applyRestTransform() {
  const model = state.model;
  if (!model) return;
  model.anchor.set(0.5, 1);
}

/** The container rect in window px — the window itself is the container. */
function containerPx() {
  return { x: 0, y: 0, w: window.innerWidth, h: window.innerHeight };
}

// Minimum px of the model that must stay inside the window on each axis.
// She may hang off ANY edge (the overlay clips her), but can never be pushed
// entirely off-screen — a visible, grabbable portion always remains.
const MIN_VISIBLE_PX = 80;

/**
 * Clamp a feet anchor (window px) so she can never be lost off-screen — the
 * ONE limit used by both the rendering (fitModel) and the character drag,
 * which is what makes the drag symmetric: the character follows the cursor
 * exactly everywhere she can actually be rendered, and stops precisely
 * where the render clamp stops her. The model may cross any window edge —
 * left, right, top and bottom alike — as long as at least MIN_VISIBLE_PX px
 * of it stay in view on that axis.
 */
function clampFeetPx(feetPx, feetPy, widthPx, heightPx, W, H) {
  const half = widthPx / 2;
  const keepX = Math.min(MIN_VISIBLE_PX, widthPx);
  const keepY = Math.min(MIN_VISIBLE_PX, heightPx);
  // Horizontal: at least keepX px of the model stay inside the window.
  const x = Math.min(Math.max(feetPx, keepX - half), W - keepX + half);
  // feetPy is the model's BOTTOM; its top is feetPy - heightPx. Going up the
  // bottom must stay in view; going down the top must stay in view.
  const y = Math.min(Math.max(feetPy, keepY), H - keepY + heightPx);
  return { x, y };
}

/**
 * Clamp a proposed character offset (window px) with the same visibility
 * limits the rendering applies (see clampFeetPx). Used live during the
 * character drag.
 */
function clampCharOffsetPx(offPx) {
  const g = lastFitGeometry;
  if (!g) return offPx;
  const feet = clampFeetPx(
    g.anchorX + offPx.x,
    g.anchorY + offPx.y,
    g.widthPx,
    g.heightPx,
    window.innerWidth,
    window.innerHeight,
  );
  return { x: feet.x - g.anchorX, y: feet.y - g.anchorY };
}

/**
 * Fit the character to the current viewport: renderer resolution, model
 * scale and position are all recomputed from scratch, so a resize/maximize/
 * restore can never accumulate drift or clip the face. The window itself is
 * the container: she is fitted into the full window, then shifted by the
 * user's character offset.
 *
 * Positioning works in window PX (intuitive, resolution-independent math):
 *  1. feet anchor = window bottom safe margin + user offset,
 *  2. clamp the resulting model rect against the window: she may hang off
 *     any edge, but at least MIN_VISIBLE_PX px of her stay in view, so she
 *     can never be lost off-screen. The clamp result is written back to
 *     state.charOffset so stored, rendered and persisted positions agree.
 */
function fitModel() {
  const model = state.model;
  const rig = state.rig;
  if (!model || !rig) return;
  if (!ensureUnitBounds()) return;

  const W = window.innerWidth;
  const H = window.innerHeight;
  // While a window is minimized (or mid-transition) Windows can report a
  // degenerate viewport. Fitting against it would blow up the scale/position,
  // so skip and retry until the real size is back.
  if (!W || !H || W < 8 || H < 8) {
    requestAnimationFrame(fitModel);
    return;
  }

  // The device pixel ratio can change (monitor moves, OS zoom) — keep the
  // drawing buffer in sync or the fit math and the canvas disagree.
  const dpr = window.devicePixelRatio || 1;
  app.renderer.resolution = dpr;
  app.renderer.resize(W, H);
  lastFitW = W;
  lastFitH = H;
  lastFitDPR = dpr;

  const b = state.unitBounds;
  const c = containerPx();

  // Scale to fit the window's safe area, then apply the user's scale
  // multiplier. unitBounds is in canvas PIXELS (the layout frame), and the
  // display object spans exactly width×height at scale 1 — so scale maps
  // canvas px → screen px directly.
  const marginX = c.w * FIT_MARGIN_SIDE;
  const marginTop = c.h * FIT_MARGIN_TOP;
  const marginBottom = c.h * FIT_MARGIN_BOTTOM + FIT_BOTTOM_PAD;
  const availW = Math.max(1, c.w - marginX * 2);
  const availH = Math.max(1, c.h - marginTop - marginBottom);
  const scale = Math.min(availW / b.width, availH / b.height) * state.scaleMul;
  rig.scale.set(scale);

  // Model extent on screen at this scale.
  const widthPx = b.width * scale;
  const heightPx = b.height * scale;

  // Feet anchor in window px: window bottom safe margin + user offset,
  // clamped to the window visibility limits (shared with the character drag).
  const anchorX = c.x + c.w / 2;
  const anchorY = c.y + c.h - marginBottom;
  lastFitGeometry = { widthPx, heightPx, anchorX, anchorY };
  const feet = clampFeetPx(
    anchorX + state.charOffset.x * W,
    anchorY + state.charOffset.y * H,
    widthPx,
    heightPx,
    W,
    H,
  );
  const feetPx = feet.x;
  const feetPy = feet.y;

  // Write the clamped anchor back as fractions so stored state matches what
  // is rendered (a maximize can otherwise keep re-amplifying a stale offset).
  const offX = (feetPx - anchorX) / W;
  const offY = (feetPy - anchorY) / H;
  if (Math.abs(offX - state.charOffset.x) > 1e-4 || Math.abs(offY - state.charOffset.y) > 1e-4) {
    state.charOffset = { x: offX, y: offY };
    window.overlay.setCharOffset(state.charOffset);
  }

  // Window px → screen position. The rig origin is the feet anchor; the
  // model is anchored bottom-center inside it (applyRestTransform), so the
  // rig position IS the feet position in screen px.
  rig.position.set(feetPx, feetPy);
}

/* ------------------------------------------------------------- hit-test --- */

/**
 * The model's fitted rect in window px, cached for the overlay's
 * hit-testing. The bounds are static per fit (the model may sway but her
 * envelope stays within the frame), so it recomputes on every fitModel —
 * no per-frame walk of the render tree.
 */
function updateCharacterRect() {
  const model = state.model;
  if (!model || !lastFitGeometry) {
    state.charRect = null;
    return;
  }
  const g = lastFitGeometry;
  const x = state.rig.position.x - g.widthPx / 2;
  const y = state.rig.position.y - g.heightPx;
  const width = g.widthPx;
  const height = g.heightPx;

  // Tighten the box a bit so clicks near transparent corners pass through.
  const insetX = width * 0.12;
  const insetTop = height * 0.06;
  state.charRect = {
    x: x + insetX,
    y: y + insetTop,
    width: width - insetX * 2,
    height: height - insetTop,
  };
}

/* -------------------------------------------------------------- loading --- */

/** Parse + prepare the Live2D model: idle-motion setup and physics fallback.
 * Post-load physics fallback: when the model3.json has no
 * FileReferences.Physics entry (so the runtime loaded none), fetch the
 * first *.physics3.json in the model folder (main-process IPC scan) and
 * attach a real SDK physics instance to the internal model — same
 * CubismPhysics.create the runtime itself uses, every group instantiated,
 * nothing filtered. */
async function buildModel(url, rel) {
  // Do NOT override `idleMotionGroup`: pixi-live2d-display defaults to the
  // standard Cubism group name "Idle". Overriding it with lowercase "idle"
  // broke auto-idle/preload for every model whose model3.json uses "Idle".
  const model = await Live2DModel.from(url, {
    autoInteract: false, // pointer interactions are owned by the overlay
    autoUpdate: false, // the render loop drives updates (single ticker)
    // Preload every motion group (Idle + TapBody for Hiyori) so switching
    // motions and tap reactions never wait on a network load.
    motionPreload: 'ALL',
  });
  configureIdleMotionGroup(model, rel);
  const im = model.internalModel;
  if (im && !im.physics) {
    try {
      const found = await window.overlay?.findPhysics?.(rel);
      if (found && found.length) {
        // Names returned by find-physics are relative to the model folder,
        // matching settings.resolveURL's base (the model3.json directory).
        const res = await fetch(im.settings.resolveURL(found[0]));
        if (res.ok) {
          const data = await res.json();
          im.physics = CubismPhysics.create(data);
          console.log(
            `[physics] ${rel}: no loaded physics — fallback loaded ${found[0]} (${data.PhysicsSettings?.length ?? 0} groups)`,
          );
        } else {
          console.warn(`[physics] ${rel}: fallback ${found[0]} returned HTTP ${res.status}`);
        }
      } else {
        console.log(`[physics] no physics for ${rel}`);
      }
    } catch (err) {
      console.warn(`[physics] ${rel}: fallback load failed:`, err?.message ?? err);
    }
  }
  const director = new MotionDirector(model);
  await director.init();
  return { model, director };
}

/** Resolve the model's idle motion group case-insensitively ("Idle" is the
 * Cubism convention, but some rigs author lowercase "idle"). The framework
 * only auto-plays/preloads motions from `motionManager.groups.idle`, and the
 * lookup is case-sensitive, so a mismatch silently disables authored idle
 * animations. */
function configureIdleMotionGroup(model, rel) {
  const mm = model.internalModel?.motionManager;
  const defs = mm?.definitions;
  if (!mm || !defs) return;
  const keys = Object.keys(defs);
  if (!keys.length) return;
  const current = mm.groups?.idle ?? 'Idle';
  const idleGroup = keys.includes(current)
    ? current
    : keys.find((group) => group.toLowerCase() === 'idle');
  if (!idleGroup) {
    console.log(`[vtuber] ${rel}: no idle motion group (groups: ${keys.join(', ')})`);
    return;
  }
  if (mm.groups.idle !== idleGroup) {
    mm.groups.idle = idleGroup;
    // setupMotions ran in the manager constructor before this correction;
    // preload the real idle group so the first auto-idle starts instantly.
    for (let i = 0; i < (defs[idleGroup]?.length ?? 0); i++) {
      Promise.resolve(mm.loadMotion(idleGroup, i)).catch(() => {});
    }
  }
  console.log(
    `[vtuber] ${rel}: idle motion group "${idleGroup}" (${defs[idleGroup]?.length ?? 0} motion(s))`,
  );
}

/** Attach the Live2D model to the stage and start its motion director. */
function attachModel(model, director, rel) {
  // The rig carries the fitted position/scale; the model inside it is
  // anchored at her feet — whole-body idle animations (sways, rises) pivot
  // the rig transform around that anchor.
  state.rig = stage;
  state.model = model;
  state.director = director;
  state.unitBounds = null;
  applyRestTransform();
  state.rig.addChild(model);
  fitModel();

  // If the bounds weren't measurable yet, keep retrying the fit over the
  // next frames until the measurement lands, so she never stays
  // mis-positioned. Capped: a model whose bounds never materialize must not
  // spin a retry loop forever in a 24/7 app.
  if (!state.unitBounds) {
    let attempts = 0;
    const retryFit = () => {
      fitModel();
      if (!state.unitBounds) {
        if (++attempts < 240) {
          requestAnimationFrame(retryFit);
        } else {
          console.warn(`[vtuber] could not measure model bounds: ${rel}`);
        }
      }
    };
    requestAnimationFrame(retryFit);
  }

  console.log(
    `[vtuber] model ready: ${rel}` +
      (state.unitBounds
        ? ` ${state.unitBounds.width.toFixed(0)}x${state.unitBounds.height.toFixed(0)}`
        : ''),
  );
}

async function loadModel(url, rel) {
  console.log(`[vtuber] loading model: ${rel}`);
  try {
    const { model, director } = await buildModel(url, rel);
    attachModel(model, director, rel);
  } catch (err) {
    console.error('[vtuber] failed to load model:', err);
  }
}

/* ------------------------------------------------------- overlay wiring --- */

// Gaze tracking uses the model's built-in Cubism FocusController (the same
// smoothed look controller the official viewer uses). Two feeds, each on its
// lowest-latency path:
//  - IN-WINDOW: the renderer's own mousemove listener — no IPC hop.
//  - OUT-OF-WINDOW: the main process streams the global cursor
//    (window-relative) over IPC.
function setLookTarget(x, y) {
  const im = state.model?.internalModel;
  if (!im?.focusController || !state.trackMouse) return;
  const w = window.innerWidth || 1;
  const h = window.innerHeight || 1;
  const nx = Math.max(-1, Math.min(1, (x / w) * 2 - 1));
  const ny = Math.max(-1, Math.min(1, 1 - (y / h) * 2));
  im.focusController.focus(nx, ny);
}
window.addEventListener('mousemove', (e) => {
  setLookTarget(e.clientX, e.clientY);
});
window.overlay.onCursor(({ x, y }) => setLookTarget(x, y));

// Container/character edit modes. The window itself is the container:
// 'container' mode resizes/moves the actual window (bounds go to the main
// process in screen coords), 'character' mode moves her inside it. The
// character offset is stored as fractions of the window so it survives
// window resizes. Declared BEFORE the render loop and refit handler below,
// both of which call editUI.refresh() — module evaluation order must
// guarantee the binding exists when they run.
const editUI = setupEditMode({
  getRect: containerPx,
  getWindowBounds: () => ({
    x: window.screenX,
    y: window.screenY,
    w: window.innerWidth,
    h: window.innerHeight,
  }),
  onWindowBoundsChanged: (bounds) => window.overlay.setWindowBounds(bounds),
  getCharOffset: () => ({
    x: state.charOffset.x * window.innerWidth,
    y: state.charOffset.y * window.innerHeight,
  }),
  // Same visibility limits the rendering uses — keeps the drag symmetric
  // (the character never lags behind or detaches from the cursor).
  clampCharOffset: clampCharOffsetPx,
  onCharOffsetChanged: (off) => {
    state.charOffset = {
      x: off.x / window.innerWidth,
      y: off.y / window.innerHeight,
    };
    fitModel();
    window.overlay.setCharOffset(state.charOffset);
  },
});

/* ---------------------------------------------------------- render loop --- */

let lastNow = performance.now();
// The single ticker drives everything: model update → render. autoUpdate=false
// on the model means Pixi's own render-on-tick is replaced by our explicit
// render() so nothing is drawn twice per frame. NOTE: TickerPlugin adds its
// render listener with the Application as context — remove() must pass the
// same context to match (fn-only removal silently fails).
app.ticker.remove(app.render, app);
app.ticker.add(() => {
  const now = performance.now();
  // Clamp delta so a paused/background window doesn't teleport the animations.
  // The clamp also guarantees dt is NEVER zero (the physics integration and
  // the mouse smoothing both divide/multiply through it).
  const delta = Math.min(0.05, Math.max(0.001, (now - lastNow) / 1000));
  lastNow = now;

  try {
    // Belt-and-braces resize handling: if the viewport (or DPI) differs from
    // what the fit assumes — which can happen when a minimize/maximize cycle
    // skips or reorders resize events — refit right now. This is what keeps the
    // character centered and fully visible after the window is restored.
    const W = window.innerWidth;
    const H = window.innerHeight;
    const dpr = window.devicePixelRatio || 1;
    if (
      state.model &&
      W >= 8 &&
      H >= 8 &&
      (W !== lastFitW || H !== lastFitH || dpr !== lastFitDPR)
    ) {
      fitModel();
      editUI.refresh();
    }

    if (state.model) {
      // NOTE: Live2DModel.update() expects MILLISECONDS (the framework's own
      // ticker feeds it deltaMS). The internal model update — motion mixing,
      // focus/look, breath, physics and pose — runs during the app.render()
      // below in the standard Cubism pipeline order.
      state.model.update(delta * 1000);
    }
  } catch (err) {
    // One bad frame must not kill the always-on loop: log it (throttled)
    // and continue rendering the next frame. See reportFrameError above.
    reportFrameError(err);
  }
  app.render();
  updateCharacterRect();
});

// Refit whenever the window/canvas changes size. Fit immediately, then again
// on the next frame so any layout settle is caught — the character must
// never drift or get the face cut off on maximize/restore. Focus and
// visibility changes cover restore-from-minimized cases where a resize event
// arrives late or not at all.
const refit = () => {
  fitModel();
  editUI.refresh();
  requestAnimationFrame(fitModel);
};
window.addEventListener('resize', refit);
window.addEventListener('focus', refit);
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) refit();
});

/* ------------------------------------------------------- overlay wiring --- */

// The tray can flip mouse tracking and edit modes too — stay in sync.
window.overlay.onStateChanged(({ trackMouse, editMode }) => {
  if (typeof trackMouse === 'boolean') {
    state.trackMouse = trackMouse;
    if (!trackMouse) state.model?.internalModel?.focusController?.focus(0, 0);
  }
  if (typeof editMode === 'string') editUI.setMode(editMode);
});

setupOverlay({
  getCharacterRect: () => state.charRect,
  overEditUI: (x, y) => editUI.isOver(x, y),
  onPoke: () => {
    // Hiyori's authored TapBody reaction is blended in over the continuous
    // idle stream; repeated clicks crossfade a fresh TapBody in smoothly.
    state.director?.triggerTap();
  },
  onScale: (factor) => {
    state.scaleMul = Math.min(2.5, Math.max(0.4, state.scaleMul * factor));
    fitModel();
    // Persist the chosen size (fire-and-forget; the main process clamps
    // again on its side).
    window.overlay.setScaleMul?.(state.scaleMul);
  },
});

(async () => {
  try {
    const { model, modelUrl, trackMouse, charOffset, scaleMul } = await window.overlay.getState();
    state.trackMouse = trackMouse !== false;
    if (Number.isFinite(scaleMul)) {
      state.scaleMul = Math.min(2.5, Math.max(0.4, scaleMul));
    }
    if (charOffset && Number.isFinite(charOffset.x) && Number.isFinite(charOffset.y)) {
      state.charOffset = charOffset;
    }
    if (modelUrl) {
      await loadModel(modelUrl, model);
    } else {
      console.warn('[vtuber] no model found under character_models (expected Hiyori/)');
    }
  } catch (err) {
    console.error('[vtuber] boot failed:', err);
  }
})();
