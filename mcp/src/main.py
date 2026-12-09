import os
import sys
from contextvars import ContextVar
from typing import Any, Optional

from fastmcp import FastMCP, Context
from mcp.types import ToolAnnotations
from pydantic import BaseModel
from toon_mcp import json_to_toon

from .client import BibleCRClient
from .mermaid import path_to_mermaid, to_mermaid

# Context variable to store the current user's token
_current_user_token: ContextVar[Optional[str]] = ContextVar(
    "current_user_token", default=None
)


class AuthMiddleware:
    """ASGI middleware to extract the Authorization header and set the context variable."""

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] == "http":
            headers = dict(scope.get("headers", []))
            auth_header = headers.get(b"authorization", b"").decode()
            if auth_header.startswith("Bearer "):
                _current_user_token.set(auth_header[7:])
        await self.app(scope, receive, send)


# Initialize MCP server
mcp = FastMCP("BibleCR-mcp-server")

# Initialize client (URL from env)
_client: Optional[BibleCRClient] = None

ALLOW_ALL_AGGREGATE = os.getenv("ALLOW_ALL_AGGREGATE", "false").lower() in (
    "true",
    "1",
    "yes",
)
IS_STATEFUL = os.getenv("IS_STATEFUL", "false").lower() in ("true", "1", "yes")


def get_client() -> BibleCRClient:
    global _client
    if _client is None:
        _client = BibleCRClient()
    return _client


def get_user_token() -> Optional[str]:
    """Get the current user's token from context (set by AuthMiddleware)."""
    return _current_user_token.get()


# =============================================================================
# Pydantic Contract Models
# =============================================================================
#
# These models validate the assembled call. They are never exposed as tool
# parameters: each tool takes individual keyword arguments, then builds its
# model internally and passes plain values to the client layer.


class GetVerseParam(BaseModel):
    """Contract model for a single-verse lookup."""

    reference: str
    translation: str = "kjv"
    includeText: bool = True


class SearchVersesParam(BaseModel):
    """Contract model for full-text search."""

    q: str
    translation: str = "kjv"
    limit: int = 20
    includeText: bool = True


class ResolveReferenceParam(BaseModel):
    """Contract model for reference resolution."""

    q: str


class GetBookParam(BaseModel):
    """Contract model for a book lookup."""

    book: str


class ListBookChaptersParam(BaseModel):
    """Contract model for a chapter-list lookup."""

    book: str


class GetChapterParam(BaseModel):
    """Contract model for a single-chapter lookup."""

    book: str
    chapter: int


class GetLinkParam(BaseModel):
    """Contract model for a cross-reference link lookup."""

    id: int


class ConnectVersesParam(BaseModel):
    """Contract model for a shortest-path search between two verses."""

    from_verse: str
    to_verse: str
    direction: str = "both"
    minVotes: str = "4"
    maxDepth: int = 6
    translation: str = "kjv"
    includeText: bool = True


class FindRelatedVersesParam(BaseModel):
    """Contract model for a cross-reference traversal."""

    reference: str
    direction: str = "outgoing"
    depth: int = 1
    minVotes: str = "4"
    pattern: str = "VOTE_GREEDY"
    seed: str = ""
    maxNodes: int = 20
    translation: str = "kjv"
    includeText: bool = True


# =============================================================================
# Server & Metadata Tools
# =============================================================================


@mcp.tool(
    tags={"basic", "biblecr"}, annotations=ToolAnnotations(title="Check Server Status", readOnlyHint=True, destructiveHint=False, idempotentHint=True, openWorldHint=False)
)
async def check_server_status(
    ctx: Context = None,
) -> dict[str, Any]:
    """Check connectivity and status of the BibleCR backend."""
    return await get_client().check_health(get_user_token())


@mcp.tool(
    tags={"advanced", "biblecr"}, annotations=ToolAnnotations(title="Get API Metadata", readOnlyHint=True, destructiveHint=False, idempotentHint=True, openWorldHint=False)
)
async def get_api_metadata(
    ctx: Context = None,
) -> dict[str, Any]:
    """Get dataset metadata, defaults, limits and available translations."""
    return await get_client().get_meta(get_user_token())


# =============================================================================
# Books & Chapters Tools
# =============================================================================


