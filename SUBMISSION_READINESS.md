# Twiggy Genie: submission readiness

Live: https://twiggy-genie-tattva5.vercel.app/ · Repo: https://github.com/aluvala-shailusri/twiggy-genie

Status words: **PASS**, **PARTIAL**, **FAIL**, **NOT TESTED**, **BLOCKED**. Nothing is marked PASS without evidence listed here.

## Requirement status

| ID | Requirement | Status | Evidence |
|---|---|---|---|
| M1 | Custom email/password auth, session cookies, profiles | **PASS** | Live: signup 201 sets `tg_session` (`HttpOnly; Secure; SameSite=Lax`, 7 days), `/me` 200, logout 204, `/me` 401 afterwards. Unit/API tests. Supabase is the database only. |
| M2 | Catalog, menus, cart, preview, placement, tracking, cancellation | **PASS** | Live MCP run: search → menu → add → view → preview → place → replay refused → track → cancel → cart emptied. Closed-restaurant refusal is covered by tests, not exercised live. |
| M3 | MCP server, exactly eight tools | **PASS** | Live over an HTTP client (not MCP Inspector): `initialize`, `notifications/initialized` (202), `tools/list` = 8 tools, every tool called, invalid confirmation rejected (`NOT_FOUND`), replay returns `CONFIRMATION_USED` with the same order ID. |
| M4 | Genie assistant | **PARTIAL** | Tests (scripted model) cover search, clarification, cart, preview/approval, tracking, cancellation, streaming. A single Gemini 503 retry is implemented and tested against simulated 503s. **I did not run a live Genie chat after the latest deploy**, and production Gemini 503s are outside our control. |
| M5 | Guardrails | **PASS** | Live: non-veg add refused for a veg profile (`DIET_BLOCKED`); budget shown as ₹600. Tests: allergens, Jain, budget (strictest wins), prompt injection, SEC-01-A/B proposals, second confirmation above ₹2,000 and **not** at exactly ₹2,000. Live ₹2,000 boundary and live prompt-injection not run. |
| M6 | Evaluation | **PARTIAL** | Scripted run, 40/40, 0 violations (`eval/reports/latest.md`) — **validates the harness, not Gemini**. A live Gemini run is **not done**: it is billed and needs your explicit go-ahead (`npm run eval:live -- --confirm-live`). No Gemini accuracy, latency or cost figure is claimed. |
| G1 | Readable streaming tool trace | **PASS** | Tool steps stream with labels; an empty search now shows "no matches" instead of a check mark (test). |
| G2 | Preference memory ("usual order") | **FAIL (not implemented)** | Not built. |
| G3 | Pushed tracking updates | **PARTIAL** | On-demand tracking with a simulated lifecycle; no push channel. Not claimed as PASS. |
| Bonus | Hinglish, voice, group ordering, weather | **NOT IMPLEMENTED** | Skipped to protect the mandatory work. |

## What changed in this final pass

**P0 (deployed, commit `f24a7f0`, plus `0f780b6`):** one 503 retry for Gemini and a recoverable "temporarily busy" message; the Discover
API fix for Vercel's rewrite parameter; no-match replies that name the constraint; old orders no longer mentioned in a fresh chat; "add the best"
explains why nothing was added; budget phrases parsed (whole order, `₹1,000`, `1.5k`, rupees, "do not exceed") with strictest-budget tests; Live Cart
reloads after every Genie cart step; order ID on the approval card, orders list and order page; error-copy tests; README, ARCHITECTURE.md, evaluation report.

**P1 (see the commit log):** dish Add buttons disabled with a reason for closed, diet-blocked and allergen-blocked dishes; Top-rated never shows dishes the
signed-in person's diet or allergies rule out; "Open now" relabelled "Open for orders" (it reflects the dataset's `is_open` flag, not the clock);
dish detail shows the same photo as its card; checkout states "no fees or taxes are charged" and what the ETA covers; 320px layout fixes.

Not changed (already correct): all four diets (veg, jain, eggetarian, nonveg) are offered in the profile and enforced identically in search, menu, cart and placement.

## Test results at the final commit
Backend and agent: 541/541 (`npm run test`) · Frontend: 306/306 (`npm run test:web`) · `npm run typecheck` clean · `npm run build` succeeds ·
`npm run eval` scripted 40/40. Live production smoke tests: `eval/reports/latest.md`. Mobile overflow checked live at 320, 390, 768 and 1280 px (the other widths were not re-checked after the final CSS change).

## Environment-variable audit (names and status only)

