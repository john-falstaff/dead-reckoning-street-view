import { describe, expect, it } from 'vitest';
import { MAPS, haversineKm, scoreFor } from '../src/shared/game';

describe('scoring', () => {
  it('measures distance on the sphere', () => {
    expect(haversineKm([51.5074, -0.1278], [48.8566, 2.3522])).toBeCloseTo(344, -1);
    expect(haversineKm([0, 179.5], [0, -179.5])).toBeCloseTo(111, -1);
  });

  it('gives full marks close in, falling away with distance', () => {
    const world = MAPS.find(m => m.id === 'world')!.scaleKm;
    expect(scoreFor(0, world)).toBe(5000);
    expect(scoreFor(25, world)).toBe(5000);
    expect(scoreFor(1525, world)).toBe(Math.round(5000 / Math.E));
    expect(scoreFor(20000, world)).toBeLessThan(10);
  });

  it('is stricter on small maps', () => {
    const isles = MAPS.find(m => m.id === 'british-isles')!.scaleKm;
    expect(scoreFor(100, isles)).toBeLessThan(scoreFor(100, 1500));
    expect(scoreFor(2, isles)).toBe(5000);
  });
});
