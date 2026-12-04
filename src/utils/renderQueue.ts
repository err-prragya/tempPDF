// Strict priority-ordered, cancellation-aware render semaphore (max 2 simultaneous renders)
export const MAX_CONCURRENT_RENDERS = 2;
export const DEFAULT_RENDER_TASK_TIMEOUT_MS = 25000;

export class RenderTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`PDF render timed out after ${timeoutMs}ms`);
    this.name = 'RenderTimeoutError';
  }
}

export interface RenderWaiter {
  epoch: number;
  getPriority: () => number;
  isCancelled: () => boolean;
  wake: (acquired: boolean) => void;
}

export interface ScheduleRenderOptions {
  timeoutMs?: number;
}

export class RenderQueue {
  private activeRenders = 0;
  private waiters: RenderWaiter[] = [];
  private epoch = 0;
  private readonly maxConcurrent: number;
  private readonly defaultTimeoutMs: number;

  constructor(
    maxConcurrent = MAX_CONCURRENT_RENDERS,
    defaultTimeoutMs = DEFAULT_RENDER_TASK_TIMEOUT_MS
  ) {
    this.maxConcurrent = Math.max(1, maxConcurrent);
    this.defaultTimeoutMs = Math.max(0, defaultTimeoutMs);
  }

  getActiveCount(): number {
    return this.activeRenders;
  }

  getWaitingCount(): number {
    return this.waiters.length;
  }

  /**
   * Clears all pending waiters and resets active slot count via epoch rotation
   * so any hung task from a previous document cannot permanently deadlock future PDFs.
   */
  reset(): void {
    this.epoch += 1;
    this.activeRenders = 0;
    const staleWaiters = this.waiters.splice(0, this.waiters.length);
    for (const waiter of staleWaiters) {
      waiter.wake(false);
    }
  }

  private releaseSlot(taskEpoch: number): void {
    if (taskEpoch !== this.epoch) return;
    this.activeRenders = Math.max(0, this.activeRenders - 1);
    this.pump();
  }

  private pump(): void {
    const currentEpoch = this.epoch;
    while (this.activeRenders < this.maxConcurrent && this.waiters.length > 0) {
      // Prune cancelled or stale-epoch entries first so scrolled-past pages never block visible pages
      for (let i = this.waiters.length - 1; i >= 0; i--) {
        if (this.waiters[i].epoch !== currentEpoch || this.waiters[i].isCancelled()) {
          const [dropped] = this.waiters.splice(i, 1);
          dropped.wake(false);
        }
      }
      if (this.waiters.length === 0) break;

      let bestIdx = 0;
      let bestPriority = this.waiters[0].getPriority();
      for (let i = 1; i < this.waiters.length; i++) {
        const p = this.waiters[i].getPriority();
        if (p < bestPriority) {
          bestPriority = p;
          bestIdx = i;
        }
      }

      const [next] = this.waiters.splice(bestIdx, 1);
      // Reserve slot synchronously BEFORE waking waiter microtask
      this.activeRenders += 1;
      next.wake(true);
    }
  }

  async schedule<T>(
    getPriority: () => number,
    isCancelled: () => boolean,
    task: () => Promise<T>,
    options?: ScheduleRenderOptions
  ): Promise<T | undefined> {
    if (isCancelled()) return undefined;

    const myEpoch = this.epoch;

    if (this.activeRenders < this.maxConcurrent) {
      this.activeRenders += 1;
    } else {
      const acquired = await new Promise<boolean>((resolve) => {
        this.waiters.push({
          epoch: myEpoch,
          getPriority,
          isCancelled,
          wake: resolve,
        });
      });
      if (!acquired || myEpoch !== this.epoch) return undefined;
      if (isCancelled()) {
        this.releaseSlot(myEpoch);
        return undefined;
      }
    }

    const timeoutMs = options?.timeoutMs ?? this.defaultTimeoutMs;
    let slotReleased = false;
    const releaseOnce = () => {
      if (slotReleased) return;
      slotReleased = true;
      this.releaseSlot(myEpoch);
    };

    if (timeoutMs <= 0) {
      try {
        return await task();
      } finally {
        releaseOnce();
      }
    }

    let timerId: ReturnType<typeof setTimeout> | null = null;
    try {
      const taskPromise = Promise.resolve().then(() => task());
      // Prevent unhandled rejection if timeout fires first and task rejects later
      taskPromise.catch(() => {});

      const timeoutPromise = new Promise<never>((_, reject) => {
        timerId = setTimeout(() => {
          releaseOnce();
          reject(new RenderTimeoutError(timeoutMs));
        }, timeoutMs);
      });

      return await Promise.race([taskPromise, timeoutPromise]);
    } finally {
      if (timerId !== null) {
        clearTimeout(timerId);
      }
      releaseOnce();
    }
  }
}

export const defaultRenderQueue = new RenderQueue(MAX_CONCURRENT_RENDERS);

export function schedulePageRender<T>(
  getPriority: () => number,
  isCancelled: () => boolean,
  task: () => Promise<T>,
  options?: ScheduleRenderOptions
): Promise<T | undefined> {
  return defaultRenderQueue.schedule(getPriority, isCancelled, task, options);
}

export function withRenderSlot<T>(task: () => Promise<T>): Promise<T | undefined> {
  return schedulePageRender(() => 0, () => false, task);
}

export function resetRenderQueue(): void {
  defaultRenderQueue.reset();
}
