import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { EchoHint } from "./EchoHint.js";

describe("EchoHint", () => {
  afterEach(cleanup);

  it("shows the line after 2 echoes, not before", () => {
    const { rerender } = render(<EchoHint echoCount={0} />);
    expect(screen.queryByRole("status")).toBeNull();
    rerender(<EchoHint echoCount={1} />);
    expect(screen.queryByRole("status")).toBeNull();
    rerender(<EchoHint echoCount={2} />);
    expect(screen.getByRole("status").textContent).toContain(
      "Your speaker is echoing. Headphones or the built-in speaker work better.",
    );
  });

  it("stays away after a dismiss, and can come back in the next call", () => {
    const { rerender } = render(<EchoHint key="call-1" echoCount={2} />);
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    rerender(<EchoHint key="call-1" echoCount={5} />);
    expect(screen.queryByRole("status")).toBeNull();
    rerender(<EchoHint key="call-2" echoCount={2} />);
    expect(screen.getByRole("status")).toBeTruthy();
  });
});
