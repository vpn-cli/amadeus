import type { SessionState } from "@amadeus/protocol";

/**
 * The character of the jelly orb: its face and its body language.
 *
 * Each frame, update() turns the server state, the audio level, the pointer and
 * the time into a Pose. The face and the body are separate layers, as in a
 * character state machine. Blinks, glances and idle actions come at random times,
 * so the orb does not loop.
 *
 * States:
 * - IDLE / ENDED: calm smile, looks around, random hops, wiggles, tilts, yawns.
 *   After a long time with no interaction it falls asleep, and startles awake.
 * - LISTENING: wide eyes, raised brows, a curious head tilt, nods on each syllable
 *   of the user, and rings of light that move in to the face.
 * - THINKING: eyes search up and to the side, one brow up, a three-dot indicator.
 * - SPEAKING: a mouth shape for each syllable, bobs, and rings that move out.
 *
 * Interaction: the eyes follow the pointer; fast pointer moves push the jelly and
 * can make it flinch; a press and drag stretches it, and it snaps back with a
 * wobble; a click dents it at that point; a hover on a "start" button excites it;
 * a scroll wobbles it.
 *
 * No three.js here: the scene only draws the Pose. The random source is injected,
 * so tests can use a seeded generator.
 */

export type Rng = () => number;

export interface Pose {
  /** Eye height: 1 = normal, more than 1 = wide open. */
  readonly eyeOpen: number;
  /** Blink: 1 = open, 0 = closed. */
  readonly blink: number;
  /** Happy eyes (upward arcs), in [0, 1]. */
  readonly squint: number;
  /** Where the eyes look, each axis in [-1, 1] (y up). */
  readonly gazeX: number;
  readonly gazeY: number;
  /** Brow lift, in [-1, 1], for the left and the right brow. */
  readonly browL: number;
  readonly browR: number;
  /** Brow angle: more than 0 lifts the inner ends (curious), less than 0 lowers them (focused). */
  readonly browTilt: number;
  /** Mouth curve: 1 = smile, -1 = frown. */
  readonly smile: number;
  /** How far the mouth opens, in [0, 1]. */
  readonly mouthOpen: number;
  /** Mouth width: 1 = normal. */
  readonly mouthWidth: number;
  /** Mouth shift to the side, in [-1, 1]. */
  readonly mouthX: number;
  /** Cheek blush, in [0, 1]. */
  readonly blush: number;
  /** Height of the hop, in scene units, and its vertical speed. */
  readonly hopY: number;
  readonly hopSpeed: number;
  /** A kick for the size spring in this frame (landing: less than 0, poke: more than 0). */
  readonly kick: number;
  /** Head roll, yaw and pitch, in radians. */
  readonly tilt: number;
  readonly turn: number;
  readonly nod: number;
  /** Extra squash: more than 0 = taller, less than 0 = wider. */
  readonly stretch: number;
  /** Extra size from a hover, as a fraction. */
  readonly puff: number;
  /** Extra jelly ripples, in scene units. */
  readonly ripple: number;
  /** Strength of the sound rings, in [0, 1], and their direction (1 = in, -1 = out). */
  readonly rings: number;
  readonly ringDir: number;
  /** Stretch of the jelly toward a drag, in scene units (x right, y up). */
  readonly pullX: number;
  readonly pullY: number;
  /** Where the last poke hit, on the face disc, and its age in seconds. */
  readonly dentX: number;
  readonly dentY: number;
  readonly dentAge: number;
  /** Visibility of the thinking dots, in [0, 1]. */
  readonly dots: number;
}

export interface CharacterInput {
  readonly state: SessionState;
  /** Smoothed audio level in [0, 1] of the active source (mic or agent). */
  readonly level: number;
  /** Strength of the body movement in [0, 1]. 0 for reduced motion. */
  readonly motion: number;
}

interface Spring {
  x: number;
  v: number;
}

interface Hop {
  readonly start: number;
  readonly height: number;
}

type ActionKind = "tilt" | "happy" | "yawn" | "startle";

interface Action {
  readonly kind: ActionKind;
  readonly start: number;
  readonly end: number;
}

