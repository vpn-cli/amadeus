import { cleanup, renderHook } from "@testing-library/react";
import type { RefObject } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useLandingMotion } from "./useLandingMotion.js";

const mocks = vi.hoisted(() => {
  const lenisConstructed = vi.fn();
  class FakeLenis {
    constructor(options: unknown) {
      lenisConstructed(options);
    }
    on = vi.fn();
    raf = vi.fn();
    destroy = vi.fn();
  }
  const gsap = {
    registerPlugin: vi.fn(),
    ticker: { add: vi.fn(), remove: vi.fn(), lagSmoothing: vi.fn() },
    utils: {
      toArray: (selector: string): Element[] => Array.from(document.querySelectorAll(selector)),
    },
    context: vi.fn((fn: () => void) => {
      fn();
      return { revert: vi.fn() };
    }),
    fromTo: vi.fn(),
    to: vi.fn(),
  };
  const ScrollTrigger = { update: vi.fn(), create: vi.fn() };
  return { lenisConstructed, FakeLenis, gsap, ScrollTrigger };
});

vi.mock("lenis", () => ({ default: mocks.FakeLenis }));
vi.mock("gsap", () => ({ gsap: mocks.gsap, default: mocks.gsap }));
vi.mock("gsap/ScrollTrigger", () => ({ ScrollTrigger: mocks.ScrollTrigger }));

function stubReducedMotion(matches: boolean): void {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: matches && query === "(prefers-reduced-motion: reduce)",
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  }));
}

function mountRoot(): RefObject<HTMLElement | null> {
  const root = document.createElement("main");
  for (const text of ["First block", "Second block"]) {
    const block = document.createElement("div");
    block.setAttribute("data-reveal", "");
    block.textContent = text;
    root.appendChild(block);
  }
  document.body.appendChild(root);
  return { current: root };
}

function revealCalls(): Array<[Element, Record<string, unknown>, Record<string, unknown>]> {
  return (
    mocks.gsap.fromTo.mock.calls as unknown as Array<
      [Element, Record<string, unknown>, Record<string, unknown>]
    >
  ).filter(([el]) => el instanceof Element && el.hasAttribute("data-reveal"));
}

describe("useLandingMotion", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    cleanup();
    document.body.innerHTML = "";
    vi.unstubAllGlobals();
  });

  it("animates each reveal block with opacity and y only, so the block stays in the accessibility tree", async () => {
    stubReducedMotion(false);
    const rootRef = mountRoot();
    const blocks = Array.from(document.querySelectorAll("[data-reveal]"));
    expect(blocks).toHaveLength(2);

    renderHook(() => {
      useLandingMotion(rootRef, true);
    });

    await vi.waitFor(() => {
      expect(revealCalls()).toHaveLength(2);
    });

    const calls = revealCalls();
    for (const block of blocks) {
      const call = calls.find(([el]) => el === block);
      expect(call).toBeDefined();
      const [, fromVars, toVars] = call!;
      expect(fromVars).toEqual({ opacity: 0, y: 32 });
      expect(toVars).toMatchObject({ opacity: 1, y: 0 });
      for (const vars of [fromVars, toVars]) {
        expect(vars).not.toHaveProperty("autoAlpha");
        expect(vars).not.toHaveProperty("visibility");
      }
    }
  });

  it("does not load the motion libraries when the user asks for reduced motion", async () => {
    stubReducedMotion(true);
    const rootRef = mountRoot();

    renderHook(() => {
      useLandingMotion(rootRef, true);
    });

    // Give a dynamic import time to resolve, if the hook started one.
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(mocks.lenisConstructed).not.toHaveBeenCalled();
    expect(mocks.gsap.fromTo).not.toHaveBeenCalled();
  });
});
