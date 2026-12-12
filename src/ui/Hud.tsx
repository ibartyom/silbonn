import type { UIState } from '../game/store';

function wrap(label: string, max = 13): string[] {
  const words = label.split(' ');
  const lines: string[] = [];
  let cur = '';
  for (const w of words) {
    if ((cur + ' ' + w).trim().length > max && cur) {
      lines.push(cur);
      cur = w;
    } else cur = (cur + ' ' + w).trim();
  }
  if (cur) lines.push(cur);
  return lines;
}

function pol(cx: number, cy: number, r: number, a: number) {
  return [cx + r * Math.sin(a), cy - r * Math.cos(a)];
}
function petalPath(cx: number, cy: number, r0: number, r1: number, a0: number, a1: number) {
  const [x0, y0] = pol(cx, cy, r1, a0);
  const [x1, y1] = pol(cx, cy, r1, a1);
  const [x2, y2] = pol(cx, cy, r0, a1);
  const [x3, y3] = pol(cx, cy, r0, a0);
  return `M${x0},${y0} A${r1},${r1} 0 0 1 ${x1},${y1} L${x2},${y2} A${r0},${r0} 0 0 0 ${x3},${y3} Z`;
}

function Wheel({ items, sel }: { items: string[]; sel: number }) {
  const S = 480;
  const c = S / 2;
  const n = items.length;
  const d = (Math.PI * 2) / n;
  const gap = 0.022;
  return (
    <div className="absolute inset-0 flex items-center justify-center fade-in" style={{ animationDuration: '0.25s' }}>
      <div className="absolute inset-0" style={{ background: 'radial-gradient(circle at center, rgba(0,0,0,0.5) 0%, rgba(0,0,0,0.2) 55%, rgba(0,0,0,0) 80%)', backdropFilter: 'blur(3px)' }} />
      <svg width={S} height={S} viewBox={`0 0 ${S} ${S}`} className="relative">
        {items.map((label, i) => {
          const a = i * d;
          const [tx, ty] = pol(c, c, 150, a);
          const lines = wrap(label);
          return (
            <g key={i}>
              <path d={petalPath(c, c, 78, 208, a - d / 2 + gap, a + d / 2 - gap)} className={`petal ${sel === i ? 'on' : ''}`} />
              <text x={tx} y={ty - ((lines.length - 1) * 6.5)} textAnchor="middle" fill={sel === i ? '#fff' : 'rgba(225,227,229,0.65)'} fontSize="10.5" letterSpacing="1.4" style={{ textTransform: 'uppercase' }}>
                {lines.map((l, k) => (
                  <tspan key={k} x={tx} dy={k === 0 ? 0 : 13}>
                    {l}
                  </tspan>
                ))}
              </text>
            </g>
          );
        })}
        <circle cx={c} cy={c} r={4} fill="rgba(255,255,255,0.8)" />
        <circle cx={c} cy={c} r={66} fill="none" stroke="rgba(255,255,255,0.12)" />
      </svg>
      <div className="absolute trk text-[10px] text-white/45" style={{ top: `calc(50% + 252px)` }}>
        {sel >= 0 ? items[sel] : 'Наведите на приказ · отпустите E'}
      </div>
    </div>
  );
}

function Bar({ v, tone = 'light' }: { v: number; tone?: 'light' | 'warm' }) {
  return (
    <div className="h-[3px] w-full bg-white/10">
      <div
        className="h-[3px]"
        style={{ width: `${Math.round(Math.min(1, Math.max(0, v)) * 100)}%`, background: tone === 'warm' ? '#d8b26a' : 'rgba(255,255,255,0.78)' }}
      />
    </div>
  );
}

/**
 * Equipment window of the tactical crate.
 * Deliberately calm: the simulation is not paused by the crate, but the layout
 * matches the pause/settings panels (thin rules, tracked caps, muted gold).
 */