/** Expression targets (the face) before smoothing. */
interface Face {
  eyeOpen: number;
  squint: number;
  browL: number;
  browR: number;
  browTilt: number;
  smile: number;
  mouthOpen: number;
  mouthWidth: number;
  mouthX: number;
  blush: number;
}

/** A mouth shape for a syllable: width and how far it opens. */
interface Viseme {
  readonly width: number;
  readonly open: number;
}

/** Wide "a", round "o", flat "e", small "u". */
export const VISEMES: readonly Viseme[] = [
  { width: 1.15, open: 1 },
  { width: 0.62, open: 1 },
  { width: 1.3, open: 0.45 },
  { width: 0.7, open: 0.6 },
];

const BLINK_SECONDS = 0.16;
const CROUCH_SECONDS = 0.1;
const POINTER_HOLD_SECONDS = 2.5;
const ONSET_THRESHOLD = 0.1;
/** Seconds with no interaction in IDLE before the orb falls asleep. */
export const SLEEP_AFTER_SECONDS = 16;
/** The longest stretch of a drag, in scene units. */
const MAX_PULL = 0.5;
/** Pointer speed (pointer units per second) that makes the orb flinch when it passes near. */
const FLINCH_SPEED = 4;

function between(rng: Rng, low: number, high: number): number {
  return low + (high - low) * rng();
}

function clamp(value: number, low: number, high: number): number {
  return Math.min(high, Math.max(low, value));
}

/** Exponential approach factor for a time constant tau (seconds). */
function follow(dt: number, tau: number): number {
  return dt > 0 && tau > 0 ? 1 - Math.exp(-dt / tau) : dt > 0 ? 1 : 0;
}

function stepSpring(
  s: Spring,
  target: number,
  stiffness: number,
  damping: number,
  dt: number,
): void {
  s.v += (stiffness * (target - s.x) - damping * s.v) * dt;
  s.x += s.v * dt;
}

/** Flight time of a hop of a given height (higher hops stay longer in the air). */
export function hopSeconds(height: number): number {
  return 0.3 + 0.9 * height;
}

/** The base face for a state. side (-1 or 1) gives asymmetric expressions a direction. */
export function faceForState(
  state: SessionState,
  level: number,
  side: number,
  viseme: Viseme = VISEMES[0]!,
): Face {
  const l = clamp(level, 0, 1);
  switch (state) {
    case "LISTENING":
      return {
        eyeOpen: 1.22 + 0.08 * l,
        squint: 0,
        browL: 0.75 + 0.25 * l,
        browR: 0.75 + 0.25 * l,
        browTilt: 0.45,
        smile: 0.25,
        mouthOpen: 0.1 + 0.1 * l,
        mouthWidth: 0.55,
        mouthX: 0,
        blush: 0.55,
      };
    case "THINKING":
      return {
        eyeOpen: 0.82,
        squint: 0,
        browL: side < 0 ? 0.9 : -0.3,
        browR: side < 0 ? -0.3 : 0.9,
        browTilt: -0.35,
        smile: -0.15,
        mouthOpen: 0,
        mouthWidth: 0.6,
        mouthX: 0.45 * side,
        blush: 0.35,
      };
    case "SPEAKING":
      return {
        eyeOpen: 0.98,
        squint: 0.3 * l,
        browL: 0.15 + 0.45 * l,
        browR: 0.15 + 0.45 * l,
        browTilt: 0.15,
        smile: 0.7,
        mouthOpen: clamp(1.15 * l * viseme.open, 0, 1),
        mouthWidth: viseme.width * (0.9 + 0.2 * l),
        mouthX: 0,
        blush: 0.7,
      };
    case "ENDED":
      return {
        eyeOpen: 0.78,
        squint: 0,
        browL: 0,
        browR: 0,
        browTilt: 0.2,
        smile: 0.35,
        mouthOpen: 0,
        mouthWidth: 0.85,
        mouthX: 0,
        blush: 0.45,
      };
    case "IDLE":
    default:
      return {
        eyeOpen: 1,
        squint: 0,
        browL: 0,
        browR: 0,
        browTilt: 0,
        smile: 0.6,
        mouthOpen: 0,
        mouthWidth: 1,
        mouthX: 0,
        blush: 0.6,
      };
  }
}

