import type { SessionState } from "@amadeus/protocol";

/**
 * The character of the jelly orb: its googly eyes and its body language.
 *
 * Each frame, update() turns the server state, the audio level, the pointer and
 * the time into a Pose. The face is two googly eyes and soft cheeks, and the eyes
 * carry every expression: the lids (sleepy, focused, happy arcs), the eye size,
 * the pupil size and where the pupils look. The pupils are loose, as in a real
 * googly eye: they lag behind each move of the body, float in a hop, drop on a
 * landing and bounce off the rim of the eye. Blinks, glances and idle actions
 * come at random times, so the orb does not loop.
 *
 * States:
 * - IDLE: round eyes that look around; random hops, wiggles, tilts and yawns.
 *   After a long time with no interaction it falls asleep, and startles awake.
 * - ENDED: content, half-closed eyes; the same idle actions, and sleep.
 * - LISTENING: wide eyes with large pupils that grow with the voice of the user,
 *   nods on each syllable, and rings of light that move in to the face.
 * - THINKING: one eye a little lower than the other, and small pupils that search
 *   up and to the side, and a three-dot indicator.
 * - SPEAKING: smiling eyes. Each syllable of the agent gives an eye beat (a smile,
 *   a wide look, a glance or a pupil bounce) and a bob; rings move out.
 *
 * Interaction: the eyes follow the pointer; fast pointer moves push the jelly and
 * can make it flinch; a press and drag stretches it (wide eyes, small pupils), and
 * it snaps back with a wobble; a click dents it at that point and makes it hop with
 * wide eyes, and the eyes turn happy when it lands;
 * a hover on a "start" button gives big, shiny eyes; a scroll wobbles it.
 *
 * No three.js here: the scene only draws the Pose. The random source is injected,
 * so tests can use a seeded generator.
 */

export type Rng = () => number;

