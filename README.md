# Twiggy Genie

Food-ordering platform with an MCP server and an AI ordering assistant, built for India AI Open Round 2.

**Status:** M1 (auth, profiles, tokens) and M2 (dataset import, search, menus, cart, orders) are implemented. MCP tools and the assistant are not. Not deployed or production-ready.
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
| `DELIVERY_SPEED_KMH` | no | Speed used for ETAs. Default 20 |
| `ORDER_SIMULATION_SPEED` | no | How much faster than real time orders progress. Default 1 |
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

## Commerce API

All routes need the session cookie. Money is in rupees.

| Method and path | Input | Success |
|---|---|---|
| `GET /api/restaurants` | query: `q`, `city`, `cuisine`, `diet`, `spice` (minimum), `maxDishPrice`, `maxEtaMinutes`, `minRating`, `limit` (1-50, default 10) | 200 `{city, restaurants}` with up to 5 matching dishes each |
| `GET /api/restaurants/:id/menu` | none | 200 every dish with `eligible` and `blockedReasons` |
| `GET /api/cart` | none | 200 `{cart}` with `warnings` |
| `POST /api/cart/items` | `dishId`, one of `quantity` / `setQuantity`, optional `replaceCart`, `restrictions` | 200 `{cart}` |
| `DELETE /api/cart/items/:dishId` | none | 200 `{cart}` |
| `DELETE /api/cart` | none | 204, also ends restrictions |
| `POST /api/orders/preview` | optional `restrictions` | 200 `confirmationId`, items, `total`, `etaMinutes`, `expiresAt`, `requiresExtraConfirmation` |
| `POST /api/orders` | `confirmationId` | 201 `{order}` |
| `GET /api/orders` | none | 200 latest 20 orders |
| `GET /api/orders/:id` | none | 200 `{order}` with status and timeline |
| `POST /api/orders/:id/cancel` | none | 200 `{order}` |

The routes call the functions in `src/services/` (`searchRestaurants`, `getMenu`, `addToCart`,
`viewCart`, `previewOrder`, `placeOrder`, `trackOrder`, `cancelOrder`). The eight MCP tools (M3)
are to call the same ones, which validate their own input.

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
deleted with `DELETE /api/cart`. The search service accepts them too; the `GET` route does not.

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
cannot verify that a person agreed, and does not block placement. Whoever calls the API must ask;
the M4 assistant must enforce a second confirmation before placing such an order.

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

Send it as `Authorization: Bearer <token>` to `/mcp`. Authentication works there now; until M3 a
valid token gets `501 NOT_IMPLEMENTED` and an invalid one `401`.

Each account may hold 10 active tokens. List them with `GET /api/mcp-tokens` (active ones first) and
revoke one with `DELETE /api/mcp-tokens/:id`. Evaluation users have no login, so their tokens can only expire.

## Known limitations

- Rate limits are held in memory, per process, and reset on restart.
- No email verification, password change or "sign out everywhere".
- Evaluation users are never deleted, and `/api/eval/token` is open (rate limited only).
- Evaluation users have no web session, so they will order through MCP (M3).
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