export class OrbCharacter {
  private readonly rng: Rng;

  private lastState: SessionState | null = null;
  private side = 1;
  private lastInteractionAt = 0;
  private sleeping = false;

  private nextBlinkAt: number;
  private blinkStart = -10;
  private queuedBlinkAt = -1;

  private gazeTargetX = 0;
  private gazeTargetY = 0;
  private nextSaccadeAt = 0.6;
  private pointerX = 0;
  private pointerY = 0;
  private pointerAt = -Infinity;
  private pointerVX = 0;
  private pointerVY = 0;
  private lastFlinchAt = -10;
  private hovering = false;
  private excited = false;
  private nextExcitedHopAt = 0;

  private held = false;
  private grabX = 0;
  private grabY = 0;
  private holdX = 0;
  private holdY = 0;

  private dentX = 0;
  private dentY = 0;
  private dentAt = -100;

  private swayTurn = 0;
  private swayTilt = 0;
  private nextSwayAt = 0;

  private nextActionAt: number;
  private action: Action | null = null;
  private hops: Hop[] = [];
  private hop: Hop | null = null;

  private levelSlow = 0;
  private lastOnsetAt = -10;
  private viseme: Viseme = VISEMES[0]!;
  private browFlickUntil = -1;
  private pokeUntil = -1;
  private pokeStrength = 0;
  private pendingKick = 0;
  private pendingStretch = 0;

  private readonly tilt: Spring = { x: 0, v: 0 };
  private readonly nod: Spring = { x: 0, v: 0 };
  private readonly turn: Spring = { x: 0, v: 0 };
  private readonly stretch: Spring = { x: 0, v: 0 };
  private readonly pullX: Spring = { x: 0, v: 0 };
  private readonly pullY: Spring = { x: 0, v: 0 };

  private face: Face = faceForState("IDLE", 0, 1);
  private gazeX = 0;
  private gazeY = 0;
  private puff = 0;
  private ripple = 0;
  private rings = 0;
  private ringDir = 1;
  private dots = 0;

  constructor(rng: Rng = Math.random) {
    this.rng = rng;
    this.nextBlinkAt = between(rng, 0.8, 2.5);
    this.nextActionAt = between(rng, 0.8, 2.2);
  }

  /** True while the orb sleeps (a long time with no interaction in IDLE). */
  get isSleeping(): boolean {
    return this.sleeping;
  }

  /** The pointer position relative to the orb, each axis about [-1, 1] (y up). */
  setPointer(x: number, y: number, timeSec: number): void {
    const px = clamp(x, -1, 1);
    const py = clamp(y, -1, 1);
    const since = timeSec - this.pointerAt;
    if (since > 0 && since < 0.2) {
      const a = 0.5;
      this.pointerVX += ((px - this.pointerX) / since - this.pointerVX) * a;
      this.pointerVY += ((py - this.pointerY) / since - this.pointerVY) * a;
    }
    const moved =
      Math.abs(px - this.pointerX) + Math.abs(py - this.pointerY) > 0.002;
    this.pointerX = px;
    this.pointerY = py;
    this.pointerAt = timeSec;
    if (moved) {
      this.interact(timeSec);
    }
  }

  setHover(over: boolean): void {
    this.hovering = over;
  }

  /** True while the pointer is over a control that starts a call. */
  setExcited(excited: boolean, timeSec: number): void {
    if (excited && !this.excited) {
      this.interact(timeSec);
      this.nextExcitedHopAt = timeSec;
    }
    this.excited = excited;
  }

  /** A press on the orb at a point, in orb radii from the centre (y up). */
  grab(x: number, y: number, timeSec: number): void {
    this.held = true;
    this.grabX = this.holdX = x;
    this.grabY = this.holdY = y;
    this.interact(timeSec);
  }

  /** The pointer moves while the orb is held. */
  drag(x: number, y: number, timeSec: number): void {
    if (!this.held) {
      return;
    }
    this.holdX = x;
    this.holdY = y;
    this.interact(timeSec);
  }