@mcp.tool(
    tags={"basic", "biblecr"}, annotations=ToolAnnotations(title="List Books", readOnlyHint=True, destructiveHint=False, idempotentHint=True, openWorldHint=False)
)
async def list_books(
    include_all_fields: bool = False,
    ctx: Context = None,
) -> dict[str, Any]:
    """List the 66 books of the Bible.

    Each book carries a `webUrl` only when full fields are requested.

    Args:
        include_all_fields: Default False (common fields only). Set True for all fields.
    """
    data = await get_client().list_books(
        get_user_token(),
        include_all_fields=include_all_fields if ALLOW_ALL_AGGREGATE else False,
    )
    return {"books": json_to_toon(data["books"])}


@mcp.tool(
    tags={"primary", "biblecr"}, annotations=ToolAnnotations(title="Get Book", readOnlyHint=True, destructiveHint=False, idempotentHint=True, openWorldHint=False)
)
async def get_book(
    book: str,
    ctx: Context = None,
) -> dict[str, Any]:
    """Get one book and its chapter list.

    The book carries a `webUrl` that opens its first chapter.

    Args:
        book: Book name, alias or OSIS book ID, e.g. Genesis, Gen or 1 Corinthians.
    """
    params = GetBookParam(book=book)
    resolved = await get_client().resolve_book(params.book, get_user_token())
    return await get_client().get_book(resolved, get_user_token())


@mcp.tool(
    tags={"primary", "biblecr"}, annotations=ToolAnnotations(title="List Book Chapters", readOnlyHint=True, destructiveHint=False, idempotentHint=True, openWorldHint=False)
)
async def list_book_chapters(
    book: str,
    include_all_fields: bool = False,
    ctx: Context = None,
) -> dict[str, Any]:
    """List the chapters of one book.

    Each chapter carries a `webUrl` only when full fields are requested.

    Args:
        book: Book name, alias or OSIS book ID, e.g. Psalms, Ps or 1 Corinthians.
        include_all_fields: Default False (common fields only). Set True for all fields.
    """
    params = ListBookChaptersParam(book=book)
    resolved = await get_client().resolve_book(params.book, get_user_token())
    data = await get_client().list_book_chapters(
        resolved,
        get_user_token(),
        include_all_fields=include_all_fields if ALLOW_ALL_AGGREGATE else False,
    )
    return {"book": data["book"], "chapters": json_to_toon(data["chapters"])}


@mcp.tool(
    tags={"primary", "biblecr"}, annotations=ToolAnnotations(title="Get Chapter", readOnlyHint=True, destructiveHint=False, idempotentHint=True, openWorldHint=False)
)
async def get_chapter(
    book: str,
    chapter: int,
    ctx: Context = None,
) -> dict[str, Any]:
    """Get one chapter and its verse list.

    The chapter carries a `webUrl` that opens it in the site.

    Args:
        book: Book name, alias or OSIS book ID, e.g. 1 Corinthians, 1Cor or John.
        chapter: Chapter number, starting at 1.
    """
    params = GetChapterParam(book=book, chapter=chapter)
    resolved = await get_client().resolve_book(params.book, get_user_token())
    return await get_client().get_chapter(resolved, params.chapter, get_user_token())


# =============================================================================
# Verses & Search Tools
# =============================================================================


@mcp.tool(
    tags={"basic", "biblecr"}, annotations=ToolAnnotations(title="Get Verse", readOnlyHint=True, destructiveHint=False, idempotentHint=True, openWorldHint=False)
)
async def get_verse(
    reference: str,
    translation: str = "kjv",
    includeText: bool = True,
    include_all_fields: bool = False,
    ctx: Context = None,
) -> dict[str, Any]:
    """Get one verse with its text and cross-reference counts.

    The verse carries a `webUrl` that opens it in the site.

    Args:
        reference: OSIS verse ID (John.3.16) or a human reference (John 3:16).
        translation: Translation ID: bsb, kjv, blivre, luther1912, riveduta1927, or vbl. Defaults to kjv.
        includeText: Whether to include the verse text. Defaults to True.
        include_all_fields: Default False (common fields only). Set True for all fields.
    """
    params = GetVerseParam(
        reference=reference, translation=translation, includeText=includeText
    )
    osis = await get_client().resolve_verse(params.reference, get_user_token())
    return await get_client().get_verse(
        osis,
        get_user_token(),
        translation=params.translation,
        include_text=params.includeText,
        include_all_fields=include_all_fields,
    )


