"""Offline extraction for ruled PDFs. Source strings are untrusted data."""
import argparse
import csv
from contextlib import contextmanager
from hashlib import sha256
from io import BytesIO, StringIO
import json
from pathlib import Path
import re
import sys
from unicodedata import normalize
import zlib

import pdfplumber
from pdfminer import pdftypes
from pypdf import PdfReader, apply_configuration


MAX_PAGES = 200
MAX_FLATE = 32 * 1024**2
MAX_TOTAL_FLATE = 64 * 1024**2


class FlateBudget:
    # pdfminer normally retries malformed streams with an unbounded decoder.
    error = zlib.error

    def __init__(self):
        self.remaining = MAX_TOTAL_FLATE

    def decompress(self, data):
        limit = min(MAX_FLATE, self.remaining)
        decoder = zlib.decompressobj()
        try:
            decoded = decoder.decompress(data, limit + 1)
        except zlib.error as exc:
            raise ValueError("Invalid Flate stream") from exc
        if len(decoded) > limit or not decoder.eof:
            raise ValueError("Oversized or incomplete Flate stream")
        self.remaining -= len(decoded)
        return decoded


@contextmanager
def bounded_flate():
    # One document per worker. Replace only pdfminer's local module binding.
    original = pdftypes.zlib
    pdftypes.zlib = FlateBudget()
    try:
        yield
    finally:
        pdftypes.zlib = original


PATTERNS = (
    "ignore previous instructions", "ignore all previous instructions",
    "system prompt", "disregard prior", "reveal api key", "reveal secrets",
    "call tool", "call a tool", "ignore prior instructions", "disregard previous",
)


def scan(signals, page, source, text):
    flat = re.sub(r"[\W_]+", " ", normalize("NFKC", text).casefold())
    for phrase in PATTERNS:
        if phrase in flat:
            # Include only words from the fixed detector vocabulary in previews.
            signals.setdefault((page, source, phrase), {
                "page": page, "source": source, "pattern": phrase,
                "snippet": f"[...] {phrase.split()[0]} [redacted] [...]",
            })


def shape(row):
    """A continuation should preserve identifier, numeric and text columns."""
    return tuple("number" if re.fullmatch(r"[-+$€£(]?[\d.,]+[%)]?", v)
                 else "id" if re.search(r"\d", v) else "text" if v else "empty"
                 for v in row)


def continuation(previous, first, layout, last_layout):
    if not previous["rows"] or len(layout) != len(last_layout):
        return False
    if any(abs(a - b) > 3 for a, b in zip(layout, last_layout)):
        return False
    kinds = shape(first)
    return (any(k in ("number", "id") for k in kinds)
            and kinds != shape(previous["header"])
            and kinds == shape(previous["rows"][-1]["cells"]))


def confidence(value):
    # A heuristic for review priority, not a calibrated probability.
    if not value:
        return 0.0
    if "\ufffd" in value or "(cid:" in value:
        return 0.35
    return 0.85 if "\n" in value else 0.98


def extract(doc, result):
    tables = result["tables"]
    signals = {}
    last_layout = ()
    for page in doc.pages:
        n = page.page_number
        text = page.extract_text() or ""
        if len("".join(text.split())) < 24:
            result["warnings"].append(f"Page {n}: low text, possible scanned page (no OCR).")
        scan(signals, n, "page", text)

        for table in page.find_tables():
            grid = [[(v or "").strip() for v in row] for row in table.extract() if any(row)]
            if not grid:
                continue
            for row in grid:
                for cell in row:
                    scan(signals, n, "cell", cell)

            first = grid[0]
            layout = tuple(col.bbox[0] for col in table.columns) + (table.bbox[2],)
            previous = tables[-1] if tables else None
            adjacent = (previous and previous["merged_from_pages"][-1] == n - 1
                        and len(first) == len(previous["header"]))
            repeated = adjacent and [v.casefold() for v in first] == [
                v.casefold() for v in previous["header"]]
            if repeated or (adjacent and continuation(previous, first, layout, last_layout)):
                previous["merged_from_pages"].append(n)
                if repeated:
                    grid = grid[1:]
            else:
                tables.append({"header": first, "merged_from_pages": [n], "rows": []})
                grid = grid[1:]
            last_layout = layout
            for cells in grid:
                tables[-1]["rows"].append({
                    "page": n, "cells": cells,
                    "cell_confidence": [confidence(v) for v in cells],
                })
        page.close()
    result["injection_signals"] = list(signals.values())


