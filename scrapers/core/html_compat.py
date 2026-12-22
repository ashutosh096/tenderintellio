"""Selectolax-compatible wrapper backed by BeautifulSoup + stdlib html.parser.

Provides the subset of ``selectolax.lexbor.LexborHTMLParser`` used by the
portal adapters without requiring any compiled native extensions.
"""

from __future__ import annotations

from bs4 import BeautifulSoup, Comment, NavigableString, Tag


class HTMLNode:
    """Compatibility wrapper around a BeautifulSoup ``Tag`` or ``NavigableString``."""

    __slots__ = ("_el",)

    def __init__(self, el: Tag | NavigableString) -> None:
        self._el = el

    def css(self, selector: str) -> list[HTMLNode]:
        """Return all descendant nodes matching a CSS selector."""
        if not isinstance(self._el, Tag):
            return []
        return [HTMLNode(el) for el in self._el.select(selector)]

    def css_first(self, selector: str) -> HTMLNode | None:
        """Return the first descendant node matching a CSS selector, or None."""
        if not isinstance(self._el, Tag):
            return None
        el = self._el.select_one(selector)
        return HTMLNode(el) if el is not None else None

    def text(self, separator: str = "", deep: bool = True) -> str:
        """Extract text content, matching selectolax's ``separator`` and ``deep`` options."""
        if isinstance(self._el, NavigableString):
            return "" if isinstance(self._el, Comment) else str(self._el)
        if deep:
            return self._el.get_text(separator=separator)
        parts = [
            str(child)
            for child in self._el.contents
            if isinstance(child, NavigableString) and not isinstance(child, Comment)
        ]
        return separator.join(parts)

    @property
    def attributes(self) -> dict[str, str | None]:
        """Return element attributes with multi-valued attributes joined as strings."""
        if not isinstance(self._el, Tag):
            return {}
        out: dict[str, str | None] = {}
        for key, value in self._el.attrs.items():
            if isinstance(value, list):
                out[key] = " ".join(str(v) for v in value)
            elif value is None:
                out[key] = None
            else:
                out[key] = str(value)
        return out

    @property
    def tag(self) -> str:
        """Return tag name, or ``\"-text\"`` for text/comment nodes."""
        if isinstance(self._el, NavigableString):
            return "-text"
        if isinstance(self._el, BeautifulSoup):
            return "-root"
        return self._el.name

    @property
    def next(self) -> HTMLNode | None:
        """Return the next sibling node (matching selectolax), or None."""
        sib = self._el.next_sibling
        return HTMLNode(sib) if sib is not None else None

    def decompose(self) -> None:
        """Remove this node from the tree (matching selectolax)."""
        if isinstance(self._el, Tag):
            self._el.decompose()
        elif isinstance(self._el, NavigableString):
            self._el.extract()

    def __repr__(self) -> str:
        return f"HTMLNode({self.tag!r})"


class HTMLParser(HTMLNode):
    """Pure-Python drop-in replacement for ``LexborHTMLParser``."""

    def __init__(self, html: str | bytes = "") -> None:
        soup = BeautifulSoup(html or "", "html.parser")
        super().__init__(soup)
