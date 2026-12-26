import { useCallback, useEffect, useMemo, useState } from "react";
import { CatalogError, fetchRestaurants, PAGE_SIZE, type Page, type Query } from "../api/catalog";
import { DEFAULT_CITY } from "../food/cuisines";

export type Filters = Omit<Query, "offset">;

export const INITIAL: Filters = {
  city: DEFAULT_CITY,
  q: "",
  cuisine: null,
  diet: null,
  maxDishPrice: null,
  minRating: null,
};

export type Result =
  | { status: "loading" }
  | { status: "ready"; page: Page }
  | { status: "error"; error: CatalogError };

const SEARCH_DELAY_MS = 300;

/**
 * Every filter and the page offset go to the server, so a page is never filtered after the fact.
 * Typing waits for a pause before it asks, which keeps a fast typist well under the rate limit.
 */
export function useDiscovery() {
  const [filters, setFilters] = useState<Filters>(INITIAL);
  const [offset, setOffset] = useState(0);
  const [settledQ, setSettledQ] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<Result>({ status: "loading" });

  useEffect(() => {
    const timer = setTimeout(() => setSettledQ(filters.q), filters.q === settledQ ? 0 : SEARCH_DELAY_MS);
    return () => clearTimeout(timer);
  }, [filters.q, settledQ]);

  const { city, cuisine, diet, maxDishPrice, minRating } = filters;
  const query = useMemo<Query>(
    () => ({ city, q: settledQ, cuisine, diet, maxDishPrice, minRating, offset }),
    [city, settledQ, cuisine, diet, maxDishPrice, minRating, offset],
  );

  useEffect(() => {
    const controller = new AbortController();
    setResult({ status: "loading" });
    fetchRestaurants(query, controller.signal).then(
      (page) => !controller.signal.aborted && setResult({ status: "ready", page }),
      (error: unknown) => {
        if (controller.signal.aborted) return;
        setResult({ status: "error", error: error instanceof CatalogError ? error : new CatalogError("network") });
      },
    );
    return () => controller.abort();
  }, [query, attempt]);

  const change = useCallback((next: Partial<Filters>) => {
    setFilters((current) => ({ ...current, ...next }));
    setOffset(0);
  }, []);

  return {
    filters,
    result,
    offset,
    /** True while a typed search has not been sent yet. */
    pending: filters.q !== settledQ,
    change,
    goTo: (next: number) => setOffset(Math.max(0, next)),
    previousOffset: Math.max(0, offset - PAGE_SIZE),
    retry: () => setAttempt((count) => count + 1),
    reset: () => {
      setFilters((current) => ({ ...INITIAL, city: current.city }));
      setSettledQ("");
      setOffset(0);
      // Asks again even when the filters were already clear.
      setAttempt((count) => count + 1);
    },
  };
}
