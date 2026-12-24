import type { SessionState } from "@amadeus/protocol";
import { useEffect, useRef, useState } from "react";
import { usePrefersReducedMotion } from "../hooks/usePrefersReducedMotion.js";
import { rmsToLevel, smoothLevel } from "./levels.js";
import { OrbCharacter } from "./orb-character.js";
import {
  approachParams,
  levelSourceForState,
  orbParamsForState,
  pulseGlow,
  pulseScale,
  type OrbParams,
} from "./orb-params.js";
import type { OrbScene } from "./orb-scene.js";

export interface OrbLevels {
  /** RMS of the microphone tap, in [0, 1]. */
  readonly mic: number;
  /** RMS of the agent playback tap, in [0, 1]. */
  readonly agent: number;
}

export interface OrbProps {
  readonly state: SessionState;
  /** Reads the current tap levels. Called once for each animation frame. */
  readonly readLevels?: () => OrbLevels;
  readonly className?: string;
}

type Renderer = "pending" | "webgl" | "css";

/** URL override for the renderer: `?orb=webgl` or `?orb=css`. Default: automatic. */
export type OrbRendererPreference = "auto" | "webgl" | "css";

export function readRendererPreference(
  search = typeof window !== "undefined" ? window.location.search : "",
): OrbRendererPreference {
  try {
    const value = new URLSearchParams(search).get("orb");
    return value === "webgl" || value === "css" ? value : "auto";
  } catch {
    return "auto";
  }
}

/** True for a CPU (software) WebGL renderer. A 60 fps orb there competes with the audio threads. */
export function isSoftwareRenderer(rendererName: string): boolean {
  return /swiftshader|llvmpipe|softpipe|software|basic render/i.test(rendererName);
}

/**
 * True if this browser can create a hardware WebGL2 context.
 * With allowSoftware, a software renderer is accepted too.
 */
export function supportsWebGL2(allowSoftware = false): boolean {
  if (typeof window === "undefined" || typeof WebGL2RenderingContext === "undefined") {
    return false;
  }
  try {
    const probe = document.createElement("canvas");
    const gl = probe.getContext(
      "webgl2",
      allowSoftware ? undefined : { failIfMajorPerformanceCaveat: true },
    );
    if (!gl) {
      return false;
    }
    let ok = true;
    if (!allowSoftware) {
      const info = gl.getExtension("WEBGL_debug_renderer_info");
      const name = info
        ? String(gl.getParameter(info.UNMASKED_RENDERER_WEBGL))
        : String(gl.getParameter(gl.RENDERER));
      ok = !isSoftwareRenderer(name);
    }
    gl.getExtension("WEBGL_lose_context")?.loseContext();
    return ok;
  } catch {
    return false;
  }
}

function readTokenColour(name: string, fallbackVar: string): string {
  const root = document.documentElement;
  const value = getComputedStyle(root).getPropertyValue(name).trim();
  return value.length > 0 ? value : getComputedStyle(root).getPropertyValue(fallbackVar).trim();
}

/**
 * The audio-reactive orb. It uses a WebGL2 scene (three.js, loaded lazily)
 * and falls back to a CSS orb with the same states.
 */
