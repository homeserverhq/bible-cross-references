import datetime as dt
import os
import re
from typing import Any, Optional
from urllib.parse import quote

import httpx


# =============================================================================
# Common Fields — post-response field filtering
# =============================================================================
#
# COMMON_FIELDS defines the "common case" field set for each filtered resource.
# When include_all_fields=False, _filter_fields() strips the response down to
# only these fields before returning to the caller.
#
# Filtering is always done here, never through an API query parameter. The
# BibleCR API has no field selection; this layer trims the JSON it receives.

COMMON_FIELDS: dict[str, set[str]] = {
    "book": {"id", "name", "testament", "genre", "chapters"},
    "chapter": {"book", "chapter", "osis", "verseCount"},
    "verse": {"osis", "reference", "text"},
    "link": {"id", "from", "fromReference", "target", "targetReference", "votes"},
    "stats": {
        "linkCount",
        "sourceVerseCount",
        "targetVerseCount",
        "rangeLinkCount",
        "distinctPairCount",
        "reciprocalPairCount",
    },
}


def _filter_fields(data: Any, common_set: set[str]) -> Any:
    """Filter a dict or list of dicts to only the common field set."""
    if isinstance(data, dict):
        return {key: value for key, value in data.items() if key in common_set}
    if isinstance(data, list):
        return [_filter_fields(item, common_set) for item in data]
    return data