  /** The press ends. A real stretch snaps back with a wobble and a giggle. */
  release(timeSec: number): void {
    if (!this.held) {
      return;
    }
    this.held = false;
    const pulled = Math.hypot(this.pullX.x, this.pullY.x);
    if (pulled > 0.08) {
      this.pendingKick += 2 * pulled;
      this.tilt.v += (this.pullX.x > 0 ? -1 : 1) * 2.2 * pulled;
      this.action = { kind: "happy", start: timeSec, end: timeSec + 1 };
    }
  }

  /** A click or a tap at a point (orb radii, y up). strength in [0, 1]. */
  poke(strength: number, timeSec: number, x = 0, y = 0): void {
    const s = clamp(strength, 0, 1);
    this.pokeStrength = Math.max(s, 0.2);
    this.pokeUntil = timeSec + 1.1;
    this.pendingKick += 2.4 * s;
    // If the orb is in the air, this hop starts when it lands.
    this.hops = [{ start: timeSec, height: 0.06 + 0.18 * s }];
    this.tilt.v +=
      (x > 0 ? -1 : x < 0 ? 1 : this.rng() < 0.5 ? -1 : 1) * 1.4 * s;
    const r = Math.hypot(x, y);
    const k = r > 0.95 ? 0.95 / r : 1;
    this.dentX = x * k;
    this.dentY = y * k;
    this.dentAt = timeSec;
    this.interact(timeSec);
  }

  /** The page scrolled by deltaPx (down is more than 0). */
  scroll(deltaPx: number, timeSec: number, motion: number): void {
    if (deltaPx === 0) {
      return;
    }
    this.pendingStretch +=
      clamp(-deltaPx * 0.006, -1.2, 1.2) * clamp(motion, 0, 1);
    this.gazeTargetX = 0;
    this.gazeTargetY = deltaPx > 0 ? -0.7 : 0.6;
    this.nextSaccadeAt = timeSec + 0.7;
    this.interact(timeSec);
  }

