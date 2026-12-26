import { useCallback, useEffect, useRef } from "react";
import { PAGE_SIZE, type CatalogError, type Page } from "../api/catalog";
import { useCart } from "../cart/CartContext";
import { DishCard } from "../components/DishCard";
import { Hero, HowItWorks } from "../components/Hero";
import { RestaurantCard } from "../components/RestaurantCard";
import { scrollToElement } from "../components/scroll";
import { ErrorState, LoadingState } from "../components/States";
import { CITIES } from "../food/cuisines";
import { dishPhotos } from "../food/dishPhoto";
import { blockedReason, type InForce } from "../food/eligibility";
import type { DishEntry } from "../food/types";
import { CategoryStrip, FilterBar } from "./Filters";
import { NoMatches } from "./NoMatches";
import { INITIAL, useDiscovery, type Filters } from "./useDiscovery";

const POPULAR_COUNT = 8;

const isFiltered = (filters: Filters) =>
  Boolean(filters.q.trim() || filters.cuisine || filters.diet || filters.maxDishPrice || filters.minRating);

/** The best-rated dishes among the restaurants on this page. It is the catalog's rating, not a ranking made here. */
function topDishes(page: Page, inForce: InForce | null): DishEntry[] {
  const seen = new Set<string>();
  return page.listings
    .flatMap(({ restaurant, dishes }) => dishes.map((dish) => ({ dish, restaurant })))
    // A dish this person's diet or allergies rule out is never recommended. Closed restaurants stay, marked as such.
    .filter(({ dish, restaurant }) => !["DIET_BLOCKED", "ALLERGEN_BLOCKED"].includes(blockedReason(dish, restaurant.isOpen, inForce) ?? ""))
    .filter(({ dish }) => !seen.has(dish.id) && seen.add(dish.id))
    .sort((a, b) => b.dish.rating - a.dish.rating)
    .slice(0, POPULAR_COUNT);
}

function failureText(error: CatalogError): { title: string; text: string; reset?: boolean } {
  switch (error.kind) {
    case "rate_limited":
      return {
        title: "Too many requests",
        text: error.retryAfterSeconds
          ? `Please wait about ${error.retryAfterSeconds} seconds, then try again.`
          : "Please wait a moment, then try again.",
      };
    case "invalid":
      return { title: "That search can’t be used", text: "One of the filters isn’t valid. Clear the filters and try again.", reset: true };
    case "unknown_city":
      return { title: "We don’t serve that city", text: `Pick one of: ${CITIES.join(", ")}.`, reset: true };
    case "network":
      return { title: "We couldn’t reach the server", text: "Check your connection and try again." };
    case "bad_response":
      return { title: "The answer wasn’t in the form we expected", text: "Nothing was shown. Try again in a moment." };
    default:
      return { title: "Something went wrong on our side", text: "Try again in a moment." };
  }
}

