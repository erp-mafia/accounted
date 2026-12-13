"""Documents that must pass and broken copies of them that must not.

A validator that answers "passed" because it checked nothing looks exactly like
one that works. These samples are how an instance, and the tests, tell the two
apart: one broken copy for each of the three things that fail a document, and
each trips its own rule and no other (tests/test_arelle_e2e.py holds them to
that), so a rule that stops working shows as a broken sample that passes.

A file Arelle does not read as Inline XBRL leaves an empty log, and so does a
faultless document. One more broken copy tells those two apart: nothing but
--requireInlineXbrl stops it.

Four more are the broken audit report in a shape Arelle checks in part or not
at all, with nothing in its log: after a zip archive's end record, inside an rss
element, with its wrong fact given a target of its own, and the same written in
UTF-7, where the target's first letter is an escape. Each is refused before
Arelle runs by its own rule (core.REFUSED_BEFORE_ARELLE) and no other.

A document is checked against the taxonomy its schemaRef names, and the K2
sample names the K2 one. So each other taxonomy a filing is checked against has
a pair of its own: a document that must pass, and a broken copy that only that
taxonomy, loaded, can tell from it. One pair is K3's, in a package of its own;
the other is the audit report's (revisionsberättelse), in the package
core.package_for gives an audit report, K2's. So an instance that cannot load
either fails its own check, not the first filing that needs it.

The three documents are for one made-up company (the organisation number has a
wrong check digit, so it can belong to nobody):

- samples/k2-sample.xhtml: Accounted's own K2 generator, for the test fixture
  makeCompleteFixedAssetNoteInput (src/lib/bokslut/ixbrl/__tests__/fixtures.ts)
  with this company's name and number.
- samples/k3-sample.xhtml: Accounted's own K3 generator, for the fixture
  makeK3Input in the same way (entry point K3 AB risbs 2021-10-31).
- samples/audit-report-sample.xhtml: an audit report is the auditor's own file
  and Accounted generates none, so this one is written by hand on the official
  example (taxonomier.se, revisionsberättelse exempel 1, revision 2024-02-14):
  its entry point (se-ar-rar-2020-12-01) and its tags, with shorter texts.
"""

from __future__ import annotations

from pathlib import Path

SAMPLES = Path(__file__).resolve().parent / "samples"
SAMPLE_PATH = SAMPLES / "k2-sample.xhtml"
K3_SAMPLE_PATH = SAMPLES / "k3-sample.xhtml"
AUDIT_REPORT_SAMPLE_PATH = SAMPLES / "audit-report-sample.xhtml"

_KASSA = (
    '<ix:nonFraction contextRef="balans0" name="se-gen-base:KassaBank" unitRef="SEK" '
    'decimals="0" scale="0" format="ixt:numspacecomma">270 000</ix:nonFraction>'
)
# The average number of employees, this year and the year before: figures that
# are part of no sum, so a change to them trips one rule only.
_ANSTALLDA = (
    '<ix:nonFraction contextRef="period0" name="se-gen-base:MedelantaletAnstallda" unitRef="antal-anstallda" '
    'decimals="0" scale="0" format="ixt:numspacecomma">2</ix:nonFraction>'
)
_ANSTALLDA_FORRA_ARET = (
    '<ix:nonFraction contextRef="period1" name="se-gen-base:MedelantaletAnstallda" unitRef="antal-anstallda" '
    'decimals="0" scale="0" format="ixt:numspacecomma">1</ix:nonFraction>'
)
# Uppskjuten skattefordran at the end of the year: a post of K3's balance sheet
# (se-k3-fbs) that K2's does not have. The taxonomy defines it at an instant
# (xbrli:periodType="instant"), so stated for the year as a whole it breaks
# XBRL 2.1 4.7.2 (xbrl.4.7.2:contextPeriodType), which only the loaded taxonomy
# can tell.
_UPPSKJUTEN_SKATTEFORDRAN = (
    '<ix:nonFraction contextRef="balans0" name="se-gen-base:UppskjutenSkattefordran" unitRef="SEK" '
    'decimals="0" scale="0" format="ixt:numspacecomma">5 000</ix:nonFraction>'
)
# The namespace that makes a web page Inline XBRL.
_INLINE_XBRL = 'xmlns:ix="http://www.xbrl.org/2013/inlineXBRL"'
# Whom the audit report is addressed to: a concept of the audit report taxonomy.
_MOTTAGARE = '<ix:nonNumeric name="se-ar-base:Mottagare" contextRef="period0">Till bolagsstämman</ix:nonNumeric>'
# The same fact with a concept the audit report taxonomy does not have.
_MOTTAGARE_FINNS_INTE = _MOTTAGARE.replace("Mottagare", "MottagareFinnsInte")
# The end record of a zip archive with nothing in it.
_EMPTY_ZIP_END_RECORD = b"PK\x05\x06" + b"\x00" * 18


def _swap(text: str, old: str, new: str, occurrences: int) -> bytes:
    if text.count(old) != occurrences:
        raise ValueError(f"The sample changed: expected {occurrences} of {old[:60]!r}, found {text.count(old)}.")
    return text.replace(old, new, 1).encode("utf-8")


