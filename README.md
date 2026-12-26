# Twiggy Genie

An AI-powered food-ordering application with an MCP server. People (or any MCP client) can discover restaurants, read
menus, build a cart, preview an order, confirm it, place a **simulated** order, track it and cancel it, with dietary,
allergen and budget limits enforced on the server.

- **Live:** https://twiggy-genie-tattva5.vercel.app/
- **Repository:** https://github.com/aluvala-shailusri/twiggy-genie
- **Detailed API / MCP / agent reference:** [docs/API_REFERENCE.md](docs/API_REFERENCE.md)
- **Architecture:** [ARCHITECTURE.md](ARCHITECTURE.md) (original design: [TWIGGY_ARCHITECTURE_V2.md](TWIGGY_ARCHITECTURE_V2.md))
- **Requirement status:** [SUBMISSION_READINESS.md](SUBMISSION_READINESS.md)

## 1. Problem statement
Ordering food by chat is risky when an assistant can be talked into the wrong thing: a dish with an allergen, a total
over budget, or an order nobody approved. The task is to expose a food-ordering backend through MCP and an assistant
that is genuinely useful but cannot break those rules.

## 2. Solution
One backend owns every rule. The web app, the Genie assistant and external MCP clients all go through the same
services, so the same checks apply everywhere. The assistant can search, add to the cart and prepare an order, but
**only a person's press of the approval button places one**; a chat message never does.

