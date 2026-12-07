// SPDX-License-Identifier: AGPL-3.0-only
import * as fc from 'fast-check';
import { expect, it } from 'vitest';
import { calendar } from '../src/calendar';

it('agrees with a minute-by-minute oracle for stepped UTC schedules', () => {
  fc.assert(fc.property(fc.integer({ min: 1, max: 60 }), fc.integer({ min: 0, max: 604800 }), (step, seconds) => {
    const start = Date.UTC(2026, 0, 1) + seconds * 1000;
    const expected: number[] = [];
    for (let minute = Math.floor(start / 60_000) + 1; expected.length < 4; minute++) {
      if ((minute % 60) % step === 0) expected.push(minute * 60_000);
    }
    expect(calendar(`*/${step} * * * *`).next(start, 4)).toEqual(expected);
  }));
});