  update(input: CharacterInput, t: number, dt: number): Pose {
    const { state } = input;
    const motion = clamp(input.motion, 0, 1);
    const level = clamp(input.level, 0, 1);
    // Nods and bobs stay visible (smaller) under reduced motion: they show who talks.
    const gesture = 0.3 + 0.7 * motion;

    if (state !== this.lastState) {
      this.enterState(state, t);
    }
    const idle = state === "IDLE" || state === "ENDED";
    if (
      idle &&
      !this.sleeping &&
      !this.held &&
      t - this.lastInteractionAt > SLEEP_AFTER_SECONDS
    ) {
      this.sleeping = true;
      this.action = null;
      this.hops = [];
    }

    // --- Blinks: random times, sometimes a double blink. ---
    if (t >= this.nextBlinkAt) {
      this.blinkStart = t;
      const calm =
        state === "THINKING"
          ? between(this.rng, 1.2, 3)
          : between(this.rng, 1.8, 5.5);
      this.nextBlinkAt = t + calm;
      if (this.rng() < 0.22) {
        this.queuedBlinkAt = t + 0.26;
      }
    }
    if (this.queuedBlinkAt > 0 && t >= this.queuedBlinkAt) {
      this.blinkStart = t;
      this.queuedBlinkAt = -1;
    }
    const bu = (t - this.blinkStart) / BLINK_SECONDS;
    const blink = this.sleeping
      ? 1
      : bu >= 0 && bu < 1
        ? Math.abs(1 - 2 * bu)
        : 1;

    // --- Pointer momentum: fast moves push the jelly; a fast pass makes it flinch. ---
    const pointerFresh = t - this.pointerAt < 0.15;
    if (!pointerFresh) {
      const decay = 1 - follow(dt, 0.12);
      this.pointerVX *= decay;
      this.pointerVY *= decay;
    }
    const speed = Math.hypot(this.pointerVX, this.pointerVY);
    const near = Math.hypot(this.pointerX, this.pointerY) < 0.9;
    if (
      near &&
      speed > FLINCH_SPEED &&
      t - this.lastFlinchAt > 1.5 &&
      !this.held &&
      !this.sleeping
    ) {
      this.lastFlinchAt = t;
      this.blinkStart = t;
      this.stretch.v -= 0.9 * gesture;
      this.tilt.v += (this.pointerVX > 0 ? -1 : 1) * 1.2 * gesture;
    }

    // --- Gaze: quick jumps to random targets, or the pointer. ---
    const pointerActive =
      t - this.pointerAt < POINTER_HOLD_SECONDS && state !== "THINKING";
    if (this.sleeping) {
      this.gazeTargetX = 0;
      this.gazeTargetY = -0.25;
    } else if (pointerActive || this.held) {
      this.gazeTargetX = this.held ? clamp(this.holdX, -1, 1) : this.pointerX;
      this.gazeTargetY = this.held ? clamp(this.holdY, -1, 1) : this.pointerY;
    } else if (t >= this.nextSaccadeAt) {
      this.pickGaze(state, t);
    }
    const gazeFollow = follow(dt, 0.05);
    this.gazeX += (this.gazeTargetX - this.gazeX) * gazeFollow;
    this.gazeY += (this.gazeTargetY - this.gazeY) * gazeFollow;

    // --- Slow random sway. ---
    if (t >= this.nextSwayAt) {
      this.swayTurn = between(this.rng, -0.12, 0.12) * motion;
      this.swayTilt = between(this.rng, -0.07, 0.07) * motion;
      this.nextSwayAt = t + between(this.rng, 1.2, 3.2);
    }

    // --- Idle actions at random times; excited hops on a start button. ---
    if (this.action && t >= this.action.end) {
      this.action = null;
    }
    const busy =
      !!this.action || !!this.hop || this.hops.length > 0 || this.held;
    if (
      idle &&
      motion > 0 &&
      !this.sleeping &&
      !this.excited &&
      !busy &&
      t >= this.nextActionAt
    ) {
      this.startAction(t, motion, state);
    }
    if (
      this.excited &&
      motion > 0 &&
      !this.held &&
      !this.hop &&
      this.hops.length === 0 &&
      t >= this.nextExcitedHopAt
    ) {
      this.hops.push({
        start: t,
        height: between(this.rng, 0.05, 0.1) * motion,
      });
      this.nextExcitedHopAt = t + between(this.rng, 0.45, 0.8);
    }

    // --- Syllable onsets: nods while listening; a mouth shape and a bob while speaking. ---
    this.levelSlow += (level - this.levelSlow) * follow(dt, 0.25);
    const onset = level - this.levelSlow;
    if (onset > ONSET_THRESHOLD && t - this.lastOnsetAt > 0.2) {
      this.lastOnsetAt = t;
      if (state === "LISTENING") {
        this.nod.v += 1.3 * gesture;
      } else if (state === "SPEAKING") {
        this.viseme =
          VISEMES[Math.floor(this.rng() * VISEMES.length)] ?? VISEMES[0]!;
        this.stretch.v += 0.9 * gesture;
        this.nod.v -= 0.5 * gesture;
        if (this.rng() < 0.45) {
          this.browFlickUntil = t + 0.3;
        }
      }
    }

    // --- Hops: a crouch, a flight, a landing that squashes the jelly. ---
    let hopY = 0;
    let hopSpeed = 0;
    let crouch = 0;
    let kick = this.pendingKick;
    this.pendingKick = 0;
    this.stretch.v += this.pendingStretch;
    this.pendingStretch = 0;
    const next = this.hops[0];
    if (!this.hop && next && t >= next.start) {
      this.hop = next;
      this.hops.shift();
    }
    if (this.hop) {
      const h = this.hop;
      const flight = hopSeconds(h.height);
      const since = t - h.start;
      if (since < CROUCH_SECONDS) {
        crouch = -0.5 * h.height * Math.sin((Math.PI * since) / CROUCH_SECONDS);
      } else {
        const u = (since - CROUCH_SECONDS) / flight;
        if (u >= 1) {
          kick -= 1.5 * (h.height / 0.2);
          this.hop = null;
          const queued = this.hops[0];
          if (queued && queued.start < t) {
            this.hops[0] = { start: t + 0.05, height: queued.height };
          }
        } else {
          hopY = h.height * 4 * u * (1 - u);
          hopSpeed = (h.height * 4 * (1 - 2 * u)) / flight;
        }
      }
    }

    // --- The face: state base, then sleep, actions, a hold, excitement and a poke on top. ---
    const target = faceForState(state, level, this.side, this.viseme);
    let tiltTarget = this.swayTilt;
    let stretchTarget = crouch;
    let nodTarget = -0.16 * this.gazeY;
    let eyeClose = 1;
    if (state === "LISTENING") {
      tiltTarget += 0.16 * this.side * gesture;
      nodTarget += 0.1 * gesture;
    } else if (state === "THINKING") {
      tiltTarget += 0.1 * this.side * gesture;
      stretchTarget += 0.03 * Math.sin(t * 1.7) * motion;
    }
    if (this.sleeping) {
      // Slow breathing, closed eyes, a small open mouth.
      const breath = Math.sin(t * 1.25);
      eyeClose = 0.1;
      target.smile = 0.15;
      target.mouthOpen = 0.12 + 0.06 * breath;
      target.mouthWidth = 0.5;
      target.blush = 0.4;
      target.browL = target.browR = 0;
      target.browTilt = 0;
      stretchTarget += 0.03 * breath * gesture;
      tiltTarget += 0.12 * this.side;
      nodTarget += 0.12;
    }
    if (t < this.browFlickUntil) {
      target.browL += 0.4;
      target.browR += 0.4;
    }
    if (this.action) {
      const a = this.action;
      const u = (t - a.start) / (a.end - a.start);
      if (a.kind === "tilt") {
        tiltTarget += 0.2 * this.side;
        target.browTilt = 0.5;
        target.browL = target.browR = 0.4;
      } else if (a.kind === "happy") {
        target.squint = 1;
        target.smile = 1;
        target.blush = 1;
        target.mouthOpen = 0.3;
        target.mouthWidth = 1;
      } else if (a.kind === "startle") {
        // Woken up: eyes pop, brows jump, a small "o".
        target.eyeOpen = 1.45;
        target.browL = target.browR = 1;
        target.browTilt = 0.5;
        target.mouthOpen = 0.35;
        target.mouthWidth = 0.55;
        target.smile = 0;
      } else {
        // A yawn: the eyes close, the mouth opens wide, the body stretches tall.
        const yawn = Math.sin(Math.PI * clamp(u, 0, 1));
        eyeClose = 1 - 0.85 * yawn;
        target.mouthOpen = 0.95 * yawn;
        target.mouthWidth = 0.75;
        target.smile = 0;
        target.browTilt = 0.4 * yawn;
        stretchTarget += 0.1 * yawn * motion;
      }
    }
    if (this.held) {
      // Held and stretched: surprised, a round mouth.
      const pulled = clamp(
        Math.hypot(this.pullX.x, this.pullY.x) / MAX_PULL,
        0,
        1,
      );
      target.eyeOpen = 1.2 + 0.2 * pulled;
      target.squint = 0;
      target.browL = target.browR = 0.6 + 0.4 * pulled;
      target.browTilt = 0.5;
      target.mouthOpen = 0.25 + 0.45 * pulled;
      target.mouthWidth = 0.6;
      target.smile = 0.1;
      target.blush = 0.9;
    } else if (this.excited) {
      target.eyeOpen = 1.18;
      target.smile = 1;
      target.blush = 1;
      target.mouthOpen = Math.max(target.mouthOpen, 0.4);
      target.mouthWidth = 1.05;
      target.browL = target.browR = 0.55;
      target.browTilt = 0.2;
    }
    if (t < this.pokeUntil) {
      const p = this.pokeStrength;
      target.squint = Math.max(target.squint, p);
      target.smile = Math.max(target.smile, p);
      target.blush = Math.max(target.blush, p);
      target.mouthOpen = Math.max(target.mouthOpen, 0.55 * p);
      target.browL = target.browR = Math.max(target.browL, 0.5 * p);
    }
    target.eyeOpen *= eyeClose;

    const fast = follow(dt, 0.045);
    const medium = follow(dt, 0.12);
    const f = this.face;
    f.eyeOpen += (target.eyeOpen - f.eyeOpen) * medium;
    f.squint += (target.squint - f.squint) * medium;
    f.browL += (target.browL - f.browL) * medium;
    f.browR += (target.browR - f.browR) * medium;
    f.browTilt += (target.browTilt - f.browTilt) * medium;
    f.smile += (target.smile - f.smile) * medium;
    f.mouthOpen += (target.mouthOpen - f.mouthOpen) * fast;
    f.mouthWidth += (target.mouthWidth - f.mouthWidth) * fast;
    f.mouthX += (target.mouthX - f.mouthX) * medium;
    f.blush += (target.blush - f.blush) * medium;

    // --- Drag stretch: follows the hold, then snaps back past the centre (jelly). ---
    let pullTargetX = 0;
    let pullTargetY = 0;
    if (this.held) {
      const scale = 0.3 + 0.7 * motion;
      pullTargetX =
        ((this.holdX - this.grabX) * 0.55 + this.grabX * 0.08) * scale;
      pullTargetY =
        ((this.holdY - this.grabY) * 0.55 + this.grabY * 0.08) * scale;
    } else if (!this.sleeping) {
      // Momentum: fast pointer moves lean the jelly with them.
      pullTargetX = clamp(this.pointerVX * 0.012, -0.1, 0.1) * motion;
      pullTargetY = clamp(this.pointerVY * 0.012, -0.1, 0.1) * motion;
    }
    const pullLen = Math.hypot(pullTargetX, pullTargetY);
    if (pullLen > MAX_PULL) {
      pullTargetX *= MAX_PULL / pullLen;
      pullTargetY *= MAX_PULL / pullLen;
    }
    const pullDamping = this.held ? 16 : 4.5;
    stepSpring(this.pullX, pullTargetX, 140, pullDamping, dt);
    stepSpring(this.pullY, pullTargetY, 140, pullDamping, dt);

    // --- Springy head and body. ---
    stepSpring(this.tilt, tiltTarget, 60, 6, dt);
    stepSpring(this.nod, nodTarget, 90, 9, dt);
    stepSpring(this.turn, 0.3 * this.gazeX + this.swayTurn, 50, 8, dt);
    stepSpring(this.stretch, stretchTarget, 120, 7, dt);

    this.puff +=
      ((this.hovering && !this.held ? 0.05 : 0) - this.puff) * follow(dt, 0.18);
    this.ripple =
      t < this.pokeUntil
        ? 0.3 * this.pokeStrength * ((this.pokeUntil - t) / 1.1)
        : 0;
    let ringsTarget = 0;
    if (state === "LISTENING") {
      ringsTarget = 0.3 + 0.7 * level;
      this.ringDir = 1;
    } else if (state === "SPEAKING") {
      ringsTarget = 0.15 + 0.6 * level;
      this.ringDir = -1;
    }
    this.rings += (ringsTarget - this.rings) * follow(dt, 0.15);
    this.dots +=
      ((state === "THINKING" ? 1 : 0) - this.dots) * follow(dt, 0.15);

    return {
      eyeOpen: f.eyeOpen,
      blink,
      squint: f.squint,
      gazeX: this.gazeX,
      gazeY: this.gazeY,
      browL: f.browL,
      browR: f.browR,
      browTilt: f.browTilt,
      smile: f.smile,
      mouthOpen: f.mouthOpen,
      mouthWidth: f.mouthWidth,
      mouthX: f.mouthX,
      blush: f.blush,
      hopY,
      hopSpeed,
      kick,
      tilt: this.tilt.x,
      turn: this.turn.x,
      nod: this.nod.x,
      stretch: this.stretch.x,
      puff: this.puff,
      ripple: this.ripple,
      rings: this.rings,
      ringDir: this.ringDir,
      pullX: this.pullX.x,
      pullY: this.pullY.x,
      dentX: this.dentX,
      dentY: this.dentY,
      dentAge: Math.min(t - this.dentAt, 99),
      dots: this.dots,
    };
  }

