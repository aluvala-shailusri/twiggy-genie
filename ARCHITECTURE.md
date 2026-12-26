# Twiggy Genie: Architecture

This document describes the system **as implemented**. The original design, dataset analysis and unknowns are in
[TWIGGY_ARCHITECTURE_V2.md](TWIGGY_ARCHITECTURE_V2.md), which is kept unchanged. Request/response details are in
[docs/API_REFERENCE.md](docs/API_REFERENCE.md).

## 1. High-level architecture

```mermaid
flowchart LR
  subgraph Clients
    B[Browser: React + Vite]
    M[External MCP client]
  end
  subgraph Vercel
    S[Static site: public/]
    F[One Node.js Function: api/twiggy.js]
  end
  subgraph App[Express app in the Function]
    R[REST routes /api/*]
    MCP[MCP server /mcp - 8 tools]
    G[Genie agent - SSE chat]
    SV[Services: policy, catalog, cart, orders, safety]
  end
  DB[(Supabase PostgreSQL)]
  GM[Gemini API]
  B --> S
  B -->|cookie| R
  B -->|cookie, SSE| G
  M -->|bearer token| MCP
  R --> SV
  MCP --> SV
  G -->|in-process MCP session, same tools| SV
  G --> GM
  SV --> DB
```

One service layer owns every rule (diet, allergens, budget, ownership, prices, order state). REST, MCP and Genie are thin
adapters, so a rule cannot be bypassed by choosing a different door.

## 2. Components

**Frontend** (`web/`): React + Vite single-page app (hash routes): Discover (public catalog), menu, cart and Live Cart rail,
checkout, orders, profile, safety settings and Genie. The cart context treats the server's cart as the only truth; every
change waits for the server's answer. The Live Cart reloads after each cart step Genie takes, and after approvals.
Model and dataset text is rendered as plain text.

**Backend** (`src/`): Express 5. `src/runtime.ts` validates environment settings and builds the app for both the long-running
server and the Vercel Function (`src/vercel.ts`).

**Authentication** (`src/services/auth.ts`, `src/middleware/auth.ts`): custom email/password, **not Supabase Auth**.
Argon2id hashes; random session tokens stored only as SHA-256 hashes with a 7-day expiry; `tg_session` cookie (`HttpOnly`,
`SameSite=Lax`, `Secure` in production); a new session replaces the one the browser sent; logout deletes the row. MCP uses
separate bearer tokens (`mcp_tokens`), and evaluation tokens belong to synthetic `source = 'eval'` users.

**Database** (Supabase PostgreSQL, migrations 001–009): users, sessions, profiles, restaurants, dishes, carts, cart items,
order confirmations, orders and steps, MCP tokens, agent conversations/approvals/proposals/operations, safety policies and
shared rate-limit counters. Money is stored as integer paise.

**RLS and isolation:** RLS is enabled on every table with no public policies, which blocks Supabase's `anon` and
`authenticated` API roles. The server connects as the owner role (which bypasses RLS), so *isolation between application
users is enforced in code*: every cart, order, confirmation, conversation and token query is keyed by the authenticated
user ID, and another user's record answers `NOT_FOUND`. Cross-user tests cover REST, MCP and chat.

**MCP server** (`src/routes/mcp.ts`, `src/tools/`): stateless Streamable HTTP, POST only, JSON responses, no batches,
`Host`/`Origin` allow-lists, bearer token on every call. Exactly eight tools: `search_restaurants`, `get_menu`, `add_to_cart`,
`view_cart`, `preview_order`, `place_order`, `track_order`, `cancel_order`. No tool takes a user ID or edits the profile.

**Genie** (`src/agent/`, `src/routes/chat.ts`): Gemini provider (`provider.ts`) with one 503 retry; the turn loop
(`turn.ts`) opens an in-process MCP session as the user, so the model only ever has the same eight tools. The model picks tool
calls; **replies are written by the server** (`reply.ts`) from its own records, and the model can answer only with a fixed
code (`ASK_DISH`, `NONE`, …). Events stream over SSE (`tool_start`, `tool_result`, `suggestions`, `message_delta`,
`approval_required`, …). Turns have time, model-call and token budgets and survive being stopped mid-way (leases, operation ledger).

## 3. Features and their protections

- **Restaurant discovery / menus:** dish-name relevance, city, cuisine, diet, spice, price, rating, ETA filters. A restaurant's
  name never makes its dishes match. Menus mark each dish `eligible` with `blockedReasons`.
- **Cart:** per-user, one restaurant at a time. Additions and increases must pass every rule. Reductions, removals, clear and
  replace requested by Genie are stored as *proposals* bound to the exact lines, prices and quantities; the original cart stays
  intact until the user presses Confirm, and each line is revalidated (a changed single price is rejected even if the total is unchanged).