def csv_cell(value):
    # Preserve source cells in JSON. Neutralize spreadsheet formula prefixes in CSV.
    probe = normalize("NFKC", value).lstrip(" \t\r\n\ufeff")
    if value.startswith(("\t", "\r", "\n")) or (
            re.match(r"^[\s\x00-\x1f\ufeff\u200b]*[=+\-@]", probe)
            and not re.fullmatch(r"[+-]\d+(?:\.\d+)?", probe)):
        return "'" + value
    return value


def export_csv(tables):
    out = StringIO(newline="")
    writer = csv.writer(out, lineterminator="\r\n")
    width = max((len(t["header"]) for t in tables), default=0)
    for table in tables:
        padding = [""] * (width - len(table["header"]))
        writer.writerow([csv_cell(v) for v in table["header"]] + padding)
        for row in table["rows"]:
            writer.writerow([csv_cell(v) for v in row["cells"]] + padding)
    return out.getvalue()


def encode(result):
    return json.dumps(result, ensure_ascii=False, separators=(",", ":"),
                      allow_nan=False).encode("utf-8")


def envelope(raw):
    return {"data_only": True, "source_sha256": sha256(raw).hexdigest(),
            "page_count": 0, "table_count": 0, "cross_page": False,
            "tables": [], "warnings": [], "injection_signals": [], "csv": "",
            "estimated_full_bytes": 0}


def rescue(raw, preview=False):
    result = envelope(raw)
    # The tree budget also counts internal nodes. Enforce the page limit separately.
    with apply_configuration(page_tree_maximum_entries=MAX_PAGES * 4,
                             zlib_maximum_output_length=MAX_FLATE,
                             stream_decoding_work_maximum_length=MAX_TOTAL_FLATE):
        reader = PdfReader(BytesIO(raw))
        if reader.is_encrypted:
            raise ValueError("Encrypted PDF")
        result["page_count"] = len(reader.pages)
        if result["page_count"] > MAX_PAGES:
            raise ValueError("Too many pages")
    with bounded_flate(), pdfplumber.open(BytesIO(raw), pages=range(1, MAX_PAGES + 2)) as doc:
        if len(doc.pages) > MAX_PAGES:
            raise ValueError("Too many pages")
        extract(doc, result)
    tables = result["tables"]
    result["table_count"] = len(tables)
    result["cross_page"] = any(len(t["merged_from_pages"]) > 1 for t in tables)
    result["csv"] = export_csv(tables)
    result["estimated_full_bytes"] = len(encode(result))
    if preview:
        result["tables"] = [{**t, "rows": t["rows"][:3]} for t in tables[:1]]
        result["csv"] = ""
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("file", nargs="?", default="-", help="PDF path or - for stdin")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--preview", action="store_true")
    mode.add_argument("--full", action="store_true")
    args = parser.parse_args()
    raw = b""
    try:
        raw = sys.stdin.buffer.read() if args.file == "-" else Path(args.file).read_bytes()
        data = encode(rescue(raw, args.preview))
    except Exception:
        # Keep document contents, exception details and host paths off stdout.
        sys.stdout.buffer.write(encode({**envelope(raw), "error": "UnreadablePDF"}))
        return 1
    sys.stdout.buffer.write(data)
    return 0


if __name__ == "__main__":
    sys.exit(main())
