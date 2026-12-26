/**
 * Anonymous, read-only catalog routes. No cookie or token is read, so who is asking cannot change
 * the answer. Signed-in users keep using the routes that apply their food settings.
 */
import { Router, type RequestHandler } from "express";
import type { Db } from "../db/pool.js";
import { publicMenu, publicRestaurants } from "../services/public-catalog.js";

export function publicRouter(db: Db, limits: RequestHandler[]) {
  const router = Router();
  router.get("/restaurants", ...limits, async (req, res) => {
    res.json(await publicRestaurants(db, req.query));
  });
  router.get("/restaurants/:id/menu", ...limits, async (req, res) => {
    res.json(await publicMenu(db, String(req.params.id), req.query));
  });
  return router;
}
