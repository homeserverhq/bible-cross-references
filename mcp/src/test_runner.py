"""
End-to-end test harness for BibleCR MCP Server.

Flat unconditional execution — zero conditional branching at the orchestration
level, zero exception handling. Every test runs every time. Connects via
Streamable HTTP (JSON-RPC POST), tests all tools, and prints a Markdown report
to stdout.

The BibleCR API is read-only, so the generic CRUD and leak-detection phases are
replaced with read-only integration phases and a final read-only surface check.
"""

import asyncio
import json
import os
import sys
import time
import uuid
from typing import Any, Optional

import httpx
from toon_mcp import toon_to_json

MCP_SERVER_PORT = os.environ.get("MCP_SERVER_PORT", "6091")
API_KEY = os.environ.get("API_KEY", "")
# Defaults to localhost for a locally run server; set MCP_URL when the server
# runs in a container that is reachable by name instead of a published port.
MCP_URL = os.environ.get("MCP_URL", f"http://localhost:{MCP_SERVER_PORT}/mcp")

# The address readers can open, as the server was configured with it: links in responses are
# built from the same value. Set BIBLECR_WEB_VIEW=threads when the server under test opens the
# reading view instead of the default graph view.
PUBLIC_URL = os.environ.get("BIBLECR_PUBLIC_URL", "").rstrip("/")
WEB_VIEW = (
    "threads"
    if os.environ.get("BIBLECR_WEB_VIEW", "").strip().lower() == "threads"
    else "graph"
)

if not PUBLIC_URL:
    raise SystemExit(
        "BIBLECR_PUBLIC_URL must be set to the same value the server was given, so the "
        "harness can check the links it returns."
    )


def web_url(osis: str, translation: str = "kjv") -> str:
    """The link a response should carry for one verse or chapter."""
    page = "threads/" if WEB_VIEW == "threads" else ""
    url = f"{PUBLIC_URL}/{page}?ref={osis}"
    return url if translation == "kjv" else f"{url}&t={translation}"


# MCP_HEADERS contains ONLY the Authorization header.
# Content-Type and Accept are added inside MCPSession.__init__.
MCP_HEADERS = {
    "Authorization": f"Bearer {API_KEY}",
}

rid = uuid.uuid4().hex[:8]

results: list[dict[str, Any]] = []
store: dict[str, Any] = {}

EXPECTED_TOOLS = {
    "check_server_status",
    "get_api_metadata",
    "list_books",
    "get_book",
    "list_book_chapters",
    "get_chapter",
    "get_verse",
    "search_verses",
    "resolve_reference",
    "find_related_verses",
    "visualize_related_verses",
    "connect_verses",
    "visualize_connected_verses",
    "get_link",
    "get_cross_reference_stats",
}


class MCPSession:
    """MCP Streamable HTTP client using JSON-RPC over HTTP POST (async, stateful)."""

    def __init__(self, url: str, headers: dict[str, str]):
        self.url = url
        self.base_headers = {
            **headers,
            "Content-Type": "application/json",
            "Accept": "application/json, text/event-stream",
        }
        self.session_headers = dict(self.base_headers)
        self.client = httpx.AsyncClient(timeout=120.0)
        self._request_id = 0
        self._session_id: Optional[str] = None

    async def __aenter__(self):
        await self._initialize()
        return self

    async def __aexit__(self, *args):
        await self.client.aclose()

    @staticmethod
    def _parse_sse(body: str) -> list[dict]:
        """Parse a text/event-stream body into a list of JSON event payloads."""
        messages: list[dict] = []
        data_buf: list[str] = []
        for line in body.splitlines():
            if line.startswith("data: "):
                data_buf.append(line[6:])
            elif line.startswith("data:"):
                data_buf.append(line[5:])
            elif line == "" and data_buf:
                try:
                    messages.append(json.loads("".join(data_buf)))
                except json.JSONDecodeError:
                    pass
                data_buf = []
        if data_buf:
            try:
                messages.append(json.loads("".join(data_buf)))
            except json.JSONDecodeError:
                pass
        return messages

    async def _send_notification(self, method: str, params: dict | None = None) -> None:
        payload = {"jsonrpc": "2.0", "method": method}
        if params:
            payload["params"] = params
        response = await self.client.post(
            self.url, headers=self.session_headers, json=payload
        )
        if response.status_code not in (200, 202):
            response.raise_for_status()

    async def _send(self, method: str, params: dict | None = None) -> dict:
        self._request_id += 1
        payload = {"jsonrpc": "2.0", "id": self._request_id, "method": method}
        if params:
            payload["params"] = params
        response = await self.client.post(
            self.url, headers=self.session_headers, json=payload
        )
        if response.status_code == 202:
            return {}
        response.raise_for_status()

        sid = response.headers.get("mcp-session-id")
        if sid:
            self._session_id = sid
            self.session_headers = {**self.base_headers, "mcp-session-id": sid}

        content_type = response.headers.get("content-type", "")
        if "text/event-stream" in content_type:
            messages = self._parse_sse(response.text)
            data = messages[0] if messages else {}
        else:
            data = response.json()

        if isinstance(data, list):
            data = data[0]
        if isinstance(data, dict) and "error" in data:
            raise Exception(f"JSON-RPC error: {data['error']}")
        return data.get("result", {})

    async def _initialize(self) -> dict:
        result = await self._send(
            "initialize",
            {
                "protocolVersion": "2024-11-05",
                "capabilities": {},
                "clientInfo": {
                    "name": "biblecr-test-runner",
                    "version": "1.0",
                },
            },
        )
        await self._send_notification("notifications/initialized")
        return result

    async def list_tools(self) -> list[dict]:
        result = await self._send("tools/list")
        return result.get("tools", result)

    async def call_tool(self, name: str, arguments: dict | None = None) -> dict:
        params = {"name": name}
        if arguments:
            params["arguments"] = arguments
        return await self._send("tools/call", params)


