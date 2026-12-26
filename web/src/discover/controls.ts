import { useSyncExternalStore } from "react";
import { DEFAULT_CITY } from "../food/cuisines";

/**
 * The search box and city in the top bar are the same controls as the discovery page's filters.
 * They live here so the bar, which is on every page, and the page, which stays mounted, agree.
 */
type Controls = { q: string; city: string };

let state: Controls = { q: "", city: DEFAULT_CITY };
const listeners = new Set<() => void>();

export const controls = {
  get: () => state,
  set(next: Partial<Controls>) {
    const merged = { ...state, ...next };
    if (merged.q === state.q && merged.city === state.city) return;
    state = merged;
    listeners.forEach((listener) => listener());
  },
  subscribe(listener: () => void) {
    listeners.add(listener);
    return () => void listeners.delete(listener);
  },
};

export const useControls = () => useSyncExternalStore(controls.subscribe, controls.get);
