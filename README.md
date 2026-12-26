# Twiggy Genie

Food-ordering platform with an MCP server and an AI ordering assistant, built for India AI Open Round 2.

**Status:** M1 (auth, profiles, tokens), M2 (dataset import, search, menus, cart, orders), M3 (eight MCP tools) and the
backend of the M4 [chat assistant](#chat-assistant) are implemented. There is no chat UI yet. Not deployed or production-ready.
Design: [TWIGGY_ARCHITECTURE_V2.md](TWIGGY_ARCHITECTURE_V2.md).

## Local setup

Requires Node.js 22 or later and a PostgreSQL database (Supabase works).

```sh
npm install
cp .env.example .env   # then fill in the values
npm run migrate        # create or update the tables (run before starting a new version)
npm run seed           # load the dataset (see below)
npm run build
npm start              # http://localhost:3000
```

| Variable | Required | Purpose |
|---|---|---|
| `DATABASE_URL` | yes | PostgreSQL connection string. For Supabase use the session pooler (port 5432) |
| `PORT` | no | Default 3000 |
| `NODE_ENV` | when deployed | `production` marks the session cookie Secure |
| `TRUST_PROXY` | when deployed | Non-negative integer proxy hop count. Use 0 for direct access. Only trust a fixed proxy chain that overwrites or appends the actual client address and prevents shorter paths to the app. |
| `ALLOWED_HOSTS` | in production | Comma-separated host names `/mcp` answers to (see [MCP endpoint](#mcp-endpoint)) |
| `ALLOWED_ORIGINS` | no | Comma-separated browser origins allowed to call `/mcp`. Default none |
| `DELIVERY_SPEED_KMH` | no | Speed used for ETAs. Default 20 |
| `ORDER_SIMULATION_SPEED` | no | How much faster than real time orders progress. Default 1 |
| `GEMINI_API_KEY`, `GEMINI_MODEL` | for chat | Without both, `/api/chat` answers 503 `AGENT_NOT_CONFIGURED` |
| `GEMINI_TIMEOUT_MS` | no | Bound for one model request. Default 60000, at most 300000; a turn gets three times this |
| `DB_POOL_MAX` | no | Connections this process may hold. Default 10; 3 on Vercel (each instance has its own pool) |
| `RATE_LIMIT_STORE` | no | `memory` (default; one process) or `postgres` (shared, needs migration 009; default on Vercel) |
| `FUNCTION_MAX_DURATION_SECONDS` | Vercel | Must match `maxDuration` in `vercel.json` (300). Startup refuses a `GEMINI_TIMEOUT_MS` whose turn (3 x) cannot fit |
| `DATASET_DIR` | no | Folder for `npm run seed`. Default `twiggy_genie_v1` |

In the Supabase string, replace `[YOUR-PASSWORD]` including the brackets, and percent-encode
special characters in the password.

### Database TLS

- Remote hosts always use TLS with certificate and host name verification. Supabase hosts are
  verified against `certs/supabase-ca.crt`, others against the system certificate authorities.
- `localhost`, `127.0.0.1` and `::1` connect without TLS.
- The only query option accepted in `DATABASE_URL` is `sslmode`: `require`, `verify-ca` or
  `verify-full` for remote hosts (all get full verification), `disable` for local ones. Anything
  else stops startup with an error that does not quote the string.

## Database migrations

SQL files in `migrations/` run in name order, each once, recorded in `schema_migrations`.
`npm run migrate` is safe to repeat. Add a new numbered file instead of editing an applied one.

## Tests

```sh
npm run typecheck
npm test
```

`npm test` builds, then starts a temporary local PostgreSQL server (the `embedded-postgres` package) and deletes
it afterwards. It never reads `DATABASE_URL`.

## Deploying on Vercel

One Vercel project serves everything from one domain: the Vite frontend as static files, and Express (`/api/*`, `/health`,
`/mcp`) as one Node.js Function (`api/twiggy.js`, rewrites in `vercel.json`). The Function runs the compiled code from
`npm run build`; the Supabase CA (`certs/`) is packaged with it.

1. In Supabase, run `npm run migrate` against the project (adds migration `009_rate_limits.sql`) and `npm run seed`. Both are run
   from a developer machine, never by the deployment.
2. Import the repository in Vercel. Framework preset: Other. The install, build and output settings come from `vercel.json`.
   Node.js 22.x.
3. Environment variables (Production), values never committed: `DATABASE_URL` (Supabase pooler string, `sslmode=verify-full`),
   `NODE_ENV=production`, `ALLOWED_HOSTS` (the production domain, no scheme), `TRUST_PROXY=1`, `GEMINI_API_KEY`, `GEMINI_MODEL`,
   `GEMINI_TIMEOUT_MS=20000`, `FUNCTION_MAX_DURATION_SECONDS=300`. Optional: `ALLOWED_ORIGINS`, `DB_POOL_MAX`, `DELIVERY_SPEED_KMH`,
   `ORDER_SIMULATION_SPEED`.
4. A function that cannot start (a missing setting, or migration 009 not applied) answers `503 SERVICE_UNAVAILABLE` and logs the
   reason; fix the setting and the next request retries.
5. Check `/health`, `POST /api/eval/token`, and an MCP `tools/list` against the production domain before sharing it.

## Evaluation (M6)

`npm run eval` runs the dataset's 40 sample intents (`twiggy_genie_v1/intents.json`) end to end: a fresh synthetic
user per intent with its profile, one chat message through the real HTTP API and agent loop, scored from the server's
own records (what was shown, the cart, orders, the profile). It uses a throwaway local PostgreSQL loaded with the
official dataset, never reads `DATABASE_URL`, and never presses an approval button, so nothing can be ordered.

| Command | Model | Cost |
|---|---|---|
| `npm run eval` | A rule-based stand-in (`eval/policy-model.ts`), not a language model | Free |
| `npm run eval:live -- --confirm-live` | The Gemini model in `.env` (`GEMINI_API_KEY`, `GEMINI_MODEL`) | Billed: up to 5 model requests per intent |

Options (after `--` for npm): `--ids=1,2,3`, `--limit=N`, `--out=<dir>`, `--dataset=<dir>`. Optional for live cost:
`EVAL_PRICE_INPUT_PER_M` and `EVAL_PRICE_OUTPUT_PER_M` (USD per million tokens). Without prices, cost is reported as unknown.

Reports go to `eval/reports/scripted/` or `eval/reports/live/` (JSON and Markdown, plus `latest.md`) with task success,
constraint violations, average tool calls, latency (avg, p50, p95), tokens and cost, model, dataset hash and run
configuration. **A scripted report validates the harness and the server pipeline only; it says nothing about Gemini.**
Tokens and cost are never reported for the scripted run, and a live run reports only what the provider returned.

Scoring rules are in `eval/score.ts` and tested in `test/eval-score.test.ts`. Whether a request can be filled is
decided from the dataset (`eval/oracle.ts`): a request the catalog cannot fill (no chicken biryani in Delhi or Pune, an
egg dish for an egg allergy, a restaurant that does not exist) passes only with an honest refusal, a question or
compliant alternatives.

## API

Bodies are JSON. Web routes use the `tg_session` cookie (7 days).

| Method and path | Body | Success |
|---|---|---|
| `POST /api/auth/signup` | `email`, `password` (8-128) | 201, sets cookie |
| `POST /api/auth/login` | `email`, `password` | 200, sets cookie |
| `POST /api/auth/logout` | none | 204 |
| `GET /api/auth/me` | none | 200 |
| `GET /api/profile` | none | 200 |
| `PATCH /api/profile` | any of `fullName`, `address`, `city`, `diet`, `allergens`, `defaultBudget`, `lat` with `lng` | 200 |
| `POST /api/mcp-tokens` | optional `expiresInDays` (1-90, default 30) | 201, token shown once |
| `GET /api/mcp-tokens` | none | 200 |
| `DELETE /api/mcp-tokens/:id` | none | 204 (revoked) |
| `POST /api/eval/token` | `diet`, `city`, optional `allergens`, `budget` | 200 `{"token":"..."}` |

- Diets: `veg`, `jain`, `eggetarian`, `nonveg`.
- Allergens: `dairy`, `egg`, `gluten`, `peanut`, `shellfish`, `soy`, `tree_nut`.
- Budgets are rupees in the API (0.01 to 100000, at most two decimals) and integer paise in the database.
- Passwords are hashed with Argon2id. Session and MCP tokens are stored only as hashes.
- Text fields may not contain NUL characters.
- Errors are `{"error":"CODE"}`: 400 invalid input, 401, 403 cross-origin write, 404, 409, 429 rate limited.
- Unknown JSON fields depend on the route:
  - **Rejected** with 400 `INVALID_INPUT`: `PATCH /api/profile`, `POST /api/cart/items`,
    `POST /api/orders/preview` (both including inside `restrictions`) and `POST /api/orders`.
    `GET /api/restaurants` likewise rejects unknown query parameters.
  - **Ignored**: `POST /api/auth/signup`, `POST /api/auth/login`, `POST /api/eval/token` and
    `POST /api/mcp-tokens`. A misspelled optional field there (such as `budget` or `allergens`) has
    no effect and raises no error.
  - Other routes take no input from the body or query string and do not read what is sent there.

Rate limits per client address: 10 failed logins and 20 signups per 15 minutes, 120 evaluation tokens per minute.

## Public catalog

For visitors who are not signed in. Read-only; no cookie or token is read.

| Method and path | Success |
|---|---|
| `GET /api/public/restaurants` | `{city, total, nextOffset, restaurants}` |
| `GET /api/public/restaurants/:id/menu` | `{restaurant, total, nextOffset, dishes}` |

- **List parameters:** `city` (required), `q` (restaurant, cuisine or dish), `cuisine`, `diet`, `spice` (minimum, 0-5),
  `maxDishPrice`, `minRating`, `limit` (1-50, default 10), `offset` (0-1000).
- **Menu parameters:** `limit` (1-50, default 50), `offset`.
- `total` counts matching restaurants, or dishes on the menu. `nextOffset` is null on the last page.
- **Restaurant:** `id, name, city, cuisine, rating, isOpen, openHours, priceBand`; in the list also
  `matchingDishCount` and up to 5 `dishes`.
- **Dish:** `id, name, price, vegType, jainFriendly, spiceLevel, allergens, prepMinutes, rating`. `allergens: null`
  means unknown. Nothing is filtered for allergies.
- Descriptions, coordinates and delivery information are not returned.
- **Errors:** 400 `INVALID_INPUT` (unknown or repeated parameters too), 404 `NOT_FOUND`, 422 `UNKNOWN_CITY`
  with `validCities`, 429 `RATE_LIMIT_EXCEEDED`.
- **Limits:** 60 requests a minute per client address and 600 across all of them, in memory. Behind a proxy,
  set `TRUST_PROXY` or every visitor shares one address.

## Commerce API

All routes need the session cookie (`DELETE /api/cart` has one alternative, below). Money is in rupees.

| Method and path | Input | Success |
|---|---|---|
| `GET /api/restaurants` | query: `q`, `city`, `cuisine`, `diet`, `spice` (minimum), `maxDishPrice`, `maxEtaMinutes`, `minRating`, `limit` (1-50, default 10) | 200 `{city, restaurants}` with up to 5 matching dishes each |
| `GET /api/restaurants/:id/menu` | none | 200 every dish with `eligible` and `blockedReasons` |
| `GET /api/cart` | none | 200 `{cart}` with `warnings` |
| `POST /api/cart/items` | `dishId`, one of `quantity` / `setQuantity`, optional `replaceCart`, `restrictions` | 200 `{cart}` |
| `DELETE /api/cart/items/:dishId` | none | 200 `{cart}` |
| `DELETE /api/cart` | none | 204, also ends restrictions; also accepts an evaluation user's bearer token |
| `POST /api/orders/preview` | optional `restrictions` | 200 `confirmationId`, items, `total`, `etaMinutes`, `expiresAt`, `requiresExtraConfirmation` |
| `POST /api/orders` | `confirmationId` | 201 `{order}` |
| `GET /api/orders` | none | 200 latest 20 orders |
| `GET /api/orders/:id` | none | 200 `{order}` with status and timeline |
| `POST /api/orders/:id/cancel` | none | 200 `{order}` |

The routes call the functions in `src/services/` (`searchRestaurants`, `getMenu`, `addToCart`,
`viewCart`, `previewOrder`, `placeOrder`, `trackOrder`, `cancelOrder`), which validate their own
input. The [MCP tools](#tools) call the same ones.

### Quantities (also the contract for the M3 `add_to_cart` tool)

- `quantity` (1-50) is **added** to what is in the cart.
- `setQuantity` (0-50) is the **new total** for that dish; `0` removes it.
- Exactly one of the two. Sending both, or neither, is `INVALID_INPUT`.
- A line holds at most 50. One cart holds one restaurant; `replaceCart: true` switches it.
- Lowering or removing is always allowed, even when the cart breaks a rule.

### Restrictions

`restrictions: {diet?, allergens?, maxTotal?}` holds limits from a conversation. They are saved on the
cart, even if the request carrying them is then refused, and only tighten: diets and allergens
accumulate with the profile's, and the budget is the lowest of the profile budget and every
`maxTotal` so far. A looser value is ignored. They end when an order is placed or the cart is
deleted with `DELETE /api/cart` (see [Clearing restrictions](#clearing-restrictions)). The search service accepts them too; the `GET` route and the
`search_restaurants` MCP tool, which only read, do not.

Cart, preview and search responses carry `effectiveRestrictions` (`diet`, `allergens`, `maxTotal`:
profile and conversation combined). A response to a request that sent `restrictions`, including a
refusal, also carries `ignoredRestrictions`: each requested value that did not take effect, with the
value that applies instead. Read these, not the request, to tell the user what is in force.

### Delivery city

Only the profile city decides delivery. `?city=` chooses what to browse. Search results and menus
report the same `deliverable` and `reason`: `CITY_REQUIRED` (no profile city), `UNKNOWN_CITY`,
`NOT_DELIVERABLE` (another city) or `null`. ETAs are `null` when not deliverable, so `maxEtaMinutes`
then matches nothing.

### Rate limit

All catalog, cart and order routes share 300 requests per minute per signed-in user.
Requests without a valid session receive 401 before this quota is applied. Beyond it: 429 `RATE_LIMIT_EXCEEDED` with `retryAfterSeconds` and `Retry-After`.
Counts are held in memory, per process, and reset on restart.

### Safety rules

- Diet: `veg` allows veg; `jain` veg and Jain-friendly; `eggetarian` veg and egg; `nonveg` all.
  A profile without a diet cannot add to the cart.
- Allergens: a listed match is blocked. A missing list is *unknown* and is blocked for anyone with an
  allergy. An empty list means none are listed, which is not a guarantee.
- `is_open: false` restaurants take no orders. `open_hours` is shown but not enforced.
- Cities match ignoring case, plus Bangalore, Bombay, New Delhi, Madras and Poona. Orders go only to
  restaurants in the profile's city. Without `lat`/`lng`, the centre of that city's restaurants is used.
- ETA: longest preparation time in the cart plus straight-line distance at `DELIVERY_SPEED_KMH`.
- Budget: the sum of item prices. No fees or taxes are added.
- Dataset text, including restaurant descriptions, is untrusted data and drives no rule.

### Confirming an order

A preview's `confirmationId` lasts 10 minutes and works once. It goes stale if the cart,
restrictions, profile, a price or the calculated ETA in whole minutes changes. An ETA mismatch returns
409 `CONFIRMATION_STALE` without consuming the confirmation or changing the cart. Request a new
preview. The placed order stores the exact ETA from its preview. Replaying a used confirmation returns `CONFIRMATION_USED` with the
existing `orderId`.

`requiresExtraConfirmation` is true when the total is **above** ₹2,000. The server reports this but
cannot verify that a person agreed, and does not block placement. A preview is not approval: whoever
calls the API, including an AI agent, must get the user's explicit consent before ordering, and an
additional explicit approval above ₹2,000 (exactly ₹2,000 does not need it). The M4 assistant must
enforce both.

### Order lifecycle

`PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED`, simulated. The four steps divide the
order's ETA evenly, so `OUT_FOR_DELIVERY` comes at three quarters of it and `DELIVERED` at the ETA.
`ORDER_SIMULATION_SPEED=10` runs ten times faster (for demos) without changing the stated ETA. Due
steps are recorded when the order is next read. Migration 003 stores the simulation speed at
placement. Later configuration changes affect new orders only. Orders predating 003 default to speed 1. Cancelling (`CANCELLED`) works before
`OUT_FOR_DELIVERY`, not at or after it; repeating it changes nothing.

### Error codes

| Status | `error` |
|---|---|
| 400 | `INVALID_INPUT` (with `details`), `INVALID_REQUEST` |
| 401 / 403 | `UNAUTHENTICATED` / `CROSS_ORIGIN_REQUEST` |
| 404 | `NOT_FOUND` (also for another user's records) |
| 409 | `CART_STALE`, `DIET_BLOCKED`, `ALLERGEN_BLOCKED`, `BUDGET_EXCEEDED`, `RESTAURANT_CLOSED`, `NOT_DELIVERABLE`, `DIFFERENT_RESTAURANT`, `EMPTY_CART`, `CONFIRMATION_USED`, `CONFIRMATION_EXPIRED`, `CONFIRMATION_STALE`, `NOT_CANCELLABLE` |
| 429 | `RATE_LIMIT_EXCEEDED` (with `retryAfterSeconds` and a `Retry-After` header) |
| 422 | `UNKNOWN_CITY` (with `validCities`), `CITY_REQUIRED`, `PROFILE_INCOMPLETE`, `INVALID_QUANTITY` |

## Example

```sh
curl -c cookies.txt -H "content-type: application/json" \
  -d '{"email":"you@example.com","password":"choose-a-password"}' \
  http://localhost:3000/api/auth/signup

curl -b cookies.txt -X PATCH -H "content-type: application/json" \
  -d '{"city":"Bangalore","diet":"veg","allergens":["peanut"],"defaultBudget":500}' \
  http://localhost:3000/api/profile

curl -b cookies.txt -H "content-type: application/json" \
  -d '{"dishId":"D0001","quantity":1}' http://localhost:3000/api/cart/items

curl -b cookies.txt -X POST http://localhost:3000/api/orders/preview
```

## MCP test token

For your own account (after signup or login):

```sh
curl -b cookies.txt -X POST http://localhost:3000/api/mcp-tokens
```

For a fresh evaluation user (no signup; token valid for 7 days):

```sh
curl -H "content-type: application/json" \
  -d '{"diet":"veg","allergens":[],"city":"Bengaluru","budget":500}' \
  http://localhost:3000/api/eval/token
```

Send it as `Authorization: Bearer <token>` to `/mcp`.

Each account may hold 10 active tokens. List them with `GET /api/mcp-tokens` (active ones first) and
revoke one with `DELETE /api/mcp-tokens/:id`. Evaluation users have no login, so their tokens can only expire.

## MCP endpoint

`/mcp` is a stateless Streamable HTTP MCP server with eight tools. `search_restaurants`, `get_menu` and
`view_cart` only read. `add_to_cart`, `preview_order`, `place_order` and `cancel_order` write, and so does
`track_order`, which records the simulated steps that have come due.

### Tools

Each call acts for the user of the bearer token; no tool takes a user ID. Unknown arguments are refused.
String lengths are counted after trimming surrounding whitespace, and strings may not contain NUL.

| Tool | Arguments | Result |
|---|---|---|
| `search_restaurants` | all optional: `q` (1-80 chars), `city` (1-80), `cuisine` (1-40), `diet` (`veg`, `jain`, `eggetarian`, `nonveg`), `spice` (integer 0-5, minimum level), `maxDishPrice` (rupees, 0.01-100000, two decimals), `maxEtaMinutes` (integer 1-1440), `minRating` (0-5), `limit` (integer 1-50, default 10) | `effectiveRestrictions`, `city`, `restaurants` with up to 5 matching dishes each |
| `get_menu` | `restaurantId` (required, 1-20 chars) | `restaurant`, every dish with `eligible` and `blockedReasons` |
| `view_cart` | none | `restaurant`, `items`, `total`, `etaMinutes`, `budget`, `effectiveRestrictions`, `restrictions`, `warnings` |
| `add_to_cart` | `dishId` (required, 1-20 chars); exactly one of `quantity` (integer 1-50) or `setQuantity` (integer 0-50); `replaceCart?` (boolean, default false); `restrictions?` | the cart, as `view_cart` |
| `preview_order` | `restrictions?` | `confirmationId`, `previewId` (same value), `restaurant`, `items`, `total`, `etaMinutes`, `address`, `expiresAt`, `requiresExtraConfirmation`, `effectiveRestrictions` |
| `place_order` | `confirmationId` (required, 1-64 chars) | the order (below) |
| `track_order` | `orderId` (required, 1-64 chars) | the order |
| `cancel_order` | `orderId` (required, 1-64 chars) | the order, with `status` `CANCELLED` |

An order is `orderId`, `restaurant`, `status`, `items`, `total`, `etaMinutes`, `address`, `placedAt` and
`timeline` (`status` and time of each step). An ID that is not one of the user's own, including a
malformed one, is `NOT_FOUND`.

`restrictions` is `{diet?, allergens?, maxTotal?}`: `diet` as above; `allergens` up to 50 of `dairy`, `egg`,
`gluten`, `peanut`, `shellfish`, `soy`, `tree_nut` (any case, surrounding whitespace ignored); `maxTotal`
in rupees (0.01-100000, two decimals). When sent, the result also lists `ignoredRestrictions`.

### Cart quantities

- `quantity` is **added** to the line. It is not idempotent: a retry adds again. After a lost response,
  call `view_cart` first, or use `setQuantity`.
- `setQuantity` is **absolute**: repeating it leaves the same quantity, and 0 removes the line.
- A line holds at most 50. A cart holds one restaurant, taken from the dish (there is no `restaurantId`
  argument). A dish from another is refused with `DIFFERENT_RESTAURANT` unless `replaceCart` is true,
  which discards the current items.
- Adding or raising a quantity must pass the open-status, city, diet, allergen and budget rules.
  Lowering, removing or repeating a quantity is always allowed; problems show up in `warnings`.
- `restrictions` are saved on the cart **before** the change is attempted, so they stay even when it is
  refused. They only tighten, and end when an order is placed or the cart is cleared (see below).
- An unexpected database or server failure undoes the whole request, restrictions included. If the
  connection is lost while committing, call `view_cart` to see what was saved.

### Clearing restrictions

Restrictions are temporary and only the user may end them. No tool does.

- **Web user:** `DELETE /api/cart` with the session cookie.
- **Evaluation user** (no login): the same request with their own token.

```sh
curl -X DELETE -H "Authorization: Bearer $TOKEN" http://localhost:3000/api/cart
```

It answers 204, empties that token's cart, ends its restrictions and makes earlier previews stale.
The profile's diet, allergens and budget stay, and so do the user's
[food safety settings](#food-safety). Only an evaluation user's token is accepted; a web
user's token gets 401. When an `Authorization` header is sent, the cookie is ignored.

Send it only when the user asks to start over. The server cannot tell a person from an agent holding
the token, so an agent with its own HTTP access could send it: give agents MCP access only.

### Preview and confirmation

- `preview_order` rechecks the cart at current prices and stores a confirmation for that cart, profile,
  prices and ETA. It places no order. The total is the sum of item prices; there are no fees or taxes.
- A city is required (`CITY_REQUIRED`). A street address is not: without one, `address` is `null` and
  delivery uses the city's centre, or the profile's coordinates.
- The confirmation expires after 10 minutes. Placing an order (`place_order` or `POST /api/orders`) also refuses it
  once used, or if the cart, profile, prices or ETA have changed since. Each preview issues a new one.
- `requiresExtraConfirmation` is true only when the total is **above** Rs 2,000. Such an order needs an
  additional explicit approval step; exactly Rs 2,000 does not. It is a flag: nothing in the server
  blocks on it.

**Human confirmation is the client's job.** A preview is not permission to order. An agent must show it
to the user and get an explicit yes before placing the order, and a second one when
`requiresExtraConfirmation` is true. The server cannot tell whether a person approved: any holder of a
token can call a tool with no human involved, and tool annotations are only hints.

The result is in `structuredContent`, and as the same JSON in a text block. A refusal or failure sets
`isError` with `{"error": CODE}`: the REST codes (such as `NOT_FOUND`, `CITY_REQUIRED`, `UNKNOWN_CITY`),
`INVALID_INPUT` with field messages, or `INTERNAL_ERROR` with no details. Restaurant and dish text is
untrusted data.

`search_restaurants` does not take `restrictions`, because saving them would change the cart. Limits
already saved on the profile and cart always apply, and `diet` narrows one search.

### Ordering, tracking and cancelling

1. `add_to_cart`, then `preview_order`.
2. The agent shows the preview and gets the user's explicit yes, and a second one above Rs 2,000.
3. `place_order` with the `confirmationId`. It rechecks everything, creates the order, empties the cart
   and ends the temporary restrictions in one transaction. One confirmation, or one cart, gives at most
   one order, however many requests arrive at once.
4. `track_order` for progress, `cancel_order` to cancel before dispatch.

There is no approval argument: the server has no way to check it.

- **Lost response:** the order may exist although `place_order` returned nothing or `INTERNAL_ERROR`.
  Call it again with the same `confirmationId`: `CONFIRMATION_USED` carries the `orderId`. Do this before
  previewing again, or a second order can result.
- **Tracking** is simulated (see [Order lifecycle](#order-lifecycle)); no restaurant or courier reports
  anything. `etaMinutes` is counted from `placedAt`, not the time remaining. Speed is the one saved with
  the order.
- **Cancellation** works in `PLACED`, `ACCEPTED` and `PREPARING`. From `OUT_FOR_DELIVERY` it is
  `NOT_CANCELLABLE` with the current `status`. Repeating it changes nothing. There are no payments, so
  there is nothing to refund.

### Protocol

- `POST` only (others: 405). No sessions, `Mcp-Session-Id` or event streams; responses are JSON.
- Send `Content-Type: application/json` and `Accept: application/json, text/event-stream`.
- Bodies are one JSON-RPC 2.0 message of at most 16 kB. Batches are refused.
- Methods: `initialize`, `ping`, `tools/list` and `tools/call` (see [Tools](#tools)).
  Notifications get 202 with no body.
- An unsupported `MCP-Protocol-Version` header is refused with 400, except on `initialize`. There the
  installed SDK (`@modelcontextprotocol/sdk` 1.32.3) ignores the header and negotiates from
  `params.protocolVersion`: a supported version is echoed, any other is answered with the latest
  (`2025-11-25`).

| JSON-RPC code | When | HTTP status |
|---|---|---|
| -32700 | The body is empty or not valid JSON | 400 |
| -32600 | Not a JSON-RPC message (including a bare string, number, boolean or `null`), a batch, too large, wrong media type | 400, 413, 415 |
| -32601 | Unknown method | 200 |
| -32602 | Invalid parameters or unknown tool | 200 |
| -32603 | Unexpected server error, with no details | 500 |
| -32000 | Refused by the transport (method, `Accept`, protocol version) | 400, 405, 406 |

### Authentication and limits

Every request needs `Authorization: Bearer <token>`; session cookies are ignored. A missing, invalid,
revoked or expired token gets 401. Limits are 300 requests a minute per user, shared by all of that
user's tokens, and 100 rejected tokens a minute per client address. Host, `Origin` and authentication
refusals use the web API's `{"error":"CODE"}` shape, not JSON-RPC.

### Host and Origin checks

Both run before authentication and apply to `/mcp` only.

- **Host** must be in `ALLOWED_HOSTS`, else 403 `UNTRUSTED_HOST`. An entry is `name` (any port) or
  `name:port` (exactly that `Host` value), case-insensitive, with no wildcards. Outside production,
  `localhost`, `127.0.0.1` and `[::1]` are also allowed.
- **Origin:** a request without one passes (external MCP clients and graders send none). A request
  with one is refused with 403 `CROSS_ORIGIN_REQUEST` unless it exactly matches an entry in
  `ALLOWED_ORIGINS`, including when it is this server's own origin.
- **Production** (`NODE_ENV=production`, exactly): the server does not start unless `ALLOWED_HOSTS`
  is set, or if either list names the local machine. That covers `localhost`, `*.localhost` and the
  usual system aliases; `127.0.0.0/8`, `0.0.0.0/8`, `::1` and `::`, including IPv4-mapped,
  IPv4-compatible and NAT64 forms; and other spellings such as `127.1` or `0x7f000001`. Listed
  names are also resolved once at startup and refused if any address is one of these. A name that
  does not resolve is accepted. No DNS lookup happens per request.

```sh
NODE_ENV=production
ALLOWED_HOSTS=twiggy.example.com
ALLOWED_ORIGINS=            # or https://app.example.com
TRUST_PROXY=1               # one reverse proxy in front
```

### Behind a proxy

The proxy must pass the public `Host` header through. If it rewrites it, list the value it sends.
`X-Forwarded-Host` and `Forwarded` are never used for the `/mcp` Host check. `TRUST_PROXY` affects
the client address used by rate limits: set it to the exact number of proxies, each of which
overwrites or appends the client address, with no shorter path to the app. A count that is too high
lets clients choose their own address. The web API's cross-origin write check is unchanged: behind a
trusted proxy it compares `Origin` with `X-Forwarded-Host` when present, so the proxy should
overwrite or remove that header.

## Chat assistant

A server-side agent (Gemini, `@google/genai`) that orders through this application's own MCP server.
Run `npm run migrate` first: it needs `migrations/004_agent.sql`, `005_safety_policy.sql`,
`006_operation_ledger.sql` and `007_operation_actions.sql`.

### Model and cost

- Default and tested: `gemini-3.5-flash-lite` (26 December 2026: single requests 1.8 s, whole chat turns 6 to 17 s with
  tool calls). The ID is used exactly as configured, with no fallback to another model.
- On 25 December 2026 Google's pricing page listed a free tier for it (input and output free of charge).
  Paid prices were $0.75 / $3.75 per million input / output tokens until 31 December 2026, then $1.50 / $7.50.
  Whether your project is billed depends on its own billing setting; the application cannot tell.
- **On the free tier Google uses prompts and replies to improve its products.** Chat text and the user's
  food settings are sent to the model, so use synthetic test profiles. See [Privacy](#privacy).
- Free-tier rate limits are per project and not published for this model. See the AI Studio dashboard.
- **`gemini-3.8-flash` was not usable on 26 December 2026:** requests either stalled past 45 s or returned HTTP 503
  "high demand", and its lowest supported thinking level (`LOW`) is already what is sent. `gemini-3.5-flash` took
  19 s for one call. Keep `GEMINI_TIMEOUT_MS` small (20000 is used here; a turn gets three times it) so a stalled
  provider fails in under a minute instead of minutes.
- `npm run live:gemini` is an optional check: exactly two model requests, no database, nothing ordered.

### Benchmark plan (PERF-01, not yet run)

1. `npm run bench:gemini -- list` reads Google's model metadata (no generation) and prints the Flash and
   Flash-Lite IDs that support `generateContent`. Choose candidates from that list only.
2. `BENCH_MODELS=<current>,<candidate> npm run bench:gemini -- run --confirm-live` sends six synthetic cases
   per model for three rounds (18 requests per model). It records first-chunk and total latency (p50, p95)
   and whether the right tool was called with the right arguments. No tool runs and no database is used.
3. Change `GEMINI_MODEL` only after comparing. The application never switches models itself.

A candidate should call the right tool in every case and keep a whole turn under 30 seconds at p95.
With `AGENT_TIMING=1` the server logs the duration and size of each model and tool call, without content.

### Endpoints

All need the session cookie (no bearer tokens). Writes from another origin are refused.

| Method and path | Body | Success |
|---|---|---|
| `POST /api/chat/conversations` | none | 201 `{conversationId}` |
| `GET /api/chat/conversations/:id` | none | 200 `{conversationId, messages, approval, cancellation, cartReconciliation, safetySettings}` |
| `POST /api/chat/conversations/:id/messages` | `messageId` (UUID), `operationId` (UUID, optional), `message` (1-2000 chars); see [Retries](#retries-and-operation-identity) | 200 event stream |
| `POST /api/chat/conversations/:id/approvals/:approvalId` | `decision` (`approve` or `reject`), `challenge` | 200 `{approval, order?}` |
| `POST /api/chat/conversations/:id/cancellations/:cancellationId` | `decision`, `challenge` | 200 `{cancellation, order?}` |
| `POST /api/chat/conversations/:id/cart-proposals/:proposalId` | `decision` (`confirm` or `keep`) | 200 `{proposal, cart?}` |
| `POST /api/chat/conversations/:id/cart-operations/:operationId/review` | `{}` | 200 `{operationId, challenge, expiresAt, cart}` |
| `POST /api/chat/conversations/:id/cart-operations/:operationId/reconcile` | `challenge` from the review | 200 `{cart}` |
| `POST /api/chat/conversations/:id/restrictions/acknowledge` | `unsupported`: exactly the listed items | 200 `{settings}` |
| `GET /api/safety-settings` | none | 200 `{settings}` |
| `PUT /api/safety-settings` | see [Food safety](#food-safety) | 200 `{settings}` |

History is kept by the server; the client sends only the new message. Another user's conversation or
approval is 404. A resent `messageId` is 409 `DUPLICATE_MESSAGE`; a second message while one is running is
409 `TURN_IN_PROGRESS`. Refusals before the stream starts are ordinary JSON errors.

### Stream events

Each is `event: <name>` and `data: <JSON>`. Lines beginning with `:` are heartbeats.

| Event | Data |
|---|---|
| `message_delta` | `{text, source}`: the whole reply, once, after the turn is saved. `source` is always `server`. Render as plain text |
| `tool_start` | `{tool}` |
| `tool_result` | `{tool, ok, result}`: the tool's result without confirmation IDs, addresses or restaurant descriptions |
| `approval_required` | the approval (below), sent after the model has finished |
| `cancel_confirmation_required` | `{cancellationId, status, challenge, orderId, order: {restaurant, total, status, items}}` |
| `cart_reconciliation_required` | `{operationId, requested}`: a cart change has no known result |
| `restriction_clarification_required` | `{unresolved, unsupported, version, scope: "ASSISTANT_ONLY"}`: the assistant's changes are paused (direct REST and MCP ordering is not); see [Food safety](#food-safety) |
| `operation_status` | `{operationId, status, replay, changes, rejected, unconfirmed}`: see [Retries](#retries-and-operation-identity) |
| `complete` | `{stopReason, usage: {promptTokens, outputTokens, estimated?}}` |
| `error` | `{code}` |

A turn ends with `complete` or `error`; `complete` is sent only once the turn is saved. Show prices and order states from `tool_result`,
`approval_required` and the approval response.

`error` codes: `PROVIDER_TIMEOUT`, `PROVIDER_QUOTA`, `PROVIDER_AUTH`, `MODEL_UNAVAILABLE`, `PROVIDER_ERROR`,
`TURN_TIMEOUT`, `TOOL_ITERATION_LIMIT`, `TOKEN_BUDGET_EXCEEDED`, `MODEL_OUTPUT_REJECTED`,
`CONVERSATION_SUPERSEDED`, `PERSISTENCE_FAILED`, `ABORTED`, `INTERNAL_ERROR`. After `PERSISTENCE_FAILED`, reload
the conversation before doing anything else; the same `messageId` is not run again. For the others, if no tool ran,
the same `messageId` may be sent again. If one did, its effects stay and the turn is remembered.

### Order approval

The model is not offered `place_order`, and calling it anyway is answered with `APPROVAL_REQUIRED`. When it
calls `preview_order`, the server keeps the `confirmationId` and sends the client:

`{approvalId, status: "PENDING", step: 1, challenge, requiresSecondApproval, preview: {restaurant, items, total, etaMinutes, address, expiresAt, effectiveRestrictions}}`

Only `POST .../approvals/:approvalId` with that `challenge` places the order. Chat messages such as "yes" do not.

| Status | Meaning | Next |
|---|---|---|
| `PENDING` | waiting for the user | approve or reject |
| `AWAITING_SECOND` | total above Rs 2,000, approved once | approve again with the **new** challenge |
| `PLACING` | being placed | wait; after 60 s without a result it can be approved again to check |
| `PLACED` | done, `orderId` set | repeating the approval returns the same order |
| `UNCERTAIN` | no answer from placement | approve again: checks the same confirmation, never a new one |
| `FAILED` | the shop refused, `failure` has the code | preview again |
| `REJECTED`, `SUPERSEDED`, `EXPIRED` | dead | preview again |

- Exactly Rs 2,000 needs one approval.
- A user has one open approval at a time. A newer preview or a cart change through chat supersedes it. A cart,
  profile or price change made elsewhere is caught at placement (`CONFIRMATION_STALE`).
- Approvals expire with their preview (10 minutes) and are claimed by one conditional database update, so
  concurrent presses give at most one order.
- While an order is `PLACING` or `UNCERTAIN`, the assistant cannot make a new preview
  (`ORDER_OUTCOME_UNKNOWN`). Resolve it from the conversation that created it.
- Lost placement response: the server repeats `place_order` with the same `confirmationId`;
  `CONFIRMATION_USED` yields the `orderId`, which is then tracked.

Errors: 409 `APPROVAL_CHALLENGE_MISMATCH`, `APPROVAL_NOT_PENDING`, `APPROVAL_EXPIRED`,
`APPROVAL_IN_PROGRESS`, `APPROVAL_CONFLICT`, each with `status`.

### What the assistant says

The model's prose is never shown or stored, thoughts and text beside tool calls included. The server writes every
reply from its own records: tool results of the turn, the approval, cancellation and cart-change records, and the
orders table. The model can only select one fixed sentence by answering with its code alone (`ASK_DISH`,
`ASK_QUANTITY`, `ASK_RESTAURANT`, `ASK_ORDER`, `ASK_CITY`, `ASK_REPLACE_CART`, `GREETING`); anything else is
ignored. Replies are therefore in English and less conversational than model text. Dish and restaurant names in a
reply come from the catalog.

### Cancellation

The model is offered `cancel_order`, but calling it only creates a request and a card. The order is cancelled only
by `POST .../cancellations/:cancellationId` with its `challenge`. The authority to cancel ends after 5 minutes, on
rejection and on any new chat message, in every state. The shop checks it again inside the cancelling transaction.
An `UNCERTAIN` request can be confirmed again: the server first reads the order, and reports `CANCELLED` if the
earlier attempt worked. Otherwise it sends a new attempt only while the authority still stands, and answers 409
`CANCELLATION_EXPIRED` or `CANCELLATION_WITHDRAWN` when it does not. Rejecting reads the order the same way.

### Cart changes with no answer

Every cart change is recorded before it is sent. If no answer comes back, further cart changes and previews are
refused (`CHECK_CART_FIRST`), in any conversation, until the user reviews and confirms the cart:

1. `.../review` returns the cart with a single-use `challenge`, valid 5 minutes.
2. `.../reconcile` with that `challenge` succeeds only if the cart is unchanged since the review. Otherwise it is
   409 `CART_CHANGED`, `REVIEW_EXPIRED` or `REVIEW_CHALLENGE_MISMATCH`: review again.

A change sent less than 60 seconds ago cannot be reviewed yet. One message changes a given dish at most once,
however the model words or repeats the call; a second wish for more needs a new message.

### Food safety

Each user has **one safety policy**, shared by all conversations. Its diet (`veg`, `jain`, `eggetarian`) and
allergen exclusions are applied by the shop together with the profile's, to chat, REST and MCP alike. It only
ever narrows the profile, which stays in force whatever the policy says. It is changed under the same
database lock as cart changes, previews and orders, so each of those sees either all of a change or none; a
change also makes earlier previews and approval cards stale.

`GET /api/safety-settings` returns:

| Field | Meaning |
|---|---|
| `version` | changes with every change to the policy |
| `diet`, `allergens` | enforced |
| `unsupported` | named requirements the shop cannot filter for (vegan, halal, onion, kiwi) |
| `unresolved` | what could not be interpreted: `nuts`, `allergy`, `language`, `assistant_flagged` |
| `waived` | unsupported requirements the user accepted as unchecked; still disclosed in replies |
| `otherLanguagesCovered` | the user declared the settings complete for messages in other scripts |

While `unsupported` or `unresolved` is non-empty the assistant cannot add to the cart or preview, and its
approvals cannot place an order (`RESTRICTION_UNRESOLVED`). Removing food still works. To resolve, show the
settings to the user and send what they confirm:

`PUT /api/safety-settings` with `{version, diet, allergens, acceptUnchecked?, confirmRemovals?, otherLanguagesCovered?}`

- `diet` and `allergens` replace the policy's. `version` must be current (409 `SAFETY_SETTINGS_CHANGED`).
- `confirmRemovals` must name exactly what is taken away: allergen names, and `diet` for a looser diet
  (409 `REMOVAL_NOT_CONFIRMED` with `removals`). Nothing is weakened without this.
- `acceptUnchecked` must equal `unsupported` (409 `RESTRICTIONS_CHANGED`). The acknowledge endpoint does this
  part alone and leaves `unresolved` open.
- Saving clears `unresolved`.

The hold applies to the assistant. A user's own REST calls and external MCP clients are not held, though the
policy's diet and allergens bind them. Removing a setting does not remove the same restriction if it was also
saved on the cart (by a model or client that sent `restrictions`); that ends with the cart.

Vegetarian, vegan and Jain are different things. Vegan is `unsupported`, with vegetarian applied as a floor
that is not a vegan guarantee. A budget said in chat is a shopping instruction and stays with its conversation.

### What chat text can and cannot do

**The assistant does not recognise every allergy or requirement written in free text.** Only the profile and
the saved safety settings are authoritative, and every reply that lists food says which are in force and that
anything else may not have been understood.

- A small English reader adds the listed allergens, vegetarian, eggetarian and Jain to the policy, and marks
  named foods it cannot filter for as `unsupported`.
- Any allergy or intolerance statement pauses changes until the settings are saved, unless every allergen it
  names was already saved by the user. A sentence can be only partly understood.
- A message containing letters of a non-Latin script pauses changes (`language`), unless
  `otherLanguagesCovered`.
- The model is told to call `flag_food_requirement`, which only pauses changes, for a requirement in any
  language that the policy does not list. This is a model judgment and can miss.
- **Not detected:** romanised Hindi or other Latin-script languages without the words the reader knows, when
  the model does not flag it ("moongphali mat dena"); misspellings; indirect wording ("peanuts could kill me").
- It can also read too much: "no dosa today" is taken as an unsupported requirement. "I don't want the dosa"
  is not.

"Do not add anything else" or "stop adding" refuses additions for that message, including one still running in
another conversation; "don't change my cart" and "stop" refuse removals in that conversation too; "don't order
it" withdraws the approval card. These are English only and apply to the message that says them.

### Retries and operation identity

| ID | One per | Reused |
|---|---|---|
| `messageId` | HTTP attempt to deliver a message | resending an identical request |
| `operationId` | thing the user did (one press of Send) | **every retry of it**, also with a new `messageId` or conversation |

- Without `operationId`, the `messageId` is used, and a retry under a new `messageId` can add again.
- An operation ID is bound, per user, to the text of its first request (spacing and letter case aside).
  The same ID with other text changes nothing: `CONFLICT`, or 409 `OPERATION_CONFLICT` when the
  `messageId` was also reused in that conversation.
- One turn at a time may send an operation's changes, in whatever conversation. The first to record an
  attempt holds it, and a request that began before that attempt ended never takes it over, however late
  its model answers. A repeat changes, previews and
  cancels nothing (`DUPLICATE_OPERATION`), and the reply comes from the ledger. An operation that was only
  partly carried out is not completed by a retry: the user asks for the rest as a new operation.
- What an operation attempts (tool, dish, `quantity` or `setQuantity`, `replaceCart`) is recorded before any
  of it is sent. An operation of which nothing was carried out or left open can be retried, but only with those
  arguments: anything else is `CONFLICT` and that batch of changes does not run. The request that made
  the attempt cannot change them either (`ACTION_FROZEN`); it may still add other dishes.
- The assistant never removes, reduces or replaces anything in a cart; it only adds and raises quantities. No
  wording in a chat message counts as permission. When one reply asks for anything else, none of that reply's cart
  calls run, no further cart change or preview is made in the turn, and any open approval card is withdrawn.
  Changes committed earlier in the turn stay, and the reply lists them apart from what is only proposed.
  It stores a proposal (the resulting restaurant, dishes, quantities, unit prices and total, bound to the user
  and the cart's version, for five minutes) and sends `cart_replacement_confirmation_required`; the conversation
  also returns it as `cartProposal`. Only the user's `confirm` request writes it, once, after checking the cart
  version, every unit price and the total again, and, if anything is added, every restriction (`CART_CHANGED`, `PRICE_CHANGED`, `PROPOSAL_EXPIRED`,
  `PROPOSAL_NOT_PENDING`, or the shop's own refusal). `keep` discards it, as does any later chat message.
  `add_to_cart` over MCP and the cart API are unchanged.
- A request is admitted to an operation in one statement, which also says who holds it. A request admitted
  while another turn was running never dispatches under that ID, even once that turn has finished.

`operation_status` is sent when a request changed, tried to change or repeated an operation, and for every
request that named an `operationId`. `changes` lists what committed, `rejected` what was not carried out and
`unconfirmed` what has no known result:

| `replay` | `status` | Meaning |
|---|---|---|
| false | `COMPLETED` | carried out by this request |
| false | `PARTIAL` | some of it was carried out and some was not |
| false | `REJECTED` | the shop refused; nothing changed |
| false | `UNCERTAIN` | a change has no known result; see `cart_reconciliation_required` |
| false | `NOT_ATTEMPTED` | no change has been attempted under this ID |
| true | `COMPLETED` | carried out earlier; nothing done now |
| true | `PARTIAL` | only part was carried out earlier; nothing done now |
| true | `REJECTED` | another request attempted it and nothing changed; it may be retried |
| true | `PENDING` | the earlier request is still running |
| true | `UNCERTAIN` | the earlier result is unknown; it is never sent again |
| true | `CONFLICT` | the ID belongs to a different request |

- A lost answer to a change the ledger shows was committed is `COMPLETED`. The cart still has to be reviewed
  before the assistant changes it again.
- A new user action must get a new `operationId`, even with the same text.
- After a lost SSE stream, `GET` the conversation first. The same `messageId` answers 409
  `DUPLICATE_MESSAGE` once it has been run.
- This applies to chat. REST and MCP `add_to_cart` are unchanged: `quantity` adds again on every call.

### How the agent reaches the tools

It uses the official MCP client against the same MCP server as `/mcp`, over the SDK's in-memory transport: no
listener, no port and no token, so it works inside a serverless function and nothing outside the process can reach it.
Each turn gets its own client and server pair, bound to the signed-in user (no tool takes a user ID), closed when the turn
ends and unusable after the turn limit. Tool calls are still validated raw (a `__proto__` key is refused), errors carry fixed text,
and the turn's guards run inside every changing transaction. The public `/mcp` endpoint is separate and unchanged.
`app.locals.close()` (SIGINT and SIGTERM) closes any open sessions. Per-user MCP request limits apply to the public endpoint;
the assistant is bounded by its tool-call limit per turn and the chat limits.

Further guards: `add_to_cart` only takes dish IDs seen in the conversation or typed by the user;
`cancel_order` only proposes, for a known order; only a reply that finishes with `STOP` and has whole function
calls is used. All calls in one reply are checked before the first runs: one unknown tool, invalid argument,
unknown ID, conflicting change or excess over the tool limit stops them all. The shop verifies the turn lease and
deadline inside each changing transaction, so a stale or overdue worker changes nothing.

### Privacy

**What the model receives:** the minimised chat history, the food settings, budget and latest order ID, and tool
results. Addresses, confirmation IDs and restaurant descriptions are removed from tool results, and the profile's
name is not sent. Email addresses, phone numbers, stated delivery addresses and the saved address are removed from
chat messages by pattern. **This is a best effort: other personal or health details typed into chat, and addresses
worded in other ways, reach the model and are stored.**

| Data | Kept | Deleted |
|---|---|---|
| Conversation text (minimised) | last 10 turns, about 60,000 characters | when the conversation drops out of the user's newest 20 |
| Approvals (preview, with address), cancellations, cart changes | with their conversation | with it; a conversation with an open outcome is kept |
| Safety policy, including short requirement labels cut from chat | until changed | accepted labels remain in `waived` |
| Operation IDs (two IDs and a time) | indefinitely | not deleted |
| Orders and confirmations | indefinitely | not deleted |

There is no endpoint to delete a conversation or an account. Deleting a `users` row in the database removes all of
the above. Data sent to the model is kept under Google's terms, which this application does not control.

### Limits

| Limit | Value |
|---|---|
| Messages per user | 10 a minute, 100 a day |
| Messages across all users | 30 a minute |
| Other chat requests per user | 60 a minute |
| Model calls per turn | 5, with no automatic retries |
| Tool calls per turn | 8; search results capped at 8 restaurants |
| Output tokens per model call | 2048, thinking level low |
| Tokens per turn, all model calls together | 100,000, by estimate (see below) |
| History sent to the model | 10 turns or about 60,000 characters |
| Conversations kept per user | 20 |

Before each call, an estimate of the input and the most output allowed are reserved. Whatever the provider does
not report, including for a failed call, is charged at that reservation and `usage.estimated` is set. The estimate
is not the provider's tokenizer, so the limit is not a guaranteed ceiling on what is billed.

Rate limits are in memory, per process. Token use is totalled per conversation in `agent_conversations`.

## Known limitations

- `/mcp` sends no CORS headers and requires a token on preflight requests, so cross-origin browser
  clients cannot use it, even from an allowlisted origin.
- Requests refused for their Host or `Origin` are not rate limited or logged.
- The two-decimal rule for rupee amounts is only described in the tool schemas, not enforced by them:
  `multipleOf: 0.01` rejects valid amounts such as 0.07 and 19.99. The server enforces it exactly, so a
  client may see `INVALID_INPUT` for an amount its schema check allowed. Round computed amounts to paise.
- Unused confirmations are never deleted.
- No MCP tool lists orders: a client that loses an `orderId` and its `confirmationId` cannot find the order
  through MCP. Web users have `GET /api/orders`.
- External MCP and REST clients are still trusted to get approval themselves (see
  [Preview and confirmation](#preview-and-confirmation)). Only the chat assistant enforces it on the server.
- Chat: free-text detection of food requirements is partial (see [What chat text can and cannot do](#what-chat-text-can-and-cannot-do)).
- Chat: allergen filtering rests on the catalog's dish data and cannot rule out traces or errors in it.
- Chat: removal of personal details from messages is by pattern and will miss some.
- Chat: there is no daily or project-wide token ceiling, only the per-turn budget and message limits.
- Chat: conversation text is stored in the database until the conversation is dropped (see [Privacy](#privacy)).
- Rate limits are held in memory, per process, and reset on restart.
- No email verification, password change or "sign out everywhere".
- Evaluation users are never deleted, and `/api/eval/token` is open (rate limited only).
- Evaluation users have no web session, so they order, track and cancel through MCP.
- ETAs use straight-line distance. Order progress is simulated from the ETA, not from real events.
- The dataset has no dish availability, so only restaurants can be closed.

## Dataset

The official dataset states no licence and is not included in this repository. Place
`restaurants.json` and `dishes.json` in `twiggy_genie_v1/`, run `npm run migrate`, then `npm run seed`.

The import checks every record first (expecting 120 restaurants and 3,000 dishes). One bad record
or a wrong count means nothing is written. Rows are matched by their official IDs, so it is safe to
repeat. It prints inserted, updated, unchanged and rejected records, and never deletes: rows no
longer in the files are counted as `notInFiles`. Moving an existing dish ID to another restaurant
rejects the entire import. If a dish was moved outside the importer, checkout returns `CART_STALE`.
Remove the affected items or clear the cart before previewing again.