/** Food discovery on the live catalog. */
export function DiscoverPage() {
  const discovery = useDiscovery();
  const cart = useCart();
  const { filters, result, offset, pending, goTo } = discovery;
  const dishesRef = useRef<HTMLElement>(null);
  const resultsRef = useRef<HTMLDivElement>(null);
  // Set by Next/Previous only. The scroll waits for the new page to render, so rapid clicks end in one scroll.
  const scrollPending = useRef<"restaurants" | "city" | null>(null);

  const change = useCallback((next: Partial<Filters>) => {
    // Only a different city moves the page; typing, price and the like leave it where it is. Choosing the
    // city that is already chosen changes nothing, and does not cancel a move already waiting.
    if (next.city !== undefined && next.city !== filters.city) scrollPending.current = "city";
    else if (next.city === undefined || Object.keys(next).length > 1) scrollPending.current = null;
    discovery.change(next);
  }, [discovery.change, filters.city]);
  const reset = () => {
    scrollPending.current = null;
    discovery.reset();
  };
  const retry = discovery.retry;
  const onPage = (next: number) => {
    scrollPending.current = "restaurants";
    goTo(next);
  };

  // Waits for the new answer. A stale one is aborted by the hook and never reaches `result`.
  useEffect(() => {
    if (result.status === "loading" || !scrollPending.current) return;
    const where = scrollPending.current;
    scrollPending.current = null;
    const dishes = dishesRef.current;
    const list = document.getElementById("restaurants-title");
    const target = where === "restaurants" ? list : dishes && dishes.childElementCount > 0 ? dishes : null;
    scrollToElement(target ?? resultsRef.current);
  }, [result]);

  const filtered = isFiltered(filters);
  const busy = result.status === "loading" || pending;

  const failure = result.status === "error" ? failureText(result.error) : null;
  const dishes = result.status === "ready" ? topDishes(result.page, cart.state.status === "ready" ? cart.state.cart.effective : null) : [];
  const photos = dishPhotos(dishes);

  return (
    <div className="page home">
      <Hero />

      <div className="discover-body">
        <div className="discover-head">
          <h2>Browse by cuisine</h2>
          <CategoryStrip selected={filters.cuisine} onSelect={(cuisine) => change({ cuisine })} />
        </div>
        <FilterBar
          filters={filters}
          onChange={change}
          onReset={reset}
          active={filtered || filters.city !== INITIAL.city}
          count={result.status === "ready" ? `${result.page.total} ${result.page.total === 1 ? "restaurant" : "restaurants"} in ${result.page.city}` : undefined}
        />

        <section ref={dishesRef} className="discover-dishes" aria-labelledby="dishes-title" aria-busy={busy}>
          {result.status === "loading" ? (
            <>
              <h2 id="dishes-title" className="section-title">
                Top-rated dishes
              </h2>
              <LoadingState label="Loading dishes" count={4} />
            </>
          ) : dishes.length > 0 ? (
            <>
              <h2 id="dishes-title" className="section-title">
                Top-rated dishes
              </h2>
              <p className="section-note">Best-rated dishes in {filters.city} from the restaurants shown below, as rated in the catalog.</p>
              <div className="grid dish-grid">
                {dishes.map((entry) => (
                  <DishCard key={entry.dish.id} entry={entry} photo={photos.get(entry.dish.id)} />
                ))}
              </div>
            </>
          ) : null}
        </section>

        <div id="results" ref={resultsRef} tabIndex={-1} aria-busy={busy}>
          {result.status === "loading" ? (
            <LoadingState label="Loading restaurants" count={4} />
          ) : failure ? (
            <ErrorState title={failure.title} action={{ label: failure.reset ? "Clear filters" : "Try again", onClick: failure.reset ? reset : retry }}>
              {failure.text}
            </ErrorState>
          ) : result.status === "ready" ? (
            <Results page={result.page} filtered={filtered} filters={filters} offset={offset} onPage={onPage} onChange={change} onReset={reset} />
          ) : null}
        </div>
      </div>
    </div>
  );
}

type ResultsProps = { page: Page; filtered: boolean; filters: Filters; onChange: (next: Partial<Filters>) => void; offset: number; onPage: (offset: number) => void; onReset: () => void };

function Results({ page, filtered, filters, onChange, offset, onPage, onReset }: ResultsProps) {
  if (page.total === 0 || page.listings.length === 0) {
    return <NoMatches filters={filters} city={page.city} onApply={onChange} onReset={onReset} />;
  }

  const first = offset + 1;
  const last = offset + page.listings.length;
  const go = onPage;

  return (
    <>
      <section aria-labelledby="restaurants-title">
        <h2 id="restaurants-title" className="section-title">
          Restaurants in {page.city}
        </h2>
        <p className="section-note" role="status">
          Showing {first}–{last} of {page.total}
        </p>
        <div className="grid restaurant-grid">
          {page.listings.map((listing) => (
            <RestaurantCard key={listing.restaurant.id} listing={listing} filtered={filtered} />
          ))}
        </div>
        <nav className="pager" aria-label="Pages">
          <button type="button" className="button button-quiet" disabled={offset === 0} onClick={() => go(offset - PAGE_SIZE)}>
            Previous
          </button>
          <button type="button" className="button" disabled={page.nextOffset === null} onClick={() => go(page.nextOffset ?? offset)}>
            Next
          </button>
        </nav>
      </section>

      <HowItWorks />
    </>
  );
}
