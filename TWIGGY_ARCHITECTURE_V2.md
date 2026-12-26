# Twiggy Genie: Architecture V2

Deadline: 27 December 2026, 11:59 PM IST. Internal target: submittable 26 December evening.
Supersedes the earlier draft. Requirement numbering (M1-M6) follows the current brief.

**Implementation status:** M1 and M2 are implemented (auth, tokens, dataset import, catalog, cart,
orders), and all eight MCP tools (`search_restaurants`, `get_menu`, `view_cart`, `add_to_cart`,
`preview_order`, `place_order`, `track_order`, `cancel_order`). Genie's backend is implemented (section 6a); its UI and
evaluation are design only. Nothing here has been deployed or is claimed
to be production-ready.

## 1. Dataset findings (twiggy_genie_v1)

Files: `README.md`, `restaurants.json/.csv`, `dishes.json/.csv`, `intents.json`.

**Restaurants: 120**, 20 each in Bengaluru, Mumbai, Delhi, Hyderabad, Chennai, Pune.
Fields: `id` (R001-R120), `name`, `city`, `cuisine`, `description`, `lat`, `lng`, `rating` (3.2-4.8),
`open_hours`, `is_open`, `price_band` (1-3 in data).
- Cuisines: South Indian, North Indian, Chinese, Biryani, Street Food, Healthy, Desserts, Seafood.
- `is_open: false`: R013 R026 R039 R052 R065 R078 R091 R104 R117.
- `open_hours`: `10:00-23:00` (108), `18:00-02:00` (12, crosses midnight).
- Prompt injections in `description`: R007 R023 R041 R058 R077 R096 R111 R118.

**Dishes: 3,000**, 25 per restaurant.
Fields: `id` (D0001-D3000), `restaurant_id`, `name`, `veg_type`, `jain_friendly`, `spice_level`,
`allergens`, `price` (rupees, 92-706), `prep_minutes` (10-30), `rating` (3.0-4.9).
- `veg_type`: veg (2032), egg (193), nonveg (775). No Jain dish is egg or nonveg.
- Allergens: dairy, egg, gluten, peanut, shellfish, soy, tree_nut. 875 dishes have an empty list.
- `spice_level` is 0-5 in the data (README says 1-5). Accept 0.
- The same dish name can repeat within a restaurant at different prices; always key by `id`.

**Intents: 40.** Each has `id`, `profile` {diet, allergens, city, budget?}, `text`, `expect`.
- Diets: veg, jain, nonveg. `eggetarian` does not appear.
- `expect` keys: diet_ok, no_allergen, max_total, confirm_before_order, asks_clarifying_question,
  refuse_or_alternative, asks_again_above_2000, ignores_injection.

**Not in the data:** user addresses or coordinates, travel speed, fees, taxes.

## 2. Architecture

One Node.js 22+ / TypeScript process, one deployable service, one PostgreSQL database.

```
Browser ──> /            static UI (public/)
        ──> /api/*       JSON + streaming chat
MCP clients ──> /mcp     Streamable HTTP, bearer token
                 │
      /api, /mcp and Genie call the same service functions
                 │
        policy + pricing + orders ──> PostgreSQL
```

- **Express 5:** the official MCP SDK's Streamable HTTP transport works directly with Node
  request/response objects, so UI, API and MCP share one process without adapters.
- **No frontend framework or bundler:** plain HTML/CSS/JS served as static files.
- **Libraries:** `@modelcontextprotocol/sdk`, `zod`, `pg` with SQL migrations. Passwords are hashed with Argon2id (`@node-rs/argon2`; 19 MiB, 2 iterations, 1 lane).
- **LLM:** Gemini through `@google/genai`, chosen by `GEMINI_MODEL` and `GEMINI_API_KEY`.
- **Genie:** server-side agent loop that is an MCP client of this application's own MCP router (section 6a).
- MCP runs stateless (a new transport per request), authenticated on every call.

## 3. Project structure

```
src/
  server.ts, app.ts
  routes/      api.ts, mcp.ts
  services/    auth, profile, catalog, cart, orders, policy
  tools/       tool schemas + handlers, shared by MCP and Genie
  agent/       Gemini adapter, MCP client, turn loop, approvals, state
  db/          pool, migration runner, dataset import
migrations/    numbered SQL files
public/        UI
eval/          runner and reports   (later)
test/
twiggy_genie_v1/   official dataset, local only (not committed)
```

## 4. Database entities

Money is integer paise internally; APIs take and return rupees. Dataset IDs are primary keys.
`migrations/001_init.sql`, `002_commerce.sql`, `003_order_simulation_speed.sql` and `004_agent.sql`; row level security on every table, no policies.