def _normalize_datetime(value: str) -> str:
    """Validate and convert ISO 8601 datetime with explicit UTC offset.

    The BibleCR API takes no datetime parameters, so this is boilerplate kept
    for the shared proxy template; it is not called by any domain method.
    """
    if re.match(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$", value):
        parsed = dt.datetime.fromisoformat(value)
        parsed = parsed.astimezone(dt.timezone.utc)
        return parsed.strftime("%Y-%m-%d %H:%M:%S")
    if re.match(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}", value):
        raise ValueError(
            f"Invalid datetime: {value}. Timezone offset is required. "
            "Must use format: 2026-06-22T15:00:00-04:00"
        )
    return value


def _denormalize_datetime(value: str) -> str:
    """Convert UTC storage format back to ISO 8601 with timezone offset."""
    if re.match(r"^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$", value):
        parsed = dt.datetime.strptime(value, "%Y-%m-%d %H:%M:%S")
        parsed = parsed.replace(tzinfo=dt.timezone.utc)
        return parsed.strftime("%Y-%m-%dT%H:%M:%S+00:00")
    return value


def _denormalize_response(data: Any) -> Any:
    """Recursively convert UTC datetime strings in responses back to ISO 8601."""
    if isinstance(data, dict):
        return {key: _denormalize_response(value) for key, value in data.items()}
    if isinstance(data, list):
        return [_denormalize_response(item) for item in data]
    if isinstance(data, str):
        return _denormalize_datetime(data)
    return data


class BibleCRClient:
    """Client for the BibleCR API with auth passthrough."""

    def __init__(self, base_url: Optional[str] = None):
        self.base_url = (base_url or os.getenv("BIBLECR_BASE_URL", "")).rstrip("/")
        if not self.base_url:
            raise ValueError(
                "BibleCR URL required. Set BIBLECR_BASE_URL env var or pass base_url."
            )

    def _get_headers(self, api_key: Optional[str] = None) -> dict[str, str]:
        headers = {"Content-Type": "application/json"}
        if api_key:
            headers["Authorization"] = f"Bearer {api_key}"
        return headers

    def _normalize_payload(self, payload: dict[str, Any]) -> dict[str, Any]:
        """Validate datetime strings in a request payload."""
        return {
            key: _normalize_datetime(value) if isinstance(value, str) else value
            for key, value in payload.items()
        }

    @staticmethod
    def _error_message(response: httpx.Response) -> str:
        """Turn the API's error envelope into a readable exception message."""
        try:
            body = response.json()
        except ValueError:
            return f"{response.status_code}: {response.text[:300]}"
        if isinstance(body, dict):
            error = body.get("error")
            if isinstance(error, dict):
                code = error.get("code")
                message = error.get("message")
                if code and message:
                    return f"{response.status_code} {code}: {message}"
                if message:
                    return f"{response.status_code}: {message}"
        return f"{response.status_code}: {response.text[:300]}"

    async def request(
        self,
        method: str,
        path: str,
        api_key: Optional[str] = None,
        **kwargs: Any,
    ) -> Any:
        url = f"{self.base_url}{path}"
        headers = self._get_headers(api_key)
        async with httpx.AsyncClient(timeout=60.0) as client:
            response = await client.request(method, url, headers=headers, **kwargs)
            if response.is_error:
                raise ValueError(self._error_message(response))
            if response.status_code == 204:
                return {}
            if response.headers.get("content-type", "").startswith("application/json"):
                return response.json()
            return {"text": response.text}

    async def get(self, path: str, api_key: Optional[str] = None, **kwargs: Any) -> Any:
        return await self.request("GET", path, api_key, **kwargs)

    async def post(self, path: str, api_key: Optional[str] = None, **kwargs: Any) -> Any:
        return await self.request("POST", path, api_key, **kwargs)

    async def put(self, path: str, api_key: Optional[str] = None, **kwargs: Any) -> Any:
        return await self.request("PUT", path, api_key, **kwargs)

    async def patch(self, path: str, api_key: Optional[str] = None, **kwargs: Any) -> Any:
        return await self.request("PATCH", path, api_key, **kwargs)

    async def delete(self, path: str, api_key: Optional[str] = None, **kwargs: Any) -> Any:
        return await self.request("DELETE", path, api_key, **kwargs)

    # =========================================================================
    # Server & Metadata
    # =========================================================================

    async def check_health(self, api_key: Optional[str] = None) -> Any:
        return _denormalize_response(await self.get("/healthz", api_key))

    async def get_meta(self, api_key: Optional[str] = None) -> Any:
        return _denormalize_response(await self.get("/api/v1/meta", api_key))

    # =========================================================================
    # Books & Chapters
    # =========================================================================

    async def list_books(
        self,
        api_key: Optional[str] = None,
        include_all_fields: bool = False,
    ) -> Any:
        data = await self.get("/api/v1/books", api_key)
        books = data.get("books", [])
        if not include_all_fields:
            books = _filter_fields(books, COMMON_FIELDS["book"])
        return _denormalize_response({"apiVersion": data.get("apiVersion"), "books": books})

    async def get_book(self, book: str, api_key: Optional[str] = None) -> Any:
        return _denormalize_response(
            await self.get(f"/api/v1/books/{quote(book, safe='')}", api_key)
        )

    async def list_book_chapters(
        self,
        book: str,
        api_key: Optional[str] = None,
        include_all_fields: bool = False,
    ) -> Any:
        data = await self.get(f"/api/v1/books/{quote(book, safe='')}/chapters", api_key)
        chapters = data.get("chapters", [])
        if not include_all_fields:
            chapters = _filter_fields(chapters, COMMON_FIELDS["chapter"])
        return _denormalize_response(
            {
                "apiVersion": data.get("apiVersion"),
                "book": data.get("book"),
                "chapters": chapters,
            }
        )

    async def get_chapter(
        self,
        book: str,
        chapter: int,
        api_key: Optional[str] = None,
    ) -> Any:
        return _denormalize_response(
            await self.get(
                f"/api/v1/books/{quote(book, safe='')}/chapters/{chapter}",
                api_key,
            )
        )

    # =========================================================================
    # Verses & Search
    # =========================================================================

    async def get_verse(
        self,
        osis: str,
        api_key: Optional[str] = None,
        translation: str = "kjv",
        include_text: bool = True,
        include_all_fields: bool = False,
    ) -> Any:
        params: dict[str, Any] = {
            "translation": translation,
            "includeText": "true" if include_text else "false",
        }
        data = await self.get(
            f"/api/v1/verses/{quote(osis, safe='')}",
            api_key,
            params=params,
        )
        if not include_all_fields:
            data["verse"] = _filter_fields(data.get("verse", {}), COMMON_FIELDS["verse"])
        return _denormalize_response(data)

    async def search_verses(
        self,
        q: str,
        api_key: Optional[str] = None,
        translation: str = "kjv",
        limit: int = 20,
        include_text: bool = True,
        include_all_fields: bool = False,
    ) -> Any:
        params: dict[str, Any] = {
            "q": q,
            "translation": translation,
            "limit": limit,
            "includeText": "true" if include_text else "false",
        }
        data = await self.get("/api/v1/search", api_key, params=params)
        if not include_all_fields:
            data["verses"] = _filter_fields(data.get("verses", []), COMMON_FIELDS["verse"])
        return _denormalize_response(data)

    async def resolve_reference(self, q: str, api_key: Optional[str] = None) -> Any:
        return _denormalize_response(
            await self.get("/api/v1/reference/resolve", api_key, params={"q": q})
        )

    async def resolve_verse(self, reference: str, api_key: Optional[str] = None) -> str:
        """Resolve an OSIS or human reference to an OSIS verse ID.

        A chapter reference is rejected: verse lookup and traversal both need one
        verse, and silently choosing the first verse would hide which one was used.
        """
        data = await self.resolve_reference(reference, api_key)
        result = data.get("result", {})
        kind = result.get("kind")
        if kind != "verse":
            raise ValueError(
                f"Reference '{reference}' resolves to a {kind}, not a verse. "
                "Pass a single verse, e.g. John 3:16."
            )
        return str(result["osis"])

    async def resolve_book(self, book: str, api_key: Optional[str] = None) -> str:
        """Resolve a book name, alias or OSIS ID to its OSIS book ID.

        The API has no book resolver, so this resolves the book's first chapter
        through the reference resolver and keeps the book part. Every book in the
        canon has a chapter 1.
        """
        data = await self.resolve_reference(f"{book} 1", api_key)
        result = data.get("result", {})
        osis = result.get("osis")
        if not isinstance(osis, str) or "." not in osis:
            raise ValueError(f"Book '{book}' could not be resolved.")
        return osis.split(".", 1)[0]

    # =========================================================================
    # Cross-References
    # =========================================================================

    async def traverse_cross_references(
        self,
        osis: str,
        api_key: Optional[str] = None,
        direction: str = "outgoing",
        depth: int = 1,
        min_votes: str = "4",
        pattern: str = "VOTE_GREEDY",
        seed: str = "",
        max_nodes: int = 20,
        translation: str = "kjv",
        include_text: bool = True,
    ) -> Any:
        params: dict[str, Any] = {
            "direction": direction,
            "depth": depth,
            "minVotes": min_votes,
            "pattern": pattern,
            "maxNodes": max_nodes,
            "translation": translation,
            "includeText": "true" if include_text else "false",
        }
        if seed:
            params["seed"] = seed
        return _denormalize_response(
            await self.get(
                f"/api/v1/cross-references/{quote(osis, safe='')}",
                api_key,
                params=params,
            )
        )

    async def get_link(
        self,
        link_id: int,
        api_key: Optional[str] = None,
        include_all_fields: bool = False,
    ) -> Any:
        data = await self.get(f"/api/v1/links/{link_id}", api_key)
        if not include_all_fields:
            data["link"] = _filter_fields(data.get("link", {}), COMMON_FIELDS["link"])
        return _denormalize_response(data)

    async def get_stats(
        self,
        api_key: Optional[str] = None,
        include_all_fields: bool = False,
    ) -> Any:
        data = await self.get("/api/v1/stats", api_key)
        if not include_all_fields:
            data["stats"] = _filter_fields(data.get("stats", {}), COMMON_FIELDS["stats"])
        return _denormalize_response(data)