export function Orb({ state, readLevels, className }: OrbProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const cssOrbRef = useRef<HTMLDivElement | null>(null);
  const reducedMotion = usePrefersReducedMotion();
  const [renderer, setRenderer] = useState<Renderer>("pending");

  // Latest props for the animation loop, without a restart of the loop.
  const stateRef = useRef(state);
  const readLevelsRef = useRef(readLevels);
  const reducedMotionRef = useRef(reducedMotion);
  stateRef.current = state;
  readLevelsRef.current = readLevels;
  reducedMotionRef.current = reducedMotion;

  useEffect(() => {
    const preference = readRendererPreference();
    if (preference === "css") {
      setRenderer("css");
      return;
    }
    setRenderer(supportsWebGL2(preference === "webgl") ? "webgl" : "css");
  }, []);

  useEffect(() => {
    const container = containerRef.current;
    if (renderer === "pending" || !container || typeof requestAnimationFrame !== "function") {
      return;
    }

    let disposed = false;
    let scene: OrbScene | null = null;
    let canvas: HTMLCanvasElement | null = null;
    let frameId: number | null = null;
    let lastMs: number | null = null;
    let level = 0;
    let rotation = 0;
    let onScreen = true;
    let params: OrbParams = orbParamsForState(stateRef.current, 0, reducedMotionRef.current);
    const character = new OrbCharacter();

    const resize = (): void => {
      if (scene && canvas) {
        // The canvas is larger than the container, so the glow has room.
        const rect = canvas.getBoundingClientRect();
        scene.resize(rect.width, rect.height);
      }
    };

    // Pointer interaction (WebGL only): the googly eyes follow the pointer, a hover makes
    // the bean grow a little, and a click or a tap pokes it.
    const nowSec = (): number => performance.now() / 1000;
    const onPointerMove = (event: PointerEvent): void => {
      const rect = container.getBoundingClientRect();
      const reach = Math.max(rect.width, 1) * 1.5;
      character.setPointer(
        (event.clientX - (rect.left + rect.width / 2)) / reach,
        -(event.clientY - (rect.top + rect.height / 2)) / reach,
        nowSec(),
      );
    };
    const onPointerEnter = (): void => character.setHover(true);
    const onPointerLeave = (): void => character.setHover(false);

    // Press and drag stretches the jelly; a short press without a move is a poke.
    // Positions are in orb radii from the centre (the bean fills about 85 % of the box).
    const toOrb = (event: PointerEvent): { x: number; y: number } => {
      const rect = container.getBoundingClientRect();
      const radius = Math.max(rect.width, 1) * 0.5 * 0.85;
      return {
        x: (event.clientX - (rect.left + rect.width / 2)) / radius,
        y: -(event.clientY - (rect.top + rect.height / 2)) / radius,
      };
    };
    let press: { id: number; x: number; y: number; moved: boolean } | null =
      null;
    const onPointerDown = (event: PointerEvent): void => {
      if (event.pointerType === "mouse" && event.button !== 0) {
        return;
      }
      press = {
        id: event.pointerId,
        x: event.clientX,
        y: event.clientY,
        moved: false,
      };
      try {
        container.setPointerCapture(event.pointerId);
      } catch {
        // No capture (for example in tests): the drag still works inside the orb.
      }
      const p = toOrb(event);
      character.grab(p.x, p.y, nowSec());
      container.style.cursor = "grabbing";
    };
    const onDragMove = (event: PointerEvent): void => {
      if (!press || event.pointerId !== press.id) {
        return;
      }
      if (Math.hypot(event.clientX - press.x, event.clientY - press.y) > 6) {
        press.moved = true;
      }
      const p = toOrb(event);
      character.drag(p.x, p.y, nowSec());
    };
    const onPointerUp = (event: PointerEvent): void => {
      if (!press || event.pointerId !== press.id) {
        return;
      }
      const wasTap = !press.moved && event.type === "pointerup";
      press = null;
      container.style.cursor = "";
      const now = nowSec();
      character.release(now);
      if (wasTap) {
        const p = toOrb(event);
        character.poke(reducedMotionRef.current ? 0.3 : 1, now, p.x, p.y);
      }
    };

    // A hover on a control that starts a call excites the orb.
    const onPointerOver = (event: PointerEvent): void => {
      const target = event.target as Element | null;
      character.setExcited(!!target?.closest?.("[data-orb-excite]"), nowSec());
    };

    // A scroll wobbles the jelly.
    let lastScrollY = window.scrollY;
    const onScroll = (): void => {
      const y = window.scrollY;
      character.scroll(
        y - lastScrollY,
        nowSec(),
        reducedMotionRef.current ? 0 : 1,
      );
      lastScrollY = y;
    };

    window.addEventListener("pointermove", onPointerMove, { passive: true });
    window.addEventListener("scroll", onScroll, { passive: true });
    document.addEventListener("pointerover", onPointerOver, { passive: true });
    container.addEventListener("pointerenter", onPointerEnter);
    container.addEventListener("pointerleave", onPointerLeave);
    container.addEventListener("pointerdown", onPointerDown);
    container.addEventListener("pointermove", onDragMove);
    container.addEventListener("pointerup", onPointerUp);
    container.addEventListener("pointercancel", onPointerUp);

    const frame = (nowMs: number): void => {
      frameId = null;
      if (disposed) {
        return;
      }
      const dtMs = lastMs === null ? 16 : Math.min(100, nowMs - lastMs);
      lastMs = nowMs;

      const currentState = stateRef.current;
      const source = levelSourceForState(currentState);
      const levels = readLevelsRef.current?.();
      const raw = source === "mic" ? (levels?.mic ?? 0) : source === "agent" ? (levels?.agent ?? 0) : 0;
      level = smoothLevel(level, rmsToLevel(raw), dtMs);
      const target = orbParamsForState(currentState, level, reducedMotionRef.current);
      params = approachParams(params, target, dtMs);
      rotation += (params.spin * dtMs) / 1000;
      const tSec = nowMs / 1000;
      const scale = params.scale * pulseScale(params.pulse, tSec);
      const glow = pulseGlow(params.glow, params.pulse, tSec);

      if (scene) {
        // The jelly scene runs its own spring on the scale, so it gets the unsmoothed
        // target: a voice onset then makes the bean wobble.
        const springTarget = target.scale * pulseScale(params.pulse, tSec);
        const pose = character.update(
          { state: currentState, level, motion: params.bounce },
          tSec,
          dtMs / 1000,
        );
        scene.render({ ...params, scale: springTarget, glow }, pose, tSec);
      } else if (cssOrbRef.current) {
        const el = cssOrbRef.current;
        el.style.setProperty("--orb-scale", scale.toFixed(4));
        el.style.setProperty("--orb-glow", glow.toFixed(3));
        el.style.setProperty("--orb-rotate", `${(rotation * 57.2958).toFixed(2)}deg`);
      }
      schedule();
    };

    const schedule = (): void => {
      const visible = typeof document === "undefined" || document.visibilityState !== "hidden";
      if (!disposed && frameId === null && visible && onScreen) {
        frameId = requestAnimationFrame(frame);
      }
    };

    const stop = (): void => {
      if (frameId !== null) {
        cancelAnimationFrame(frameId);
        frameId = null;
      }
      lastMs = null;
    };

    const onVisibility = (): void => {
      if (document.visibilityState === "hidden") {
        stop();
      } else {
        schedule();
      }
    };
    document.addEventListener("visibilitychange", onVisibility);

    let intersection: IntersectionObserver | null = null;
    if (typeof IntersectionObserver === "function") {
      intersection = new IntersectionObserver((entries) => {
        const entry = entries[entries.length - 1];
        onScreen = entry ? entry.isIntersecting : true;
        if (onScreen) {
          schedule();
        } else {
          stop();
        }
      });
      intersection.observe(container);
    }

    let resizeObserver: ResizeObserver | null = null;

    const onContextLost = (event: Event): void => {
      event.preventDefault();
      setRenderer("css");
    };

    if (renderer === "webgl") {
      // The canvas is created here, so that a remount never reuses a lost context.
      canvas = document.createElement("canvas");
      canvas.className =
        "pointer-events-none absolute -top-[28%] -left-[28%] block h-[156%] w-[156%]";
      canvas.setAttribute("aria-hidden", "true");
      canvas.addEventListener("webglcontextlost", onContextLost);
      container.appendChild(canvas);
      const created = canvas;
      void import("./orb-scene.js")
        .then(({ createOrbScene }) => {
          if (disposed) {
            return;
          }
          scene = createOrbScene(
            created,
            {
              core: readTokenColour("--color-accent-ink", "--color-raised"),
              ink: readTokenColour("--color-bg", "--color-raised"),
              sclera: readTokenColour("--color-text", "--color-muted"),
              rim: readTokenColour("--color-accent", "--color-text"),
              blush: readTokenColour("--color-blush", "--color-accent"),
              iris: readTokenColour("--color-iris", "--color-accent"),
            },
            readRendererPreference() === "webgl",
          );
          resize();
          if (typeof ResizeObserver === "function") {
            resizeObserver = new ResizeObserver(resize);
            resizeObserver.observe(container);
          }
          schedule();
        })
        .catch(() => {
          if (!disposed) {
            setRenderer("css");
          }
        });
    } else {
      schedule();
    }

    return () => {
      disposed = true;
      stop();
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("scroll", onScroll);
      document.removeEventListener("pointerover", onPointerOver);
      container.removeEventListener("pointerenter", onPointerEnter);
      container.removeEventListener("pointerleave", onPointerLeave);
      container.removeEventListener("pointerdown", onPointerDown);
      container.removeEventListener("pointermove", onDragMove);
      container.removeEventListener("pointerup", onPointerUp);
      container.removeEventListener("pointercancel", onPointerUp);
      intersection?.disconnect();
      resizeObserver?.disconnect();
      scene?.dispose();
      scene = null;
      if (canvas) {
        canvas.removeEventListener("webglcontextlost", onContextLost);
        canvas.remove();
      }
    };
  }, [renderer]);

  return (
    <div
      ref={containerRef}
      data-testid="orb"
      data-state={state}
      data-renderer={renderer}
      data-reduced-motion={reducedMotion ? "true" : "false"}
      aria-hidden="true"
      className={`relative ${renderer === "webgl" ? "cursor-grab touch-pan-y select-none" : ""} ${className ?? ""}`}
    >
      <div className="orb-stage pointer-events-none absolute" />
      {renderer !== "webgl" && (
        <div ref={cssOrbRef} className="css-orb-wrap absolute inset-0 grid place-items-center">
          <div className="css-orb-glow" />
          <div className="css-orb" />
        </div>
      )}
    </div>
  );
}