- **Preview and confirmation:** `preview_order` revalidates everything and issues a single-use `confirmationId` (10 minutes).
- **Placement:** one transaction locks the cart and confirmation, re-checks ownership, expiry, cart and profile versions,
  restaurant open flag, diet, allergens, budget, prices and ETA, then inserts the order (unique per confirmation). Replays return the same order.
- **Tracking / lifecycle:** `PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED`, the four steps dividing the ETA;
  due steps are recorded when the order is read. ETA = `ceil(prep + distance/speed·60)`. **Cancellation** is refused from `OUT_FOR_DELIVERY` on.
- **Dietary / allergen protections:** profile limits plus temporary cart limits, tighten-only; chat-stated allergies are saved
  and applied even if the model forgets them. Unknown allergen data is unsafe for an allergic user. Unsupported requirements
  (e.g. vegan) pause the assistant's cart actions instead of being guessed.
- **Budget:** `effective = min(profile budget, cart/conversation budget)`; shown and enforced from the same value.
- **Prompt injection:** dataset text is untrusted data; descriptions can never change profile, address or approvals; tool results
  are passed as data; the model's prose is never displayed.
- **Provider reliability:** a single retry for HTTP 503 before any output, bounded jittered delay inside the call timeout;
  no tool is re-run; sanitized logs; a "temporarily busy" message if it fails again.

## 4. Request flow: user → MCP → database

```mermaid
sequenceDiagram
  participant C as MCP client
  participant X as /mcp (Express)
  participant A as Auth + host checks
  participant T as Tool handler
  participant S as Service layer
  participant D as PostgreSQL
  C->>X: POST tools/call add_to_cart (Bearer token)
  X->>A: Host/Origin allow-list, hash(token) lookup
  A->>D: SELECT user_id FROM mcp_tokens WHERE hashed_token = $1 AND not revoked/expired
  D-->>A: user_id
  A-->>X: userId (no tool argument can change it)
  X->>T: validated arguments (strict schema)
  T->>S: addToCart(userId, input)
  S->>D: BEGIN; lock cart; read profile, dish, restaurant
  S->>S: diet, allergen, budget, open, quantity rules
  S->>D: UPDATE cart_items; COMMIT
  S-->>T: cart view
  T-->>C: JSON result (or a coded refusal)
```

## 5. Preview and confirmation sequence

```mermaid
sequenceDiagram
  participant U as User
  participant W as Web app
  participant G as Genie
  participant S as Server
  U->>G: "order the first one"
  G->>S: add_to_cart (tool)
  G->>S: preview_order (tool)
  S-->>G: confirmationId (owner-bound, 10 min, single use)
  S-->>W: approval_required card (items, total, ETA)
  Note over U,W: A chat message such as "yes" does NOT place the order
  U->>W: presses Approve (second press if total > ₹2,000)
  W->>S: POST /api/chat/.../approvals/:id {challenge}
  S->>S: revalidate cart, profile, prices, budget, open flag, ETA
  S-->>W: order placed (order ID) or a coded refusal
  W->>S: reload cart (now empty on success)
```

## 6. Evaluation framework

`eval/` runs each of the 40 intents with a fresh synthetic user through the real HTTP API and agent loop on a throwaway
PostgreSQL with the official dataset (never `DATABASE_URL`), scoring from server records (what was shown, cart, orders,
profile). Modes: `scripted` (rule-based stand-in; validates the harness) and `live` (Gemini; billed, needs `--confirm-live`).
It never presses an approval button.

## 7. Deployment

`npm run build` compiles the server (`dist/`) and the frontend (`public/`). Vercel serves `public/` and routes `/api/*`,
`/health`, `/mcp` to `api/twiggy.js` through rewrites (one function, 300 s max). Because the rewrites make Vercel add the
captured path as a `path` query parameter, `src/vercel.ts` removes exactly that parameter before Express validates strict
query schemas. Environment values live only in Vercel; migrations are applied by a person.

## 8. Security boundaries

- Untrusted: user text, model output, tool arguments, restaurant and dish text.
- Server policy alone decides diet, allergens, budget, prices, ownership and order state.
- The server authenticates a *token*, not a person: human consent is enforced by the web approval flow in front of the tools.
  An external MCP client must obtain its own human confirmation.
- Cookie-authenticated writes are origin-checked; JSON bodies are limited to 16 kB; NUL characters are rejected; rate limits
  are shared through the database; errors return codes, never stack traces, SQL or provider payloads.
- Secrets come from the environment only; logs use fixed descriptions.

## 9. Data flow summary

Browser → `/api/*` (cookie) or Genie SSE → services → PostgreSQL. External client → `/mcp` (bearer) → same services.
Genie → Gemini for tool choice → in-process tools → services; the reply text is generated from the resulting facts.

## 10. Order simulation

No payment, fee or tax is modelled. The total is the sum of dish prices. `ORDER_SIMULATION_SPEED` (default 1) scales how fast
steps come due without changing the ETA shown; the speed in force at placement is stored on the order.
