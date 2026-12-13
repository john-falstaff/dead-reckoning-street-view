import { describe, expect, it } from 'vitest';
import { MAPS, haversineKm, scoreFor } from '../src/shared/game';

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
