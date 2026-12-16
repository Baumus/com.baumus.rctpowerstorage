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
    jest.advanceTimersByTime(3000);
    expect(thread.terminate).toHaveBeenCalledTimes(1);
    thread.emit('message', { savings: 99 });
    await expect(pending).resolves.toBeNull();
    expect(thread.terminate).toHaveBeenCalledTimes(1);
  } finally {
    jest.useRealTimers();
  }
});

test('cold startup does not consume the solver budget', async function() {
  jest.useFakeTimers();
  try {
    const thread = new EventEmitter();
    thread.terminate = jest.fn().mockResolvedValue(1);
    Worker.mockReturnValueOnce(thread);
    const pending = optimizeStrategyWithLp([], {}, {});
    jest.advanceTimersByTime(550);
    expect(thread.terminate).not.toHaveBeenCalled();
    thread.emit('message', { plan: { savings: 1 } });
    await expect(pending).resolves.toEqual({ savings: 1 });
  } finally {
    jest.useRealTimers();
  }
});

test('worker failures expose only the category and code', async function() {
  const thread = new EventEmitter();
  thread.terminate = jest.fn().mockResolvedValue(1);
  Worker.mockReturnValueOnce(thread);
  const diagnose = jest.fn();
  const pending = optimizeStrategyWithLp([], {}, {}, diagnose);
  thread.emit('error', new Error('private input'));
  thread.emit('exit', 1);
  await expect(pending).resolves.toBeNull();
  expect(diagnose).toHaveBeenCalledTimes(1);
  expect(diagnose).toHaveBeenCalledWith({ reason: 'worker-error', code: 'Error', elapsedMs: expect.any(Number) });
});
