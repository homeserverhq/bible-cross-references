# BibleCR MCP Multi-Tenant Proxy Server

This repository contains a Model Context Protocol (MCP) server that acts
as a secure, multi-tenant proxy between an AI Assistant and the BibleCR
backend API. It exposes **15 MCP tools** covering 4 resource domains
with read-only access to verses, books, cross-references, and search.

## ✨ Features

- **🔑 Identity Passthrough** — Extracts the `Authorization: Bearer <token>`
  header from incoming HTTP requests and forwards it to the BibleCR API
  without server-side authentication.
- **👥 Multi-Tenancy** — Uses Python `contextvars` to maintain per-request
  token isolation, ensuring all AI-driven actions are scoped to the
  authenticated key.
- **📊 Full BibleCR Coverage** — 15 tools mapped to BibleCR API endpoints
  across 4 resource domains.
- **⚡ TOON Optimization** — Bulk list responses are automatically compressed
  using TOON (Token-Optimized Object Notation) to reduce token consumption
  and maximize context window efficiency.
- **🚀 Efficient Gets** — GET responses return only commonly used fields by
  default. Full objects are available via an `include_all_fields` flag.
- **🧪 Comprehensive Testing** — 46 automated tests covering all tool
  domains, run via the test runner pipeline.
- **🏷️ Tool Annotations** — All tools expose standard MCP ToolAnnotations
  hints (readOnlyHint, destructiveHint, idempotentHint, openWorldHint).
  The tags field carries grouping metadata (basic/primary/advanced + biblecr).

## 🔧 Environment Variables

| Variable              | Required | Description                                                                                                                                                                       |
| --------------------- | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `BIBLECR_BASE_URL`    | Yes      | Docker-internal URL of the BibleCR backend (e.g. `http://biblecr-api:3000`).                                                                                                      |
| `MCP_SERVER_PORT`     | Yes      | Port number the MCP server listens on                                                                                                                                             |
| `ALLOW_ALL_AGGREGATE` | No       | When `true`, aggregate listing tools honor the `include_all_fields` parameter. When `false` (default), the parameter is silently forced to `False` for aggregate list operations. |
| `IS_STATEFUL`         | No       | When `true`, uses stateful Streamable HTTP with session tracking. When `false` (default), uses stateless mode.                                                                    |
| `BIBLECR_PUBLIC_URL`  | No       | Public-facing URL used to build the `webUrl` links in responses. Defaults to `BIBLECR_BASE_URL` if not set.                                                                       |
| `BIBLECR_WEB_VIEW`    | No       | Which page those links open: `graph` (default) or `threads`.                                                                                                                      |

## 📦 Installation & Local Development

1. Ensure you have Python 3.12+ installed.
2. Install dependencies:
   ```bash
   pip install fastmcp httpx pydantic uvicorn toon-mcp-server
   ```
3. Run the server:
   ```bash
   export BIBLECR_BASE_URL=http://biblecr-api:3000
   export BIBLECR_PUBLIC_URL=https://bible.example.org
   export MCP_SERVER_PORT=80
   python -m src.main
   ```

## 🐳 Docker Deployment

Build and run the server using Docker:

```bash
docker build -t biblecr-mcp:latest .
docker run -d --name biblecr-mcp \
    -e BIBLECR_BASE_URL="http://biblecr-api:3000" \
    -e BIBLECR_PUBLIC_URL="https://bible.example.org" \
    -e MCP_SERVER_PORT=80 \
    -e ALLOW_ALL_AGGREGATE=false \
    -e IS_STATEFUL=false \
    biblecr-mcp:latest

The MCP server serves at `http://biblecr-mcp:80/mcp` (Streamable HTTP).
```

## ⚠️ Important Notes

- **📋 `include_all_fields`** — The `include_all_fields` parameter (available
  on all `get_*` and `list_*` tools) controls whether all available fields
  are included in responses. Defaults to `False` for performance; set to
  `True` only when additional fields are needed.
- **🔒 `ALLOW_ALL_AGGREGATE`** — Controls whether aggregate listing tools respect the `include_all_fields` parameter. When set to `false` (default), all aggregate list operations silently return only default fields regardless of the caller's request.
- **⚡ TOON Compression** — All bulk list responses are automatically
  compressed using TOON to reduce token consumption by 30–60%.
- **🔗 URL Links** — Verse and chapter records carry a `webUrl` built from
  `BIBLECR_PUBLIC_URL` (defaults to the backend URL), so an assistant can hand
  back a clickable link to that passage. `BIBLECR_WEB_VIEW=threads` opens the
  reading view instead of the graph.
- **📖 Reference Input** — `get_verse` and `find_related_verses` accept
  human references such as `John 3:16` as well as OSIS IDs; `get_book`,
  `list_book_chapters`, and `get_chapter` accept book names and aliases.

## 🛠️ API Tool Mapping

The server implements 15 MCP tools organized into the following categories:

### 📡 Server & Metadata (2 tools)

- `check_server_status` — Check connectivity and status of the BibleCR backend
- `get_api_metadata` — Get dataset metadata, defaults, limits, and translations

### 📚 Books & Chapters (4 tools)

- `list_books` — List the 66 books of the Bible
- `get_book` — Get one book and its chapter list
- `list_book_chapters` — List the chapters of one book
- `get_chapter` — Get one chapter and its verse list

### 📖 Verses & Search (3 tools)

- `get_verse` — Get one verse with its text and cross-reference counts
- `search_verses` — Search verse text in one translation
- `resolve_reference` — Resolve a human reference such as John 3:16 to OSIS

### 🕸️ Cross-References (6 tools)

- `find_related_verses` — Find the verses related to one verse through cross-references
- `visualize_related_verses` — Render those verses as a Mermaid diagram
- `connect_verses` — Find the shortest chain of cross-references between two verses
- `visualize_connected_verses` — Render that chain as a Mermaid diagram
- `get_link` — Get one cross-reference link by ID
- `get_cross_reference_stats` — Get precomputed cross-reference statistics
