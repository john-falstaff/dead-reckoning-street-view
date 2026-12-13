import { describe, expect, it } from 'vitest';
import { LIVE_COUNTDOWN_SECONDS } from '../src/shared/game';
import { AUTO_NEXT_MS, createLive, join, lockGuess, next, pin, start, tick, viewFor, wakeAt, type LiveInit } from '../src/worker/live-machine';

const places = [
  { pano: 'p1', lat: 51.5, lng: -0.12, heading: 10, place: 'Near London' },
  { pano: 'p2', lat: 48.85, lng: 2.35, heading: 20, place: 'Near Paris' },
];
const init: LiveInit = {
  matchId: 'm1',
  code: 'ABC123',
  map: 'world',
  mapName: 'World',
  scaleKm: 1500,
  scoring: 2,
  roundSeconds: 180,
  places,
  host: { id: 'a', name: 'Alice', picture: null },
};
const bob = { id: 'b', name: 'Bob', picture: null };
const both = new Set(['a', 'b']);

function started(t0 = 1_000_000) {
  const s = createLive(init);
  join(s, bob);
  expect(start(s, 'a', t0)).toEqual({ ok: true, changed: true });
  return s;
}

describe('lobby', () => {
  it('only the host can start, and only with someone to play', () => {
    const s = createLive(init);
    expect(start(s, 'a', 0).ok).toBe(false);
    join(s, bob);
    expect(start(s, 'b', 0).ok).toBe(false);
    expect(start(s, 'a', 0).ok).toBe(true);
    expect(s.phase).toBe('round');
    expect(s.deadline).toBe(180_000);
  });

  it('refuses newcomers after the start but lets players rejoin', () => {
    const s = started();
    expect(join(s, { id: 'c', name: 'Carol', picture: null }).ok).toBe(false);
    expect(join(s, bob).ok).toBe(true);
  });
});

describe('rounds', () => {
  it('first guess drops everyone else to the short countdown', () => {
    const t0 = 1_000_000;
    const s = started(t0);
    lockGuess(s, 'a', 1, [51.5, -0.1], t0 + 10_000);
    expect(s.countdownFrom).toBe(t0 + 10_000);
    expect(s.deadline).toBe(t0 + 10_000 + LIVE_COUNTDOWN_SECONDS * 1000);
    expect(s.phase).toBe('round');
  });

  it('the countdown never extends a nearly-finished round', () => {
    const t0 = 1_000_000;
    const s = started(t0);
    lockGuess(s, 'a', 1, [51.5, -0.1], t0 + 170_000);
    expect(s.deadline).toBe(t0 + 180_000);
  });

  it('reveals as soon as everyone has guessed, with scores', () => {
    const t0 = 1_000_000;
    const s = started(t0);
    lockGuess(s, 'a', 1, [51.5, -0.12], t0 + 5_000);
    lockGuess(s, 'b', 1, [40, -3], t0 + 6_000);
    expect(s.phase).toBe('reveal');
    const [ea, eb] = s.history[0].entries;
    expect(ea.points).toBe(5000);
    expect(eb.points).toBeLessThan(ea.points);
    expect(s.players[0].total).toBe(5000);
    expect(wakeAt(s)).toBe(t0 + 6_000 + AUTO_NEXT_MS);
  });

  it('at the deadline an unlocked pin counts, and no pin scores zero', () => {
    const t0 = 1_000_000;
    const s = started(t0);
    pin(s, 'b', 1, [51.4, -0.1], t0 + 1000);
    expect(tick(s, t0 + 179_999)).toMatchObject({ changed: false });
    tick(s, t0 + 180_000);
    expect(s.phase).toBe('reveal');
    const ea = s.history[0].entries.find(e => e.playerId === 'a')!;
    const eb = s.history[0].entries.find(e => e.playerId === 'b')!;
    expect(ea).toMatchObject({ pin: null, points: 0, timedOut: true });
    expect(eb.points).toBe(4963); // about 11 km out
    expect(eb.km).toBeCloseTo(11.206, 2);
    expect(eb.timedOut).toBe(true);
  });

  it('a match that was running before scoring rules were recorded keeps the old rules', () => {
    const t0 = 1_000_000;
    const s = started(t0);
    delete s.scoring;
    lockGuess(s, 'a', 1, [51.4, -0.1], t0 + 5_000);
    lockGuess(s, 'b', 1, [40, -3], t0 + 6_000);
    expect(s.history[0].entries[0].points).toBe(5000);
  });

  it('ignores guesses for the wrong round or after locking', () => {
    const s = started();
    expect(lockGuess(s, 'a', 2, [0, 0], 1_000_100)).toMatchObject({ changed: false });
    lockGuess(s, 'a', 1, [0, 0], 1_000_100);
    expect(lockGuess(s, 'a', 1, [51.5, -0.12], 1_000_200)).toMatchObject({ changed: false });
    expect(s.guesses.a.pin).toEqual([0, 0]);
  });

  it('starts the next round when everyone connected is ready, then finishes', () => {
    const t0 = 1_000_000;
    const s = started(t0);
    lockGuess(s, 'a', 1, [51.5, -0.12], t0 + 1);
    lockGuess(s, 'b', 1, [51.5, -0.12], t0 + 2);
    next(s, 'a', both, t0 + 3);
    expect(s.phase).toBe('reveal');
    next(s, 'b', both, t0 + 4);
    expect(s.phase).toBe('round');
    expect(s.round).toBe(2);
    // Bob drops out; Alice alone decides.
    lockGuess(s, 'a', 2, [48.85, 2.35], t0 + 10);
    tick(s, s.deadline);
    expect(s.phase).toBe('reveal');
    next(s, 'a', new Set(['a']), s.deadline + 1);
    expect(s.phase).toBe('done');
    expect(wakeAt(s)).toBeNull();
  });

  it('moves on by itself after a long reveal', () => {
    const t0 = 1_000_000;
    const s = started(t0);
    tick(s, t0 + 180_000);
    expect(s.phase).toBe('reveal');
    tick(s, t0 + 180_000 + AUTO_NEXT_MS);
    expect(s.phase).toBe('round');
    expect(s.round).toBe(2);
  });
});

describe('what each player sees', () => {
  it('hides the answer and other pins until the reveal', () => {
    const t0 = 1_000_000;
    const s = started(t0);
    pin(s, 'a', 1, [10, 10], t0 + 1);
    pin(s, 'b', 1, [20, 20], t0 + 1);
    const va = viewFor(s, 'a', both, t0 + 2);
    expect(va.current?.pin).toEqual([10, 10]);
    expect(va.current?.pano).toBe('p1');
    expect(va.current?.hint).toBeNull();
    expect(va.reveal).toBeNull();
    expect(JSON.stringify(va)).not.toContain('51.5');
    expect(JSON.stringify(va)).not.toContain('[20,20]');
    lockGuess(s, 'a', 1, [10, 10], t0 + 3);
    lockGuess(s, 'b', 1, [20, 20], t0 + 4);
    const after = viewFor(s, 'b', both, t0 + 5);
    expect(after.reveal?.answer).toEqual([51.5, -0.12]);
    expect(after.reveal?.entries.map(e => e.pin)).toEqual([
      [10, 10],
      [20, 20],
    ]);
  });
});
