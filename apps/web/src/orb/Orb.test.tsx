import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Orb, isSoftwareRenderer, readRendererPreference, supportsWebGL2 } from "./Orb.js";

describe("Orb", () => {
  afterEach(() => {
    cleanup();
  });

  it("reports no WebGL2 in jsdom", () => {
    expect(supportsWebGL2()).toBe(false);
    expect(supportsWebGL2(true)).toBe(false);
  });

  it.each([
    ["ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) (0x0000C0DE)), SwiftShader driver)", true],
    ["llvmpipe (LLVM 15.0.7, 256 bits)", true],
    ["Microsoft Basic Render Driver", true],
    ["ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 Direct3D11 vs_5_0 ps_5_0, D3D11)", false],
    ["Apple M2", false],
  ])("classifies renderer %s as software=%s", (name, expected) => {
    expect(isSoftwareRenderer(name)).toBe(expected);
  });

  it.each([
    ["", "auto"],
    ["?orb=webgl", "webgl"],
    ["?orb=css", "css"],
    ["?orb=other&mode=echo", "auto"],
  ])("reads the renderer preference from %s", (search, expected) => {
    expect(readRendererPreference(search)).toBe(expected);
  });

  it("falls back to the CSS orb and shows the server state", () => {
    const { rerender } = render(<Orb state="IDLE" />);
    const orb = screen.getByTestId("orb");
    expect(orb.getAttribute("data-renderer")).toBe("css");
    expect(orb.getAttribute("data-state")).toBe("IDLE");
    expect(orb.getAttribute("aria-hidden")).toBe("true");
    expect(orb.querySelector(".css-orb")).not.toBeNull();

    rerender(<Orb state="SPEAKING" />);
    expect(screen.getByTestId("orb").getAttribute("data-state")).toBe("SPEAKING");
  });

  it("reads the levels from the animation loop and stops on unmount", async () => {
    const readLevels = vi.fn(() => ({ mic: 0.2, agent: 0.1 }));
    const { unmount } = render(<Orb state="LISTENING" readLevels={readLevels} />);
    await vi.waitFor(() => {
      expect(readLevels).toHaveBeenCalled();
    });
    unmount();
    const calls = readLevels.mock.calls.length;
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(readLevels.mock.calls.length).toBe(calls);
  });
});