  /** Any user interaction: it resets the sleep timer and wakes a sleeping orb. */
  private interact(t: number): void {
    this.lastInteractionAt = t;
    if (this.sleeping) {
      this.sleeping = false;
      this.action = { kind: "startle", start: t, end: t + 0.7 };
      this.stretch.v += 1.6;
      this.hops = [{ start: t, height: 0.12 }];
      this.nextActionAt = t + between(this.rng, 1.5, 3);
    }
  }

  private enterState(state: SessionState, t: number): void {
    this.lastState = state;
    this.side = this.rng() < 0.5 ? -1 : 1;
    this.action = null;
    this.nextSaccadeAt = t;
    this.interact(t);
    if (state === "LISTENING") {
      // Perk up: a blink and a small stretch.
      this.blinkStart = t;
      this.stretch.v += 0.8;
    } else if (state === "THINKING") {
      this.tilt.v += 0.6 * this.side;
    } else if (state === "SPEAKING") {
      this.stretch.v += 0.5;
    }
    this.nextActionAt = t + between(this.rng, 0.8, 2.5);
  }

  private pickGaze(state: SessionState, t: number): void {
    const r = this.rng;
    switch (state) {
      case "LISTENING":
        // Mostly on the user, with small eye movements.
        this.gazeTargetX = between(r, -0.15, 0.15);
        this.gazeTargetY = between(r, -0.1, 0.12);
        this.nextSaccadeAt = t + between(r, 0.7, 2);
        break;
      case "THINKING":
        // Searching up and to the side.
        this.gazeTargetX =
          this.side * between(r, 0.2, 0.9) * (r() < 0.25 ? -1 : 1);
        this.gazeTargetY = between(r, 0.45, 0.95);
        this.nextSaccadeAt = t + between(r, 0.35, 1.1);
        break;
      case "SPEAKING":
        if (r() < 0.25) {
          this.gazeTargetX = between(r, -0.6, 0.6);
          this.gazeTargetY = between(r, -0.2, 0.4);
        } else {
          this.gazeTargetX = between(r, -0.12, 0.12);
          this.gazeTargetY = between(r, -0.08, 0.1);
        }
        this.nextSaccadeAt = t + between(r, 0.5, 1.6);
        break;
      default: {
        const pick = r();
        if (pick < 0.3) {
          this.gazeTargetX = 0;
          this.gazeTargetY = 0;
        } else if (pick < 0.42) {
          // A glance down, to the content and the button under the orb.
          this.gazeTargetX = between(r, -0.15, 0.15);
          this.gazeTargetY = -0.85;
        } else {
          this.gazeTargetX = between(r, -0.75, 0.75);
          this.gazeTargetY = between(r, -0.45, 0.55);
        }
        this.nextSaccadeAt = t + between(r, 0.6, 2.8);
        break;
      }
    }
  }

