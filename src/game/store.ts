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
  report: Report | null;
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
  report: null,
};
const listeners = new Set<() => void>();

export const ui = {
  get: () => state,
  set(p: Partial<UIState>) {
    let changed = false;
    for (const k in p) {
      if ((state as any)[k] !== (p as any)[k]) {
        changed = true;
        break;
      }
    }
    if (!changed) return;
    state = { ...state, ...p };
    listeners.forEach((l) => l());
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