def _in_another_target(text: str) -> bytes:
    """The wrong fact given a target of its own, with ix:references for that target."""
    start = text.index("<ix:references>")
    references = text[start : text.index("</ix:references>", start) + len("</ix:references>")]
    second = references.replace("<ix:references>", '<ix:references target="rev">', 1)
    text = _swap(text, references, references + second, 1).decode("utf-8")
    return _swap(text, _MOTTAGARE, _MOTTAGARE_FINNS_INTE.replace("<ix:nonNumeric ", '<ix:nonNumeric target="rev" ', 1), 1)


def _in_utf7(document: bytes) -> bytes:
    """The document declared and written as UTF-7, its markup kept as it is, the t of each target an escape."""
    text = document.decode("utf-8")
    declaration = '<?xml version="1.0" encoding="utf-8"?>'
    if not text.startswith(declaration):
        raise ValueError("The sample changed: it no longer opens with its XML declaration.")
    utf7 = text.replace(declaration, '<?xml version="1.0" encoding="utf-7"?>', 1).encode("utf-7")
    return utf7.replace(b' target="', b' +AHQ-arget="')


def samples() -> dict[str, tuple[bytes, bool]]:
    """Each sample by name, with whether it must pass."""
    text = SAMPLE_PATH.read_text(encoding="utf-8")
    k3 = K3_SAMPLE_PATH.read_text(encoding="utf-8")
    audit_report = AUDIT_REPORT_SAMPLE_PATH.read_text(encoding="utf-8")
    broken_audit_report = _swap(audit_report, _MOTTAGARE, _MOTTAGARE_FINNS_INTE, 1)
    return {
        "good": (text.encode("utf-8"), True),
        # A concept the taxonomy does not have: an ERROR.
        "bad-concept": (
            _swap(text, _ANSTALLDA, _ANSTALLDA.replace("MedelantaletAnstallda", "MedelantaletAnstalldaFinnsInte"), 1),
            False,
        ),
        # A row a thousand kronor off, so its total no longer adds up: an INCONSISTENCY.
        # (One krona would pass: the sums are checked with the rounding each figure allows.)
        "wrong-sum": (_swap(text, _KASSA, _KASSA.replace("270 000", "271 000"), 1), False),
        # The number of employees stated twice for the same year, as 2 and as 1: duplicate facts.
        "duplicate-mismatch": (
            _swap(text, _ANSTALLDA_FORRA_ARET, _ANSTALLDA_FORRA_ARET.replace("period1", "period0"), 1),
            False,
        ),
        "not-xml": (b"this is not an annual report", False),
        "truncated": (text[: len(text) // 2].encode("utf-8"), False),
        "k3-good": (k3.encode("utf-8"), True),
        # A K3 balance sheet post stated for the year instead of at its end: an ERROR.
        "k3-wrong-period-type": (
            _swap(
                k3,
                _UPPSKJUTEN_SKATTEFORDRAN,
                _UPPSKJUTEN_SKATTEFORDRAN.replace('contextRef="balans0"', 'contextRef="period0"'),
                1,
            ),
            False,
        ),
        "audit-report-good": (audit_report.encode("utf-8"), True),
        # A concept the audit report taxonomy does not have: an ERROR.
        "audit-report-bad-concept": (broken_audit_report, False),
        # The Inline XBRL namespace one character short: a web page to Arelle, with nothing in it to check.
        "audit-report-not-inline": (
            _swap(audit_report, _INLINE_XBRL, _INLINE_XBRL.replace("inlineXBRL", "inlineXBR"), 1),
            False,
        ),
        # The broken audit report followed by a zip archive's end record: Arelle reads the archive.
        "audit-report-zip-record": (broken_audit_report + _EMPTY_ZIP_END_RECORD, False),
        # The broken audit report inside an rss element: Arelle reads an RSS feed.
        "audit-report-rss-root": (
            _swap(broken_audit_report.decode("utf-8"), "<html ", "<rss><html ", 1) + b"</rss>\n",
            False,
        ),
        # The broken audit report's wrong fact in a target of its own: Arelle checks the default target.
        "audit-report-other-target": (_in_another_target(audit_report), False),
        # The same in UTF-7, which Arelle decodes, with no target to be seen in the bytes.
        "audit-report-utf7-target": (_in_utf7(_in_another_target(audit_report)), False),
    }


# What an instance checks itself with: the good sample and one copy per failure
# rule, with the constant in core.py that holds the rule, and the document that
# is not Inline XBRL.
RULE_OF = {"bad-concept": "ERROR_LINE", "wrong-sum": "INCONSISTENCY_LINE", "duplicate-mismatch": "DUPLICATE_FACTS_LINE"}
NOT_INLINE_XBRL = "audit-report-not-inline"
# The copies refused before Arelle runs, with the code of the rule that refuses each.
REFUSED_AS = {
    "audit-report-zip-record": "ZIP-ARCHIVE",
    "audit-report-rss-root": "NOT-PLAIN-XHTML",
    "audit-report-other-target": "INLINE-TARGET",
    "audit-report-utf7-target": "ENCODING-NOT-UTF8",
}
# Then each other taxonomy's pair: the document that must pass, and its broken copy.
OTHER_TAXONOMIES = {"k3-good": "k3-wrong-period-type", "audit-report-good": "audit-report-bad-concept"}
INSTANCE_CHECK = (
    "good",
    *RULE_OF,
    NOT_INLINE_XBRL,
    *REFUSED_AS,
    *(name for pair in OTHER_TAXONOMIES.items() for name in pair),
)
