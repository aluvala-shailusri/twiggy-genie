import { useEffect, useState } from "react";
import { fetchRestaurants, type Page, type Query } from "../api/catalog";
import { RestaurantCard } from "../components/RestaurantCard";
import { DIET_OPTIONS } from "../food/cuisines";
import type { Filters } from "./useDiscovery";

interface Relaxation {
  key: "q" | "cuisine" | "diet" | "maxDishPrice" | "minRating";
  /** How the filter is named in a sentence. */
  name: string;
  clear: Partial<Filters>;
}

/** The filters that are on, each with what removing only that one means. */
export function activeFilters(filters: Filters): Relaxation[] {
  const list: Relaxation[] = [];
  if (filters.q.trim()) list.push({ key: "q", name: `the search “${filters.q.trim()}”`, clear: { q: "" } });
  if (filters.cuisine) list.push({ key: "cuisine", name: `the ${filters.cuisine} cuisine filter`, clear: { cuisine: null } });
  if (filters.diet) {
    const label = DIET_OPTIONS.find((option) => option.value === filters.diet)?.label ?? filters.diet;
    list.push({ key: "diet", name: `the ${label} diet filter`, clear: { diet: null } });
  }
  if (filters.maxDishPrice !== null) list.push({ key: "maxDishPrice", name: `the “up to ₹${filters.maxDishPrice}” price filter`, clear: { maxDishPrice: null } });
  if (filters.minRating !== null) list.push({ key: "minRating", name: `the “${filters.minRating.toFixed(1)} and up” rating filter`, clear: { minRating: null } });
  return list;
}

type Alternative = Relaxation & { page: Page };

/**
 * Shown when nothing matches. It says so, then looks at what the same search finds with one filter
 * removed at a time, and offers only those that really find something. Nothing is guessed: each
 * group is the server's answer to that exact, relaxed question.
 */
export function NoMatches({ filters, city, onApply, onReset }: { filters: Filters; city: string; onApply: (next: Partial<Filters>) => void; onReset: () => void }) {
  const [alternatives, setAlternatives] = useState<Alternative[] | null>(null);
  const relaxations = activeFilters(filters);
  const signature = JSON.stringify([filters, city]);

  useEffect(() => {
    const controller = new AbortController();
    setAlternatives(null);
    (async () => {
      const found: Alternative[] = [];
      for (const relaxation of activeFilters(filters)) {
        const query: Query = { city, q: filters.q, cuisine: filters.cuisine, diet: filters.diet, maxDishPrice: filters.maxDishPrice, minRating: filters.minRating, offset: 0, ...relaxation.clear };
        try {
          const page = await fetchRestaurants(query, controller.signal);
          if (page.total > 0) found.push({ ...relaxation, page });
        } catch {
          // A relaxation that could not be checked is simply not offered.
        }
        if (controller.signal.aborted) return;
      }
      setAlternatives(found);
    })();
    return () => controller.abort();
    // `signature` stands for filters and city.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signature]);

  return (
    <div className="no-matches">
      <div className="state" role="status">
        <h2>Nothing matches</h2>
        <p>
          No restaurants in {city} fit all of these filters together.
          {relaxations.length > 0 && " Here is what you would find if you relaxed one of them."}
        </p>
        <button type="button" className="button" onClick={onReset}>
          Clear filters
        </button>
      </div>

      {relaxations.length > 0 && alternatives === null && <p className="section-note" role="status">Looking for close matches…</p>}
      {alternatives?.length === 0 && relaxations.length > 0 && <p className="section-note">Removing any single filter still finds nothing in {city}.</p>}
      {alternatives?.map(({ key, name, clear, page }) => (
        <section key={key} className="alternative" aria-label={`Without ${name}`}>
          <div className="alternative-head">
            <h3>
              Without {name}: {page.total} {page.total === 1 ? "restaurant" : "restaurants"} in {city}
            </h3>
            <button type="button" className="button button-quiet small" onClick={() => onApply(clear)}>
              Remove this filter
            </button>
          </div>
          <div className="grid restaurant-grid">
            {page.listings.slice(0, 3).map((listing) => (
              <RestaurantCard key={listing.restaurant.id} listing={listing} filtered={false} />
            ))}
          </div>
        </section>
      ))}
    </div>
  );
}
