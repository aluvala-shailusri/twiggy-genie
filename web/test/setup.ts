import { cleanup } from "@testing-library/react";
import { afterEach, vi } from "vitest";

afterEach(() => {
  cleanup();
  window.sessionStorage.clear();
  vi.unstubAllGlobals();
});

// jsdom has no layout, so it does not implement scrolling.
window.scrollTo = vi.fn() as unknown as typeof window.scrollTo;
afterEach(() => {
  window.location.hash = "";
});