def log(msg: str) -> None:
    print(msg, file=sys.stderr)


def is_error(result: dict[str, Any]) -> Optional[str]:
    """Check if an MCP tool response contains an error. Returns error string or None."""
    if "error" in result:
        err = result["error"]
        return err.get("message", str(err))
    if result.get("isError"):
        content = result.get("content", [])
        for c in content:
            if c.get("type") == "text":
                txt = c["text"]
                if txt.startswith("Error calling tool"):
                    return txt.split(":", 1)[1].strip() if ":" in txt else txt
                try:
                    data = json.loads(txt)
                except json.JSONDecodeError:
                    return txt
                if isinstance(data, dict):
                    return data.get("error", txt)
    return None


def extract_content(result: dict[str, Any]) -> Any:
    """Extract the parsed JSON content from an MCP tool response."""
    if result.get("isError"):
        return {}
    content = result.get("content", [])
    for c in content:
        if c.get("type") == "text":
            try:
                return json.loads(c["text"])
            except json.JSONDecodeError:
                return c["text"]
    return result.get("_meta", {})


async def run_test(
    session: MCPSession,
    label: str,
    tool: str,
    params: dict[str, Any] = None,
    check=None,
) -> bool:
    """Run one MCP tool test. A check may return a failure reason or None."""
    if params is None:
        params = {}
    result = await session.call_tool(tool, params)
    err = is_error(result)
    if err:
        results.append(
            {"label": label, "tool": tool, "status": "FAILED", "reason": err}
        )
        log(f"  FAIL {label}: {err}")
        return False
    data = extract_content(result)
    if check is not None:
        problem = check(data)
        if problem:
            results.append(
                {"label": label, "tool": tool, "status": "FAILED", "reason": problem}
            )
            log(f"  FAIL {label}: {problem}")
            return False
    results.append({"label": label, "tool": tool, "status": "PASSED", "data": data})
    log(f"  PASS {label}")
    return True


async def run_test_with_store(
    session: MCPSession,
    label: str,
    tool: str,
    params: dict[str, Any] = None,
    store_key: str = None,
    check=None,
) -> bool:
    """Like run_test, but stores the parsed response in the global store dict."""
    ok = await run_test(session, label, tool, params, check=check)
    if ok and store_key:
        for entry in reversed(results):
            if entry["label"] == label and entry["status"] == "PASSED":
                store[store_key] = entry.get("data")
                break
    return ok


async def run_test_expect_error(
    session: MCPSession,
    label: str,
    tool: str,
    params: dict[str, Any],
    expected: str,
) -> bool:
    """Run a tool expecting a backend error containing the given substring."""
    result = await session.call_tool(tool, params)
    err = is_error(result)
    if err is None:
        results.append(
            {
                "label": label,
                "tool": tool,
                "status": "FAILED",
                "reason": f"expected an error containing '{expected}', got success",
            }
        )
        log(f"  FAIL {label}: expected an error containing '{expected}'")
        return False
    if expected.lower() not in err.lower():
        results.append(
            {
                "label": label,
                "tool": tool,
                "status": "FAILED",
                "reason": f"expected '{expected}', got: {err}",
            }
        )
        log(f"  FAIL {label}: expected '{expected}', got: {err}")
        return False
    results.append({"label": label, "tool": tool, "status": "PASSED", "data": err})
    log(f"  PASS {label}")
    return True


def get_list_items(data: Any) -> list[dict[str, Any]]:
    """Decode a TOON-encoded list response into a Python list."""
    if isinstance(data, dict):
        for key in (
            "items",
            "results",
            "rows",
            "tree",
            "books",
            "chapters",
            "verses",
        ):
            if key in data:
                val = data[key]
                if isinstance(val, list):
                    return val
                if isinstance(val, str):
                    try:
                        parsed = toon_to_json(val)
                    except Exception:
                        return []
                    if isinstance(parsed, list):
                        return parsed
                    if isinstance(parsed, dict):
                        for inner in ("items", "results", "rows", "books", "chapters", "verses"):
                            if inner in parsed and isinstance(parsed[inner], list):
                                return parsed[inner]
        return []
    if isinstance(data, list):
        return data
    return []


