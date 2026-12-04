import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Queue } from '../lib/queue.mjs';
import { Store, LEASE_MS, backoff } from '../lib/store.mjs';

class FakeWorker extends EventEmitter {
  terminated = false;
  async terminate() {
    this.terminated = true;
    return 0;
  }
}

test('expired local worker is retired before the same job is reclaimed', async () => {
  let now = 1000;
  const store = new Store(':memory:', () => now);
  const workers = [];
  const queue = new Queue(store, {
    concurrency: 2,
    spawn: () => {
      const worker = new FakeWorker();
      workers.push(worker);
      return worker;
    },
  });
  try {
    const { session } = store.newSession();
    const owner = session.id;
    const { job } = store.create(
      owner,
      { title: 'Lease test', type: 'text-stats', input: 'Sample text', options: {} },
      'lease-test-key',
    );
    queue.tick();
    const original = queue.running.get(job.id);
    assert.ok(original);
    assert.equal(store.get(owner, job.id).status, 'running');

    now += LEASE_MS + 1;
    queue.tick();
    assert.equal(workers[0].terminated, true);
    assert.equal(queue.running.has(job.id), false);
    assert.equal(store.get(owner, job.id).status, 'retry_wait');

    now += backoff(1);
    queue.tick();
    const replacement = queue.running.get(job.id);
    assert.ok(replacement);
    assert.notEqual(replacement.job.token, original.job.token);
    assert.equal(workers.length, 2);
    assert.equal(store.get(owner, job.id).attempts, 2);

    // Late events from the old worker must not remove the new worker or alter its claim.
    workers[0].emit('exit', 1);
    workers[0].emit('message', { kind: 'failure', error: { retryable: false } });
    assert.equal(queue.running.get(job.id), replacement);
    assert.equal(store.get(owner, job.id).status, 'running');
  } finally {
    await queue.close();
    store.close();
  }
});
