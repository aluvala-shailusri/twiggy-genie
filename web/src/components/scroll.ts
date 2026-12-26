const GAP_PX = 12;

/**
 * Brings an element to the top of the visible page, just below the sticky top bar (measured, not assumed).
 * Moves instantly for visitors who ask for reduced motion.
 */
export function scrollToElement(target: Element | null) {
  if (!target) return;
  const bar = document.querySelector(".topbar")?.getBoundingClientRect().height ?? 0;
  const top = Math.max(0, target.getBoundingClientRect().top + window.scrollY - bar - GAP_PX);
  const reduced = typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  window.scrollTo({ top, behavior: reduced ? "auto" : "smooth" });
}