def pick_link_id() -> Optional[int]:
    """Extract the first link ID from the stored traversal response."""
    data = store.get("traverse")
    if isinstance(data, dict):
        links = data.get("links", [])
        if isinstance(links, list) and links:
            value = links[0].get("id")
            if isinstance(value, int):
                return value
    return None


# =============================================================================
# Response checks
# =============================================================================


def check_health(data: Any) -> Optional[str]:
    if not isinstance(data, dict):
        return "expected a dict"
    if data.get("status") != "ok":
        return f"unexpected status: {data.get('status')}"
    return None


def check_meta(data: Any) -> Optional[str]:
    if not isinstance(data, dict):
        return "expected a dict"
    for key in ("defaults", "limits", "translations"):
        if key not in data:
            return f"missing {key}"
    return None


def check_record_web_url(
    record: Any, osis: str, translation: str = "kjv"
) -> Optional[str]:
    """Check one record's link against what the server should have built."""
    if not isinstance(record, dict):
        return "expected a dict record"
    expected = web_url(osis, translation)
    actual = record.get("webUrl")
    if actual != expected:
        return f"webUrl: expected {expected}, got {actual}"
    return None


def check_no_web_url(record: Any) -> Optional[str]:
    """Common-mode records must not carry a link."""
    if not isinstance(record, dict):
        return "expected a dict record"
    if "webUrl" in record:
        return "common record unexpectedly includes webUrl"
    return None


def check_books_common(data: Any) -> Optional[str]:
    books = get_list_items(data)
    if not books:
        return "no books returned"
    first = books[0]
    if "id" not in first or "name" not in first:
        return "book is missing id or name"
    if "ordinal" in first:
        return "common book unexpectedly includes ordinal"
    return check_no_web_url(first)


def check_books_full(data: Any) -> Optional[str]:
    books = get_list_items(data)
    if not books:
        return "no books returned"
    if "ordinal" not in books[0]:
        return "full book is missing ordinal"
    return None


def check_book(data: Any) -> Optional[str]:
    if not isinstance(data, dict):
        return "expected a dict"
    book = data.get("book")
    if not isinstance(book, dict):
        return "missing book"
    if book.get("id") != "Gen":
        return f"expected Gen, got {book.get('id')}"
    if not book.get("chapters"):
        return "book has no chapters"
    return check_record_web_url(book, "Gen.1")


def check_chapters_common(data: Any) -> Optional[str]:
    chapters = get_list_items(data)
    if not chapters:
        return "no chapters returned"
    if data.get("book") != "Ps":
        return f"expected Ps, got {data.get('book')}"
    if "range" in chapters[0]:
        return "common chapter unexpectedly includes range"
    return check_no_web_url(chapters[0])


def check_chapters_full(data: Any) -> Optional[str]:
    chapters = get_list_items(data)
    if not chapters:
        return "no chapters returned"
    if data.get("book") != "Ps":
        return f"expected Ps, got {data.get('book')}"
    if "range" not in chapters[0]:
        return "full chapter is missing range"
    return check_record_web_url(chapters[0], "Ps.1")


def check_chapter(data: Any) -> Optional[str]:
    if not isinstance(data, dict):
        return "expected a dict"
    chapter = data.get("chapter")
    if not isinstance(chapter, dict):
        return "missing chapter"
    if chapter.get("book") != "1Cor":
        return f"expected 1Cor, got {chapter.get('book')}"
    if chapter.get("chapter") != 13:
        return f"expected chapter 13, got {chapter.get('chapter')}"
    if not chapter.get("verses"):
        return "chapter has no verses"
    return check_record_web_url(chapter, "1Cor.13")


def check_verse_common(data: Any) -> Optional[str]:
    if not isinstance(data, dict):
        return "expected a dict"
    verse = data.get("verse")
    if not isinstance(verse, dict):
        return "missing verse"
    if verse.get("osis") != "John.3.16":
        return f"expected John.3.16, got {verse.get('osis')}"
    if not verse.get("text"):
        return "common verse is missing text"
    if "verseIndex" in verse:
        return "common verse unexpectedly includes verseIndex"
    return check_record_web_url(verse, "John.3.16")


def check_verse_full(data: Any) -> Optional[str]:
    if not isinstance(data, dict):
        return "expected a dict"
    verse = data.get("verse")
    if not isinstance(verse, dict):
        return "missing verse"
    if verse.get("osis") != "John.3.16":
        return f"expected John.3.16, got {verse.get('osis')}"
    if "verseIndex" not in verse:
        return "full verse is missing verseIndex"
    return check_record_web_url(verse, "John.3.16")


def check_verse_translation(data: Any) -> Optional[str]:
    if not isinstance(data, dict):
        return "expected a dict"
    verse = data.get("verse")
    if not isinstance(verse, dict):
        return "missing verse"
    return check_record_web_url(verse, "John.3.16", "bsb")