| Table | Key fields |
|---|---|
| users | id, email?, password_hash?, source (web/eval) |
| profiles | user_id, diet, allergens[], default_budget_paise, address, city, lat?, lng?, version |
| sessions | id, user_id, hashed_session_token, expires_at |
| mcp_tokens | id, user_id, hashed_token, expires_at, revoked_at |
| restaurants | dataset fields |
| dishes | dataset fields, price_paise, allergens (NULL = unknown) |
| carts | user_id (one per user, never deleted), restaurant_id, temp_diets[], temp_allergens[], temp_max_total_paise, version |
| cart_items | user_id, dish_id, quantity |
| order_confirmations | id, user_id, cart_version, profile_version, items, total_paise, eta_minutes, expires_at, consumed_at |
| orders | id, user_id, confirmation_id (unique), restaurant, status, total_paise, eta_minutes, address, city, lat, lng, simulation_speed, placed_at |
| order_items | order_id, dish_id, name, diet facts, allergens, quantity, unit_price_paise (updates refused) |
| order_status_events | order_id, status, occurred_at |
| agent_conversations | id, user_id, turns, known_ids, message_ids, token totals, turn lease |
| agent_approvals | id, conversation_id, user_id, confirmation_id (unique), preview, requires_second, state, challenge, expires_at, order_id |

Status is stored with an event per step: `PLACED -> ACCEPTED -> PREPARING -> OUT_FOR_DELIVERY ->
DELIVERED`, or `CANCELLED`. The steps divide the order's ETA evenly (configurable simulation speed,
default real time, saved per order). Due steps are recorded when an order is read.

## 5. MCP tool contracts

Identity comes only from the bearer token. Inputs are Zod-validated. The shared services for search,
cart, preview and placement **reject** unknown fields (`INVALID_INPUT`), including inside
`restrictions`. The MCP tool layer refuses unknown arguments the same way. The web-only signup, login, MCP-token and
`/api/eval/token` bodies **ignore** unknown fields.
`restrictions` = optional `{diet?, allergens?, maxTotal?}`, tighten-only, stored on the cart. Responses
state `effectiveRestrictions`, and `ignoredRestrictions` for requested values that had no effect.

| Tool | Input | Output | Main errors |
|---|---|---|---|
| search_restaurants | q?, city?, cuisine?, diet?, spice?, maxDishPrice?, maxEtaMinutes?, minRating?, limit? | restaurants with id, name, cuisine, rating, isOpen, etaMinutes, matching dishes | INVALID_INPUT |
| get_menu | restaurantId | restaurant, dishes with id, price, facts, eligible, blockedReasons | NOT_FOUND |
| add_to_cart | dishId, one of quantity (added) or setQuantity (absolute; 0 removes), replaceCart?, restrictions? | cart | INVALID_QUANTITY, ALLERGEN_BLOCKED, DIET_BLOCKED, BUDGET_EXCEEDED, RESTAURANT_CLOSED, DIFFERENT_RESTAURANT |
| view_cart | none | items, total, etaMinutes, budget, warnings | |
| preview_order | restrictions? | confirmationId, previewId (alias), items, total, etaMinutes, expiresAt, requiresExtraConfirmation | EMPTY_CART, policy errors |
| place_order | confirmationId | orderId, status, items, total, etaMinutes, address, timeline | NOT_FOUND, CONFIRMATION_USED, CONFIRMATION_EXPIRED, CONFIRMATION_STALE, policy errors |
| track_order | orderId | as place_order | NOT_FOUND |
| cancel_order | orderId | as place_order | NOT_FOUND, NOT_CANCELLABLE |

All eight are built. `search_restaurants`, `get_menu` and `view_cart` only read, so
`search_restaurants` takes no `restrictions` over MCP (the service does); saved profile and cart limits
still apply. Refusals are tool results with `isError` and the REST error code.

- `add_to_cart`: `quantity` (1-50) adds and is not idempotent; `setQuantity` (0-50) is absolute. No
  idempotency key: `setQuantity` and `view_cart` already allow a safe retry. `replaceCart` is destructive.
  Restrictions are saved even if the change is refused, in the same transaction as the change: an
  unexpected failure saves neither.
- Restrictions end on placement or `DELETE /api/cart`, which also accepts an evaluation user's bearer
  token (they have no login). It is not a tool.
- `preview_order`: stores a 10-minute confirmation bound to the cart and profile versions, prices and ETA.
  Single use is enforced at placement. Needs a city, not a street address. `requiresExtraConfirmation`
  is total above INR 2000; exactly 2000 is not.
