import { describe, expect, it } from "vitest";
import { EventQueue } from "./event-queue.js";

describe("EventQueue", () => {
  it("drains synchronously enqueued events in FIFO order without recursion", () => {
    const log: string[] = [];
    let depth = 0;
    let maxDepth = 0;

    const queue = new EventQueue<string>({
      onEvent: (ev) => {
        depth += 1;
        if (depth > maxDepth) {
          maxDepth = depth;
        }
        log.push(ev);
        if (ev === "A") {
          queue.enqueue("A1");
          queue.enqueue("A2");
        } else if (ev === "A1") {
          queue.enqueue("A1a");
        }
        depth -= 1;
      },
    });

    queue.enqueue("A");
    expect(log).toEqual(["A", "A1", "A2", "A1a"]);
    expect(maxDepth).toBe(1);
    expect(queue.pendingCount).toBe(0);
  });

  it("drops late events after close and invokes onLateEvent", () => {
    const handled: string[] = [];
    const late: string[] = [];

    const queue = new EventQueue<string>({
      onEvent: (ev) => {
        handled.push(ev);
        if (ev === "stop") {
          queue.close();
        } else {
          queue.enqueue("after_stop");
        }
      },
      onLateEvent: (ev) => late.push(ev),
    });

    queue.enqueue("stop");
    queue.enqueue("too_late");

    expect(handled).toEqual(["stop"]);
    expect(late).toEqual(["too_late"]);
    expect(queue.isClosed).toBe(true);
    expect(queue.pendingCount).toBe(0);
  });
});