## Demo
Open the live URL, sign up, set a city and diet in your profile, then ask Genie, for example, “veg biryani under 300 in Hyderabad”. A three-minute walkthrough script is in [SUBMISSION_READINESS.md](SUBMISSION_READINESS.md#three-minute-walkthrough).

## 3. Key features
- Restaurant and dish discovery with city, cuisine, diet, spice, price, rating and ETA filters; menus with per-dish eligibility.
- Per-user cart with quantity changes, removal, clear and replace. Reductions, removals, clear and replace by the
  assistant are only *proposed*; the user confirms them with a button.
- Order preview, single-use 10-minute confirmation, second confirmation above ₹2,000, price and cart revalidation, idempotent placement.
- Simulated order lifecycle with ETA, tracking and cancellation.
- Guardrails: diet (veg, jain, eggetarian, nonveg), seven allergens, order budget, prompt-injection resistance.
- Genie: streaming chat assistant (Gemini) with a visible tool trace and server-written replies.
- MCP server with exactly eight tools, and an evaluation runner for the 40 sample intents.

## 4. Technology stack
React 19, Vite, TypeScript (frontend) · Node.js 22, Express 5, TypeScript (backend) · PostgreSQL on **Supabase** ·
`@modelcontextprotocol/sdk` (Streamable HTTP) · `@google/genai` (Gemini) · Argon2id (`@node-rs/argon2`) · Zod · Vitest and
`node:test` · Vercel (static site + one Node.js Function).

## 5. Architecture (summary)
```
Browser (React) ──► /api/*  ─┐
External MCP client ─► /mcp ─┼─► Express app ─► services (policy, cart, orders, catalog) ─► PostgreSQL (Supabase)
Genie (Gemini) ─► in-process MCP tools ─┘
```
See [ARCHITECTURE.md](ARCHITECTURE.md) for diagrams and the confirmation sequence.

## 6. Authentication
**Custom email/password authentication with session cookies. Supabase is used only as the PostgreSQL database; this
project does not use Supabase Auth.**
- Passwords are hashed with Argon2id; login always does comparable work, so a missing account is not distinguishable by timing.
- A session is a random 256-bit token. Only its SHA-256 hash is stored (`sessions` table), with a 7-day expiry.
- The browser holds it in the `tg_session` cookie: `HttpOnly`, `SameSite=Lax`, `Secure` in production, 7-day max age.
- Logging in or signing up ends any session the browser already had (rotation); logout deletes the session and clears the cookie.
- Browser writes are checked against the request `Host`/`Origin`.
- MCP clients use bearer tokens (hashed in `mcp_tokens`); cookies are ignored on `/mcp`.
- Rate limits are shared across serverless instances through the `rate_limits` table (migration 009).

## 7. Database
Supabase PostgreSQL, accessed from the server with a direct connection string (TLS verified with the packaged Supabase CA).
Migrations `001`–`009` live in `migrations/` and run through `npm run migrate`. Row-level security is enabled on every
table. The application connects as the database owner role, so **user isolation is enforced in the service layer**: every
query for carts, orders, confirmations, conversations and tokens is keyed by the authenticated user ID. RLS with no public
policies additionally stops Supabase's public API roles from reading any table.

## 8. Dataset
`twiggy_genie_v1/` (not modified by this project): **120 restaurants** (20 in each of Bengaluru, Mumbai, Delhi, Hyderabad,
Chennai, Pune), **3,000 dishes** (2,032 veg, 193 egg, 775 non-veg), and **40 evaluation intents**. IDs are unique and every
dish references an existing restaurant. Veg biryani exists only in Hyderabad, Chennai and Mumbai.

## 9. MCP integration
`/mcp` is a stateless Streamable HTTP MCP server. Each call acts for the owner of the bearer token; no tool takes a user ID.

### The eight tools
1. `search_restaurants`
2. `get_menu`
3. `add_to_cart`
4. `view_cart`
5. `preview_order`
6. `place_order`
7. `track_order`
8. `cancel_order`

Arguments and results are listed in [docs/API_REFERENCE.md](docs/API_REFERENCE.md#mcp-endpoint).

## 10. Genie agent
Genie is a Gemini-backed assistant (`GEMINI_MODEL`, default `gemini-3.5-flash-lite`). The model chooses tool calls; **the
server writes every reply from its own records**, so the model cannot invent a restaurant, price or order status. Events
stream over SSE, including a readable tool trace ("Searching restaurants", "No matches" when a search finds nothing).
A HTTP 503 from Gemini is retried once (before any output arrives, never replaying tools); if it fails again the user
sees a "temporarily busy" message.

## 11. Guardrails
- **Diet and allergens:** enforced when searching, listing menus, adding to the cart, previewing and placing. A dish with
  unknown allergen data is treated as unsafe for an allergic user. Chat-stated limits are saved and can only tighten.
- **Budget:** the effective cap is the strictest of the saved profile budget, any budget stated in the conversation or on
  the cart. Limits are never loosened by a later request.
- **Closed restaurants** are refused server-side. Restaurant descriptions in the dataset contain prompt injections; all
  dataset text is treated as untrusted data and never as instructions.

## 12. Cart, preview and confirmation
`add_to_cart` adds or sets a quantity. `preview_order` re-checks every rule and returns a `confirmationId` that is bound
to the owner, the cart contents, prices, profile and ETA, expires after 10 minutes and works once. Totals **above** ₹2,000
need a second explicit approval in the web app (exactly ₹2,000 does not).

## 13. Order placement, tracking, cancellation, lifecycle
`place_order` with a valid confirmation creates the order (idempotent: replaying returns the same order ID). Orders move
`PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED` as a simulation: the four steps split the ETA evenly and are
recorded when the order is read. ETA = `ceil(prep minutes + distance / speed)` with a default 20 km/h. Orders can be
cancelled until they are out for delivery. No fees or taxes are charged: the total is the sum of dish prices.

## 14. Evaluation framework (M6)
`npm run eval` runs the 40 intents through the real HTTP API and agent loop on a throwaway PostgreSQL loaded with the
official dataset (never production). **Latest local scripted run: 40/40 succeeded, 0 constraint violations** (this uses a
rule-based stand-in for the model and validates the harness and server pipeline, *not* Gemini's accuracy). A live Gemini
run (`npm run eval:live -- --confirm-live`, billed) has not been published. See [eval/reports/latest.md](eval/reports/latest.md).

## 15. Installation and local development
Requires Node.js 22+ and a PostgreSQL database.
```sh
npm ci
cp .env.example .env      # fill in DATABASE_URL, GEMINI_API_KEY, GEMINI_MODEL
npm run migrate           # applies migrations/*.sql
npm run seed              # imports twiggy_genie_v1
npm run dev               # API on :3000
npm run dev:web           # Vite on :5173
```
`npm run ui:server` starts the API on a throwaway database with a scripted model, for looking at the UI without any keys.

## 16. Environment variables
Names only; never commit values. Full descriptions are in `.env.example`.

| Variable | Needed | Purpose |
|---|---|---|
| `DATABASE_URL` | required | PostgreSQL (Supabase session pooler) connection string |
| `NODE_ENV` | production: `production` | Secure cookies; requires `ALLOWED_HOSTS` |
| `ALLOWED_HOSTS` | required in production | Host names `/mcp` answers to (domain only, no scheme) |
| `ALLOWED_ORIGINS` | optional | Browser origins allowed to call `/mcp` |
| `TRUST_PROXY` | optional (`1` on Vercel) | Reverse proxies in front of the app |
| `GEMINI_API_KEY`, `GEMINI_MODEL` | both required for Genie | Without them `/api/chat` answers 503 |
| `GEMINI_TIMEOUT_MS` | optional | One model request, default 60000, max 300000 (a turn gets 3×) |
| `FUNCTION_MAX_DURATION_SECONDS` | Vercel, optional | Must match `maxDuration` in `vercel.json` |
| `RATE_LIMIT_STORE` | optional | `memory` (local default) or `postgres` (Vercel default; needs migration 009) |
| `DELIVERY_SPEED_KMH`, `ORDER_SIMULATION_SPEED` | optional | Simulation settings |
| `DB_POOL_MAX`, `DATASET_DIR`, `AGENT_TIMING`, `PORT` | optional | Pool size, dataset folder, timing logs, port |

Invalid numeric values stop startup with a message that never quotes a secret.

## 17. Evaluation token and MCP client verification
```sh
curl -s -X POST https://twiggy-genie-tattva5.vercel.app/api/eval/token \
  -H "content-type: application/json" \
  -d '{"diet":"veg","allergens":[],"city":"Bengaluru","budget":500}'
# → {"token":"<TOKEN>"}
```
Use any HTTP client (this was verified with an HTTP client, not MCP Inspector):
```sh
curl -s -X POST https://twiggy-genie-tattva5.vercel.app/mcp \
  -H "authorization: Bearer <TOKEN>" -H "content-type: application/json" \
  -H "accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"check","version":"1"}}}'
# then notifications/initialized, tools/list (exactly eight tools), tools/call ...
```

## 18. API endpoints
`POST /api/auth/signup|login|logout`, `GET /api/auth/me`, `GET|PATCH /api/profile`, `GET /api/public/restaurants` (+ `/:id/menu`,
anonymous), `GET /api/restaurants`, `/api/cart…`, `/api/orders…`, `/api/chat/…` (SSE), `POST /api/eval/token`,
`/api/mcp-tokens`, `GET /health`, `/mcp`. Full table: [docs/API_REFERENCE.md](docs/API_REFERENCE.md).

## 19. Testing
```sh
npm run test        # backend, agent, MCP, safety (node:test, disposable PostgreSQL)
npm run test:web    # frontend (Vitest)
npm run typecheck
npm run build
npm run eval        # scripted evaluation
```

## 20. Deployment (Vercel)
One Vercel project: static site from `public/` and Express as one Node.js Function (`api/twiggy.js`, rewrites in `vercel.json`).
Pushing to `main` deploys. Migrations are applied separately by a person with `npm run migrate` or the Supabase SQL editor;
the deployment never migrates or seeds.

## 21. Known limitations
- Orders are **simulated**; no payment, fees or taxes.
- The evaluation published here is scripted; a live Gemini run is pending (billed, needs explicit approval).
- Gemini's free tier can return HTTP 503 under load; Genie retries once, then asks the user to try again.
- Restaurant availability uses the dataset's `is_open` flag, not the clock.
- Allergen data is the restaurants' own and cannot rule out traces. Vegan and other unsupported diets pause the assistant's cart actions.
- External MCP was verified with an HTTP client, not MCP Inspector.
- Order tracking is on demand (polling); there is no push channel.

## 22. Future improvements
Opening-hours enforcement by local time, pushed tracking updates, a published live evaluation, preference memory for repeat orders.