@mcp.tool(
    tags={"basic", "biblecr"}, annotations=ToolAnnotations(title="Search Verses", readOnlyHint=True, destructiveHint=False, idempotentHint=True, openWorldHint=False)
)
async def search_verses(
    q: str,
    translation: str = "kjv",
    limit: int = 20,
    includeText: bool = True,
    include_all_fields: bool = False,
    ctx: Context = None,
) -> dict[str, Any]:
    """Search verse text in one translation.

    Each result carries a `webUrl` that opens that verse in the site.

    Args:
        q: Search keyword or phrase.
        translation: Translation ID: bsb, kjv, blivre, luther1912, riveduta1927, or vbl. Defaults to kjv.
        limit: Maximum number of results, 1 to 100. Defaults to 20.
        includeText: Whether to include matching verse text. Defaults to True.
        include_all_fields: Default False (common fields only). Set True for all fields.
    """
    params = SearchVersesParam(
        q=q, translation=translation, limit=limit, includeText=includeText
    )
    data = await get_client().search_verses(
        params.q,
        get_user_token(),
        translation=params.translation,
        limit=params.limit,
        include_text=params.includeText,
        include_all_fields=include_all_fields if ALLOW_ALL_AGGREGATE else False,
    )
    return {
        "query": data["query"],
        "translation": data["translation"],
        "totalCount": data["totalCount"],
        "returned": data["returned"],
        "verses": json_to_toon(data["verses"]),
    }


@mcp.tool(
    tags={"basic", "biblecr"}, annotations=ToolAnnotations(title="Resolve Reference", readOnlyHint=True, destructiveHint=False, idempotentHint=True, openWorldHint=False)
)
async def resolve_reference(
    q: str,
    ctx: Context = None,
) -> dict[str, Any]:
    """Resolve a human reference such as John 3:16 to OSIS.

    The result carries a `webUrl` that opens the resolved verse or chapter.

    Args:
        q: Human-readable reference, e.g. John 3:16 or Psalm 23.
    """
    params = ResolveReferenceParam(q=q)
    return await get_client().resolve_reference(params.q, get_user_token())


# =============================================================================
# Cross-Reference Tools
# =============================================================================


@mcp.tool(
    tags={"basic", "biblecr"}, annotations=ToolAnnotations(title="Find Related Verses", readOnlyHint=True, destructiveHint=False, idempotentHint=True, openWorldHint=False)
)
async def find_related_verses(
    reference: str,
    direction: str = "outgoing",
    depth: int = 1,
    minVotes: str = "4",
    pattern: str = "VOTE_GREEDY",
    seed: str = "",
    maxNodes: int = 20,
    translation: str = "kjv",
    includeText: bool = True,
    ctx: Context = None,
) -> dict[str, Any]:
    """Find the verses related to one verse through cross-references.

    The starting verse and every returned verse carry a `webUrl` that opens it
    in the site.

    Args:
        reference: OSIS verse ID (John.3.16) or a human reference (John 3:16).
        direction: outgoing, incoming, or both. Defaults to outgoing.
        depth: Number of link hops, 0 to 2. Defaults to 1.
        minVotes: Minimum votes as an integer, or all. Defaults to 4.
        pattern: VOTE_GREEDY or RANDOM. Defaults to VOTE_GREEDY.
        seed: Integer or string seed, used only by RANDOM.
        maxNodes: Maximum returned verses at depth 1 and later, 1 to 10000. Defaults to 20.
        translation: Translation ID: bsb, kjv, blivre, luther1912, riveduta1927, or vbl. Defaults to kjv.
        includeText: Whether to include verse text. Defaults to True.
    """
    params = FindRelatedVersesParam(
        reference=reference,
        direction=direction,
        depth=depth,
        minVotes=minVotes,
        pattern=pattern,
        seed=seed,
        maxNodes=maxNodes,
        translation=translation,
        includeText=includeText,
    )
    osis = await get_client().resolve_verse(params.reference, get_user_token())
    return await get_client().find_related_verses(
        osis,
        get_user_token(),
        direction=params.direction,
        depth=params.depth,
        min_votes=params.minVotes,
        pattern=params.pattern,
        seed=params.seed,
        max_nodes=params.maxNodes,
        translation=params.translation,
        include_text=params.includeText,
    )


