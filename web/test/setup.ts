import { cleanup } from "@testing-library/react";
import { afterEach, vi } from "vitest";
import { controls } from "../src/discover/controls";
import { DEFAULT_CITY } from "../src/food/cuisines";

afterEach(() => {
  cleanup();
  // The top bar's search and city outlive a page; a new test starts from the defaults.
  controls.set({ q: "", city: DEFAULT_CITY });
  window.sessionStorage.clear();
  vi.unstubAllGlobals();
});

// jsdom has no layout, so it does not implement scrolling.
window.scrollTo = vi.fn() as unknown as typeof window.scrollTo;
afterEach(() => {
  window.location.hash = "";
});
