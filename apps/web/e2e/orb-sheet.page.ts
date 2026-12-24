/**
 * Expression sheet of the orb, for design review. The Vite dev server serves this
 * page (it is not in the build). It drives the real character (orb-character.ts)
 * into each expression and draws each one with the real scene (orb-scene.ts) into
 * a grid. Run it with e2e/orb-sheet.ts.
 */
import type { SessionState } from "@amadeus/protocol";
import "../src/index.css";
import { OrbCharacter, type Pose } from "../src/orb/orb-character.js";
import { orbParamsForState } from "../src/orb/orb-params.js";
import { createOrbScene, type OrbColors } from "../src/orb/orb-scene.js";

interface Tile {
  readonly label: string;
  readonly state: SessionState;
  readonly seconds: number;
  readonly seed?: number;
  readonly level?: (t: number) => number;
  /** Body movement; the default is the bounce of the state. */
  readonly motion?: number;
  /** Events at time t, before the frame at t. */
  readonly events?: Events;
  /** The frame to show; the default is the last frame. */
  readonly pick?: (poses: readonly Pose[]) => number;
}

declare global {
  interface Window {
    __orbSheet?: { done: boolean; error?: string; tiles: string[] };
  }
}

const FPS = 60;
const RENDER_SIZE = 560;
const TILE_SIZE = 400;
const LABEL_HEIGHT = 28;
const COLUMNS = 4;

/** A small seeded generator (mulberry32), so each sheet is the same. */
function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Events = (c: OrbCharacter, t: number) => void;

/** Runs fn once, at the first frame at or after the time at. */
function once(at: number, fn: Events): Events {
  let done = false;
  return (c, t) => {
    if (!done && t >= at) {
      done = true;
      fn(c, t);
    }
  };
}

/** Runs each of fns in turn. */
function all(...fns: Events[]): Events {
  return (c, t) => {
    for (const fn of fns) {
      fn(c, t);
    }
  };
}

/** Puts the pointer on the centre at the start, so the gaze stays on the viewer. */
function pointerOnCentre(): Events {
  return once(0, (c, t) => c.setPointer(0, 0, t));
}

function argBest(poses: readonly Pose[], from: number, score: (p: Pose) => number): number {
  let best = Math.min(from, poses.length - 1);
  for (let i = best; i < poses.length; i += 1) {
    if (score(poses[i]!) > score(poses[best]!)) {
      best = i;
    }
  }
  return best;
}

const syllables = (t: number): number => (t % 0.35 < 0.18 ? 0.75 : 0.1);

const TILES: readonly Tile[] = [
  { label: "idle", state: "IDLE", seconds: 1.5, events: pointerOnCentre() },
  {
    label: "idle: looks at the pointer",
    state: "IDLE",
    seconds: 1.2,
    events: (c, t) => c.setPointer(-0.9, 0.45, t),
  },
  {
    label: "blink",
    state: "IDLE",
    seconds: 6,
    events: pointerOnCentre(),
    pick: (poses) => {
      const i = poses.findIndex((p) => p.blink < 0.2);
      return i >= 0 ? i : poses.length - 1;
    },
  },
  { label: "listening", state: "LISTENING", seconds: 2, level: (t) => 0.45 + 0.25 * Math.sin(t * 7) },
  { label: "thinking", state: "THINKING", seconds: 2.2 },
  {
    label: "speaking: smile beat",
    state: "SPEAKING",
    seconds: 4,
    level: syllables,
    pick: (poses) => argBest(poses, FPS, (p) => p.squint),
  },
  {
    label: "speaking: wide beat",
    state: "SPEAKING",
    seconds: 4,
    level: syllables,
    pick: (poses) => argBest(poses, FPS, (p) => p.eyeOpen),
  },
  { label: "ended", state: "ENDED", seconds: 2, events: pointerOnCentre() },
  { label: "asleep", state: "IDLE", seconds: 19 },
  {
    label: "woken up (startle)",
    state: "IDLE",
    seconds: 19.2,
    events: once(19, (c, t) => c.setPointer(0.4, 0.3, t)),
  },
  {
    label: "happy (a poke, after the landing)",
    state: "IDLE",
    // The eyes turn happy when the orb lands, about 0.7 s after the poke.
    seconds: 1.9,
    events: once(1, (c, t) => c.poke(1, t, 0.2, -0.3)),
  },
  {
    label: "excited (start button)",
    state: "IDLE",
    seconds: 1.3,
    events: once(0, (c, t) => c.setExcited(true, t)),
  },
  {
    label: "held and stretched",
    state: "IDLE",
    seconds: 1,
    events: once(0.4, (c, t) => {
      c.grab(0.2, 0, t);
      c.drag(1.2, 0.3, t);
    }),
  },
  {
    label: "hop: the pupils float",
    state: "IDLE",
    seconds: 2,
    events: all(pointerOnCentre(), once(0, (c, t) => c.setExcited(true, t))),
    pick: (poses) => argBest(poses, 30, (p) => p.pupilLY + p.pupilRY),
  },
  {
    label: "landing: the pupils drop",
    state: "IDLE",
    seconds: 2,
    events: all(pointerOnCentre(), once(0, (c, t) => c.setExcited(true, t))),
    pick: (poses) => argBest(poses, 30, (p) => -(p.pupilLY + p.pupilRY)),
  },
  {
    label: "reduced motion: listening",
    state: "LISTENING",
    seconds: 2,
    motion: 0,
    level: (t) => 0.45 + 0.25 * Math.sin(t * 7),
  },
];


