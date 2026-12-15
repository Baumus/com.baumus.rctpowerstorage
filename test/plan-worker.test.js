/* eslint-env jest */

'use strict';

const { EventEmitter } = require('events');

jest.mock('worker_threads', () => ({ Worker: jest.fn() }));

const { Worker } = require('worker_threads');
const { optimizeStrategyWithLp } = require('../drivers/energy-optimizer/plan-worker');

test('independent timeout terminates a stuck solve and ignores its late message', async function() {
  jest.useFakeTimers();
  try {
    const thread = new EventEmitter();
    thread.terminate = jest.fn().mockResolvedValue(1);
    Worker.mockReturnValueOnce(thread);
    const pending = optimizeStrategyWithLp([], {}, {});
    jest.advanceTimersByTime(500);
    expect(thread.terminate).toHaveBeenCalledTimes(1);
    thread.emit('message', { savings: 99 });
    await expect(pending).resolves.toBeNull();
    expect(thread.terminate).toHaveBeenCalledTimes(1);
  } finally {
    jest.useRealTimers();
  }
});
