import type { SessionInfo } from '../../agents/sessions/types.js';
import { sessionKey } from '../sidebar.js';

function evidence(row: SessionInfo, topics: Record<string, string>) {
  return [
    (row.pullRequests ?? []).map((pr) => pr.repository + '#' + pr.number),
    [row.project?.id],
    [topics[sessionKey(row)]],
    [row.repository],
    [row.where === 'local' ? row.cwd : undefined],
  ];
}

export function connection(
  from: SessionInfo,
  to: SessionInfo,
  topics: Record<string, string>,
  names: Map<string, string>,
) {
  const other = evidence(to, topics);
  for (const [rank, values] of evidence(from, topics).entries()) {
    const value = values.find((value) => value && other[rank]!.includes(value));
    if (value) {
      const label = ['Same PR', 'Same Claude project', 'Same topic', 'Same repository', 'Same directory'][rank];
      const detail = rank === 1 ? from.project?.name : rank === 2 ? names.get(value) : undefined;
      return { rank, label: label + ' · ' + (detail ?? value) };
    }
  }
}

/** Merge the strongest sets first. Each merge preserves the order inside existing subgroups. */
export function radarLayout(rows: readonly SessionInfo[], topics: Record<string, string>) {
  const ordered = [...rows].sort((a, b) => sessionKey(a).localeCompare(sessionKey(b)));
  const tiers = Array.from({ length: 5 }, () => new Map<string, number[]>());
  const memberships = ordered.map((row, index) => {
    const sets: number[][] = [];
    for (const [rank, values] of evidence(row, topics).entries()) {
      for (const value of new Set(values)) {
        if (!value) continue;
        const tier = tiers[rank]!;
        const members = tier.get(value) ?? [];
        members.push(index);
        tier.set(value, members);
        sets.push(members);
      }
    }
    return sets;
  });
  const owners = ordered.map((_, i) => i);
  const groups = new Map(owners.map((i) => [i, [i]]));
  for (const tier of tiers) {
    for (const members of tier.values()) {
      const ids = [...new Set(members.map((i) => owners[i]!))];
      if (ids.length < 2) continue;
      const merged = ids.flatMap((id) => groups.get(id)!);
      const owner = ids[0]!;
      for (const id of ids) groups.delete(id);
      groups.set(owner, merged);
      for (const i of merged) owners[i] = owner;
    }
  }
  const angles: number[] = [];
  // A gap between components keeps independent conversations visible.
  const slots = rows.length + groups.size * 0.65;
  let slot = 0;
  for (const group of groups.values()) {
    for (const index of group) angles[index] = (slot++ / slots) * 2 * Math.PI - Math.PI / 2;
    slot += 0.65;
  }
  return { ordered, angles, memberships };
}

/** Visit each shared identifier once to recover a shortest chain without expanding every pair. */
export function radarPaths(memberships: number[][][], start: number) {
  const visited = new Set<number[]>();
  const parent = new Map<number, number>([[start, start]]);
  const queue = [start];
  for (let i = 0; i < queue.length; i++) {
    const current = queue[i]!;
    for (const members of memberships[current] ?? []) {
      if (visited.has(members)) continue;
      visited.add(members);
      for (const other of members) {
        if (parent.has(other)) continue;
        parent.set(other, current);
        queue.push(other);
      }
    }
  }
  return parent;
}

const HOUR = 3600_000;
export const timeRings = [
  { hours: 1, radius: 50, label: '1h' },
  { hours: 24, radius: 104, label: '1d' },
  { hours: 168, radius: 166, label: '7d' },
  { hours: 720, radius: 208, label: '30d' },
];

export function timeRadius(age: number) {
  const hours = Math.max(0, age / HOUR);
  let previous = { hours: 0, radius: 10 };
  for (const ring of timeRings) {
    if (hours <= ring.hours) {
      const fraction =
        Math.log1p((hours - previous.hours) / (1 + previous.hours)) /
        Math.log1p((ring.hours - previous.hours) / (1 + previous.hours));
      return previous.radius + fraction * (ring.radius - previous.radius);
    }
    previous = ring;
  }
  return previous.radius + 24 * (1 - previous.hours / hours);
}