function tokenColour(name: string): string {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

function nextFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

async function drawTile(tile: Tile, index: number, colors: OrbColors, out: CanvasRenderingContext2D): Promise<void> {
  const character = new OrbCharacter(seeded(tile.seed ?? 100 + index));
  const level = tile.level ?? (() => 0);
  const frames = Math.round(tile.seconds * FPS);
  const poses: Pose[] = [];
  for (let i = 0; i < frames; i += 1) {
    const t = i / FPS;
    tile.events?.(character, t);
    const motion = tile.motion ?? orbParamsForState(tile.state, level(t), false).bounce;
    poses.push(character.update({ state: tile.state, level: level(t), motion }, t, 1 / FPS));
  }
  const pick = Math.max(0, Math.min(frames - 1, tile.pick?.(poses) ?? frames - 1));

  // The scene has its own springs, so it draws the frames before the picked one too.
  const canvas = document.createElement("canvas");
  canvas.width = RENDER_SIZE;
  canvas.height = RENDER_SIZE;
  const scene = createOrbScene(canvas, colors, true);
  scene.resize(RENDER_SIZE, RENDER_SIZE);
  for (let i = Math.max(0, pick - 50); i <= pick; i += 1) {
    const t = i / FPS;
    const motionOff = tile.motion === 0;
    const params = orbParamsForState(tile.state, level(t), motionOff);
    scene.render(params, poses[i]!, t);
  }
  const col = index % COLUMNS;
  const row = Math.floor(index / COLUMNS);
  const x = col * TILE_SIZE;
  const y = row * (TILE_SIZE + LABEL_HEIGHT);
  // resize() can scale the drawing buffer by the device pixel ratio.
  const scale = canvas.width / RENDER_SIZE;
  const crop = ((RENDER_SIZE - TILE_SIZE) / 2) * scale;
  // Copy at once, while the WebGL drawing buffer still holds the frame.
  out.drawImage(canvas, crop, crop, TILE_SIZE * scale, TILE_SIZE * scale, x, y, TILE_SIZE, TILE_SIZE);
  scene.dispose();
  out.fillStyle = tokenColour("--color-muted");
  out.font = "15px sans-serif";
  out.fillText(tile.label, x + 14, y + TILE_SIZE + 18);
  await nextFrame();
}

async function main(): Promise<void> {
  const rows = Math.ceil(TILES.length / COLUMNS);
  const sheet = document.createElement("canvas");
  sheet.width = COLUMNS * TILE_SIZE;
  sheet.height = rows * (TILE_SIZE + LABEL_HEIGHT);
  sheet.style.display = "block";
  document.getElementById("sheet")?.appendChild(sheet);
  document.body.style.margin = "0";
  const out = sheet.getContext("2d");
  if (!out) {
    throw new Error("No 2D context");
  }
  out.fillStyle = tokenColour("--color-bg");
  out.fillRect(0, 0, sheet.width, sheet.height);
  const colors: OrbColors = {
    core: tokenColour("--color-accent-ink"),
    ink: tokenColour("--color-bg"),
    sclera: tokenColour("--color-text"),
    rim: tokenColour("--color-accent"),
    blush: tokenColour("--color-blush"),
    iris: tokenColour("--color-iris"),
  };
  for (const [i, tile] of TILES.entries()) {
    await drawTile(tile, i, colors, out);
  }
  window.__orbSheet = { done: true, tiles: TILES.map((t) => t.label) };
}

main().catch((err: unknown) => {
  window.__orbSheet = { done: true, error: String(err), tiles: [] };
});