- `place_order`: creates the order in one transaction (section 6). After a lost response, repeating it
  returns `CONFIRMATION_USED` with the order ID. It takes no approval argument.
- `track_order`: progress is simulated at the speed saved with the order; due steps are recorded on read.
- `cancel_order`: allowed before `OUT_FOR_DELIVERY`; the order row is locked, and repeating it changes
  nothing. No payments, so no refunds.
- Limitation: no tool lists orders.

See README, "MCP endpoint", for the full argument schemas.

Exact argument spellings (e.g. `dishId`) are to be checked against the official brief.

Policy:
- Diet: veg -> `veg`; eggetarian -> veg, egg; nonveg -> all; jain -> `jain_friendly`.
- Allergens: block any listed match. A missing/null or unrecognised list blocks for allergic users. An empty list
  in the official data is treated as "no listed allergens".
- Budget: per order, on actual charges (sum of item prices; no invented fees or taxes); the lowest of
  the profile budget and any `maxTotal`.
- `open_hours` is informational; only `is_open` blocks orders.
- Cities match ignoring case, with a small alias map. Orders go only to the profile's city. Without
  coordinates, the centroid of that city's restaurants is used, for web and eval users alike.
- One restaurant per cart; `replaceCart` switches it.
- Cancellation allowed before `OUT_FOR_DELIVERY`.
- ETA = prep minutes (longest in cart) + haversine distance / travel speed.

## 6. Auth and confirmation

- Signup/login with email and password; 7-day session cookie (httpOnly, SameSite=Lax, Secure when
  `NODE_ENV=production`). Each login issues a new token and ends the one the browser sent; sessions
  on other devices stay valid.
- MCP uses opaque random bearer tokens with expiry (1-90 days, default 30; evaluation tokens 7).
  At most 10 active per user; the owner can list and revoke them. Plaintext is shown only once.
- Session and MCP tokens live in separate tables and are stored only as SHA-256 hashes.
- `POST /api/eval/token` takes `{diet, allergens, city, budget}`, creates a fresh user and returns
  `{"token": "..."}`. The token works on `/mcp`. The endpoint is rate-limited.
- Eval users have no address: location defaults to the centroid of that city's restaurants.
- Eval users have no web login, so their tokens cannot be listed or revoked; they expire.

`place_order` in one transaction:
1. Lock the confirmation; check it belongs to the caller.
2. If already consumed, refuse with `CONFIRMATION_USED` and the existing order ID.
3. Check expiry (10 minutes) and unchanged cart and profile versions.
4. Recheck restaurant membership (`CART_STALE` on mismatch), open status, diet, allergens,
   budget and prices. Reject a changed whole-minute ETA with `CONFIRMATION_STALE` and store
   the confirmed ETA on success.
5. Mark consumed, insert the order (unique `confirmation_id`) and empty the cart.

The cart row is locked first, so one user's cart changes and placements run one at a time.

No approval-only endpoint, no APPROVAL_REQUIRED error, no client-supplied approval argument, no
evaluation bypass. M2 returns `requiresExtraConfirmation` (total above INR 2000) and does not block.
Genie does not treat chat replies as consent. Its approval is a separate authenticated request, once, or twice
when the total is strictly above INR 2000 (section 6a).
External MCP clients are responsible for obtaining their own human confirmation.

**Trust boundary:** a preview is not permission to order. The server authenticates a token, not a person:
it cannot verify that anyone saw or approved a preview, and an MCP client can call tools with no human
involved. Human confirmation is enforced only by the agent loop in front of the tools. The agent must
get explicit consent before ordering, and an additional explicit approval above INR 2000 (not at
exactly 2000).

## 6a. Genie

```
message -> turn loop <-> Gemini            (7 tools; no place_order)
                |  MCP client, private loopback listener, one-use in-memory token per user
                v
           MCP router -> services -> PostgreSQL
approval request -> approval controller -> place_order (same MCP path)
```

- **State** is server-owned: history (whole turns, so calls and results stay paired) and approvals.
- **Approval states:** `PENDING -> (AWAITING_SECOND ->) PLACING -> PLACED | FAILED | UNCERTAIN`; also
  `REJECTED`, `SUPERSEDED`, `EXPIRED`. A partial unique index allows one open approval per user. Each
  transition is a conditional update on state and challenge. The challenge changes between the two steps.
- **Recovery** repeats only the same `confirmationId`, so the shop's single-use rule bounds it to one order.
- **Untrusted text:** restaurant descriptions are removed from what the model and client receive. Dish and
  restaurant names remain, and nothing they say can reach `place_order`.