function Loadout({ s }: { s: UIState['loadout'] }) {
  if (!s) return null;
  const gun = s.guns[s.sel];
  return (
    <div className="absolute inset-0 flex items-center justify-center fade-in pointer-events-none" style={{ animationDuration: '0.22s' }}>
      <div className="absolute inset-0" style={{ background: 'radial-gradient(ellipse at center, rgba(0,0,0,0.28) 0%, rgba(0,0,0,0.55) 70%, rgba(0,0,0,0.7) 100%)' }} />
      <div className="relative w-[min(860px,88vw)]">
        <div className="flex items-end justify-between mb-4">
          <div>
            <div className="trk text-[10px] text-white/45">Тактический ящик КБР</div>
            <div className="seg text-[22px] text-white/90 mt-1">Снаряжение партии</div>
          </div>
          <div className="text-right">
            <div className="trk-s text-[9px] text-white/40">Сейчас в руках</div>
            <div className="text-[13px] text-white/80">{s.current}</div>
          </div>
        </div>
        <div className="hair mb-5" />
        <div className="grid grid-cols-4 gap-3">
          {s.guns.map((g, i) => (
            <div
              key={g.kind}
              className="relative px-4 py-4 transition-colors"
              style={{
                border: i === s.sel ? '1px solid rgba(216,178,106,0.6)' : '1px solid rgba(255,255,255,0.09)',
                background: i === s.sel ? 'rgba(216,178,106,0.07)' : 'rgba(255,255,255,0.015)',
              }}
            >
              <div className="trk-s text-[9px] text-white/35">0{i + 1}</div>
              <div className="seg text-[14px] text-white/85 mt-1 leading-tight h-9">{g.title}</div>
              <div className="mt-3 space-y-2">
                <div>
                  <div className="trk-s text-[8px] text-white/30 mb-1">Урон</div>
                  <Bar v={g.power} tone="warm" />
                </div>
                <div>
                  <div className="trk-s text-[8px] text-white/30 mb-1">Темп</div>
                  <Bar v={g.rate} />
                </div>
                <div>
                  <div className="trk-s text-[8px] text-white/30 mb-1">Контроль</div>
                  <Bar v={g.control} />
                </div>
              </div>
              <div className="mt-3 text-[10px] text-white/45 tabular-nums">Магазин · {g.ammo}</div>
            </div>
          ))}
        </div>
        <div className="mt-5 px-1 min-h-[52px]">
          <div className="seg text-[13px] text-white/70">{gun?.note ?? ''}</div>
        </div>
        <div className="hair mt-4 mb-3" />
        <div className="flex items-center justify-between trk-s text-[9px] text-white/40">
          <div>A / D — выбор · E — взять · Esc — оставить как есть</div>
          <div>Броня: плита КБР · пистолет остаётся при вас</div>
        </div>
      </div>
    </div>
  );
}

