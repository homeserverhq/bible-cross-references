# BibleCR MCP Multitenant Proxy Server

This repository contains a Model Context Protocol (MCP) server that acts as a
secure, multi-tenant proxy between an AI Assistant and the BibleCR backend API.
It exposes **12 MCP tools** covering **4 tool groups** over the read-only Bible
cross-reference API.

The backend is the same Node service that serves the Bible Cross-References web
UI and the `/api/v1` API. The MCP server does not store data, hold API keys, or
write anything: it forwards each caller's token and returns the API's result as
MCP tool output.

## ✨ Features

- **🔑 Identity Passthrough** — Extracts the `Authorization: Bearer <token>`
  header from incoming HTTP requests and forwards it to the BibleCR API without
  server-side authentication.
- **👥 Multi-Tenancy** — Uses Python `contextvars` to keep per-request identity
  isolated. Every call runs with the caller's token, so per-key rate limits and
  the backend's access rules apply unchanged.
- **📊 Full API Coverage** — 12 tools mapped to all 12 read-only API GET routes
  across 4 tool groups.
- **⚡ TOON Optimization** — Bulk list responses (`list_books`,
  `list_book_chapters`, `search_verses`) are compressed with TOON
  (Token-Optimized Object Notation).
- **🚀 Efficient Gets** — The filtered GET tools return only commonly used
  fields by default. Full objects are available via `include_all_fields`.
- **🔎 Human Reference Input** — `get_verse` and `traverse_cross_references`
  accept `John 3:16` as well as `John.3.16`. `get_book`, `list_book_chapters`,
  and `get_chapter` accept book names and aliases such as `Genesis`,
  `Psalms`, and `1 Corinthians` as well as OSIS IDs.
- **🔒 Read-Only by Design** — The target API has no create, update or delete
  routes, so the MCP server exposes no mutating tools. Every tool is annotated
  `readOnlyHint=True`.
- **🧪 Comprehensive Testing** — 32 automated tests covering all 12 tools,
  expected backend errors, and the read-only tool surface.
- **🏷️ Tool Tags & Annotations** — Every tool carries an access-level tag
  (`basic`, `primary`, `advanced`) plus the `biblecr` namespace, and standard
  MCP annotations (`readOnlyHint`, `destructiveHint`, `idempotentHint`,
  `openWorldHint`).

## 🔧 Environment Variables

| Variable              | Required | Description                                                                                                                                                                    |
| --------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `BIBLECR_BASE_URL`    | Yes      | Base URL of the BibleCR backend, without `/api`, e.g. `http://biblecr-api:3000`. The client appends `/api/v1/...` and `/healthz`.                                              |
| `MCP_SERVER_PORT`     | Yes      | Port the MCP server listens on. It serves the MCP endpoint at `/mcp`.                                                                                                          |
| `ALLOW_ALL_AGGREGATE` | No       | When `true`, the aggregate list tools honor `include_all_fields`. When `false` (default), it is forced to `False` for `list_books`, `list_book_chapters`, and `search_verses`. |
| `IS_STATEFUL`         | No       | When `true`, uses stateful Streamable HTTP with session tracking. When `false` (default), uses `stateless_http=True` with no session IDs.                                      |

The MCP server itself needs no API key. Each caller supplies one in the
`Authorization: Bearer <key>` header, and it is forwarded to the backend.

## 📦 Installation & Local Development

1. Ensure you have Python 3.12+ installed.
2. Install the package and its dependencies:
   ```bash
   pip install .
   ```
   Or install the dependencies directly:
   ```bash
   pip install fastmcp==3.4.2 httpx pydantic uvicorn toon-mcp-server
   ```
3. Run the server:
   ```bash
   export BIBLECR_BASE_URL=http://localhost:3000
   export MCP_SERVER_PORT=6091
   python -m src.main
   ```

The server listens on `http://0.0.0.0:${MCP_SERVER_PORT}/mcp` using Streamable
HTTP.

## 🐳 Docker Deployment

Build the image from this directory:

```bash
docker build -t biblecr-mcp .
```

Run it on the same Docker network as the BibleCR backend:

```bash
docker run -d --name biblecr-mcp --network dock-ext \
    -p 6091:6091 \
    -e BIBLECR_BASE_URL="http://biblecr-api:3000" \
    -e MCP_SERVER_PORT=6091 \
    biblecr-mcp
```

The MCP server serves at `http://biblecr-mcp:6091/mcp` (Streamable HTTP).

The backend must have at least one API key configured (`secrets/api_keys` or
`API_KEYS`), otherwise `/api/v1` answers `503 api_disabled`. The web UI is
unaffected, but the MCP tools need the API enabled.

### Client configuration

An MCP client that supports Streamable HTTP can connect with:

```json
{
  "mcpServers": {
    "biblecr": {
      "type": "http",
      "url": "http://localhost:6091/mcp",
      "headers": {
        "Authorization": "Bearer <your-api-key>"
      }
    }
  }
}
```

