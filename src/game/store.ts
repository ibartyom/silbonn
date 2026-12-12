import { useSyncExternalStore } from 'react';

export interface Settings {
  sensitivity: number;
  fov: number;
  shadows: 0 | 1 | 2;
  post: 0 | 1 | 2;
  size: 0 | 1 | 2;
  difficulty: 0 | 1 | 2;
  agents: number;
}

export const defaultSettings: Settings = {
  sensitivity: 1,
  fov: 75,
  shadows: 1,
  post: 2,
  size: 1,
  difficulty: 1,
  agents: 3,
};

export function loadSettings(): Settings {
  try {
    const raw = localStorage.getItem('silbon.settings');
    if (raw) return { ...defaultSettings, ...JSON.parse(raw) };
  } catch {
    /* ignore */
  }
  return { ...defaultSettings };
}
export function saveSettings(s: Settings) {
  try {
    localStorage.setItem('silbon.settings', JSON.stringify(s));
  } catch {
    /* ignore */
  }
}

export interface Seg {
  t: string;
  b?: boolean;
}
export interface Marker {
  id: string;
  x: number;
  y: number;
  label: string;
  sub?: string;
  kind: 'coord' | 'entrance';
  opacity: number;
}
export interface Report {
  success: boolean;
  title: string;
  note: string;
  rows: [string, string][];
}

export interface UIState {
  screen: 'menu' | 'settings' | 'game' | 'pause' | 'report';
  settings: Settings;
  letterbox: number;
  black: number; // dom black overlay 0..1
  prompt: string | null;
  progress: number;
  markers: Marker[];
  dialog: { pages: Seg[][]; index: number } | null;
  wheel: { items: string[]; sel: number } | null;
  subtitle: string | null;
  hint: boolean;
  skipHint: boolean;
  crosshair: boolean;
  /** 0..1 tactical-run stamina and 0..1 body armour plate integrity */
  stamina: number;
  plate: number;
  running: boolean;
  report: Report | null;
  /** calm equipment window of the tactical crate */
  loadout: LoadoutState | null;
}

export interface LoadoutGun {
  kind: string;
  title: string;
  /** 0..1 bars for the UI */
  power: number;
  rate: number;
  control: number;
  ammo: number;
  note: string;
}

export interface LoadoutState {
  guns: LoadoutGun[];
  sel: number;
  current: string;
}

let state: UIState = {
  screen: 'menu',
  settings: loadSettings(),
  letterbox: 0,
  black: 0,
  prompt: null,
  progress: 0,
  markers: [],
  dialog: null,
  wheel: null,
  subtitle: null,
  hint: false,
  skipHint: false,
  crosshair: false,
  stamina: 1,
  plate: 1,
  running: false,
  report: null,
  loadout: null,
};
const listeners = new Set<() => void>();

/**
 * Frame-batched store.
 *
 * The render loop used to call `set` a dozen times per frame (prompt, markers,
 * crosshair, subtitle, hints...), and every single call re-rendered the whole
 * React tree *inside* the requestAnimationFrame callback. When several NPCs
 * shouted in the same frame the subtree was rebuilt again and again within one
 * tick, which could stall the presentation for a visible beat - the "frozen
 * frame after a phrase" symptom. Updates issued between `beginFrame()` and
 * `endFrame()` are merged into one shallow patch and notify subscribers once.
 */
let pending: Partial<UIState> | null = null;
let merged: UIState | null = null;

function apply(p: Partial<UIState>) {
  let changed = false;
  for (const k in p) {
    if ((state as any)[k] !== (p as any)[k]) {
      changed = true;
      break;
    }
  }
  if (!changed) return;
  state = { ...state, ...p };
  merged = null;
  listeners.forEach((l) => l());
}

export const ui = {
  get: () => merged ?? state,
  set(p: Partial<UIState>) {
    if (pending) {
      Object.assign(pending, p);
      merged = { ...state, ...pending };
      return;
    }
    apply(p);
  },
  beginFrame() {
    if (!pending) pending = {};
  },
  endFrame() {
    if (!pending) return;
    const p = pending;
    pending = null;
    merged = null;
    apply(p);
  },
  subscribe(fn: () => void) {
    listeners.add(fn);
    return () => {
      listeners.delete(fn);
    };
  },
};

export function useUI(): UIState {
  return useSyncExternalStore(ui.subscribe, ui.get);
}