export function Hud({ s }: { s: UIState }) {
  const lb = s.letterbox;
  return (
    <div className="absolute inset-0 pointer-events-none">
      {/* letterbox */}
      <div className="absolute left-0 right-0 top-0 bg-black" style={{ height: `${lb * 12}vh` }} />
      <div className="absolute left-0 right-0 bottom-0 bg-black" style={{ height: `${lb * 12}vh` }} />

      {s.crosshair && <div className="absolute left-1/2 top-1/2 w-[3px] h-[3px] -ml-[1.5px] -mt-[1.5px] rounded-full bg-white/50" />}

      {/* condition: stamina while jogging, plate integrity once the vest is hit */}
      {(s.running || s.stamina < 0.99 || s.plate < 0.99) && (
        <div className="absolute left-1/2 top-[calc(50%+26px)] -translate-x-1/2 w-[92px] space-y-[4px]">
          {(s.running || s.stamina < 0.99) && (
            <div className="h-[2px] w-full bg-white/12">
              <div className="h-[2px] bg-white/60" style={{ width: `${Math.round(s.stamina * 100)}%` }} />
            </div>
          )}
          {s.plate < 0.99 && (
            <div className="h-[2px] w-full bg-white/12">
              <div className="h-[2px]" style={{ width: `${Math.round(s.plate * 100)}%`, background: s.plate > 0.35 ? 'rgba(216,178,106,0.85)' : 'rgba(214,106,84,0.9)' }} />
            </div>
          )}
        </div>
      )}

      {/* markers */}
      {s.markers.map((m) => (
        <div key={m.id} className="absolute -translate-x-1/2 -translate-y-full text-center" style={{ left: m.x, top: m.y, opacity: m.opacity }}>
          <div className="trk-s text-[10px] text-white/85 whitespace-nowrap">{m.label}</div>
          <div className="text-[10px] text-white/50 tabular-nums">{m.sub}</div>
          <div className="mx-auto mt-1 w-px h-3 bg-white/40" />
        </div>
      ))}

      {/* interaction prompt */}
      {s.prompt && (
        <div className="absolute left-1/2 top-[62%] -translate-x-1/2 text-center fade-in" style={{ animationDuration: '0.25s' }}>
          <div className="trk-s text-[11px] text-white/85">{s.prompt}</div>
          <div className="mx-auto mt-2 h-px w-24 bg-white/15">
            <div className="h-px bg-white/80" style={{ width: `${Math.min(1, s.progress) * 100}%` }} />
          </div>
        </div>
      )}

      {/* subtitle */}
      {s.subtitle && (
        <div className="absolute left-1/2 -translate-x-1/2 text-[13px] text-white/80 text-center px-6 py-2 fade-in" style={{ bottom: `calc(${lb * 12}vh + 9vh)`, animationDuration: '0.3s', textShadow: '0 1px 6px rgba(0,0,0,0.9)' }}>
          {s.subtitle}
        </div>
      )}

      {/* dialog */}
      {s.dialog && (
        <div className="absolute left-1/2 -translate-x-1/2 w-[min(760px,88vw)] fade-in pointer-events-auto" style={{ bottom: `calc(12vh + 3vh)` }}>
          <div className="panel px-8 py-6">
            <div className="flex justify-between items-center mb-3">
              <div className="trk text-[10px] text-white/50">Координатор</div>
              <div className="text-[10px] text-white/30 tabular-nums">
                {s.dialog.index + 1} / {s.dialog.pages.length}
              </div>
            </div>
            <div className="hair mb-4" />
            <div key={s.dialog.index} className="seg text-[15px] leading-[1.7] text-white/80 fade-in" style={{ animationDuration: '0.5s' }}>
              {s.dialog.pages[s.dialog.index].map((g, i) => (g.b ? <b key={i}>{g.t}</b> : <span key={i}>{g.t}</span>))}
            </div>
            <div className="mt-4 text-right trk-s text-[9px] text-white/35">E · Пробел — далее</div>
          </div>
        </div>
      )}

      {/* radial menu */}
      {s.wheel && <Wheel items={s.wheel.items} sel={s.wheel.sel} />}

      {/* tactical crate / equipment window: calm, same language as the menus */}
      {s.loadout && <Loadout s={s.loadout} />}

      {/* control hints */}
      {s.hint && (
        <div className="absolute left-[3vw] bottom-[4vh] text-[10px] trk-s text-white/45 leading-[2] fade-in">
          <div>WASD — движение · C — присед · Shift — бег</div>
          <div>ПКМ — прицел · ЛКМ — огонь · 1 — оружие</div>
          <div>E — действие · удерживать E у бойца — приказы</div>
        </div>
      )}
      {s.skipHint && <div className="absolute right-[3vw] bottom-[calc(12vh+2vh)] text-[10px] trk-s text-white/40 fade-in">Пробел — пропустить</div>}
    </div>
  );
}
