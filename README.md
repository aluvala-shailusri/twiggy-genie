# Twiggy Genie

Food-ordering platform with an MCP server and an AI ordering assistant, built for India AI Open Round 2.

**Status:** scaffold only. Auth, ordering, MCP tools and the assistant are not implemented yet.
Design: [TWIGGY_ARCHITECTURE_V2.md](TWIGGY_ARCHITECTURE_V2.md).

## Run

Requires Node.js 22 or later.

```sh
npm install
npm run build
npm start        # http://localhost:3000
npm test
```

Configuration: copy `.env.example` to `.env`.

## Routes

| Path | Now |
|---|---|
| `/` | Placeholder page |
| `GET /health` | `200 {"status":"ok"}` |
| `/api/*` | `501 NOT_IMPLEMENTED` |
| `/mcp` | `501 NOT_IMPLEMENTED` |

## Dataset

The official dataset is not included in this repository. Place it in `twiggy_genie_v1/`.