@mcp.tool(
    tags={"advanced", "biblecr"}, annotations=ToolAnnotations(title="Visualize Related Verses", readOnlyHint=True, destructiveHint=False, idempotentHint=True, openWorldHint=False)
)
async def visualize_related_verses(
    reference: str,
    direction: str = "outgoing",
    depth: int = 1,
    minVotes: str = "4",
    pattern: str = "VOTE_GREEDY",
    seed: str = "",
    maxNodes: int = 20,
    translation: str = "kjv",
    includeText: bool = True,
    ctx: Context = None,
) -> dict[str, Any]:
    """Render the verses related to one verse as a Mermaid diagram.

    Takes the same arguments as `find_related_verses` and returns Mermaid
    source (a `flowchart LR`) plus node and edge counts. Vertices are labelled
    with their reference and link to their page, and edges are labelled with
    their vote count. RANDOM traversals are reproducible: pass back the
    `randomSeed` that `find_related_verses` or this tool's `stats` returned.

    Args:
        reference: OSIS verse ID (John.3.16) or a human reference (John 3:16).
        direction: outgoing, incoming, or both. Defaults to outgoing.
        depth: Number of link hops, 0 to 2. Defaults to 1.
        minVotes: Minimum votes as an integer, or all. Defaults to 4.
        pattern: VOTE_GREEDY or RANDOM. Defaults to VOTE_GREEDY.
        seed: Integer or string seed, used only by RANDOM.
        maxNodes: Maximum returned verses at depth 1 and later, 1 to 10000. Defaults to 20.
        translation: Translation ID used for the node tooltips. Defaults to kjv.
        includeText: Whether node tooltips carry the verse text. Defaults to True.
    """
    params = FindRelatedVersesParam(
        reference=reference,
        direction=direction,
        depth=depth,
        minVotes=minVotes,
        pattern=pattern,
        seed=seed,
        maxNodes=maxNodes,
        translation=translation,
        includeText=includeText,
    )
    osis = await get_client().resolve_verse(params.reference, get_user_token())
    data = await get_client().find_related_verses(
        osis,
        get_user_token(),
        direction=params.direction,
        depth=params.depth,
        min_votes=params.minVotes,
        pattern=params.pattern,
        seed=params.seed,
        max_nodes=params.maxNodes,
        translation=params.translation,
        include_text=params.includeText,
    )
    diagram = to_mermaid(data)
    return {
        "mermaid": diagram["mermaid"],
        "stats": {
            "nodes": diagram["nodes"],
            "edges": diagram["edges"],
            "truncated": data.get("truncated"),
            "truncatedAtDepth": data.get("truncatedAtDepth"),
            "randomSeed": data.get("randomSeed"),
        },
    }


@mcp.tool(
    tags={"advanced", "biblecr"}, annotations=ToolAnnotations(title="Connect Verses", readOnlyHint=True, destructiveHint=False, idempotentHint=True, openWorldHint=False)
)
async def connect_verses(
    from_verse: str,
    to_verse: str,
    direction: str = "both",
    minVotes: str = "4",
    maxDepth: int = 6,
    translation: str = "kjv",
    includeText: bool = True,
    include_all_fields: bool = False,
    ctx: Context = None,
) -> dict[str, Any]:
    """Find the shortest chain of cross-references between two verses.

    The verses come back in order (`verses`) with the link used at each step
    (`links`); `hops` is the number of links. When the pair has no path within
    `maxDepth`, `found` is false and `message` says so. Every verse carries a
    `webUrl`.

    Args:
        from_verse: OSIS verse ID (John.3.16) or a human reference (John 3:16).
        to_verse: OSIS verse ID (Rom.5.8) or a human reference (Romans 5:8).
        direction: both (a link is an edge either way) or outgoing (follow each link forward). Defaults to both.
        minVotes: Minimum votes as an integer, or all. Defaults to 4.
        maxDepth: Maximum links between the two verses, 0 to 12. Defaults to 6.
        translation: Translation ID: bsb, kjv, blivre, luther1912, riveduta1927, or vbl. Defaults to kjv.
        includeText: Whether to include verse text. Defaults to True.
        include_all_fields: Default False (common fields only). Set True for all fields.
    """
    params = ConnectVersesParam(
        from_verse=from_verse,
        to_verse=to_verse,
        direction=direction,
        minVotes=minVotes,
        maxDepth=maxDepth,
        translation=translation,
        includeText=includeText,
    )
    from_osis = await get_client().resolve_verse(params.from_verse, get_user_token())
    to_osis = await get_client().resolve_verse(params.to_verse, get_user_token())
    return await get_client().connect_verses(
        from_osis,
        to_osis,
        get_user_token(),
        direction=params.direction,
        min_votes=params.minVotes,
        max_depth=params.maxDepth,
        translation=params.translation,
        include_text=params.includeText,
        include_all_fields=include_all_fields,
    )