def check_resolve_verse(data: Any) -> Optional[str]:
    if not isinstance(data, dict):
        return "expected a dict"
    result = data.get("result")
    if not isinstance(result, dict):
        return "missing result"
    if result.get("kind") != "verse":
        return f"expected verse, got {result.get('kind')}"
    if result.get("osis") != "John.3.16":
        return f"expected John.3.16, got {result.get('osis')}"
    return check_record_web_url(result, "John.3.16")


def check_resolve_chapter(data: Any) -> Optional[str]:
    if not isinstance(data, dict):
        return "expected a dict"
    result = data.get("result")
    if not isinstance(result, dict):
        return "missing result"
    if result.get("kind") != "chapter":
        return f"expected chapter, got {result.get('kind')}"
    if result.get("osis") != "Ps.23":
        return f"expected Ps.23, got {result.get('osis')}"
    return check_record_web_url(result, "Ps.23")


def check_search_common(data: Any) -> Optional[str]:
    verses = get_list_items(data)
    if not verses:
        return "no verses returned"
    if not verses[0].get("text"):
        return "common search result is missing text"
    if "verseIndex" in verses[0]:
        return "common search result unexpectedly includes verseIndex"
    return check_search_urls(verses)


def check_search_full(data: Any) -> Optional[str]:
    verses = get_list_items(data)
    if not verses:
        return "no verses returned"
    if "verseIndex" not in verses[0]:
        return "full search result is missing verseIndex"
    return check_search_urls(verses)


def check_search_urls(verses: list[dict[str, Any]]) -> Optional[str]:
    for verse in verses:
        problem = check_record_web_url(verse, str(verse.get("osis")))
        if problem:
            return problem
    return None


def check_related(data: Any) -> Optional[str]:
    if not isinstance(data, dict):
        return "expected a dict"
    levels = data.get("levels")
    if not isinstance(levels, list) or not levels:
        return "missing levels"
    stats = data.get("stats")
    if not isinstance(stats, dict) or stats.get("returnedVerses", 0) < 1:
        return "traversal returned no verses"
    root = data.get("root")
    problem = check_record_web_url(root, "John.3.16")
    if problem:
        return problem
    for level in levels:
        for verse in level.get("verses", []):
            problem = check_record_web_url(verse, str(verse.get("osis")))
            if problem:
                return problem
    return None


def check_related_human(data: Any) -> Optional[str]:
    problem = check_related(data)
    if problem:
        return problem
    query = data.get("query")
    if not isinstance(query, dict) or query.get("osis") != "John.3.16":
        return f"expected query.osis John.3.16, got {query}"
    return None


def check_related_random(data: Any) -> Optional[str]:
    problem = check_related(data)
    if problem:
        return problem
    if data.get("randomSeed") is None:
        return "RANDOM traversal did not return randomSeed"
    return None


def check_mermaid(data: Any) -> Optional[str]:
    if not isinstance(data, dict):
        return "expected a dict"
    mermaid = data.get("mermaid")
    stats = data.get("stats")
    if not isinstance(mermaid, str) or not mermaid.startswith("flowchart LR"):
        return "missing Mermaid flowchart"
    if not isinstance(stats, dict):
        return "missing stats"
    nodes = stats.get("nodes")
    edges = stats.get("edges")
    if not isinstance(nodes, int) or nodes < 2:
        return f"expected at least two nodes, got {nodes}"
    if not isinstance(edges, int) or edges < 1:
        return f"expected at least one edge, got {edges}"
    if mermaid.count("-->") != edges:
        return f"expected {edges} edges in the diagram, found {mermaid.count('-->')}"
    if '["John 3:16"]' not in mermaid:
        return "root node is missing"
    if "classDef root" not in mermaid:
        return "root node is not styled"
    if "click " not in mermaid:
        return "no clickable links"
    if "https://bible.example.org/?ref=John.3.16" not in mermaid:
        return "root link is missing"
    return None


def check_mermaid_repeat(data: Any) -> Optional[str]:
    previous = store.get("mermaid")
    if not isinstance(previous, dict):
        return "no stored diagram to compare with"
    if data.get("mermaid") != previous.get("mermaid"):
        return "the same seed produced a different diagram"
    return None


def check_mermaid_single(data: Any) -> Optional[str]:
    if not isinstance(data, dict):
        return "expected a dict"
    mermaid = data.get("mermaid")
    stats = data.get("stats")
    if not isinstance(mermaid, str) or not isinstance(stats, dict):
        return "missing Mermaid source or stats"
    if stats.get("nodes") != 1 or stats.get("edges") != 0:
        return f"expected one node and no edges, got {stats}"
    if "-->" in mermaid:
        return "a single-verse diagram should have no edges"
    if '["John 3:16"]' not in mermaid:
        return "root node is missing"
    return None


