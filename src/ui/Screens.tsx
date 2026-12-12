import { useState } from 'react';
import { ui, saveSettings, defaultSettings, type Settings, type UIState } from '../game/store';
import type { Game } from '../game/game';

export function Menu({ game }: { game: Game | null }) {
  return (
    <div className="absolute inset-0 fade-in" style={{ background: 'linear-gradient(90deg, rgba(4,5,6,0.82) 0%, rgba(4,5,6,0.45) 34%, rgba(4,5,6,0) 62%)' }}>
      <div className="absolute left-[7vw] top-[9vh] rise-in">
        <div className="trk text-[10px] text-white/40">Контртеррористическое бюро · Тактическая группа</div>
        <div className="mt-5 text-[44px] font-extralight text-white/90 trk leading-none">Силбон</div>
        <div className="mt-3 h-px w-16 bg-white/40" />
      </div>
      <div className="absolute left-[7vw] top-1/2 -translate-y-1/2 rise-in" style={{ animationDelay: '0.25s' }}>
        <div className="menu-item trk" onClick={() => game?.startMission()}>
          Новая миссия
        </div>
        <div className="menu-item trk" onClick={() => ui.set({ screen: 'settings' })}>
          Настройки
        </div>
      </div>
      <div className="absolute left-[7vw] bottom-[6vh] trk-s text-[9px] text-white/30 leading-relaxed">
        Командир отряда · Позывной «Силбон»
        <br />
        Версия прототипа 0.1
      </div>
    </div>
  );
}

function Slider({ label, value, min, max, step, onChange, fmt }: { label: string; value: number; min: number; max: number; step: number; onChange: (v: number) => void; fmt?: (v: number) => string }) {
  return (
    <div className="py-3">
      <div className="flex justify-between text-[10px] trk-s text-white/55 mb-1">
        <span>{label}</span>
        <span className="text-white/90 tabular-nums">{fmt ? fmt(value) : value}</span>
      </div>
      <input className="rng" type="range" min={min} max={max} step={step} value={value} onChange={(e) => onChange(parseFloat(e.target.value))} />
    </div>
  );
}

function Choice({ label, options, value, onChange }: { label: string; options: string[]; value: number; onChange: (v: number) => void }) {
  return (
    <div className="py-3">
      <div className="text-[10px] trk-s text-white/55 mb-2">{label}</div>
      <div className="flex gap-6 flex-wrap">
        {options.map((o, i) => (
          <div key={o} className={`opt trk-s ${value === i ? 'on' : ''}`} onClick={() => onChange(i)}>
            {o}
          </div>
        ))}
      </div>
    </div>
  );
}

function Section({ title }: { title: string }) {
  return (
    <div className="mt-6 mb-1">
      <div className="trk text-[9px] text-white/35 mb-2">{title}</div>
      <div className="hair" />
    </div>
  );
}

export function SettingsPanel({ s, game }: { s: Settings; game: Game | null }) {
  const set = (p: Partial<Settings>) => {
    const next = { ...s, ...p };
    ui.set({ settings: next });
    saveSettings(next);
    if (game) {
      game.settings = next;
      game.engine.apply(next);
    }
  };
  return (
    <div className="absolute inset-0 fade-in" style={{ background: 'linear-gradient(90deg, rgba(4,5,6,0.88) 0%, rgba(4,5,6,0.55) 45%, rgba(4,5,6,0.1) 100%)' }}>
      <div className="absolute left-[7vw] top-[7vh] bottom-[7vh] w-[min(460px,86vw)] panel px-9 py-8 overflow-y-auto" style={{ scrollbarWidth: 'none' }}>
        <div className="trk text-[12px] text-white/85">Настройки</div>
        <Section title="Управление" />
        <Slider label="Чувствительность мыши" value={s.sensitivity} min={0.2} max={3} step={0.05} onChange={(v) => set({ sensitivity: v })} fmt={(v) => v.toFixed(2)} />
        <Slider label="Угол обзора" value={s.fov} min={60} max={100} step={1} onChange={(v) => set({ fov: v })} fmt={(v) => `${v}°`} />
        <Section title="Графика" />
        <Choice label="Качество теней" options={['Низкое', 'Среднее', 'Высокое']} value={s.shadows} onChange={(v) => set({ shadows: v as 0 | 1 | 2 })} />
        <Choice label="Постобработка" options={['Минимум', 'Свечение', 'Полная']} value={s.post} onChange={(v) => set({ post: v as 0 | 1 | 2 })} />
        <Section title="Параметры миссии" />
        <Choice label="Размер здания" options={['Малое', 'Среднее', 'Большое']} value={s.size} onChange={(v) => set({ size: v as 0 | 1 | 2 })} />
        <Choice label="Сложность ИИ" options={['Лёгкая', 'Обычная', 'Высокая']} value={s.difficulty} onChange={(v) => set({ difficulty: v as 0 | 1 | 2 })} />
        <Choice label="Бойцов в отряде" options={['1', '2', '3', '4', '5']} value={s.agents - 1} onChange={(v) => set({ agents: v + 1 })} />
        <div className="mt-8 flex gap-10">
          <div className="menu-item trk" onClick={() => ui.set({ screen: 'menu' })}>
            Назад
          </div>
          <div className="menu-item trk" onClick={() => set({ ...defaultSettings })}>
            Сброс
          </div>
        </div>
      </div>
    </div>
  );
}

export function Pause({ game }: { game: Game | null }) {
  return (
    <div className="absolute inset-0 fade-in flex items-center justify-center" style={{ background: 'rgba(3,4,5,0.6)', backdropFilter: 'blur(6px)' }}>
      <div className="text-center">
        <div className="trk text-[11px] text-white/45 mb-8">Пауза</div>
        <div className="menu-item trk !pl-0 hover:!pl-0 text-center" onClick={() => game?.resume()}>
          Продолжить
        </div>
        <div
          className="menu-item trk !pl-0 hover:!pl-0 text-center"
          onClick={() => {
            game?.toMenu();
          }}
        >
          В главное меню
        </div>
      </div>
    </div>
  );
}

export function ReportScreen({ s, game }: { s: UIState; game: Game | null }) {
  const [busy, setBusy] = useState(false);
  const r = s.report;
  if (!r) return null;
  return (
    <div className="absolute inset-0 fade-in flex items-center justify-center" style={{ background: 'rgba(0,0,0,0.94)' }}>
      <div className="w-[min(560px,88vw)]">
        <div className="trk text-[10px] text-white/35">Тактический отчёт</div>
        <div className="mt-4 text-[26px] font-extralight trk text-white/90">{r.title}</div>
        <div className="mt-3 text-[12px] text-white/50 leading-relaxed">{r.note}</div>
        <div className="mt-7 hair" />
        <div className="py-2">
          {r.rows.map(([k, v]) => (
            <div key={k} className="flex justify-between py-[7px] text-[11px] trk-s">
              <span className="text-white/45">{k}</span>
              <span className="text-white/90 tabular-nums">{v}</span>
            </div>
          ))}
        </div>
        <div className="hair" />
        <div className="mt-6 flex gap-12">
          <div
            className="menu-item trk"
            onClick={() => {
              if (busy) return;
              setBusy(true);
              game?.startMission();
            }}
          >
            Новая миссия
          </div>
          <div
            className="menu-item trk"
            onClick={() => {
              if (busy) return;
              setBusy(true);
              game?.toMenu();
            }}
          >
            Главное меню
          </div>
        </div>
      </div>
    </div>
  );
}
