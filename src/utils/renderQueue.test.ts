import test from 'node:test';
import assert from 'node:assert/strict';
import { RenderQueue, RenderTimeoutError } from './renderQueue';

function deferred<T = void>() {
  let resolve!: (val: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

test('RenderQueue strictly caps concurrent tasks and reserves slots synchronously', async () => {
  const queue = new RenderQueue(2);
  let running = 0;
  let maxObserved = 0;
  const gates = [deferred(), deferred(), deferred(), deferred(), deferred()];
  const executionOrder: number[] = [];

  const promises = gates.map((gate, idx) =>
    queue.schedule(
      () => idx,
      () => false,
      async () => {
        running += 1;
        maxObserved = Math.max(maxObserved, running);
        executionOrder.push(idx);
        await gate.promise;
        running -= 1;
        return idx;
      }
    )
  );

  // Immediately after scheduling 5 tasks, at most 2 are running
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(maxObserved, 2);
  assert.equal(running, 2);
  assert.deepEqual(executionOrder, [0, 1]);

  // Complete first two tasks
  gates[0].resolve();
  gates[1].resolve();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(maxObserved, 2);
  assert.deepEqual(executionOrder, [0, 1, 2, 3]);

  gates[2].resolve();
  gates[3].resolve();
  gates[4].resolve();
  const results = await Promise.all(promises);
  assert.deepEqual(results, [0, 1, 2, 3, 4]);
  assert.equal(queue.getActiveCount(), 0);
});

test('RenderQueue wakes lowest priority score first and skips cancelled waiters', async () => {
  const queue = new RenderQueue(1);
  const firstGate = deferred();
  const order: string[] = [];
  let cancelMiddle = false;

  const p1 = queue.schedule(
    () => 0,
    () => false,
    async () => {
      order.push('first');
      await firstGate.promise;
    }
  );

  const pLow = queue.schedule(
    () => 10,
    () => false,
    async () => {
      order.push('low-priority');
    }
  );

  const pCancelled = queue.schedule(
    () => 1,
    () => cancelMiddle,
    async () => {
      order.push('should-not-run');
    }
  );

  const pHigh = queue.schedule(
    () => 2,
    () => false,
    async () => {
      order.push('high-priority');
    }
  );

  cancelMiddle = true;
  firstGate.resolve();

  await Promise.all([p1, pLow, pCancelled, pHigh]);
  assert.deepEqual(order, ['first', 'high-priority', 'low-priority']);
  assert.equal(queue.getActiveCount(), 0);
});

test('RenderQueue releases slot on timeout so hung tasks never deadlock future renders', async () => {
  const queue = new RenderQueue(1, 30);
  const hungGate = deferred();

  await assert.rejects(
    queue.schedule(
      () => 0,
      () => false,
      async () => {
        await hungGate.promise;
        return 'late';
      }
    ),
    (err) => err instanceof RenderTimeoutError
  );

  assert.equal(queue.getActiveCount(), 0);

  const nextResult = await queue.schedule(
    () => 0,
    () => false,
    async () => 'recovered'
  );
  assert.equal(nextResult, 'recovered');
  assert.equal(queue.getActiveCount(), 0);

  // Settling the late hung promise afterward must not corrupt activeRenders
  hungGate.resolve();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(queue.getActiveCount(), 0);
});

test('RenderQueue.reset clears hung active slots and isolates stale epoch completions', async () => {
  const queue = new RenderQueue(1, 0);
  const staleGate = deferred();
  const ran: string[] = [];

  const staleActive = queue.schedule(
    () => 0,
    () => false,
    async () => {
      ran.push('stale-active');
      await staleGate.promise;
      return 'stale';
    }
  );

  const staleQueued = queue.schedule(
    () => 1,
    () => false,
    async () => {
      ran.push('stale-queued');
      return 'queued';
    }
  );

  await new Promise((r) => setTimeout(r, 10));
  assert.equal(queue.getActiveCount(), 1);
  assert.equal(queue.getWaitingCount(), 1);

  queue.reset();
  assert.equal(queue.getActiveCount(), 0);
  assert.equal(queue.getWaitingCount(), 0);

  const freshGate = deferred();
  const freshTask = queue.schedule(
    () => 0,
    () => false,
    async () => {
      ran.push('fresh');
      await freshGate.promise;
      return 'ok';
    }
  );

  await new Promise((r) => setTimeout(r, 10));
  assert.equal(queue.getActiveCount(), 1);

  // Resolving stale active task from previous epoch must NOT decrement fresh activeCount
  staleGate.resolve();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(queue.getActiveCount(), 1);

  freshGate.resolve();
  assert.equal(await freshTask, 'ok');
  assert.equal(await staleQueued, undefined);
  await staleActive;
  assert.equal(queue.getActiveCount(), 0);
  assert.deepEqual(ran, ['stale-active', 'fresh']);
});