def check_connected_mermaid(data: Any) -> Optional[str]:
    if not isinstance(data, dict):
        return "expected a dict"
    if data.get("found") is not True:
        return f"expected found=true, got {data.get('found')}"
    mermaid = data.get("mermaid")
    stats = data.get("stats")
    if not isinstance(mermaid, str) or not mermaid.startswith("flowchart LR"):
        return "missing Mermaid flowchart"
    if not isinstance(stats, dict):
        return "missing stats"
    if stats.get("nodes") != 2 or stats.get("edges") != 1 or stats.get("hops") != 1:
        return f"unexpected stats: {stats}"
    if mermaid.count("-->") != 1:
        return f"expected one arrow, found {mermaid.count('-->')}"
    if '["John 3:16"]' not in mermaid or '["Romans 5:8"]' not in mermaid:
        return "path endpoints are missing from the diagram"
    if "classDef start" not in mermaid or "classDef goal" not in mermaid:
        return "the endpoints are not styled"
    if "https://bible.example.org/?ref=John.3.16" not in mermaid:
        return "start link is missing"
    if "https://bible.example.org/?ref=Rom.5.8" not in mermaid:
        return "goal link is missing"
    return None


def check_connected_mermaid_single(data: Any) -> Optional[str]:
    if not isinstance(data, dict):
        return "expected a dict"
    mermaid = data.get("mermaid")
    stats = data.get("stats")
    if not isinstance(mermaid, str) or not isinstance(stats, dict):
        return "missing Mermaid source or stats"
    if stats.get("nodes") != 1 or stats.get("edges") != 0 or stats.get("hops") != 0:
        return f"unexpected stats: {stats}"
    if "-->" in mermaid:
        return "a zero-hop diagram should have no arrows"
    return None


def check_connected_mermaid_missing(data: Any) -> Optional[str]:
    if not isinstance(data, dict):
        return "expected a dict"
    if data.get("found") is not False:
        return f"expected found=false, got {data.get('found')}"
    if data.get("mermaid") is not None:
        return "a missing path should not return a diagram"
    message = data.get("message")
    if not isinstance(message, str) or "No path within 0 links" not in message:
        return f"unexpected message: {message}"
    if data.get("stats", {}).get("nodes") != 0:
        return "a missing path should have no nodes"
    return None


def check_connect(data: Any) -> Optional[str]:
    if not isinstance(data, dict):
        return "expected a dict"
    if data.get("found") is not True:
        return f"expected a found path, got {data.get('found')}"
    hops = data.get("hops")
    if not isinstance(hops, int) or hops < 1:
        return f"expected at least one hop, got {hops}"
    verses = data.get("verses")
    links = data.get("links")
    if not isinstance(verses, list) or not isinstance(links, list):
        return "missing verses or links"
    if len(verses) != hops + 1:
        return f"expected {hops + 1} verses for {hops} hops, got {len(verses)}"
    if len(links) != hops:
        return f"expected {hops} links, got {len(links)}"
    if verses[0].get("osis") != "John.3.16" or verses[-1].get("osis") != "Rom.5.8":
        return f"unexpected endpoints: {verses[0].get('osis')} -> {verses[-1].get('osis')}"
    for offset, verse in enumerate(verses):
        problem = check_record_web_url(verse, str(verse.get("osis")))
        if problem:
            return problem
        if offset < len(links) and links[offset].get("step") != offset:
            return f"link {offset} reports step {links[offset].get('step')}"
    return None


def check_connect_same(data: Any) -> Optional[str]:
    if not isinstance(data, dict):
        return "expected a dict"
    if data.get("found") is not True or data.get("hops") != 0:
        return f"expected a zero-hop path, got found={data.get('found')} hops={data.get('hops')}"
    verses = data.get("verses")
    if not isinstance(verses, list) or len(verses) != 1:
        return f"expected one verse, got {verses}"
    if data.get("links") != []:
        return f"expected no links, got {data.get('links')}"
    return check_record_web_url(verses[0], "John.3.16")


def check_connect_missing(data: Any) -> Optional[str]:
    if not isinstance(data, dict):
        return "expected a dict"
    if data.get("found") is not False:
        return f"expected found=false, got {data.get('found')}"
    if data.get("hops") is not None:
        return f"expected null hops, got {data.get('hops')}"
    if data.get("verses") != [] or data.get("links") != []:
        return "expected empty verses and links"
    message = data.get("message")
    if not isinstance(message, str) or "No path within 0 links" not in message:
        return f"unexpected message: {message}"
    return None


def check_link_common(data: Any) -> Optional[str]:
    if not isinstance(data, dict):
        return "expected a dict"
    link = data.get("link")
    if not isinstance(link, dict):
        return "missing link"
    if "targetStart" in link:
        return "common link unexpectedly includes targetStart"
    if "id" not in link or "from" not in link or "target" not in link:
        return "common link is missing id, from or target"
    return check_link_urls(link)


def check_link_full(data: Any) -> Optional[str]:
    if not isinstance(data, dict):
        return "expected a dict"
    link = data.get("link")
    if not isinstance(link, dict):
        return "missing link"
    if "targetStart" not in link:
        return "full link is missing targetStart"
    return check_link_urls(link)


