/**
 * Bounded-free push/pull AsyncIterable queue for fake streaming adapters.
 */
export class AsyncEventQueue<T> implements AsyncIterable<T> {
  readonly #items: T[] = [];
  readonly #waiters: Array<{
    readonly resolve: (res: IteratorResult<T>) => void;
    readonly reject: (err: unknown) => void;
  }> = [];
  #closed = false;
  #error: unknown = undefined;
  #hasError = false;

  push(item: T): void {
    if (this.#closed || this.#hasError) {
      return;
    }
    const waiter = this.#waiters.shift();
    if (waiter) {
      waiter.resolve({ value: item, done: false });
      return;
    }
    this.#items.push(item);
  }

  fail(err: unknown): void {
    if (this.#closed || this.#hasError) {
      return;
    }
    this.#hasError = true;
    this.#error = err;
    while (this.#waiters.length > 0) {
      const waiter = this.#waiters.shift()!;
      waiter.reject(err);
    }
  }

  close(): void {
    if (this.#closed) {
      return;
    }
    this.#closed = true;
    while (this.#waiters.length > 0) {
      const waiter = this.#waiters.shift()!;
      waiter.resolve({ value: undefined as never, done: true });
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: (): Promise<IteratorResult<T>> => {
        if (this.#items.length > 0) {
          return Promise.resolve({ value: this.#items.shift()!, done: false });
        }
        if (this.#hasError) {
          const err = this.#error;
          this.#hasError = false;
          this.#error = undefined;
          return Promise.reject(err);
        }
        if (this.#closed) {
          return Promise.resolve({ value: undefined as never, done: true });
        }
        return new Promise<IteratorResult<T>>((resolve, reject) => {
          this.#waiters.push({ resolve, reject });
        });
      },
    };
  }
}
