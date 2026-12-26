import type { Request, RequestHandler, Router } from "express";
import { clearCart, addToCart, viewCart } from "../services/cart.js";
import { getMenu, searchRestaurants } from "../services/catalog.js";
import { cancelOrder, listOrders, placeOrder, previewOrder, trackOrder } from "../services/orders.js";
import type { Commerce } from "../services/policy.js";

const NUMERIC = new Set(["spice", "maxDishPrice", "maxEtaMinutes", "minRating", "limit"]);

/** Query strings are text; turn the numeric filters into numbers and let the schema judge them. */
function searchInput(query: Request["query"]) {
  // Restrictions change the cart, so a GET request cannot carry them.
  const { restrictions: _, ...filters } = query;
  if ("restrictions" in query) return { restrictions: "not allowed in a query" };
  return Object.fromEntries(
    Object.entries(filters).map(([key, value]) => [
      key,
      NUMERIC.has(key) && typeof value === "string" && value.trim() !== "" ? Number(value) : value,
    ]),
  );
}

/** Cart, catalog and order routes. Each one only calls a shared service. */
export function commerceRoutes(
  router: Router,
  shop: Commerce,
  session: RequestHandler,
  /** For the one route that evaluation users need too: their only way to end cart restrictions. */
  sessionOrEvalToken: RequestHandler,
  limit: RequestHandler,
) {
  router.get("/restaurants", session, limit, async (req, res) => {
    res.json(await searchRestaurants(shop, res.locals.userId, searchInput(req.query)));
  });
  router.get("/restaurants/:id/menu", session, limit, async (req, res) => {
    res.json(await getMenu(shop, res.locals.userId, String(req.params.id)));
  });

  router.get("/cart", session, limit, async (_req, res) => {
    res.json({ cart: await viewCart(shop, res.locals.userId) });
  });
  router.post("/cart/items", session, limit, async (req, res) => {
    res.json({ cart: await addToCart(shop, res.locals.userId, req.body) });
  });
  router.delete("/cart/items/:dishId", session, limit, async (req, res) => {
    res.json({ cart: await addToCart(shop, res.locals.userId, { dishId: req.params.dishId, setQuantity: 0 }) });
  });
  router.delete("/cart", sessionOrEvalToken, limit, async (_req, res) => {
    await clearCart(shop, res.locals.userId);
    res.status(204).end();
  });

  router.post("/orders/preview", session, limit, async (req, res) => {
    res.json(await previewOrder(shop, res.locals.userId, req.body ?? {}));
  });
  router.post("/orders", session, limit, async (req, res) => {
    res.status(201).json({ order: await placeOrder(shop, res.locals.userId, req.body) });
  });
  router.get("/orders", session, limit, async (_req, res) => {
    res.json({ orders: await listOrders(shop, res.locals.userId) });
  });
  router.get("/orders/:id", session, limit, async (req, res) => {
    res.json({ order: await trackOrder(shop, res.locals.userId, String(req.params.id)) });
  });
  router.post("/orders/:id/cancel", session, limit, async (req, res) => {
    res.json({ order: await cancelOrder(shop, res.locals.userId, String(req.params.id)) });
  });
}