def check_link_urls(link: dict[str, Any]) -> Optional[str]:
    """Both ends carry a link; a range link opens on its first target verse."""
    problem = check_record_web_url({"webUrl": link.get("fromWebUrl")}, str(link.get("from")))
    if problem:
        return f"from {problem}"
    target = link.get("targetStart") or str(link.get("target", "")).split("-", 1)[0]
    problem = check_record_web_url({"webUrl": link.get("targetWebUrl")}, str(target))
    if problem:
        return f"target {problem}"
    return None


def check_stats_common(data: Any) -> Optional[str]:
    if not isinstance(data, dict):
        return "expected a dict"
    stats = data.get("stats")
    if not isinstance(stats, dict):
        return "missing stats"
    if "linkCount" not in stats:
        return "common stats is missing linkCount"
    if "books" in stats:
        return "common stats unexpectedly includes books"
    return None


def check_stats_full(data: Any) -> Optional[str]:
    if not isinstance(data, dict):
        return "expected a dict"
    stats = data.get("stats")
    if not isinstance(stats, dict):
        return "missing stats"
    if "books" not in stats:
        return "full stats is missing books"
    return None


# =============================================================================
# Final surface check (replaces leak detection for a read-only API)
# =============================================================================


def run_readonly_surface_check(tools_list: list[dict]) -> None:
    """Assert that the server exposes only read-only tools with safe annotations."""
    tool_names = {tool["name"] for tool in tools_list}

    if tool_names == EXPECTED_TOOLS:
        results.append(
            {
                "label": "F0 tool inventory",
                "tool": "tools/list",
                "status": "PASSED",
                "data": {"count": len(tool_names)},
            }
        )
        log("  PASS F0 tool inventory")
    else:
        missing = sorted(EXPECTED_TOOLS - tool_names)
        extra = sorted(tool_names - EXPECTED_TOOLS)
        results.append(
            {
                "label": "F0 tool inventory",
                "tool": "tools/list",
                "status": "FAILED",
                "reason": f"missing={missing} extra={extra}",
            }
        )
        log(f"  FAIL F0 tool inventory: missing={missing} extra={extra}")

    mutating = sorted(
        name
        for name in tool_names
        if name.startswith(("create_", "update_", "delete_", "upload_", "remove_"))
    )
    if mutating:
        results.append(
            {
                "label": "F1 read-only surface",
                "tool": "tools/list",
                "status": "FAILED",
                "reason": f"mutating tools found: {mutating}",
            }
        )
        log(f"  FAIL F1 read-only surface: {mutating}")
    else:
        results.append(
            {
                "label": "F1 read-only surface",
                "tool": "tools/list",
                "status": "PASSED",
                "data": {"mutating": 0},
            }
        )
        log("  PASS F1 read-only surface")

    unsafe = []
    for tool in tools_list:
        annotations = tool.get("annotations") or {}
        if annotations.get("readOnlyHint") is not True:
            unsafe.append(tool["name"])
    if unsafe:
        results.append(
            {
                "label": "F2 read-only annotations",
                "tool": "tools/list",
                "status": "FAILED",
                "reason": f"tools without readOnlyHint=True: {unsafe}",
            }
        )
        log(f"  FAIL F2 read-only annotations: {unsafe}")
    else:
        results.append(
            {
                "label": "F2 read-only annotations",
                "tool": "tools/list",
                "status": "PASSED",
                "data": {"annotated": len(tools_list)},
            }
        )
        log("  PASS F2 read-only annotations")


# =============================================================================
# Main test runner
# =============================================================================


