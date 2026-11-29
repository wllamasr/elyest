import { describe, it, expect } from 'bun:test';
import { memoizeForRequest, runWithRequestMemo } from '../src/utils';

describe('memoizeForRequest', () => {
  it('computes every time outside a request', async () => {
    let calls = 0;
    const compute = async () => ++calls;
    expect(await memoizeForRequest('k', compute)).toBe(1);
    expect(await memoizeForRequest('k', compute)).toBe(2);
  });

  it('computes once per key inside a request, even when asked at the same time', async () => {
    let calls = 0;
    const compute = async () => ++calls;
    const answers = await runWithRequestMemo(async () => Promise.all([memoizeForRequest('k', compute), memoizeForRequest('k', compute), memoizeForRequest('other', compute)]));
    expect(answers).toEqual([1, 1, 2]);
  });

  it('never shares an entry between requests, concurrent or not', async () => {
    let calls = 0;
    const compute = async () => {
      await Promise.resolve();
      return ++calls;
    };
    const [first, second] = await Promise.all([
      runWithRequestMemo(() => memoizeForRequest('k', compute)),
      runWithRequestMemo(() => memoizeForRequest('k', compute)),
    ]);
    expect(first).not.toBe(second);
    expect(await runWithRequestMemo(() => memoizeForRequest('k', compute))).toBe(3);
  });

  it('does not keep a failure', async () => {
    let calls = 0;
    const flaky = async () => {
      calls += 1;
      if (calls === 1) throw new Error('once');
      return calls;
    };
    await runWithRequestMemo(async () => {
      await expect(memoizeForRequest('k', flaky)).rejects.toThrow('once');
      expect(await memoizeForRequest('k', flaky)).toBe(2);
    });
  });
});
