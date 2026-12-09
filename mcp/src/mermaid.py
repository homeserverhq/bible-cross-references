from typing import Any, Optional


# =============================================================================
# Mermaid rendering of a traversal response
# =============================================================================
#
# The traversal endpoint already returns everything a diagram needs: the root,
# every returned verse, and the original links with their direction and votes.
# This module only turns that into Mermaid source. Nothing here calls the API.


def _escape(value: str) -> str:
    """Escape a value for a double-quoted Mermaid label or tooltip."""
    return (
        value.replace("&", "#amp;")
        .replace('"', "#quot;")
        .replace("<", "#lt;")
        .replace(">", "#gt;")
        .replace("\n", " ")
    )


def _osis_parts(osis: str) -> Optional[tuple[str, int, int]]:
    parts = osis.split(".")
    if len(parts) != 3:
        return None
    try:
        return parts[0], int(parts[1]), int(parts[2])
    except ValueError:
        return None


def _in_range(osis: str, start: str, end: str) -> bool:
    """Whether `osis` falls inside the inclusive range from `start` to `end`."""
    node = _osis_parts(osis)
    lower = _osis_parts(start)
    upper = _osis_parts(end)
    if node is None or lower is None or upper is None:
        return osis in (start, end)
    return node[0] == lower[0] and lower[1:] <= node[1:] <= upper[1:]


def _tooltip(verse: dict[str, Any], reference: str) -> str:
    """The hover text: a truncated verse text when there is one, else the reference."""
    text = verse.get("text")
    if not isinstance(text, str) or text.strip() == "":
        return reference
    trimmed = text.strip()
    if len(trimmed) > 80:
        trimmed = f"{trimmed[:77].rstrip()}..."
    return trimmed


def to_mermaid(traversal: dict[str, Any]) -> dict[str, Any]:
    """Render a traversal response as a Mermaid `flowchart LR`.

    Vertices are the verses in the result, labelled with their reference and
    linked to their page with `click`. Edges are the cross-references that
    discovered them, labelled with their vote count; arrows follow the
    reference itself (source to target), not the traversal direction. A link
    to a range becomes one edge per returned verse inside the range.
    """
    root = traversal.get("root")
    levels = traversal.get("levels") or []
    links = traversal.get("links") or []

    ordered: list[dict[str, Any]] = []
    if isinstance(root, dict):
        ordered.append(root)
    for level in levels:
        if not isinstance(level, dict):
            continue
        for verse in level.get("verses") or []:
            if isinstance(verse, dict):
                ordered.append(verse)

    node_ids: dict[str, str] = {}
    for verse in ordered:
        osis = verse.get("osis")
        if isinstance(osis, str) and osis not in node_ids:
            node_ids[osis] = f"n{len(node_ids)}"

    lines = ["flowchart LR"]
    for verse in ordered:
        osis = verse.get("osis")
        if not isinstance(osis, str):
            continue
        node_id = node_ids.get(osis)
        if node_id is None:
            continue
        reference = str(verse.get("reference") or osis)
        lines.append(f'  {node_id}["{_escape(reference)}"]')

    edge_count = 0
    for link in links:
        if not isinstance(link, dict):
            continue
        source_osis = link.get("from")
        target_start = link.get("targetStart")
        target_end = link.get("targetEnd")
        if not all(isinstance(value, str) for value in (source_osis, target_start, target_end)):
            continue
        source_id = node_ids.get(source_osis)
        if source_id is None:
            continue
        votes = link.get("votes")
        targets = [
            node_ids[verse["osis"]]
            for verse in ordered
            if isinstance(verse.get("osis"), str)
            and _in_range(verse["osis"], target_start, target_end)
        ]
        for target_id in dict.fromkeys(targets):
            lines.append(f'  {source_id} -->|"{votes}"| {target_id}')
            edge_count += 1

    for verse in ordered:
        osis = verse.get("osis")
        if not isinstance(osis, str):
            continue
        node_id = node_ids.get(osis)
        url = verse.get("webUrl")
        if node_id is None or not isinstance(url, str) or url == "":
            continue
        reference = str(verse.get("reference") or osis)
        lines.append(f'  click {node_id} "{url}" "{_escape(_tooltip(verse, reference))}"')

    root_id = node_ids.get(root.get("osis", "")) if isinstance(root, dict) else None
    if root_id is not None:
        lines.append("  classDef root fill:#0969da,color:#ffffff,stroke:#0969da;")
        lines.append(f"  class {root_id} root;")

    if traversal.get("truncated") is True:
        lines.append(f"  %% truncated at depth {traversal.get('truncatedAtDepth')}")

    return {"mermaid": "\n".join(lines), "nodes": len(node_ids), "edges": edge_count}


def path_to_mermaid(path: dict[str, Any]) -> dict[str, Any]:
    """Render a shortest-path response as a Mermaid `flowchart LR`.

    The verses appear left to right in path order, with one arrow per hop
    labelled by the link's vote count. Both ends are styled and every node
    links to its page. A missing path has nothing to draw, so the caller gets
    `mermaid: None` and zero counts.
    """
    if path.get("found") is not True:
        return {"mermaid": None, "nodes": 0, "edges": 0}

    verses = [verse for verse in path.get("verses") or [] if isinstance(verse, dict)]
    links = [link for link in path.get("links") or [] if isinstance(link, dict)]

    node_ids: dict[str, str] = {}
    for verse in verses:
        osis = verse.get("osis")
        if isinstance(osis, str) and osis not in node_ids:
            node_ids[osis] = f"n{len(node_ids)}"

    lines = ["flowchart LR"]
    for verse in verses:
        osis = verse.get("osis")
        if not isinstance(osis, str):
            continue
        node_id = node_ids.get(osis)
        if node_id is None:
            continue
        reference = str(verse.get("reference") or osis)
        lines.append(f'  {node_id}["{_escape(reference)}"]')

    edge_count = 0
    for step, link in enumerate(links):
        source = verses[step].get("osis") if step < len(verses) else None
        target = verses[step + 1].get("osis") if step + 1 < len(verses) else None
        if not isinstance(source, str) or not isinstance(target, str):
            continue
        source_id = node_ids.get(source)
        target_id = node_ids.get(target)
        if source_id is None or target_id is None:
            continue
        lines.append(f'  {source_id} -->|"{link.get("votes")}"| {target_id}')
        edge_count += 1

    for verse in verses:
        osis = verse.get("osis")
        if not isinstance(osis, str):
            continue
        node_id = node_ids.get(osis)
        url = verse.get("webUrl")
        if node_id is None or not isinstance(url, str) or url == "":
            continue
        reference = str(verse.get("reference") or osis)
        lines.append(f'  click {node_id} "{url}" "{_escape(_tooltip(verse, reference))}"')

    first = verses[0].get("osis") if verses else None
    last = verses[-1].get("osis") if verses else None
    start_id = node_ids.get(first) if isinstance(first, str) else None
    goal_id = node_ids.get(last) if isinstance(last, str) else None
    if start_id is not None:
        lines.append("  classDef start fill:#0969da,color:#ffffff,stroke:#0969da;")
        lines.append(f"  class {start_id} start;")
    if goal_id is not None and goal_id != start_id:
        lines.append("  classDef goal fill:#1a7f37,color:#ffffff,stroke:#1a7f37;")
        lines.append(f"  class {goal_id} goal;")

    return {"mermaid": "\n".join(lines), "nodes": len(node_ids), "edges": edge_count}

