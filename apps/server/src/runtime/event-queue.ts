/**
 * Non-reentrant FIFO event queue for a single session runtime.
 */
export class EventQueue<T> {
  readonly #queue: T[] = [];
  readonly #onEvent: (event: T) => void;
  readonly #onLateEvent: ((event: T) => void) | undefined;
  #draining = false;
  #closed = false;

  constructor(options: {
    readonly onEvent: (event: T) => void;
    readonly onLateEvent?: (event: T) => void;
  }) {
    this.#onEvent = options.onEvent;
    this.#onLateEvent = options.onLateEvent;
  }

  get isClosed(): boolean {
    return this.#closed;
  }

  get pendingCount(): number {
    return this.#queue.length;
  }

  enqueue(event: T): void {
    if (this.#closed) {
      this.#onLateEvent?.(event);
      return;
    }

    this.#queue.push(event);
    if (this.#draining) {
      return;
    }

    this.#draining = true;
    try {
      while (!this.#closed && this.#queue.length > 0) {
        const next = this.#queue.shift()!;
        this.#onEvent(next);
      }
    } finally {
      this.#draining = false;
    }
  }

  close(): void {
    if (this.#closed) {
      return;
    }
    this.#closed = true;
    this.#queue.length = 0;
  }
}
