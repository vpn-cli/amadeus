import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Orb, supportsWebGL2 } from "./Orb.js";

describe("Orb", () => {
  afterEach(() => {
    cleanup();
  });

  it("reports no WebGL2 in jsdom", () => {
    expect(supportsWebGL2()).toBe(false);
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
