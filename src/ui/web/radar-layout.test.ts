import { describe, expect, it } from 'vitest';
import { radarLayout, radarPaths, timeRadius, timeRings } from './radar-layout.js';
import type { SessionInfo } from '../../agents/sessions/types.js';

describe('last activity map', () => {
  it('keeps direct and transitive neighbours in the same sector, independent of age and selection', () => {
    const row = (id: string, extra: Partial<SessionInfo> = {}): SessionInfo => ({
      id,
      agent: 'codex',
      source: 'codex',
      where: 'local',
      updatedAt: 1,
      ...extra,
    });
    const rows = [row('a', { repository: 'r' }), row('b', { repository: 'r' }), row('c'), row('d')];
    const topics = { 'codex:b': 'review', 'codex:c': 'review' };
    const { angles, memberships } = radarLayout(rows, topics);
    expect(radarPaths(memberships, 0)).toEqual(
      new Map([
        [0, 0],
        [1, 0],
        [2, 1],
      ]),
    );
    expect(radarPaths(memberships, 3)).toEqual(new Map([[3, 3]]));
    expect(Math.abs(angles[1]! - angles[2]!)).toBeLessThan(Math.abs(angles[0]! - angles[3]!));
    expect(
      radarLayout(
        rows.reverse().map((r) => ({ ...r, updatedAt: 99 })),
        topics,
      ).angles,
    ).toEqual(angles);
  });
  it('keeps fixed, increasing radii at and beyond the labelled rings', () => {
    const hour = 3600_000;
    expect(timeRadius(-1)).toBe(timeRadius(0));
    for (const ring of timeRings) expect(timeRadius(ring.hours * hour)).toBeCloseTo(ring.radius);
    const radii = [0, 0.1, 1, 5, 24, 25, 100, 168, 710, 720, 800, 30000].map((hours) => timeRadius(hours * hour));
    expect(radii.every((r, i) => !i || r > radii[i - 1]!)).toBe(true);
  });
});
