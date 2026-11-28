import { useMemo, useState } from 'react';
import type { SessionInfo } from '../../agents/sessions/types.js';
import { chatTitle, sessionKey } from '../sidebar.js';
import { ago } from '../sessions.js';
import { radarLayout, radarPaths, timeRadius, timeRings } from './radar-layout.js';

export function TimeRadar({
  rows,
  topics,
  focus,
  pick,
  now,
}: {
  rows: readonly SessionInfo[];
  topics: Record<string, string>;
  focus: SessionInfo;
  pick(row: SessionInfo): void;
  now: number;
}) {
  const layout = useMemo(() => radarLayout(rows, topics), [rows, topics]);
  const current = layout.ordered.indexOf(focus);
  const paths = useMemo(() => radarPaths(layout.memberships, current), [layout, current]);
  const [rotation, rotate] = useState(0);
  const [hover, setHover] = useState<string>();
  const points = layout.ordered.map((row, i) => {
    const angle = layout.angles[i]! + (rotation * Math.PI) / 180;
    const r = timeRadius(now - row.updatedAt);
    return { row, key: sessionKey(row), x: r * Math.cos(angle), y: r * Math.sin(angle) };
  });
  const active = points.find((point) => point.key === hover) ?? points[current]!;
  const labelX = Math.max(-138, Math.min(138, active.x));
  const labelY = active.y < -196 ? active.y + 22 : active.y - 16;
  // Place a few names in free space. At high density the picker still exposes every full title.
  const labels = [{ x: labelX, y: labelY, width: 188 }];
  const contextLabels: { x: number; y: number; width: number; title: string; key: string }[] = [];
  for (const p of points) {
    if (p.key === active.key || contextLabels.length >= 5) continue;
    const chars = Array.from(chatTitle(p.row));
    const title = chars.slice(0, 17).join('') + (chars.length > 17 ? '…' : '');
    const width = Math.max(24, title.length * 6.5 + 6);
    const x = Math.max(-251 + width / 2, Math.min(251 - width / 2, p.x));
    const y = p.y + 18;
    if (labels.some((l) => Math.abs(l.x - x) < (l.width + width) / 2 + 7 && Math.abs(l.y - y) < 19)) continue;
    if (points.some((q) => Math.abs(q.x - x) < width / 2 + 4 && Math.abs(q.y - y + 4) < 9)) continue;
    const label = { x, y, width, title, key: p.key };
    contextLabels.push(label);
    labels.push(label);
  }
  return (
    <div className="time-radar">
      <svg viewBox="-260 -252 520 504" role="group" aria-label="Threads by last update and shared context">
        <path className="time-axis" d="M-233 0H233 M0 -233V233" />
        {timeRings.map((r) => (
          <g key={r.label}>
            <circle className="time-ring" r={r.radius} />
            <text className="time-tick" x="6" y={-r.radius - 4}>
              {r.label}
            </text>
          </g>
        ))}
        <circle r="2.5" className="time-origin" />
        {[...paths].map(([i, parent]) =>
          i === current ? null : (
            <line
              key={i}
              className={parent === current ? 'time-edge direct' : 'time-edge'}
              x1={points[parent]!.x}
              y1={points[parent]!.y}
              x2={points[i]!.x}
              y2={points[i]!.y}
            />
          ),
        )}
        {points.map((p, i) => (
          <g
            key={p.key}
            className="time-point"
            data-link={
              i === current ? 'selected' : paths.get(i) === current ? 'direct' : paths.has(i) ? 'indirect' : 'other'
            }
            role="button"
            aria-label={chatTitle(p.row) + ' · ' + p.row.agent + ' · ' + ago(now - p.row.updatedAt)}
            aria-pressed={i === current}
            tabIndex={-1}
            onClick={() => pick(p.row)}
            onMouseEnter={() => setHover(p.key)}
            onMouseLeave={() => setHover(undefined)}
          >
            <title>
              {chatTitle(p.row)} · {p.row.agent}
            </title>
            <circle cx={p.x} cy={p.y} r="8" fill="transparent" />
            <circle className="time-mark" cx={p.x} cy={p.y} r={i === current ? 5.5 : 3.8} />
          </g>
        ))}
        {contextLabels.map((l) => (
          <text className="time-name" key={l.key} x={l.x} y={l.y} pointerEvents="none">
            {l.title}
          </text>
        ))}
        <g className="time-caption" pointerEvents="none">
          <rect x={labelX - 94} y={labelY - 13} width="188" height="20" rx="5" />
          <text x={labelX} y={labelY + 1}>
            {Array.from(chatTitle(active.row)).slice(0, 23).join('')}
            {Array.from(chatTitle(active.row)).length > 23 ? '…' : ''}
          </text>
        </g>
      </svg>
      <div className="time-legend">
        <span>
          <i className="direct" />
          Direct
        </span>
        <span>
          <i className="indirect" />
          Indirect
        </span>
        <span>
          <i />
          Unconnected to selection
        </span>
      </div>
      <div className="time-controls">
        <label>
          Thread{' '}
          <select
            value={sessionKey(focus)}
            onChange={(e) => {
              const p = points.find((p) => p.key === e.target.value);
              if (p) pick(p.row);
            }}
          >
            {points.map((p) => (
              <option key={p.key} value={p.key}>
                {chatTitle(p.row)} · {p.row.agent}
              </option>
            ))}
          </select>
        </label>
        <label>
          Rotate{' '}
          <input type="range" min="-180" max="180" value={rotation} onChange={(e) => rotate(Number(e.target.value))} />
        </label>
      </div>
      <p>Newest near the centre · Related threads share a sector</p>
    </div>
  );
}
