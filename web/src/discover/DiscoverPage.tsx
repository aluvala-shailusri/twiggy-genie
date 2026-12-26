import { useEffect, useRef } from "react";
import { PAGE_SIZE, type CatalogError, type Page } from "../api/catalog";
import { Ingredients } from "../components/Brand";
import { DishCard } from "../components/DishCard";
import { Hero, HowItWorks } from "../components/Hero";
import { ArrowIcon } from "../components/Icons";
import { RestaurantCard } from "../components/RestaurantCard";
import { EmptyState, ErrorState, LoadingState } from "../components/States";
import { LiveCartRail } from "../cart/LiveCartRail";
import { CITIES } from "../food/cuisines";
import { dishPhotos } from "../food/dishPhoto";
import type { DishEntry } from "../food/types";
import { controls } from "./controls";
import { CategoryStrip, FilterBar } from "./Filters";
import { NoMatches } from "./NoMatches";
import { INITIAL, useDiscovery, type Filters } from "./useDiscovery";

const POPULAR_COUNT = 8;

const isFiltered = (filters: Filters) =>
  Boolean(filters.q.trim() || filters.cuisine || filters.diet || filters.maxDishPrice || filters.minRating);

/** The best-rated dishes among the restaurants on this page. It is the catalog's rating, not a ranking made here. */
function topDishes(page: Page): DishEntry[] {
  const seen = new Set<string>();
  return page.listings
    .flatMap(({ restaurant, dishes }) => dishes.map((dish) => ({ dish, restaurant })))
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
  const { filters, result, offset, pending, change, goTo, retry, reset } = useDiscovery();
  const filtered = isFiltered(filters);
  const busy = result.status === "loading" || pending;

  // The top bar's search and city are these filters. Whichever side changes, the other follows.
  const latest = useRef(filters);
  latest.current = filters;
  const synced = useRef(false);
  useEffect(() => {
    if (!synced.current) {
      synced.current = true;
      const bar = controls.get();
      if (bar.q !== filters.q || bar.city !== filters.city) change({ q: bar.q, city: bar.city });
      return;
    }
    controls.set({ q: filters.q, city: filters.city });
  }, [filters.q, filters.city, change]);
  useEffect(
    () =>
      controls.subscribe(() => {
        const bar = controls.get();
        if (bar.q !== latest.current.q || bar.city !== latest.current.city) change({ q: bar.q, city: bar.city });
      }),
    [change],
  );

  const failure = result.status === "error" ? failureText(result.error) : null;
  const dishes = result.status === "ready" ? topDishes(result.page) : [];
  const photos = dishPhotos(dishes);

  return (
    <div className="page with-rail home">
      <div className="home-main">
        <Hero />

        <section className="discover-dishes" aria-labelledby="dishes-title" aria-busy={busy}>
          <div className="section-bar">
            <h2 id="dishes-title">
              Discover something good <span className="sparkle" aria-hidden="true">✦</span>
            </h2>
            <button type="button" className="see-all" onClick={() => document.getElementById("restaurants-title")?.scrollIntoView?.({ block: "start", behavior: "smooth" })}>
              See all restaurants <ArrowIcon />
            </button>
          </div>
          {result.status === "loading" ? (
            <LoadingState label="Loading dishes" count={4} />
          ) : dishes.length > 0 ? (
            <>
              <p className="section-note">Best-rated dishes from the restaurants shown below, as rated in the catalog.</p>
              <div className="grid dish-grid">
                {dishes.map((entry) => (
                  <DishCard key={entry.dish.id} entry={entry} photo={photos.get(entry.dish.id)} />
                ))}
              </div>
            </>
          ) : result.status === "ready" ? (
            <p className="section-note">No dishes to show for these filters.</p>
          ) : null}
        </section>

        <section className="smart-banner" aria-labelledby="smart-title">
          <div>
            <h2 id="smart-title">Smart Filters. Better Choices.</h2>
            <p>Filter by diet, dish price, rating and more.</p>
            <button
              type="button"
              className="button"
              onClick={() => {
                const bar = document.getElementById("filters");
                bar?.scrollIntoView?.({ block: "center", behavior: "smooth" });
                bar?.querySelector<HTMLElement>("select")?.focus({ preventScroll: true });
              }}
            >
              Explore Filters <ArrowIcon />
            </button>
          </div>
          <Ingredients />
        </section>

        <div className="discover-body">
          <FilterBar
            filters={filters}
            onChange={change}
            onReset={reset}
            active={filtered || filters.city !== INITIAL.city}
            count={result.status === "ready" ? `${result.page.total} ${result.page.total === 1 ? "restaurant" : "restaurants"} in ${result.page.city}` : undefined}
          />
          <div className="discover-head">
            <CategoryStrip selected={filters.cuisine} onSelect={(cuisine) => change({ cuisine })} />
          </div>

          <div id="results" tabIndex={-1} aria-busy={busy}>
            {result.status === "loading" ? (
              <LoadingState label="Loading restaurants" count={4} />
            ) : failure ? (
              <ErrorState title={failure.title} action={{ label: failure.reset ? "Clear filters" : "Try again", onClick: failure.reset ? reset : retry }}>
                {failure.text}
              </ErrorState>
            ) : result.status === "ready" ? (
              <Results page={result.page} filtered={filtered} filters={filters} offset={offset} onPage={goTo} onChange={change} onReset={reset} />
            ) : null}
          </div>
        </div>
      </div>
      <LiveCartRail />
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
  const go = (next: number) => {
    onPage(next);
    document.getElementById("results")?.scrollIntoView?.({ block: "start" });
  };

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