  private startAction(t: number, motion: number, state: SessionState): void {
    const r = this.rng;
    this.side = r() < 0.5 ? -1 : 1;
    const pick = r();
    if (pick < 0.34) {
      // One to three hops of random height.
      const count = 1 + Math.floor(r() * 3);
      let start = t;
      for (let i = 0; i < count; i += 1) {
        const height = between(r, 0.07, 0.22) * motion * (i === 0 ? 1 : 0.7);
        this.hops.push({ start, height });
        start += CROUCH_SECONDS + hopSeconds(height) + 0.06;
      }
    } else if (pick < 0.5) {
      // A wiggle: a quick shake of the head.
      this.tilt.v += this.side * 1.8 * motion;
    } else if (pick < 0.66) {
      this.action = { kind: "tilt", start: t, end: t + between(r, 1.2, 2.4) };
    } else if (pick < 0.84) {
      this.action = { kind: "happy", start: t, end: t + between(r, 0.9, 1.6) };
    } else if (pick < 0.92 || state === "ENDED") {
      this.action = { kind: "yawn", start: t, end: t + between(r, 1.6, 2.2) };
    } else {
      // A stretch up.
      this.stretch.v += 1.4 * motion;
    }
    this.nextActionAt = t + between(r, 1.4, 4.5);
  }
}