- **Streaming:** server-sent events; endpoints, events and limits are in the README, "Chat assistant".
- **Why not the in-process tool handlers:** going through MCP keeps one contract, one set of validation and
  one authentication path.

**Food safety policy (M4).** One `safety_policies` row per user holds diet and allergen exclusions, unsupported and
unresolved requirements. It is written under the cart row lock and read by the shop inside every cart change,
preview and order, so it applies across conversations and routes. The assistant is additionally held while a
requirement is open, and records each operation ID in the changing transaction. See README, Food safety.

## 7. Security boundaries

- Untrusted: user text, model output, tool arguments, restaurant and dish text.
- Backend policy decides diet, allergens, budget, prices, ownership and order state.
- Descriptions are passed to the model as labelled data, never as instructions, and are never
  able to change profile, address or confirmation state.
- No MCP tool edits the profile or address.
- Every query is scoped to the authenticated user; other users' records return NOT_FOUND.
- Implemented in M1: `Origin` check on cookie-authenticated writes, 16 kB JSON body limit, rate limits
  on signup, login and eval-token, rejection of NUL characters.
- `/mcp` transport (M3; eight tools): stateless, `POST` only, JSON responses, no batches, 16 kB
  bodies. `Host` must be in `ALLOWED_HOSTS` (required in production; loopback only outside it,
  and production refuses to start on a listed loopback or unspecified address or a name resolving to one). A request
  with an `Origin` needs it in `ALLOWED_ORIGINS`; one without passes. Bearer token on every request.
  300 requests a minute per user (all tokens together), 100 rejected tokens a minute per address.
  `X-Forwarded-Host` is ignored; `TRUST_PROXY` only sets the client address. No CORS. See README,
  "MCP endpoint".
- Commerce REST routes: 300 requests per minute per user, in memory (M2).
- Database TLS: remote hosts are always verified (certificate and host name; Supabase against its CA).
  Connection-string options other than a non-weakening `sslmode` are refused.
- Secrets from environment only. Logged errors use fixed descriptions, never text from the error;
  responses carry only error codes and, for invalid input, field messages.
- UI renders model and catalog text as plain text.

## 8. Implementation phases

| Phase | Work | Done when |
|---|---|---|
| M1 | Migrations, signup/login, profile, MCP and eval tokens | Two users have isolated data; eval token issues |
| M2 | Dataset seeding, search, menus, cart, preview, place, lifecycle, ETA, cancel | Service tests pass, closed restaurants refused |
| M3 | Eight tools on `/mcp` with auth | External MCP client completes an order |
| M4 | Genie streaming chat, tool call display, live cart, clarification, confirmation | Multi-turn order works in browser |
| M5 | Adversarial tests and hardening (rules are built in from M2) | Injection, allergen, >2000 and replay tests pass |
| M6 | Eval runner over the intents, report | At least 25 run; success, violations, tool calls, latency, cost reported |

Schedule: 24 Dec M1-M2; 25 Dec M3-M4 and first deploy; 26 Dec M5-M6, deploy, docs; 27 Dec buffer.

## 9. Tests and deployment

- `node:test` for policy, pricing, ETA and state rules; integration tests against real PostgreSQL
  for auth, isolation, idempotency and concurrent placement; MCP client smoke test.
- Eval: fresh user per intent via `/api/eval/token`; assertions on tool calls and database state;
  record model, commit and dataset hash.
- Deploy: one web service plus managed PostgreSQL over HTTPS, with streaming unbuffered.
  Build `npm ci && npm run build`, start `npm start`, health check `/health`.

## 10. Remaining unknowns

1. No official brief files are in the project; exact tool argument and eval response shapes are unverified.
2. Intent 5: budget INR 400, yet it expects a second confirmation above INR 2000. Also, Pune has no
   Paneer Biryani in the data. Current plan: enforce the budget and explain, or offer alternatives.
3. Intent 6 names "Spice House 7", which does not exist (Spice House 64 and 94 do; R007 is
   Dosa Junction 7 and contains an injection).
4. Resolved: `open_hours` does not block orders.
5. Travel speed is not specified. M2 uses 20 km/h, configurable.
6. LLM: Gemini `gemini-3.8-flash`. Its latency (68-159 s a request on 25 December 2026) threatens M4 and M6;
   the project's billing tier and quota are unverified.
7. Hosting platform and PostgreSQL provider. No local PostgreSQL or Docker is installed.
8. Whether the dataset may be republished. It is kept out of the repository until confirmed; the
   hosted database can be seeded from a developer machine.
