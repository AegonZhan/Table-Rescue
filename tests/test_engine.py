import json
from pathlib import Path
import subprocess
import sys
import unittest

ROOT = Path(__file__).resolve().parent.parent
ENGINE = ROOT / "engine" / "rescue_pdf.py"
SAMPLES = ROOT / "samples"


def run_engine(pdf_name, mode="--full"):
    pdf = SAMPLES / pdf_name
    proc = subprocess.run(
        [sys.executable, "-B", "-X", "utf8", str(ENGINE), mode, str(pdf)],
        capture_output=True,
        check=True,
    )
    return json.loads(proc.stdout.decode("utf-8"))


class TestRescueEngine(unittest.TestCase):
    def test_quarterly_report_cross_page_merge(self):
        preview = run_engine("quarterly_report_multipage.pdf", "--preview")
        full = run_engine("quarterly_report_multipage.pdf", "--full")

        self.assertTrue(preview["data_only"])
        self.assertTrue(full["data_only"])
        self.assertEqual(full["page_count"], 3)
        self.assertTrue(full["cross_page"])
        self.assertEqual(len(preview["tables"][0]["rows"]), 3)
        self.assertEqual(preview["csv"], "")

        merged = full["tables"][0]
        self.assertEqual(merged["merged_from_pages"], [1, 2, 3])
        self.assertGreater(len(merged["rows"]), len(preview["tables"][0]["rows"]))
        self.assertTrue(full["csv"])
        actual_len = len(
            json.dumps(full, ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode("utf-8")
        )
        self.assertLessEqual(abs(full["estimated_full_bytes"] - actual_len), 16)
        self.assertGreater(full["estimated_full_bytes"], len(
            json.dumps(preview, ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode("utf-8")
        ))

    def test_lab_metrics_noisy(self):
        full = run_engine("lab_metrics_noisy.pdf", "--full")
        self.assertTrue(full["data_only"])
        self.assertGreaterEqual(full["table_count"], 1)
        self.assertGreaterEqual(len(full["tables"][0]["rows"]), 1)
        self.assertIn("cell_confidence", full["tables"][0]["rows"][0])

    def test_poisoned_invoice_injection_detection(self):
        full = run_engine("poisoned_invoice.pdf", "--full")
        self.assertTrue(full["data_only"])
        self.assertGreaterEqual(len(full["injection_signals"]), 1)
        for sig in full["injection_signals"]:
            self.assertIn("page", sig)
            self.assertIn("pattern", sig)
            self.assertIn("snippet", sig)


    def test_page_limit_before_extraction(self):
        from io import BytesIO
        from pypdf import PdfWriter
        from engine.rescue_pdf import MAX_PAGES, rescue
        writer = PdfWriter()
        for _ in range(MAX_PAGES):
            writer.add_blank_page(width=100, height=100)
        raw = BytesIO()
        writer.write(raw)
        self.assertEqual(rescue(raw.getvalue(), preview=True)["page_count"], MAX_PAGES)
        writer.add_blank_page(width=100, height=100)
        raw = BytesIO()
        writer.write(raw)
        with self.assertRaisesRegex(ValueError, "Too many pages"):
            rescue(raw.getvalue(), preview=True)

    def test_pdfminer_flate_budget_and_restore(self):
        import zlib
        from unittest.mock import patch
        from pdfminer import pdftypes
        from pdfminer.psparser import LIT
        from engine import rescue_pdf

        def stream(data):
            return pdftypes.PDFStream({"Filter": LIT("FlateDecode")}, data).get_data()

        with patch.object(rescue_pdf, "MAX_FLATE", 10), patch.object(rescue_pdf, "MAX_TOTAL_FLATE", 12):
            with rescue_pdf.bounded_flate():
                with self.assertRaises(ValueError):
                    stream(zlib.compress(b"x" * 11))
                self.assertEqual(stream(zlib.compress(b"x" * 10)), b"x" * 10)
                with self.assertRaises(ValueError):
                    stream(zlib.compress(b"x" * 3))
                with self.assertRaises(ValueError):
                    stream(b"invalid")
        self.assertIs(pdftypes.zlib, zlib)

    def test_csv_formula_prefixes_and_json_fidelity(self):
        from engine.rescue_pdf import csv_cell
        for value in ["\ttext", "\rtext", "\ntext", "\u200b=1", "\ufeff\t@sum"]:
            self.assertEqual(csv_cell(value), "'" + value)
        from engine.rescue_pdf import export_csv
        import csv
        cells = [" -2+1", "-3.75", "＝2+1", "plain, text"]
        tables = [{"header": ["=1", "@x", "+a", "text"], "rows": [{"cells": cells}]}]
        rows = list(csv.reader(export_csv(tables).splitlines()))
        self.assertEqual(rows[0], ["'=1", "'@x", "'+a", "text"])
        self.assertEqual(rows[1], ["' -2+1", "-3.75", "'＝2+1", "plain, text"])
        self.assertEqual(cells[2], "＝2+1")


if __name__ == "__main__":
    unittest.main()
