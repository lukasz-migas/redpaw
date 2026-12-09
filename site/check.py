"""Check internal references in the generated site."""

from html.parser import HTMLParser
from pathlib import Path
from urllib.parse import unquote, urljoin, urlsplit


class Page(HTMLParser):
    """Collect anchors and link or asset references together with their line numbers."""

    def __init__(self) -> None:
        super().__init__()
        self.anchors: set[str] = set()
        self.duplicates: set[str] = set()
        self.references: list[tuple[int, str]] = []

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        attributes = dict(attrs)
        anchor = attributes.get("id")
        if anchor:
            if anchor in self.anchors:
                self.duplicates.add(anchor)
            self.anchors.add(anchor)
        for attribute in ("href", "src"):
            reference = attributes.get(attribute)
            if reference:
                self.references.append((self.getpos()[0], reference))


def check_links(root: Path) -> list[str]:
    """Resolve site links as they would be served under the GitHub Pages project path."""
    host = "lukasz-migas.github.io"
    project = "/redpaw/"
    pages = {}
    for path in sorted(root.rglob("*.html")):
        page = Page()
        page.feed(path.read_text(encoding="utf-8"))
        page.close()
        pages[path.relative_to(root)] = page
    if Path("index.html") not in pages:
        return ["Missing built home page. Run just build-docs first."]

    problems = []
    for path, page in pages.items():
        problems.extend(f"{path}: duplicate id {anchor!r}" for anchor in sorted(page.duplicates))
        for line, reference in page.references:
            url = urlsplit(urljoin(f"https://{host}{project}{path.as_posix()}", reference))
            if url.scheme != "https" or url.hostname != host or url.port not in (None, 443):
                continue
            if not url.path.startswith(project):
                problems.append(f"{path}:{line}: {reference!r} leaves the project path")
                continue
            target = Path(unquote(url.path.removeprefix(project)))
            if (root / target).is_dir():
                target /= "index.html"
            if not (root / target).is_file():
                problems.append(f"{path}:{line}: {reference!r} points to a missing file")
            elif url.fragment and target in pages and unquote(url.fragment) not in pages[target].anchors:
                problems.append(f"{path}:{line}: {reference!r} points to a missing anchor")
    return problems


def main() -> None:
    """Print validation errors and fail the build check if there are any."""
    site = Path(__file__).resolve().parent
    problems = check_links(site.parent / "build" / "site")
    if problems:
        raise SystemExit("\n".join(problems))
    print("Internal links and anchors are valid.")


if __name__ == "__main__":
    main()
