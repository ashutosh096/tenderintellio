"""Unit tests for the pure-Python BeautifulSoup HTMLParser compatibility shim."""

from scrapers.core.html_compat import HTMLParser


def test_css_and_css_first():
    tree = HTMLParser(
        "<table id='activeTenders'><tr><td>one</td><td>two</td></tr></table>"
    )
    rows = tree.css("table#activeTenders tr")
    assert len(rows) == 1
    assert len(rows[0].css("td")) == 2
    first_td = tree.css_first("table#activeTenders td")
    assert first_td is not None
    assert first_td.text() == "one"
    assert tree.css_first("div.missing") is None


def test_text_extraction_with_separator_and_deep():
    tree = HTMLParser("<div><span>Hello</span><b>World</b></div>")
    node = tree.css_first("div")
    assert node is not None
    assert node.text(separator=" ", deep=True) == "Hello World"
    assert node.text(separator=" ", deep=False) == ""

    shallow = HTMLParser("<div>prefix <span>inner</span> suffix</div>").css_first("div")
    assert shallow is not None
    assert shallow.text(separator=" ", deep=False) == "prefix   suffix"


def test_attributes_class_returns_joined_string():
    tree = HTMLParser('<tr class="list_header highlight" data-id="42"><td>S.No</td></tr>')
    row = tree.css_first("tr")
    assert row is not None
    assert row.attributes.get("class") == "list_header highlight"
    assert isinstance(row.attributes.get("class"), str)
    assert row.attributes.get("data-id") == "42"
    assert row.attributes.get("missing", "fallback") == "fallback"


def test_tag_and_next_walk_siblings_not_children():
    tree = HTMLParser(
        "<table><tr><td><span>Label</span></td>  <!-- gap --> <td>Value</td></tr></table>"
    )
    first_td = tree.css_first("tr > td")
    assert first_td is not None
    assert first_td.tag == "td"

    # .next must advance to the whitespace/comment sibling between the two <td>s,
    # NOT into the <span> child of the first <td>.
    adj = first_td.next
    assert adj is not None
    assert adj.tag == "-text"

    while adj is not None and adj.tag == "-text":
        adj = adj.next
    assert adj is not None
    assert adj.tag == "td"
    assert adj.text() == "Value"
    assert adj.next is None


def test_decompose_removes_element():
    tree = HTMLParser("<td><pre>junk</pre>Keep this</td>")
    td = tree.css_first("td")
    assert td is not None
    for junk in td.css("pre"):
        junk.decompose()
    assert td.text() == "Keep this"
