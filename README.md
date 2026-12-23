# Twiggy Genie

Food-ordering platform with an MCP server and an AI ordering assistant, built for India AI Open Round 2.

**Status:** M1 done (database, auth, profiles, MCP and evaluation tokens). Dataset seeding and ordering (M2), MCP tools and the assistant are not implemented yet. Not deployed or production-ready.
Design: [TWIGGY_ARCHITECTURE_V2.md](TWIGGY_ARCHITECTURE_V2.md).

## Local setup

Requires Node.js 22 or later and a PostgreSQL database (Supabase works).

```sh
npm install
cp .env.example .env   # then fill in the values
npm run migrate        # create the tables
npm run build
npm start              # http://localhost:3000
```

| Variable | Required | Purpose |
|---|---|---|
| `DATABASE_URL` | yes | PostgreSQL connection string. For Supabase use the session pooler (port 5432) |
| `PORT` | no | Default 3000 |
| `NODE_ENV` | when deployed | `production` marks the session cookie Secure |
| `TRUST_PROXY` | when deployed | Number of reverse proxies in front of the app, used for rate limiting |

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
| `PATCH /api/profile` | any of `fullName`, `address`, `city`, `diet`, `allergens`, `defaultBudget` | 200 |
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

Rate limits per client address: 10 failed logins and 20 signups per 15 minutes, 120 evaluation tokens per minute.

## Examples

```sh
curl -c cookies.txt -H "content-type: application/json" \
  -d '{"email":"you@example.com","password":"choose-a-password"}' \
  http://localhost:3000/api/auth/signup

curl -b cookies.txt -X PATCH -H "content-type: application/json" \
  -d '{"city":"Bengaluru","diet":"veg","allergens":["peanut"],"defaultBudget":500}' \
  http://localhost:3000/api/profile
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

- Rate limits are held in memory, per process.
- No email verification, password change or "sign out everywhere".
- Evaluation users are never deleted, and `/api/eval/token` is open (rate limited only).

## Dataset

The official dataset is not included in this repository. Place it in `twiggy_genie_v1/`; loading it
into the database is part of M2.