@mcp.tool(
    tags={"advanced", "biblecr"}, annotations=ToolAnnotations(title="Visualize Connected Verses", readOnlyHint=True, destructiveHint=False, idempotentHint=True, openWorldHint=False)
)
async def visualize_connected_verses(
    from_verse: str,
    to_verse: str,
    direction: str = "both",
    minVotes: str = "4",
    maxDepth: int = 6,
    translation: str = "kjv",
    includeText: bool = True,
    ctx: Context = None,
) -> dict[str, Any]:
    """Render the shortest chain between two verses as a Mermaid diagram.

    Takes the same arguments as `connect_verses` and returns Mermaid source (a
    `flowchart LR`) with both ends styled, every node linked to its page, and
    one arrow per hop labelled with the link's votes. When no path exists
    within `maxDepth`, `found` is false and `mermaid` is null.

    Args:
        from_verse: OSIS verse ID (John.3.16) or a human reference (John 3:16).
        to_verse: OSIS verse ID (Rom.5.8) or a human reference (Romans 5:8).
        direction: both (a link is an edge either way) or outgoing (follow each link forward). Defaults to both.
        minVotes: Minimum votes as an integer, or all. Defaults to 4.
        maxDepth: Maximum links between the two verses, 0 to 12. Defaults to 6.
        translation: Translation ID used for the node tooltips. Defaults to kjv.
        includeText: Whether node tooltips carry the verse text. Defaults to True.
    """
    params = ConnectVersesParam(
        from_verse=from_verse,
        to_verse=to_verse,
        direction=direction,
        minVotes=minVotes,
        maxDepth=maxDepth,
        translation=translation,
        includeText=includeText,
    )
    from_osis = await get_client().resolve_verse(params.from_verse, get_user_token())
    to_osis = await get_client().resolve_verse(params.to_verse, get_user_token())
    data = await get_client().connect_verses(
        from_osis,
        to_osis,
        get_user_token(),
        direction=params.direction,
        min_votes=params.minVotes,
        max_depth=params.maxDepth,
        translation=params.translation,
        include_text=params.includeText,
        include_all_fields=True,
    )
    diagram = path_to_mermaid(data)
    return {
        "found": data.get("found") is True,
        "mermaid": diagram["mermaid"],
        "message": data.get("message"),
        "stats": {
            "nodes": diagram["nodes"],
            "edges": diagram["edges"],
            "hops": data.get("hops"),
        },
    }


@mcp.tool(
    tags={"primary", "biblecr"}, annotations=ToolAnnotations(title="Get Link", readOnlyHint=True, destructiveHint=False, idempotentHint=True, openWorldHint=False)
)
async def get_link(
    id: int,
    include_all_fields: bool = False,
    ctx: Context = None,
) -> dict[str, Any]:
    """Get one cross-reference link by ID.

    The link carries `fromWebUrl` and `targetWebUrl`, so either end can be opened.

    Args:
        id: Cross-reference link ID.
        include_all_fields: Default False (common fields only). Set True for all fields.
    """
    params = GetLinkParam(id=id)
    return await get_client().get_link(
        params.id, get_user_token(), include_all_fields=include_all_fields
    )


@mcp.tool(
    tags={"advanced", "biblecr"}, annotations=ToolAnnotations(title="Get Cross Reference Stats", readOnlyHint=True, destructiveHint=False, idempotentHint=True, openWorldHint=False)
)
async def get_cross_reference_stats(
    include_all_fields: bool = False,
    ctx: Context = None,
) -> dict[str, Any]:
    """Get precomputed cross-reference statistics.

    Args:
        include_all_fields: Default False (common fields only). Set True for all fields.
    """
    return await get_client().get_stats(
        get_user_token(), include_all_fields=include_all_fields
    )


# =============================================================================
# Entry Point
# =============================================================================


def main():
    """Run the MCP server."""
    if not os.getenv("BIBLECR_BASE_URL"):
        print("ERROR: BIBLECR_BASE_URL environment variable is required", file=sys.stderr)
        print("Example: export BIBLECR_BASE_URL=http://biblecr-api:3000", file=sys.stderr)
        sys.exit(1)

    port_env = os.getenv("MCP_SERVER_PORT")
    if not port_env:
        print("ERROR: MCP_SERVER_PORT environment variable is required", file=sys.stderr)
        print("Example: export MCP_SERVER_PORT=6091", file=sys.stderr)
        sys.exit(1)

    host = "0.0.0.0"
    port = int(port_env)
    path = "/mcp"
    if IS_STATEFUL:
        app = mcp.http_app(path=path, json_response=True)
    else:
        app = mcp.http_app(path=path, json_response=True, stateless_http=True)
    app = AuthMiddleware(app)
    print(f"Starting BibleCR MCP server on http://{host}:{port}{path}")
    import uvicorn

    uvicorn.run(app, host=host, port=port)


if __name__ == "__main__":
    main()