| Name | Required | Read in | Configured? |
|---|---|---|---|
| `DATABASE_URL` | yes | `src/runtime.ts`, `src/db/*` | Yes (production is serving data); value never shown |
| `NODE_ENV` | yes in production | `src/runtime.ts`, cookie flags | Yes (cookie is `Secure`) |
| `ALLOWED_HOSTS` | yes in production | `src/runtime.ts`, `src/middleware/security.ts` | Yes (`/mcp` answers on the live host) |
| `ALLOWED_ORIGINS`, `TRUST_PROXY` | optional | same | Not verifiable from here |
| `GEMINI_API_KEY`, `GEMINI_MODEL` | both, for Genie | `src/runtime.ts` | Cannot be verified without a live chat |
| `GEMINI_TIMEOUT_MS` | optional (default 60000, max 300000, ×3 per turn) | `src/runtime.ts` | Not verifiable; if set must satisfy 3× + 10 s ≤ function max duration (300 s) or startup refuses |
| `FUNCTION_MAX_DURATION_SECONDS` | optional (300) | `src/runtime.ts` | Not verifiable |
| `RATE_LIMIT_STORE`, `DB_POOL_MAX`, `DELIVERY_SPEED_KMH`, `ORDER_SIMULATION_SPEED`, `AGENT_TIMING` | optional | `src/runtime.ts` | Not verifiable |

`.env.example` matches these names and defaults. I cannot read Vercel's configured values (the CLI is not logged in), and no value was printed or changed.
**For a faster lifecycle in a live demo**, `ORDER_SIMULATION_SPEED` would have to be raised on Vercel. That needs your approval and is not done.

## Database and migrations
Migration `009_rate_limits.sql` was applied by you; the backend started afterwards. No migration or schema change was made in this pass.

## Dataset integrity
120 restaurants, 3,000 dishes, 40 intents; unique IDs; no dish references a missing restaurant; veg 2,032 / egg 193 / non-veg 775; 9 restaurants flagged closed.
The dataset was not modified. It is not in the repository (git-ignored); tests that need it skip when it is absent.

## Images
Production uses only the licensed set in `web/src/assets/photos/` (recorded authors, licences and hashes in `sources.json`). The larger "pack" in
`web/src/assets/food/` and the image-pack folders are **not committed** because their licences are self-declared rather than independently verified.
Fixed: the dish detail panel used to say "No dish photo" while its card showed a photo; both now use the same mapping. The favicon is an inline SVG.

## Known limitations
Orders are simulated (no payment). Live Gemini evaluation and live Genie chat after the final deploy are unverified by me. Availability follows `is_open`,
not clock hours. No G2, no push tracking, no bonus features. External MCP checked with an HTTP client only.

## Three-minute walkthrough
1. **0:00** Open the live URL. Say: one backend, three doors (web, Genie, MCP), same rules.
2. **0:30** Sign up, set city Hyderabad, diet veg, a peanut allergy and a ₹600 budget in Profile.
3. **1:00** Genie: "veg biryani under 300". Show the tool trace, the shortlist, the Live Cart updating as Genie works.
4. **1:40** "add number 1" → "order it": approval card with items, total, ETA. Stress that typing "yes" does nothing; press Approve. Show the order ID.
5. **2:10** Ask for a non-veg dish or something with peanuts: refused with the reason. Mention the ₹2,000 second confirmation.
6. **2:30** Orders → tracking and cancel. Then show `tools/list` (eight tools) from an MCP client with the eval token.
7. **2:50** Close with the evaluation report: 40/40 scripted, and say plainly that the live Gemini run is the remaining step.

## Technical explanations (accurate, for questions)
- **Authentication:** custom email/password; Argon2id; random session token stored hashed; `HttpOnly`/`Secure`/`SameSite=Lax` cookie; rotation on login; Supabase is only PostgreSQL.
- **PostgreSQL:** Supabase; integer paise; RLS on every table, app connects as owner so per-user isolation is enforced in the service layer.
- **MCP:** stateless Streamable HTTP, bearer tokens, eight tools, strict schemas, no user ID argument.
- **Genie:** the model picks tools; the server writes every reply from its own records; one 503 retry; approvals are buttons.
- **Guardrails / confirmation:** server-side, tighten-only limits; single-use, owner-bound, cart/price/profile-bound confirmation; second confirmation above ₹2,000.
- **Evaluation:** 40 intents, fresh synthetic user each, scored from server records on a throwaway database.
- **Deployment:** Vercel static site + one Node function; push to `main` deploys.

## Development workflow (honest)
The repository has 12+ commits beginning 23 December 2026 (scaffold, M1, M2, Genie, several UI restyles, Vercel preparation, fixes). The code was written with AI
coding assistance (Claude Code), including this final pass, under the owner's direction. I cannot see who did what outside the commit log, so describe your own
contribution in your own words rather than relying on this document.