async def main():
    print("# Test Report — BibleCR MCP Server")
    print(f"\n**Date**: {time.strftime('%Y-%m-%d %H:%M UTC', time.gmtime())}")
    print(f"**Server**: {MCP_URL}")
    print(f"**Public URL**: {PUBLIC_URL} ({WEB_VIEW} view)")
    print(f"**Run ID**: {rid}")
    print()

    async with MCPSession(MCP_URL, MCP_HEADERS) as session:
        # ------------------------------------------------------------------
        # Phase 0: Session Init & Tool Discovery
        # ------------------------------------------------------------------
        log("\n=== Phase 0: Session Init & Tool Discovery ===")
        tools_list = await session.list_tools()
        tool_names = [t["name"] for t in tools_list]
        print(f"**Discovered**: {len(tool_names)} tools")
        log(f"Tools: {', '.join(sorted(tool_names))}")
        if tools_list:
            log(f"First tool annotations: {json.dumps(tools_list[0].get('annotations'))}")

        # ------------------------------------------------------------------
        # Phase 1: Status / Metadata
        # ------------------------------------------------------------------
        log("\n=== Phase 1: Status & Metadata ===")
        await run_test(
            session, "A1 check_server_status", "check_server_status", check=check_health
        )
        await run_test(
            session, "A2 get_api_metadata", "get_api_metadata", check=check_meta
        )

        # ------------------------------------------------------------------
        # Phase 2: Books & Chapters
        # ------------------------------------------------------------------
        log("\n=== Phase 2: Books & Chapters ===")
        await run_test(
            session,
            "B1 list_books (common)",
            "list_books",
            check=check_books_common,
        )
        await run_test(
            session,
            "B2 list_books (full)",
            "list_books",
            {"include_all_fields": True},
            check=check_books_full,
        )
        await run_test(
            session,
            "B3 get_book Genesis",
            "get_book",
            {"book": "Genesis"},
            check=check_book,
        )
        await run_test(
            session,
            "B4 list_book_chapters Psalms (common)",
            "list_book_chapters",
            {"book": "Psalms"},
            check=check_chapters_common,
        )
        await run_test(
            session,
            "B5 list_book_chapters Psalms (full)",
            "list_book_chapters",
            {"book": "Psalms", "include_all_fields": True},
            check=check_chapters_full,
        )
        await run_test(
            session,
            "B6 get_chapter 1 Corinthians 13",
            "get_chapter",
            {"book": "1 Corinthians", "chapter": 13},
            check=check_chapter,
        )
        await run_test(
            session,
            "B7 get_book Gen (OSIS)",
            "get_book",
            {"book": "Gen"},
            check=check_book,
        )

        # ------------------------------------------------------------------
        # Phase 3: Verses & Search
        # ------------------------------------------------------------------
        log("\n=== Phase 3: Verses & Search ===")
        await run_test(
            session,
            "C1 get_verse John 3:16 (common)",
            "get_verse",
            {"reference": "John 3:16"},
            check=check_verse_common,
        )
        await run_test(
            session,
            "C2 get_verse John.3.16 (full)",
            "get_verse",
            {"reference": "John.3.16", "include_all_fields": True},
            check=check_verse_full,
        )
        await run_test(
            session,
            "C3 resolve_reference verse",
            "resolve_reference",
            {"q": "John 3:16"},
            check=check_resolve_verse,
        )
        await run_test(
            session,
            "C4 resolve_reference chapter",
            "resolve_reference",
            {"q": "Psalm 23"},
            check=check_resolve_chapter,
        )
        await run_test(
            session,
            "C5 search_verses shepherd (common)",
            "search_verses",
            {"q": "shepherd", "limit": 5},
            check=check_search_common,
        )
        await run_test(
            session,
            "C6 search_verses shepherd (full)",
            "search_verses",
            {"q": "shepherd", "limit": 5, "include_all_fields": True},
            check=check_search_full,
        )
        await run_test(
            session,
            "C7 get_verse John 3:16 (bsb link)",
            "get_verse",
            {"reference": "John 3:16", "translation": "bsb"},
            check=check_verse_translation,
        )

        # ------------------------------------------------------------------
        # Phase 4: Cross-References
        # ------------------------------------------------------------------
        log("\n=== Phase 4: Cross-References ===")
        await run_test_with_store(
            session,
            "D1 find_related_verses John 3:16 depth 1",
            "find_related_verses",
            {"reference": "John 3:16", "depth": 1, "maxNodes": 5},
            store_key="traverse",
            check=check_related_human,
        )
        await run_test(
            session,
            "D2 find_related_verses John.3.16 depth 2 random",
            "find_related_verses",
            {
                "reference": "John.3.16",
                "depth": 2,
                "pattern": "RANDOM",
                "seed": "12345",
                "maxNodes": 5,
                "includeText": False,
            },
            check=check_related_random,
        )
        await run_test_with_store(
            session,
            "D3 visualize_related_verses John 3:16",
            "visualize_related_verses",
            {"reference": "John.3.16", "pattern": "RANDOM", "seed": "12345", "maxNodes": 10},
            store_key="mermaid",
            check=check_mermaid,
        )
        await run_test(
            session,
            "D4 visualize_related_verses same seed",
            "visualize_related_verses",
            {"reference": "John.3.16", "pattern": "RANDOM", "seed": "12345", "maxNodes": 10},
            check=check_mermaid_repeat,
        )
        await run_test(
            session,
            "D5 visualize_related_verses single verse",
            "visualize_related_verses",
            {"reference": "John.3.16", "depth": 0},
            check=check_mermaid_single,
        )
        await run_test(
            session,
            "D6 visualize_connected_verses John 3:16 -> Romans 5:8",
            "visualize_connected_verses",
            {"from_verse": "John 3:16", "to_verse": "Romans 5:8"},
            check=check_connected_mermaid,
        )
        await run_test(
            session,
            "D7 visualize_connected_verses same verse",
            "visualize_connected_verses",
            {"from_verse": "John.3.16", "to_verse": "John.3.16"},
            check=check_connected_mermaid_single,
        )
        await run_test(
            session,
            "D8 visualize_connected_verses no path",
            "visualize_connected_verses",
            {"from_verse": "John.3.16", "to_verse": "Rom.5.8", "maxDepth": 0},
            check=check_connected_mermaid_missing,
        )
        await run_test(
            session,
            "D9 connect_verses John 3:16 -> Romans 5:8",
            "connect_verses",
            {"from_verse": "John 3:16", "to_verse": "Romans 5:8"},
            check=check_connect,
        )
        await run_test(
            session,
            "D10 connect_verses same verse",
            "connect_verses",
            {"from_verse": "John.3.16", "to_verse": "John.3.16"},
            check=check_connect_same,
        )
        await run_test(
            session,
            "D11 connect_verses no path in zero hops",
            "connect_verses",
            {"from_verse": "John.3.16", "to_verse": "Rom.5.8", "maxDepth": 0},
            check=check_connect_missing,
        )
        await run_test(
            session,
            "D12 get_link 0 (common)",
            "get_link",
            {"id": 0},
            check=check_link_common,
        )
        await run_test(
            session,
            "D13 get_link 0 (full)",
            "get_link",
            {"id": 0, "include_all_fields": True},
            check=check_link_full,
        )
        link_id = pick_link_id()
        await run_test(
            session,
            "D14 get_link from traversal",
            "get_link",
            {"id": link_id if link_id is not None else 0},
        )
        await run_test(
            session,
            "D15 get_cross_reference_stats (common)",
            "get_cross_reference_stats",
            check=check_stats_common,
        )
        await run_test(
            session,
            "D16 get_cross_reference_stats (full)",
            "get_cross_reference_stats",
            {"include_all_fields": True},
            check=check_stats_full,
        )

        # ------------------------------------------------------------------
        # Phase 5: Expected Errors
        # ------------------------------------------------------------------
        log("\n=== Phase 5: Expected Errors ===")
        await run_test_expect_error(
            session,
            "E1 get_verse invalid verse",
            "get_verse",
            {"reference": "John 3:99"},
            "no_such_verse",
        )
        await run_test_expect_error(
            session,
            "E2 get_link invalid id",
            "get_link",
            {"id": 999999999},
            "no_such_link",
        )
        await run_test_expect_error(
            session,
            "E3 resolve_reference unknown book",
            "resolve_reference",
            {"q": "NoSuchBook 1:1"},
            "unknown_book",
        )
        await run_test_expect_error(
            session,
            "E4 get_verse chapter reference",
            "get_verse",
            {"reference": "Psalm 23"},
            "not a verse",
        )
        await run_test_expect_error(
            session,
            "E5 find_related_verses chapter reference",
            "find_related_verses",
            {"reference": "Psalm 23"},
            "not a verse",
        )
        await run_test_expect_error(
            session,
            "E6 find_related_verses range reference",
            "find_related_verses",
            {"reference": "John 3:16-18"},
            "unreadable_reference",
        )
        await run_test_expect_error(
            session,
            "E7 get_book unknown book",
            "get_book",
            {"book": "NoSuchBook"},
            "unknown_book",
        )
        await run_test_expect_error(
            session,
            "E8 connect_verses chapter reference",
            "connect_verses",
            {"from_verse": "Psalm 23", "to_verse": "John.3.16"},
            "not a verse",
        )
        await run_test_expect_error(
            session,
            "E9 visualize_related_verses chapter reference",
            "visualize_related_verses",
            {"reference": "Psalm 23"},
            "not a verse",
        )
        await run_test_expect_error(
            session,
            "E10 visualize_connected_verses chapter reference",
            "visualize_connected_verses",
            {"from_verse": "Psalm 23", "to_verse": "John.3.16"},
            "not a verse",
        )
        await run_test_expect_error(
            session,
            "E11 connect_verses unknown verse",
            "connect_verses",
            {"from_verse": "John.3.16", "to_verse": "NoSuchBook 1:1"},
            "unknown_book",
        )

        # ------------------------------------------------------------------
        # Phase 6: Read-Only Surface Check
        # ------------------------------------------------------------------
        log("\n=== Phase 6: Read-Only Surface Check ===")
        run_readonly_surface_check(tools_list)

        # ------------------------------------------------------------------
        # Report Summary
        # ------------------------------------------------------------------
        passed = sum(1 for r in results if r["status"] == "PASSED")
        failed = sum(1 for r in results if r["status"] == "FAILED")

        print("\n## Summary\n")
        print("| Status | Count |")
        print("|--------|-------|")
        print(f"| PASSED | {passed} |")
        print(f"| FAILED | {failed} |")

        if passed:
            print(f"\n## PASSED ({passed})\n")
            for r in results:
                if r["status"] == "PASSED":
                    print(f"- `{r['tool']}` — {r['label']}")

        if failed:
            print(f"\n## FAILED ({failed})\n")
            for r in results:
                if r["status"] == "FAILED":
                    print(f"### {r['label']}")
                    print(f"- **Error**: {r['reason']}")
                    print()

        print("\n## Iteration History\n")
        print("| Iteration | Passed | Failed | Fixes Applied |")
        print("|-----------|--------|--------|---------------|")
        print(f"| 1 | {passed} | {failed} | Initial run |")

        total = len(results)
        print("\n---")
        print(
            f"**Total tests:** {total} | **PASSED:** {passed} | **FAILED:** {failed}"
        )

        if failed == 0:
            print("\n**ALL TESTS PASS**")
        else:
            print("\n**TESTS FAILING** — see above for details")


if __name__ == "__main__":
    asyncio.run(main())
