import { describe, expect, it } from 'vitest';
import { MAPS, bearingDeg, dayBefore, haversineKm, missArrow, resultMark, scoreFor, streakDays } from '../src/shared/game';

describe('scoring', () => {
  it('measures distance on the sphere', () => {
    expect(haversineKm([51.5074, -0.1278], [48.8566, 2.3522])).toBeCloseTo(344, -1);
    expect(haversineKm([0, 179.5], [0, -179.5])).toBeCloseTo(111, -1);
  });

  const world = MAPS.find(m => m.id === 'world')!.scaleKm;
  const isles = MAPS.find(m => m.id === 'british-isles')!.scaleKm;

  it('gives full marks only for a near-exact guess', () => {
    expect(scoreFor(0, world)).toBe(5000);
    expect(scoreFor(0.14, world)).toBe(5000); // still rounds up to 5,000
    expect(scoreFor(0.2, world)).toBe(4999);
    expect(scoreFor(1, world)).toBe(4997);
    expect(scoreFor(25, world)).toBe(4917);
  });

  it('falls away exponentially with distance', () => {
    expect(scoreFor(world, world)).toBe(Math.round(5000 / Math.E));
    expect(scoreFor(2 * world, world)).toBe(Math.round(5000 / Math.E ** 2));
    expect(scoreFor(20000, world)).toBeLessThan(10);
    for (let km = 0; km < 20000; km += 50) expect(scoreFor(km + 50, world)).toBeLessThanOrEqual(scoreFor(km, world));
  });

  it('is stricter on small maps, but 25 m is full marks on any of them', () => {
    expect(scoreFor(100, isles)).toBeLessThan(scoreFor(100, world));
    expect(scoreFor(2, isles)).toBe(4917);
    expect(scoreFor(0.025, isles)).toBe(5000);
    expect(scoreFor(0.03, isles)).toBe(4999);
    for (const m of MAPS) expect(scoreFor(0.025, m.scaleKm)).toBe(5000);
  });

  it('keeps the old rules for matches made under them', () => {
    expect(scoreFor(25, world, 1)).toBe(5000);
    expect(scoreFor(1525, world, 1)).toBe(Math.round(5000 / Math.E));
    expect(scoreFor(2, isles, 1)).toBe(5000);
    expect(scoreFor(25, world, 2)).toBe(scoreFor(25, world));
  });
});

describe('which way a guess missed', () => {
  const london: [number, number] = [51.5074, -0.1278];

  it('gives the compass bearing from one place to another', () => {
    expect(bearingDeg([0, 0], [10, 0])).toBeCloseTo(0);
    expect(bearingDeg([0, 0], [0, 10])).toBeCloseTo(90);
    expect(bearingDeg([0, 0], [-10, 0])).toBeCloseTo(180);
    expect(bearingDeg([0, 0], [0, -10])).toBeCloseTo(270);
    expect(bearingDeg([0, 179], [0, -179])).toBeCloseTo(90);
  });

  it('points from the real place towards the guess', () => {
    expect(missArrow(london, [53.41, -2.98])).toBe('↖'); // Liverpool
    expect(missArrow(london, [48.8566, 2.3522])).toBe('↘'); // Paris
    expect(missArrow(london, [51.48, -3.18])).toBe('←'); // Cardiff
    expect(missArrow(london, [52.2, 0.12])).toBe('↑'); // Cambridge
  });

  it('marks a round for sharing', () => {
    const paris: [number, number] = [48.8566, 2.3522];
    expect(resultMark({ points: 3200, timedOut: false, pin: paris, answer: london })).toBe('🟢↘');
    expect(resultMark({ points: 2000, timedOut: true, pin: paris, answer: london })).toBe('🟡↘');
    expect(resultMark({ points: 700, timedOut: false, pin: paris, answer: london })).toBe('🟠↘');
    expect(resultMark({ points: 20, timedOut: false, pin: paris, answer: london })).toBe('🔴↘');
    expect(resultMark({ points: 4800, timedOut: false, pin: london, answer: london })).toBe('🎯');
    expect(resultMark({ points: 0, timedOut: true, pin: null, answer: london })).toBe('⏱️');
  });
});

describe('the daily streak', () => {
  it('steps back a day across months and years', () => {
    expect(dayBefore('2026-12-13')).toBe('2026-12-12');
    expect(dayBefore('2026-03-01')).toBe('2026-02-28');
    expect(dayBefore('2027-01-01')).toBe('2026-12-31');
  });

  it('counts days in a row ending today', () => {
    expect(streakDays(['2026-12-13', '2026-12-12', '2026-12-11'], '2026-12-13')).toBe(3);
    expect(streakDays(['2026-12-13'], '2026-12-13')).toBe(1);
  });

  it('still stands if today has not been played yet', () => {
    expect(streakDays(['2026-12-12', '2026-12-11'], '2026-12-13')).toBe(2);
  });

  it('is broken by a missed day', () => {
    expect(streakDays(['2026-12-13', '2026-12-11', '2026-12-10'], '2026-12-13')).toBe(1);
    expect(streakDays(['2026-12-11', '2026-12-10'], '2026-12-13')).toBe(0);
    expect(streakDays([], '2026-12-13')).toBe(0);
  });
});

import { canonicalRedirect } from '../src/worker/http';

describe('forwarding to the main address', () => {
  const host = 'deadreckoning.earth';
  it('leaves the main address and localhost alone', () => {
    expect(canonicalRedirect(new URL('https://deadreckoning.earth/m/ABC'), 'GET', host)).toBeNull();
    expect(canonicalRedirect(new URL('http://localhost:5173/'), 'GET', host)).toBeNull();
    expect(canonicalRedirect(new URL('https://x.workers.dev/'), 'GET', '')).toBeNull();
  });
  it('forwards other addresses, keeping the path and query', () => {
    const r = canonicalRedirect(new URL('https://dead-reckoning.jnelsey.workers.dev/m/ABC?x=1'), 'GET', host)!;
    expect(r.status).toBe(301);
    expect(r.headers.get('location')).toBe('https://deadreckoning.earth/m/ABC?x=1');
    expect(canonicalRedirect(new URL('https://www.deadreckoning.earth/'), 'POST', host)!.status).toBe(308);
  });
});