export interface Pose {
  /** Eye size: 1 = normal, more than 1 = wide open (the eyes grow), less than 1 = upper lids down. */
  readonly eyeOpen: number;
  /** Blink: 1 = open, 0 = closed. */
  readonly blink: number;
  /** Happy eyes, in [0, 1]: the lower lids rise in a smile; 1 = closed arcs (^ ^). */
  readonly squint: number;
  /** Extra drop of the upper lid of the left and of the right eye, in [0, 1]. */
  readonly lidL: number;
  readonly lidR: number;
  /**
   * Lid angle: more than 0 lifts the inner ends (soft), less than 0 lowers them
   * (focused). It shows only where an upper lid is down.
   */
  readonly lidTilt: number;
  /** Pupil radius, as a fraction of the eye radius. */
  readonly pupilSize: number;
  /**
   * Where the loose pupils are (y up), as a fraction of their free travel: length 1
   * means that the pupil touches the rim of the eye. Length at most 1.
   */
  readonly pupilLX: number;
  readonly pupilLY: number;
  readonly pupilRX: number;
  readonly pupilRY: number;
  /** Extra shine on the eyes, in [0, 1]. */
  readonly sparkle: number;
  /** Where the orb looks, each axis in [-1, 1] (y up). */
  readonly gazeX: number;
  readonly gazeY: number;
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

/** Expression targets (the eyes and the cheeks) before smoothing. */
export interface Face {
  eyeOpen: number;
  squint: number;
  lidL: number;
  lidR: number;
  lidTilt: number;
  pupilSize: number;
  sparkle: number;
  blush: number;
}

/** Eye gestures for the syllables of the agent: a smile, a wide look, a glance and a pupil bounce. */
export const EYE_BEATS = ["smile", "widen", "glance", "bounce"] as const;
export type EyeBeat = (typeof EYE_BEATS)[number];

interface Beat {
  readonly kind: EyeBeat;
  readonly start: number;
}

/**
 * A loose googly pupil: its place and speed in the eye, and the last place and
 * speed of its eye on the body (for the push when the body moves).
 */
interface Pupil {
  x: number;
  y: number;
  vx: number;
  vy: number;
  eyeX: number;
  eyeY: number;
  eyeVX: number;
  eyeVY: number;
  frames: number;
}

const BLINK_SECONDS = 0.16;
const BEAT_SECONDS = 0.26;
/** How long the jelly ripples after a poke. */
const RIPPLE_SECONDS = 1.1;
const CROUCH_SECONDS = 0.1;
const POINTER_HOLD_SECONDS = 2.5;
const ONSET_THRESHOLD = 0.1;
/** Seconds with no interaction in IDLE or ENDED before the orb falls asleep. */
export const SLEEP_AFTER_SECONDS = 16;
/** The longest stretch of a drag, in scene units. */
const MAX_PULL = 0.5;
/** Pointer speed (pointer units per second) that makes the orb flinch when it passes near. */
const FLINCH_SPEED = 4;

/** Limits of the pupil radius, as a fraction of the eye radius. */
export const PUPIL_MIN = 0.3;
export const PUPIL_MAX = 0.64;
/**
 * Googly pupils. Each pupil is on a spring to the gaze. The two springs are a
 * little different, so the two pupils go out of step after a bump.
 */
const PUPIL_STIFFNESS = [60, 48] as const;
/** Pupil speed (travel per second) for each scene unit per second of change in the speed of its eye. */
const PUPIL_INERTIA = 4.5;
/** The largest pupil speed change from one frame of body movement, in travel per second. */
const PUPIL_MAX_KICK = 10;
/** A weak pull down, in travel per second squared, as on a real googly eye. */
const PUPIL_GRAVITY = 6;
/** Bounce at the rim of the eye: the part of the speed that comes back. */
const PUPIL_BOUNCE = 0.45;
/** Centre of the right eye on the face, in scene units (the left eye is the mirror). */
const EYE_X = 0.26;
const EYE_Y = 0.06;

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

/** The longest spring step. The stiffest spring (140) is not stable at 0.1 s steps. */
const SPRING_STEP = 1 / 60;

function stepSpring(
  s: Spring,
  target: number,
  stiffness: number,
  damping: number,
  dt: number,
): void {
  // A slow frame is cut into steps of at most SPRING_STEP; at 60 fps this is one step.
  const steps = Math.min(12, Math.max(1, Math.ceil(dt / SPRING_STEP - 1e-9)));
  const h = dt / steps;
  for (let i = 0; i < steps; i += 1) {
    s.v += (stiffness * (target - s.x) - damping * s.v) * h;
    s.x += s.v * h;
  }
}

/** The value, or the fallback when the value is NaN or infinite. */
function finiteOr(value: number, fallback: number): number {
  return Number.isFinite(value) ? value : fallback;
}

/** The longest frame time that the character accepts, in seconds. */
const MAX_FRAME_SECONDS = 0.1;

function newPupil(): Pupil {
  return {
    x: 0,
    y: 0,
    vx: 0,
    vy: 0,
    eyeX: 0,
    eyeY: 0,
    eyeVX: 0,
    eyeVY: 0,
    frames: 0,
  };
}

/** Flight time of a hop of a given height (higher hops stay longer in the air). */
export function hopSeconds(height: number): number {
  return 0.3 + 0.9 * height;
}

/** The base expression of the eyes for a state. side (-1 or 1) gives asymmetric looks a direction. */
export function faceForState(
  state: SessionState,
  level: number,
  side: number,
): Face {
  const l = clamp(level, 0, 1);
  switch (state) {
    case "LISTENING":
      // Attentive: wide eyes, and the pupils grow with the voice of the user.
      return {
        eyeOpen: 1.2 + 0.08 * l,
        squint: 0,
        lidL: 0,
        lidR: 0,
        lidTilt: 0,
        pupilSize: 0.55 + 0.08 * l,
        sparkle: 0.5,
        blush: 0.55,
      };
    case "THINKING":
      // Pondering: one eye a little lower than the other, small pupils.
      return {
        eyeOpen: 0.92,
        squint: 0,
        lidL: side < 0 ? 0.18 : 0.06,
        lidR: side < 0 ? 0.06 : 0.18,
        lidTilt: 0.1,
        pupilSize: 0.4,
        sparkle: 0.1,
        blush: 0.35,
      };
    case "SPEAKING":
      // Smiling eyes: the lower lids rise with the voice of the agent.
      return {
        eyeOpen: 1,
        squint: 0.12 + 0.28 * l,
        lidL: 0,
        lidR: 0,
        lidTilt: 0,
        pupilSize: 0.54,
        sparkle: 0.4,
        blush: 0.7,
      };
    case "ENDED":
      // Content and a little sleepy.
      return {
        eyeOpen: 0.82,
        squint: 0.2,
        lidL: 0.12,
        lidR: 0.12,
        lidTilt: 0.25,
        pupilSize: 0.5,
        sparkle: 0.2,
        blush: 0.45,
      };
    case "IDLE":
    default:
      return {
        eyeOpen: 1,
        squint: 0,
        lidL: 0,
        lidR: 0,
        lidTilt: 0,
        pupilSize: 0.48,
        sparkle: 0.3,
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
  private motion = 1;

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
  private beat: Beat | null = null;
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
  private readonly pupils: readonly [Pupil, Pupil] = [newPupil(), newPupil()];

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

  /** True while the orb sleeps (a long time with no interaction in IDLE or ENDED). */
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

  /** The press ends. A real stretch snaps back with a wobble and happy eyes. */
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
    // The happy eyes come after the hop (about 0.6 s), so this lasts longer.
    this.pokeUntil = timeSec + 1.5;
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
    this.shakePupils(3 * s);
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

  update(input: CharacterInput, t: number, frameSeconds: number): Pose {
    const { state } = input;
    // A bad input frame (NaN, a long pause) must not put NaN or a jump into the springs.
    const dt = clamp(finiteOr(frameSeconds, 0), 0, MAX_FRAME_SECONDS);
    const motion = clamp(finiteOr(input.motion, 0), 0, 1);
    this.motion = motion;
    const level = clamp(finiteOr(input.level, 0), 0, 1);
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
      !this.excited &&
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
      !this.sleeping &&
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

    // --- Syllable onsets: nods while listening; an eye beat and a bob while speaking. ---
    this.levelSlow += (level - this.levelSlow) * follow(dt, 0.25);
    const onset = level - this.levelSlow;
    if (onset > ONSET_THRESHOLD && t - this.lastOnsetAt > 0.2) {
      this.lastOnsetAt = t;
      if (state === "LISTENING") {
        this.nod.v += 1.3 * gesture;
      } else if (state === "SPEAKING") {
        this.startBeat(t, gesture, !(pointerActive || this.held));
        this.stretch.v += 0.9 * gesture;
        this.nod.v -= 0.5 * gesture;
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

    // --- The eyes: state base, then sleep, beats, actions, a hold, excitement and a poke on top. ---
    const target = faceForState(state, level, this.side);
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
      // Slow breathing and closed eyes.
      const breath = Math.sin(t * 1.25);
      eyeClose = 0;
      target.squint = 0;
      target.lidL = target.lidR = 0;
      target.lidTilt = 0;
      target.pupilSize = 0.5;
      target.sparkle = 0;
      target.blush = 0.4;
      stretchTarget += 0.03 * breath * gesture;
      tiltTarget += 0.12 * this.side;
      nodTarget += 0.12;
    }
    if (this.beat) {
      const u = (t - this.beat.start) / BEAT_SECONDS;
      if (u >= 1 || state !== "SPEAKING") {
        this.beat = null;
      } else {
        const env = Math.sin(Math.PI * clamp(u, 0, 1));
        if (this.beat.kind === "smile") {
          target.squint += 0.4 * env;
        } else if (this.beat.kind === "widen") {
          target.eyeOpen += 0.3 * env;
          target.squint *= 1 - 0.8 * env;
          target.pupilSize += 0.08 * env;
          target.sparkle += 0.4 * env;
        }
      }
    }
    if (this.action) {
      const a = this.action;
      const u = (t - a.start) / (a.end - a.start);
      if (a.kind === "tilt") {
        // Curious: a head tilt, a little wider eyes and larger pupils.
        tiltTarget += 0.2 * this.side;
        target.lidL = target.lidR = 0;
        target.eyeOpen += 0.1;
        target.pupilSize += 0.06;
      } else if (a.kind === "happy") {
        target.squint = 1;
        target.sparkle = 0.8;
        target.blush = 1;
      } else if (a.kind === "startle") {
        // Woken up: the eyes pop and the pupils shrink to dots.
        target.eyeOpen = 1.45;
        target.squint = 0;
        target.lidL = target.lidR = 0;
        target.pupilSize = 0.34;
      } else {
        // A yawn: the eyes close and the body stretches tall.
        const yawn = Math.sin(Math.PI * clamp(u, 0, 1));
        eyeClose = 1 - 0.95 * yawn;
        target.lidTilt = 0.4 * yawn;
        stretchTarget += 0.1 * yawn * motion;
      }
    }
    if (this.held) {
      // Held and stretched: wide eyes and small pupils.
      const pulled = clamp(
        Math.hypot(this.pullX.x, this.pullY.x) / MAX_PULL,
        0,
        1,
      );
      target.eyeOpen = 1.2 + 0.2 * pulled;
      target.squint = 0;
      target.lidL = target.lidR = 0;
      target.lidTilt = 0;
      target.pupilSize = 0.4 - 0.06 * pulled;
      target.blush = 0.9;
    } else if (this.excited) {
      // A hover on a start button: big, shiny eyes with a little smile.
      target.eyeOpen = 1.18;
      target.squint = Math.max(target.squint, 0.25);
      target.pupilSize = 0.6;
      target.sparkle = 1;
      target.blush = 1;
    }
    if (t < this.pokeUntil) {
      const p = this.pokeStrength;
      if (this.hop || this.hops.length > 0) {
        // In the air: wide eyes, so the loose pupils show.
        target.eyeOpen = Math.max(target.eyeOpen, 1 + 0.15 * p);
      } else {
        // Landed: happy eyes.
        target.squint = Math.max(target.squint, p);
      }
      target.sparkle = Math.max(target.sparkle, p);
      target.blush = Math.max(target.blush, p);
    }
    target.eyeOpen *= eyeClose;

    const medium = follow(dt, 0.12);
    const f = this.face;
    f.eyeOpen += (target.eyeOpen - f.eyeOpen) * medium;
    f.squint += (clamp(target.squint, 0, 1) - f.squint) * medium;
    f.lidL += (clamp(target.lidL, 0, 1) - f.lidL) * medium;
    f.lidR += (clamp(target.lidR, 0, 1) - f.lidR) * medium;
    f.lidTilt += (clamp(target.lidTilt, -1, 1) - f.lidTilt) * medium;
    f.pupilSize +=
      (clamp(target.pupilSize, PUPIL_MIN, PUPIL_MAX) - f.pupilSize) * medium;
    f.sparkle += (clamp(target.sparkle, 0, 1) - f.sparkle) * medium;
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

    // --- Loose pupils: they follow the gaze and lag behind the body. ---
    this.stepPupils(hopY, motion, dt);

    this.puff +=
      ((this.hovering && !this.held ? 0.05 : 0) - this.puff) * follow(dt, 0.18);
    const sincePoke = t - this.dentAt;
    this.ripple =
      sincePoke >= 0 && sincePoke < RIPPLE_SECONDS
        ? 0.3 * this.pokeStrength * (1 - sincePoke / RIPPLE_SECONDS)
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

    const [left, right] = this.pupils;
    return {
      eyeOpen: f.eyeOpen,
      blink,
      squint: f.squint,
      lidL: f.lidL,
      lidR: f.lidR,
      lidTilt: f.lidTilt,
      pupilSize: f.pupilSize,
      pupilLX: left.x,
      pupilLY: left.y,
      pupilRX: right.x,
      pupilRY: right.y,
      sparkle: f.sparkle,
      gazeX: this.gazeX,
      gazeY: this.gazeY,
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
      this.shakePupils(5);
    }
  }

  private enterState(state: SessionState, t: number): void {
    this.lastState = state;
    this.side = this.rng() < 0.5 ? -1 : 1;
    this.action = null;
    this.beat = null;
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

  /**
   * An eye gesture on a syllable of the agent. A glance needs a free gaze: while
   * the eyes follow the pointer or a hold, one of the other beats comes.
   */
  private startBeat(t: number, gesture: number, gazeFree: boolean): void {
    const kinds = gazeFree
      ? EYE_BEATS
      : EYE_BEATS.filter((kind) => kind !== "glance");
    const kind = kinds[Math.floor(this.rng() * kinds.length)] ?? EYE_BEATS[0];
    this.beat = { kind, start: t };
    if (kind === "glance") {
      this.gazeTargetX =
        (this.rng() < 0.5 ? -1 : 1) * between(this.rng, 0.35, 0.6);
      this.gazeTargetY = between(this.rng, 0.05, 0.3);
      this.nextSaccadeAt = t + BEAT_SECONDS;
    } else if (kind === "bounce") {
      this.kickPupils(0, 4 * gesture);
    }
  }

  /** Adds speed to both pupils (travel per second); the right pupil gets a little less. */
  private kickPupils(vx: number, vy: number): void {
    const m = this.motion;
    this.pupils.forEach((p, i) => {
      const k = (i === 0 ? 1 : 0.8) * m;
      p.vx += vx * k;
      p.vy += vy * k;
    });
  }

  /** A shake: each pupil gets a push in a random direction. */
  private shakePupils(strength: number): void {
    const m = this.motion;
    for (const p of this.pupils) {
      const a = this.rng() * Math.PI * 2;
      p.vx += Math.cos(a) * strength * m;
      p.vy += Math.sin(a) * strength * m;
    }
  }

  /**
   * Moves the loose pupils: a spring to the gaze, a weak pull down, and the
   * inertia of each pupil when its eye moves with the body (hop, drag, turn, nod,
   * tilt). The pupils bounce off the rim of the eye.
   */
  private stepPupils(hopY: number, motion: number, dt: number): void {
    if (dt <= 0) {
      return;
    }
    let gx = this.gazeX;
    let gy = this.gazeY;
    const reach = Math.hypot(gx, gy);
    if (reach > 1) {
      gx /= reach;
      gy /= reach;
    }
    gx *= 0.92;
    gy *= 0.92;
    this.pupils.forEach((p, i) => {
      const side = i === 0 ? -1 : 1;
      // Where this eye is now, in scene units: the body moves it.
      const eyeX =
        0.5 * this.pullX.x + 0.9 * this.turn.x - EYE_Y * this.tilt.x;
      const eyeY =
        hopY +
        0.5 * this.pullY.x -
        0.9 * this.nod.x +
        side * EYE_X * this.tilt.x;
      if (p.frames > 0) {
        const vx = (eyeX - p.eyeX) / dt;
        const vy = (eyeY - p.eyeY) / dt;
        if (p.frames > 1) {
          // The eye changed speed, but the loose pupil keeps its speed, so it
          // moves the other way inside the eye.
          let kx = -(vx - p.eyeVX) * PUPIL_INERTIA * motion;
          let ky = -(vy - p.eyeVY) * PUPIL_INERTIA * motion;
          const size = Math.hypot(kx, ky);
          if (size > PUPIL_MAX_KICK) {
            kx *= PUPIL_MAX_KICK / size;
            ky *= PUPIL_MAX_KICK / size;
          }
          p.vx += kx;
          p.vy += ky;
        }
        p.eyeVX = vx;
        p.eyeVY = vy;
      }
      p.eyeX = eyeX;
      p.eyeY = eyeY;
      p.frames = Math.min(p.frames + 1, 2);

      const k = PUPIL_STIFFNESS[i === 0 ? 0 : 1];
      // Light damping gives the googly wobble; reduced motion makes it calm.
      const damping = (2 - 1.3 * motion) * Math.sqrt(k);
      const steps = Math.min(24, Math.max(1, Math.ceil(dt * 240)));
      const h = dt / steps;
      for (let s = 0; s < steps; s += 1) {
        p.vx += (k * (gx - p.x) - damping * p.vx) * h;
        p.vy += (k * (gy - p.y) - damping * p.vy - PUPIL_GRAVITY * motion) * h;
        p.x += p.vx * h;
        p.y += p.vy * h;
        const r = Math.hypot(p.x, p.y);
        if (r > 1) {
          const nx = p.x / r;
          const ny = p.y / r;
          p.x = nx;
          p.y = ny;
          const out = p.vx * nx + p.vy * ny;
          if (out > 0) {
            p.vx -= (1 + PUPIL_BOUNCE) * out * nx;
            p.vy -= (1 + PUPIL_BOUNCE) * out * ny;
          }
        }
      }
    });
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
