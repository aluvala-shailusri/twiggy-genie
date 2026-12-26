import { useEffect, useRef, useState } from "react";
import { CatalogError, fetchMenu, MENU_PAGE_SIZE, type Menu } from "../api/catalog";
import { Rating } from "../components/Badges";
import { AddToCart } from "../cart/AddToCart";
import { DishModal } from "../components/DishModal";
import { MenuDishCard } from "../components/MenuDishCard";
import { scrollToElement } from "../components/scroll";
import { EmptyState, ErrorState, LoadingState } from "../components/States";
import { dishPhotos, initials } from "../food/dishPhoto";
import type { PhotoId } from "../food/photos";
import type { Dish, Restaurant } from "../food/types";

type Result = { status: "loading" } | { status: "ready"; menu: Menu } | { status: "error"; error: CatalogError };

const BackLink = () => (
  <a className="back-link" href="#/">
    <span aria-hidden="true">←</span> All restaurants
  </a>
);

function failureText(error: CatalogError): { title: string; text: string; retry: boolean } {
  switch (error.kind) {
    case "not_found":
      return { title: "We couldn’t find that restaurant", text: "The link may be wrong or out of date.", retry: false };
    case "rate_limited":
      return {
        title: "Too many requests",
        text: error.retryAfterSeconds ? `Please wait about ${error.retryAfterSeconds} seconds, then try again.` : "Please wait a moment, then try again.",
        retry: true,
      };
    case "network":
      return { title: "We couldn’t reach the server", text: "Check your connection and try again.", retry: true };
    case "bad_response":
      return { title: "The answer wasn’t in the form we expected", text: "Nothing was shown. Try again in a moment.", retry: true };
    case "invalid":
    case "unknown_city":
      return { title: "That menu can’t be shown", text: "The request wasn’t accepted.", retry: false };
    default:
      return { title: "Something went wrong on our side", text: "Try again in a moment.", retry: true };
  }
}

function Header({ restaurant }: { restaurant: Restaurant }) {
  return (
    <header className="menu-head menu-band">
      <span className="monogram" aria-hidden="true">{initials(restaurant.name)}</span>
      <div className="menu-band-text">
      <p className="kicker">{restaurant.cuisine}</p>
      <h1 id="menu-title" tabIndex={-1}>
        {restaurant.name}
      </h1>
      <p className="meta">
        <span>{restaurant.city}</span>
        <Rating value={restaurant.rating} />
        <span className={`open-state-text ${restaurant.isOpen ? "is-open" : "is-closed"}`}>
          {restaurant.isOpen ? "Open for orders" : "Closed"}
        </span>
        {restaurant.openHours && (
          <span>
            <span className="visually-hidden">Hours </span>
            {restaurant.openHours.replace("-", "–")}
          </span>
        )}
        <span>
          <span className="visually-hidden">Price band </span>
          {"₹".repeat(restaurant.priceBand)}
        </span>
      </p>
      </div>
    </header>
  );
}

/** One restaurant's menu from the public catalog. Dishes open a read-only detail panel. */
export function MenuPage({ id }: { id: string }) {
  const [offset, setOffset] = useState(0);
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<Result>({ status: "loading" });
  const [restaurant, setRestaurant] = useState<Restaurant | null>(null);
  const [open, setOpen] = useState<Dish | null>(null);
  const opener = useRef<HTMLElement | null>(null);
  const top = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const controller = new AbortController();
    setResult({ status: "loading" });
    fetchMenu(id, offset, controller.signal).then(
      (menu) => {
        if (controller.signal.aborted) return;
        setRestaurant(menu.restaurant);
        setResult({ status: "ready", menu });
      },
      (error: unknown) => {
        if (controller.signal.aborted) return;
        setResult({ status: "error", error: error instanceof CatalogError ? error : new CatalogError("network") });
      },
    );
    return () => controller.abort();
  }, [id, offset, attempt]);

  // Focus starts on the menu and moves to its title once there is one, so a keyboard or screen
  // reader user lands on the new screen rather than on the link they left.
  useEffect(() => top.current?.focus({ preventScroll: true }), []);
  const restaurantId = restaurant?.id;
  useEffect(() => {
    const active = document.activeElement;
    if (restaurantId && (active === top.current || active === document.body)) {
      document.getElementById("menu-title")?.focus({ preventScroll: true });
    }
  }, [restaurantId]);

  const photos = result.status === "ready" ? dishPhotos(result.menu.dishes.map((dish) => ({ dish, restaurant: result.menu.restaurant }))) : new Map<string, PhotoId>();

  // Scrolls once the new page has rendered, to the start of the dishes.
  const scrollPending = useRef(false);
  const go = (next: number) => {
    scrollPending.current = true;
    setOffset(Math.max(0, next));
  };
  useEffect(() => {
    if (result.status === "loading" || !scrollPending.current) return;
    scrollPending.current = false;
    scrollToElement(document.getElementById("dishes-title") ?? top.current);
  }, [result]);

  return (
    <div className="page menu-page">
      <BackLink />
      <div ref={top} tabIndex={-1} aria-labelledby="menu-title" role="region" aria-busy={result.status === "loading"}>
        {restaurant && <Header restaurant={restaurant} />}

        {result.status === "loading" ? (
          <LoadingState label="Loading menu" count={6} />
        ) : result.status === "error" ? (
          (() => {
            const { title, text, retry } = failureText(result.error);
            return (
              <ErrorState title={title} action={retry ? { label: "Try again", onClick: () => setAttempt((n) => n + 1) } : undefined}>
                {text}
              </ErrorState>
            );
          })()
        ) : result.menu.dishes.length === 0 ? (
          <EmptyState title="This menu is empty">{result.menu.restaurant.name} has no dishes listed right now.</EmptyState>
        ) : (
          <section aria-labelledby="dishes-title">
            <h2 id="dishes-title" className="section-title">
              Menu
            </h2>
            <p className="section-note" role="status">
              Showing {offset + 1}–{offset + result.menu.dishes.length} of {result.menu.total} dishes
            </p>
            <ul className="grid menu-grid">
              {result.menu.dishes.map((dish) => (
                <li key={dish.id}>
                  <MenuDishCard
                    dish={dish}
                    photo={photos.get(dish.id)}
                    cuisine={result.menu.restaurant.cuisine}
                    onOpen={(button) => {
                      opener.current = button;
                      setOpen(dish);
                    }}
                  />
                </li>
              ))}
            </ul>
            <nav className="pager" aria-label="Menu pages">
              <button type="button" className="button button-quiet" disabled={offset === 0} onClick={() => go(offset - MENU_PAGE_SIZE)}>
                Previous
              </button>
              <button type="button" className="button" disabled={result.menu.nextOffset === null} onClick={() => go(result.menu.nextOffset ?? offset)}>
                Next
              </button>
            </nav>
          </section>
        )}
      </div>

      {open && restaurant && (
        <DishModal dish={open} restaurantName={restaurant.name} photo={photos.get(open.id)} onClose={() => setOpen(null)} returnFocus={opener.current}>
          <AddToCart dish={open} restaurantName={restaurant.name} restaurantOpen={restaurant.isOpen} route={{ name: "menu", id }} onClose={() => setOpen(null)} />
        </DishModal>
      )}
    </div>
  );
}
