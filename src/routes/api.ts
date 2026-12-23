import { Router } from "express";

export const apiRouter = Router();

// Placeholder: commerce, auth and eval-token routes are added here.
apiRouter.use((_req, res) => {
  res.status(501).json({ error: "NOT_IMPLEMENTED" });
});