## ⚠️ Important Notes

- **📋 `include_all_fields`** — Available on `list_books`,
  `list_book_chapters`, `search_verses`, `get_verse`, `get_link`, and
  `get_cross_reference_stats`. Default `False` returns the common field set;
  `True` returns the full object. The composite tools (`get_book`,
  `get_chapter`, `traverse_cross_references`, `resolve_reference`,
  `get_api_metadata`, `check_server_status`) always return their full useful
  shape because filtering would remove the data they exist to provide.
- **🔒 `ALLOW_ALL_AGGREGATE`** — When `false` (default), the three bulk list
  tools ignore `include_all_fields=True` and return common fields only. Set it
  to `true` for development or when full bulk output is genuinely needed.
- **⚡ TOON Compression** — `list_books`, `list_book_chapters`, and
  `search_verses` encode their collection in TOON, reducing token consumption.
  Single-record and composite responses stay JSON.
- **📏 `maxNodes` default** — `traverse_cross_references` defaults to
  `maxNodes=20`, lower than the API's own default of 100, to keep the default
  graph response small. Callers can raise it up to 10000.
- **📖 Text is kept for verses** — `get_verse` and `search_verses` include
  `text` in their common field set. It is the primary payload of both tools;
  pass `includeText=False` to omit it at the API boundary.
- **🔎 Reference resolution** — `get_verse` and `traverse_cross_references`
  resolve `John 3:16` and `John.3.16` to the same OSIS verse; a chapter-wide
  reference (`Psalm 23`) is rejected with a clear error because both tools need
  one verse. `get_book`, `list_book_chapters`, and `get_chapter` resolve a book
  name, alias, or OSIS ID (`Genesis`, `Gen`, `1 Corinthians`) through the API's
  reference resolver. Each resolved call makes one extra
  `/api/v1/reference/resolve` request. Ranges such as `John 3:16-18` are
  rejected.
- **🔐 Auth** — The MCP server standardizes on `Authorization: Bearer <key>`.
  The backend also accepts `X-API-Key`, but clients of this server should use
  the Bearer form.

## 🛠️ API Tool Mapping

The server implements 12 MCP tools organized into the following categories.

### 📡 Server & Metadata (2 tools)

- `check_server_status` — Check connectivity and status of the BibleCR backend
- `get_api_metadata` — Get dataset metadata, defaults, limits and translations

### 📚 Books & Chapters (4 tools)

- `list_books` — List the 66 books of the Bible
- `get_book` — Get one book by name or OSIS ID, and its chapter list
- `list_book_chapters` — List the chapters of one book by name or OSIS ID
- `get_chapter` — Get one chapter by book name/OSIS ID and chapter number

### 📖 Verses & Search (3 tools)

- `get_verse` — Get one verse by OSIS ID or human reference, with text and link counts
- `search_verses` — Search verse text in one translation
- `resolve_reference` — Resolve a human reference such as John 3:16 to OSIS

### 🕸️ Cross-References (3 tools)

- `traverse_cross_references` — Traverse the graph from a verse given as OSIS or a human reference
- `get_link` — Get one cross-reference link by ID
- `get_cross_reference_stats` — Get precomputed cross-reference statistics

## 🧪 Testing

The end-to-end harness uses Streamable HTTP JSON-RPC and exercises every tool
against a running backend. The BibleCR API is read-only, so the generic CRUD
and leak-detection phases are replaced with read-only integration phases, three
expected-error checks, and a final check that no mutating tools exist and every
tool carries `readOnlyHint=True`.

```bash
API_KEY=secret MCP_SERVER_PORT=6091 python -m src.test_runner
```

When the MCP server runs in a container that is reachable by name rather than
through a published host port:

```bash
MCP_URL=http://biblecr-mcp:6091/mcp \
    API_KEY=secret MCP_SERVER_PORT=6091 python -m src.test_runner
```

Expected result: **32 passed, 0 failed**.

The suite covers:

- tool discovery and the exact 12-tool inventory
- health and metadata
- books by human name and OSIS ID, book details, chapter lists, and chapter details
- verse lookup by human reference and OSIS ID
- reference resolution and full-text search
- cross-reference traversal by human reference and OSIS ID (vote-greedy and seeded random)
- link lookup by ID and statistics
- expected backend errors (`no_such_verse`, `no_such_link`, `unknown_book`,
  chapter references rejected, ranges rejected)
- the read-only surface and annotations

## 📁 Layout

```text
mcp/
├── Dockerfile
├── pyproject.toml
├── README.md
├── QuickReference.md      # local development notes (gitignored)
└── src/
    ├── main.py            # FastMCP entrypoint, tools, middleware
    ├── client.py          # authenticated BibleCR client
    └── test_runner.py     # end-to-end harness
```
