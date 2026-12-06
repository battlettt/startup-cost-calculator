"""Tests for pure-Python OOXML .xlsx and live-formula sheets-csv exports."""

import base64
import csv
import io
import json
import math
import os
import re
import subprocess
import tempfile
import unittest
import xml.etree.ElementTree as ET
import zipfile

from tests.helpers import (
    EXAMPLES, FIXTURES, LABEL, NODE, ROOT, VALID_FIXTURES, base, load_json, model_of, run_cli,
)

from startup_costs.model import check
from startup_costs.reports import build_report
from startup_costs.xlsx import (
    INPUT_ROW_CASH,
    INPUT_ROW_CONTINGENCY,
    INPUT_ROW_PRICE,
    SUMMARY_ROW_BE_REVENUE,
    SUMMARY_ROW_BE_UNITS,
    SUMMARY_ROW_BURN,
    SUMMARY_ROW_CASH,
    SUMMARY_ROW_CASH_AFTER,
    SUMMARY_ROW_CONTINGENCY,
    SUMMARY_ROW_FIXED_BASIS,
    SUMMARY_ROW_MARGIN,
    SUMMARY_ROW_MARGIN_PCT,
    SUMMARY_ROW_OT_SUBTOTAL,
    SUMMARY_ROW_OT_TOTAL,
    SUMMARY_ROW_PAYBACK,
    SUMMARY_ROW_PRICE,
    SUMMARY_ROW_PROFIT,
    SUMMARY_ROW_RUNWAY,
    SUMMARY_ROW_RUNWAY_REV,
    SUMMARY_ROW_SHORTFALL,
    SUMMARY_ROW_VAR_COST,
    SUMMARY_ROW_VOLUME,
    col_letter,
    export_xlsx,
    render_sheets_csv,
    render_xlsx,
)

NS = {"m": "http://schemas.openxmlformats.org/spreadsheetml/2006/main"}
REQUIRED_ZIP_PARTS = {
    "[Content_Types].xml",
    "_rels/.rels",
    "xl/workbook.xml",
    "xl/_rels/workbook.xml.rels",
    "xl/styles.xml",
    "xl/sharedStrings.xml",
    "xl/worksheets/sheet1.xml",
    "xl/worksheets/sheet2.xml",
}


def report_for(data):
    model, errors, warnings = check(data)
    assert not errors, errors
    return build_report(model, warnings)


def col_index(letters):
    n = 0
    for ch in letters:
        n = n * 26 + (ord(ch) - 64)
    return n


def parse_workbook(xlsx_bytes):
    """Parse an .xlsx archive into sheet cell maps: {sheet_name: {ref: cell_info}}."""
    with zipfile.ZipFile(io.BytesIO(xlsx_bytes), "r") as zf:
        names = set(zf.namelist())
        parts = {name: zf.read(name) for name in names}
    # Verify every XML part parses cleanly
    xml_roots = {name: ET.fromstring(data) for name, data in parts.items()}

    ss_root = xml_roots["xl/sharedStrings.xml"]
    shared = [
        "".join(t.text or "" for t in si.findall(".//m:t", NS))
        for si in ss_root.findall("m:si", NS)
    ]

    wb_root = xml_roots["xl/workbook.xml"]
    sheet_names = [s.attrib["name"] for s in wb_root.findall(".//m:sheets/m:sheet", NS)]

    sheets = {}
    for idx, sname in enumerate(sheet_names, start=1):
        root = xml_roots[f"xl/worksheets/sheet{idx}.xml"]
        cells = {}
        for c in root.findall(".//m:sheetData/m:row/m:c", NS):
            ref = c.attrib["r"]
            t = c.attrib.get("t")
            f_el = c.find("m:f", NS)
            v_el = c.find("m:v", NS)
            formula = f_el.text if f_el is not None else None
            raw_v = v_el.text if v_el is not None else None
            if raw_v is None:
                val = "" if t == "str" else None
            elif t == "s":
                val = shared[int(raw_v)]
            elif t == "str":
                val = raw_v
            else:
                num = float(raw_v)
                val = int(num) if num.is_integer() and "." not in raw_v else num
            cells[ref] = {"formula": formula, "value": val, "type": t, "style": int(c.attrib.get("s", 0))}
        sheets[sname] = cells
    return {"names": names, "xml": xml_roots, "shared": shared, "sheets": sheets}


# ------------------------------------------------ mini Excel formula evaluator
# Used by tests to verify that live Excel formulas evaluate identically to both
# the cached <v> values and startup_costs' Python engine, including after edits.

_TOKEN_RE = re.compile(
    r'\s*(?:'
    r'(?P<STRING>"(?:[^"]|"")*")'
    r'|(?P<RANGE>(?:[A-Za-z_][A-Za-z0-9_]*!)?\$?[A-Z]+\$?\d+:\$?[A-Z]+\$?\d+)'
    r'|(?P<REF>(?:[A-Za-z_][A-Za-z0-9_]*!)?\$?[A-Z]+\$?\d+)'
    r'|(?P<FUNC>[A-Z][A-Z0-9_.]*(?=\s*\())'
    r'|(?P<NUM>\d+(?:\.\d+)?)'
    r'|(?P<OP><=|>=|<>|[=<>+\-*/(),])'
    r')'
)


def _excel_round(val, digits):
    factor = 10 ** int(digits)
    if val >= 0:
        return math.floor(val * factor + 0.5 + 1e-12) / factor
    return -math.floor(-val * factor + 0.5 + 1e-12) / factor


def _excel_roundup(val, digits):
    factor = 10 ** int(digits)
    if val >= 0:
        return math.ceil(val * factor - 1e-12) / factor
    return -math.ceil(-val * factor - 1e-12) / factor


class _EvalError(Exception):
    pass


class FormulaEvaluator:
    """Evaluates Excel formulas across parsed sheets (or a single CSV sheet)."""

    def __init__(self, sheets):
        # sheets: {sheet_name: {ref: {"formula": ..., "value": ...}}}
        self.sheets = sheets
        self._cache = {}

    def eval_cell(self, sheet, ref):
        key = (sheet, ref)
        if key in self._cache:
            return self._cache[key]
        cell = self.sheets[sheet].get(ref)
        if cell is None:
            return ""
        if cell["formula"] is None:
            v = cell["value"]
            return "" if v is None else v
        val = self.eval_expr(sheet, cell["formula"])
        self._cache[key] = val
        return val

    def _expand_range(self, current_sheet, token):
        if "!" in token:
            sheet, rng = token.split("!", 1)
        else:
            sheet, rng = current_sheet, token
        start, end = rng.split(":")
        m1 = re.match(r"^\$?([A-Z]+)\$?(\d+)$", start)
        m2 = re.match(r"^\$?([A-Z]+)\$?(\d+)$", end)
        c1, r1 = col_index(m1.group(1)), int(m1.group(2))
        c2, r2 = col_index(m2.group(1)), int(m2.group(2))
        vals = []
        for r in range(r1, r2 + 1):
            for c in range(c1, c2 + 1):
                vals.append(self.eval_cell(sheet, f"{col_letter(c)}{r}"))
        return vals

    def eval_expr(self, sheet, expr):
        if expr.startswith("="):
            expr = expr[1:]
        tokens = []
        pos = 0
        while pos < len(expr):
            m = _TOKEN_RE.match(expr, pos)
            if not m:
                raise AssertionError(f"Unrecognized formula token at {pos!r} in {expr!r}")
            tokens.append((m.lastgroup, m.group().strip()))
            pos = m.end()
        idx = [0]

        def peek():
            return tokens[idx[0]] if idx[0] < len(tokens) else (None, None)

        def take():
            tok = tokens[idx[0]]
            idx[0] += 1
            return tok

        def parse_cmp():
            left = parse_add()
            while peek()[0] == "OP" and peek()[1] in ("=", "<>", "<", "<=", ">", ">="):
                op = take()[1]
                right = parse_add()
                if op == "=":
                    left = (left == right)
                elif op == "<>":
                    left = (left != right)
                elif op == "<":
                    left = (left < right)
                elif op == "<=":
                    left = (left <= right)
                elif op == ">":
                    left = (left > right)
                elif op == ">=":
                    left = (left >= right)
            return left

        def parse_add():
            left = parse_mul()
            while peek()[0] == "OP" and peek()[1] in ("+", "-"):
                op = take()[1]
                right = parse_mul()
                if isinstance(left, str) or isinstance(right, str):
                    raise _EvalError("#VALUE!")
                left = left + right if op == "+" else left - right
            return left

        def parse_mul():
            left = parse_unary()
            while peek()[0] == "OP" and peek()[1] in ("*", "/"):
                op = take()[1]
                right = parse_unary()
                if isinstance(left, str) or isinstance(right, str):
                    raise _EvalError("#VALUE!")
                if op == "*":
                    left = left * right
                else:
                    if right == 0:
                        raise _EvalError("#DIV/0!")
                    left = left / right
            return left

        def parse_unary():
            if peek() == ("OP", "-"):
                take()
                v = parse_unary()
                if isinstance(v, str):
                    raise _EvalError("#VALUE!")
                return -v
            if peek() == ("OP", "+"):
                take()
                return parse_unary()
            return parse_atom()

        def skip_balanced_arg():
            depth = 0
            while idx[0] < len(tokens):
                t, v = peek()
                if t == "OP" and v == "(":
                    depth += 1
                elif t == "OP" and v == ")":
                    if depth == 0:
                        return
                    depth -= 1
                elif t == "OP" and v == "," and depth == 0:
                    return
                take()

        def parse_atom():
            kind, text = peek()
            if kind == "NUM":
                take()
                return float(text) if "." in text else int(text)
            if kind == "STRING":
                take()
                return text[1:-1].replace('""', '"')
            if kind == "REF":
                take()
                if "!" in text:
                    sh, ref = text.split("!", 1)
                else:
                    sh, ref = sheet, text
                return self.eval_cell(sh, ref.replace("$", ""))
            if kind == "RANGE":
                take()
                return self._expand_range(sheet, text)
            if kind == "FUNC":
                fn = take()[1]
                assert take() == ("OP", "(")
                if fn == "IF":
                    cond = parse_cmp()
                    assert take() == ("OP", ",")
                    if cond:
                        res = parse_cmp()
                        if peek() == ("OP", ","):
                            take()
                            skip_balanced_arg()
                    else:
                        skip_balanced_arg()
                        if peek() == ("OP", ","):
                            take()
                            res = parse_cmp()
                        else:
                            res = False
                    assert take() == ("OP", ")")
                    return res
                if fn == "IFERROR":
                    try:
                        res = parse_cmp()
                        assert take() == ("OP", ",")
                        skip_balanced_arg()
                        assert take() == ("OP", ")")
                        return res
                    except _EvalError:
                        skip_balanced_arg()
                        assert take() == ("OP", ",")
                        res = parse_cmp()
                        assert take() == ("OP", ")")
                        return res
                args = []
                if peek() != ("OP", ")"):
                    args.append(parse_cmp())
                    while peek() == ("OP", ","):
                        take()
                        args.append(parse_cmp())
                assert take() == ("OP", ")")
                if fn == "SUM":
                    nums = []
                    for a in args:
                        for item in (a if isinstance(a, list) else [a]):
                            if isinstance(item, (int, float)) and not isinstance(item, bool):
                                nums.append(item)
                    return sum(nums)
                if fn == "MIN":
                    nums = []
                    for a in args:
                        for item in (a if isinstance(a, list) else [a]):
                            if isinstance(item, (int, float)) and not isinstance(item, bool):
                                nums.append(item)
                    return min(nums)
                if fn == "ROUND":
                    return _excel_round(args[0], args[1])
                if fn == "ROUNDUP":
                    return _excel_roundup(args[0], args[1])
                if fn == "OR":
                    return any(bool(a) for a in args)
                if fn == "NOT":
                    return not bool(args[0])
                if fn == "ISNUMBER":
                    return isinstance(args[0], (int, float)) and not isinstance(args[0], bool)
                raise AssertionError(f"Unsupported function in test evaluator: {fn}")
            if kind == "OP" and text == "(":
                take()
                val = parse_cmp()
                assert take() == ("OP", ")")
                return val
            raise AssertionError(f"Unexpected token {kind}:{text} in {expr!r}")

        result = parse_cmp()
        assert idx[0] == len(tokens), f"Unconsumed tokens {tokens[idx[0]:]} in {expr!r}"
        return result


def assert_values_equal(test_case, actual, expected, msg=""):
    if isinstance(expected, str):
        test_case.assertEqual(actual, expected, msg)
    else:
        test_case.assertIsInstance(actual, (int, float), f"{msg}: expected numeric, got {actual!r}")
        test_case.assertAlmostEqual(float(actual), float(expected), places=6, msg=msg)


class XlsxStructure(unittest.TestCase):
    def test_required_ooxml_parts_and_valid_xml(self):
        data = render_xlsx(report_for(load_json(EXAMPLES[0])))
        wb = parse_workbook(data)
        self.assertEqual(wb["names"], REQUIRED_ZIP_PARTS)
        self.assertEqual(list(wb["sheets"].keys()), ["Summary", "Inputs"])
        # Workbook requests full recalc on load and lists both sheets
        calc_pr = wb["xml"]["xl/workbook.xml"].find("m:calcPr", NS)
        self.assertIsNotNone(calc_pr)
        self.assertEqual(calc_pr.attrib.get("fullCalcOnLoad"), "1")

    def test_currency_formats_in_styles(self):
        for cur, needle in (("USD", '"$"'), ("GBP", '"£"'), ("EUR", '"€"'), ("CHF", '"CHF "')):
            with self.subTest(currency=cur):
                wb = parse_workbook(render_xlsx(report_for(base(currency=cur))))
                num_fmts = wb["xml"]["xl/styles.xml"].findall(".//m:numFmts/m:numFmt", NS)
                codes = {el.attrib["numFmtId"]: el.attrib["formatCode"] for el in num_fmts}
                self.assertIn(needle, codes["164"])

    def test_export_xlsx_helper_matches_render_xlsx(self):
        model = model_of(load_json(EXAMPLES[0]))
        a = parse_workbook(export_xlsx(model))
        b = parse_workbook(render_xlsx(build_report(model)))
        self.assertEqual(a["sheets"], b["sheets"])

    def test_xml_special_characters_and_unicode_escape_cleanly(self):
        data = base(name='Cafe & <Bistro> "Alpha" — 東京')
        data["one_time_costs"][0]["name"] = "Espresso <Pro> & Co"
        wb = parse_workbook(render_xlsx(report_for(data)))
        self.assertIn('Cafe & <Bistro> "Alpha" — 東京 - Startup Cost Summary', wb["shared"])
        self.assertIn("Espresso <Pro> & Co", wb["shared"])


class XlsxFormulaAndValueParity(unittest.TestCase):
    KPI_ROWS = (
        SUMMARY_ROW_OT_SUBTOTAL,
        SUMMARY_ROW_CONTINGENCY,
        SUMMARY_ROW_OT_TOTAL,
        SUMMARY_ROW_CASH,
        SUMMARY_ROW_CASH_AFTER,
        SUMMARY_ROW_SHORTFALL,
        SUMMARY_ROW_BURN,
        SUMMARY_ROW_RUNWAY,
        SUMMARY_ROW_PRICE,
        SUMMARY_ROW_VAR_COST,
        SUMMARY_ROW_MARGIN,
        SUMMARY_ROW_MARGIN_PCT,
        SUMMARY_ROW_FIXED_BASIS,
        SUMMARY_ROW_BE_UNITS,
        SUMMARY_ROW_BE_REVENUE,
        SUMMARY_ROW_VOLUME,
        SUMMARY_ROW_PROFIT,
        SUMMARY_ROW_PAYBACK,
        SUMMARY_ROW_RUNWAY_REV,
    )

    def _assert_report_parity(self, report, label):
        wb = parse_workbook(render_xlsx(report))
        summary = wb["sheets"]["Summary"]
        evaluator = FormulaEvaluator(wb["sheets"])

        for idx, sc in enumerate(report["comparison"]["scenarios"]):
            col = col_letter(2 + idx)
            sa = sc["analysis"]
            ot = sa["one_time"]
            mo = sa["monthly"]
            rw = sa["runway"]
            be = sa["break_even"]
            rr = sa["runway_with_revenue"]

            def rw_expected(r):
                if r is None:
                    return "N/A"
                if r["status"] == "shortfall":
                    return "Shortfall"
                if r["status"] == "unlimited":
                    return "Unlimited"
                return r["months"]

            expected = {
                SUMMARY_ROW_OT_SUBTOTAL: ot["subtotal"],
                SUMMARY_ROW_CONTINGENCY: ot["contingency_amount"],
                SUMMARY_ROW_OT_TOTAL: ot["total"],
                SUMMARY_ROW_CASH: sa["starting_cash"],
                SUMMARY_ROW_CASH_AFTER: rw["cash_after_one_time"],
                SUMMARY_ROW_SHORTFALL: rw["shortfall"],
                SUMMARY_ROW_BURN: mo["total"],
                SUMMARY_ROW_RUNWAY: rw_expected(rw),
                SUMMARY_ROW_PRICE: be["unit_price"] if be["unit_price"] is not None else "N/A",
                SUMMARY_ROW_VAR_COST: be["variable_cost_per_unit"] if be["variable_cost_per_unit"] is not None else "N/A",
                SUMMARY_ROW_MARGIN: be["contribution_margin"] if be["contribution_margin"] is not None else "N/A",
                SUMMARY_ROW_MARGIN_PCT: round(be["margin_pct"] / 100.0, 4) if be["margin_pct"] is not None else "N/A",
                SUMMARY_ROW_FIXED_BASIS: be["fixed_costs"] if be["fixed_costs"] is not None else "N/A",
                SUMMARY_ROW_BE_UNITS: (
                    be["units_whole"] if be["status"] == "ok"
                    else ("Undefined" if be["status"] == "undefined" else "N/A")
                ),
                SUMMARY_ROW_BE_REVENUE: (
                    be["revenue"] if be["status"] == "ok"
                    else ("Undefined" if be["status"] == "undefined" else "N/A")
                ),
                SUMMARY_ROW_VOLUME: be["monthly_units"] if be["monthly_units"] is not None else "N/A",
                SUMMARY_ROW_PROFIT: be["monthly_profit"] if be["monthly_profit"] is not None else "N/A",
                SUMMARY_ROW_PAYBACK: (
                    be["months_to_break_even"] if be["months_status"] == "ok"
                    else ("Never" if be["months_status"] == "never" else "N/A")
                ),
                SUMMARY_ROW_RUNWAY_REV: rw_expected(rr),
            }

            for row_idx in self.KPI_ROWS:
                ref = f"{col}{row_idx}"
                cell = summary[ref]
                self.assertIsNotNone(cell["formula"], f"{label} {sc['name']} {ref} missing <f>")
                self.assertFalse(cell["formula"].startswith("="), f"{ref} formula must not have leading '='")
                assert_values_equal(
                    self, cell["value"], expected[row_idx],
                    f"{label} {sc['name']} {ref} cached <v>",
                )
                evaluated = evaluator.eval_cell("Summary", ref)
                assert_values_equal(
                    self, evaluated, expected[row_idx],
                    f"{label} {sc['name']} {ref} evaluated formula {cell['formula']!r}",
                )

        # Scenario highlights MIN formulas
        self.assertIsNotNone(summary["B31"]["formula"])
        self.assertIn("MIN(", summary["B31"]["formula"])
        assert_values_equal(self, evaluator.eval_cell("Summary", "B31"), summary["B31"]["value"])
        self.assertIsNotNone(summary["B32"]["formula"])
        self.assertIn("MIN(", summary["B32"]["formula"])
        assert_values_equal(self, evaluator.eval_cell("Summary", "B32"), summary["B32"]["value"])

    def test_all_samples_formula_and_cached_value_parity(self):
        for path in EXAMPLES:
            with self.subTest(sample=path.name):
                self._assert_report_parity(report_for(load_json(path)), path.name)

    def test_all_valid_edge_case_fixtures_parity(self):
        for path in VALID_FIXTURES:
            with self.subTest(fixture=path.name):
                self._assert_report_parity(report_for(load_json(path)), path.name)

    def test_editing_inputs_live_recalculates_identically_to_python_engine(self):
        """Mutating editable cells on Inputs reproduces the Python engine's new KPIs."""
        coffee = load_json(EXAMPLES[0])
        wb = parse_workbook(render_xlsx(report_for(coffee)))

        # Edit starting cash (18000 -> 25000), contingency (10% -> 15%), base price (4.75 -> 6.00)
        wb["sheets"]["Inputs"][f"C{INPUT_ROW_CASH}"]["value"] = 25000
        wb["sheets"]["Inputs"][f"C{INPUT_ROW_CONTINGENCY}"]["value"] = 0.15
        wb["sheets"]["Inputs"][f"C{INPUT_ROW_PRICE}"]["value"] = 6.0

        evaluator = FormulaEvaluator(wb["sheets"])

        # Compute ground truth with Python engine on matching edits
        edited = load_json(EXAMPLES[0])
        edited["starting_cash"] = 25000
        edited["contingency_pct"] = 15
        edited["revenue"]["unit_price"] = 6.0
        new_report = report_for(edited)

        for idx, sc in enumerate(new_report["comparison"]["scenarios"]):
            col = col_letter(2 + idx)
            sa = sc["analysis"]
            assert_values_equal(self, evaluator.eval_cell("Summary", f"{col}{SUMMARY_ROW_OT_TOTAL}"), sa["one_time"]["total"])
            assert_values_equal(self, evaluator.eval_cell("Summary", f"{col}{SUMMARY_ROW_RUNWAY}"), sa["runway"]["months"])
            assert_values_equal(self, evaluator.eval_cell("Summary", f"{col}{SUMMARY_ROW_MARGIN}"), sa["break_even"]["contribution_margin"])
            assert_values_equal(self, evaluator.eval_cell("Summary", f"{col}{SUMMARY_ROW_BE_UNITS}"), sa["break_even"]["units_whole"])
            assert_values_equal(self, evaluator.eval_cell("Summary", f"{col}{SUMMARY_ROW_PAYBACK}"), sa["break_even"]["months_to_break_even"])

    def test_lean_override_is_editable_literal_while_scaled_items_use_formulas(self):
        coffee = load_json(EXAMPLES[0])
        wb = parse_workbook(render_xlsx(report_for(coffee)))
        inp = wb["sheets"]["Inputs"]
        # Row 20: Cart and build-out (not overridden in lean -> formula)
        self.assertIsNotNone(inp["D20"]["formula"])
        self.assertEqual(inp["D20"]["value"], 6000)
        # Row 21: Espresso machine and grinder (overridden to 2500 in lean -> editable literal)
        self.assertIsNone(inp["D21"]["formula"])
        self.assertEqual(inp["D21"]["value"], 2500)
        # Standard & premium columns still scale Espresso machine by factor
        self.assertIsNotNone(inp["E21"]["formula"])
        self.assertEqual(inp["E21"]["value"], 4200)
        self.assertIsNotNone(inp["F21"]["formula"])
        self.assertEqual(inp["F21"]["value"], 5460)


class XlsxEdgeCases(unittest.TestCase):
    def test_zero_margin_produces_undefined_break_even_and_never_payback(self):
        data = base(revenue={"unit_price": 5, "variable_cost_per_unit": 5, "monthly_units": 100})
        wb = parse_workbook(render_xlsx(report_for(data)))
        summary = wb["sheets"]["Summary"]
        self.assertEqual(summary[f"C{SUMMARY_ROW_MARGIN}"]["value"], 0)
        self.assertEqual(summary[f"C{SUMMARY_ROW_BE_UNITS}"]["value"], "Undefined")
        self.assertEqual(summary[f"C{SUMMARY_ROW_BE_REVENUE}"]["value"], "Undefined")
        self.assertEqual(summary[f"C{SUMMARY_ROW_PAYBACK}"]["value"], "Never")

    def test_zero_cash_shows_shortfall(self):
        data = base(starting_cash=0)
        wb = parse_workbook(render_xlsx(report_for(data)))
        summary = wb["sheets"]["Summary"]
        self.assertEqual(summary[f"C{SUMMARY_ROW_RUNWAY}"]["value"], "Shortfall")
        self.assertEqual(summary[f"C{SUMMARY_ROW_SHORTFALL}"]["value"], 3850)

    def test_zero_burn_shows_unlimited_runway(self):
        data = base(monthly_costs=[])
        wb = parse_workbook(render_xlsx(report_for(data)))
        summary = wb["sheets"]["Summary"]
        self.assertEqual(summary[f"C{SUMMARY_ROW_BURN}"]["value"], 0)
        self.assertEqual(summary[f"C{SUMMARY_ROW_RUNWAY}"]["value"], "Unlimited")


class SheetsCsvFormat(unittest.TestCase):
    def test_sheets_csv_contains_live_formulas_and_evaluates_identically(self):
        for path in EXAMPLES:
            with self.subTest(sample=path.name):
                rep = report_for(load_json(path))
                csv_text = render_sheets_csv(rep)
                rows = list(csv.reader(io.StringIO(csv_text)))
                sheet = {}
                for r_idx, row in enumerate(rows, start=1):
                    for c_idx, raw in enumerate(row, start=1):
                        ref = f"{col_letter(c_idx)}{r_idx}"
                        if raw.startswith("="):
                            sheet[ref] = {"formula": raw, "value": None}
                        elif raw == "":
                            sheet[ref] = {"formula": None, "value": ""}
                        else:
                            try:
                                num = float(raw)
                                val = int(num) if num.is_integer() and "." not in raw else num
                            except ValueError:
                                val = raw
                            sheet[ref] = {"formula": None, "value": val}

                evaluator = FormulaEvaluator({"Sheet1": sheet})
                for idx, sc in enumerate(rep["comparison"]["scenarios"]):
                    col = col_letter(4 + idx)  # Col C is Base Plan, D+ are scenarios
                    sa = sc["analysis"]
                    self.assertTrue(sheet[f"{col}10"]["formula"].startswith("=ROUND(SUM("))
                    assert_values_equal(self, evaluator.eval_cell("Sheet1", f"{col}10"), sa["one_time"]["subtotal"])
                    assert_values_equal(self, evaluator.eval_cell("Sheet1", f"{col}12"), sa["one_time"]["total"])
                    assert_values_equal(self, evaluator.eval_cell("Sheet1", f"{col}16"), sa["monthly"]["total"])
                    rw_exp = (
                        "Shortfall" if sa["runway"]["status"] == "shortfall"
                        else ("Unlimited" if sa["runway"]["status"] == "unlimited" else sa["runway"]["months"])
                    )
                    assert_values_equal(self, evaluator.eval_cell("Sheet1", f"{col}17"), rw_exp)
                    assert_values_equal(self, evaluator.eval_cell("Sheet1", f"{col}20"), sa["break_even"]["contribution_margin"])
                    assert_values_equal(self, evaluator.eval_cell("Sheet1", f"{col}23"), sa["break_even"]["units_whole"])
                    assert_values_equal(self, evaluator.eval_cell("Sheet1", f"{col}27"), sa["break_even"]["months_to_break_even"])


class CliSpreadsheetExports(unittest.TestCase):
    def test_cli_xlsx_requires_output_path(self):
        code, out, err = run_cli("report", str(EXAMPLES[0]), "--format", "xlsx")
        self.assertEqual(code, 2)
        self.assertEqual(out, "")
        self.assertIn("--output", err)

    def test_cli_xlsx_writes_valid_workbook_with_out_and_output_flags(self):
        with tempfile.TemporaryDirectory() as tmp:
            for flag in ("--out", "--output", "-o"):
                target = os.path.join(tmp, f"model_{flag.strip('-')}.xlsx")
                code, out, err = run_cli("report", str(EXAMPLES[0]), "--format", "xlsx", flag, target)
                self.assertEqual(code, 0, err)
                self.assertEqual(out, "")
                self.assertIn("Wrote xlsx report", err)
                with open(target, "rb") as fh:
                    wb = parse_workbook(fh.read())
                self.assertEqual(wb["names"], REQUIRED_ZIP_PARTS)
                self.assertEqual(wb["sheets"]["Summary"]["C10"]["value"], 15510)

    def test_cli_sheets_csv_stdout_and_file(self):
        with tempfile.TemporaryDirectory() as tmp:
            code, out, err = run_cli("report", str(EXAMPLES[0]), "--format", "sheets-csv")
            self.assertEqual(code, 0, err)
            self.assertIn("=ROUND(SUM(", out)
            self.assertIn("=IF(", out)
            self.assertIn("IFERROR(", out)
            self.assertIn(LABEL, out)

            target = os.path.join(tmp, "coffee.csv")
            code2, out2, err2 = run_cli("report", str(EXAMPLES[0]), "-f", "sheets-csv", "--out", target)
            self.assertEqual(code2, 0, err2)
            self.assertEqual(out2, "")
            with open(target, encoding="utf-8", newline="") as fh:
                self.assertEqual(fh.read(), out)

    def test_cli_subprocess_xlsx_and_sheets_csv(self):
        env = dict(os.environ, PYTHONPATH=str(ROOT / "src"))
        with tempfile.TemporaryDirectory() as tmp:
            xlsx_path = os.path.join(tmp, "model.xlsx")
            proc = subprocess.run(
                [os.sys.executable, "-m", "startup_costs", "report", str(EXAMPLES[0]),
                 "--format", "xlsx", "--out", xlsx_path],
                capture_output=True, text=True, env=env, cwd=str(ROOT), check=False,
            )
            self.assertEqual(proc.returncode, 0, proc.stderr)
            with open(xlsx_path, "rb") as fh:
                wb = parse_workbook(fh.read())
            self.assertEqual(list(wb["sheets"].keys()), ["Summary", "Inputs"])


@unittest.skipUnless(NODE, "node is required for JS spreadsheet export parity tests")
class BrowserSpreadsheetParity(unittest.TestCase):
    def test_demo_page_exposes_spreadsheet_export_buttons(self):
        html = (ROOT / "docs" / "index.html").read_text(encoding="utf-8")
        self.assertIn('id="export-xlsx"', html)
        self.assertIn('id="export-sheets-csv"', html)

    def test_browser_xlsx_and_sheets_csv_match_python(self):
        for path in EXAMPLES:
            with self.subTest(sample=path.name):
                data = load_json(path)
                py_report = report_for(data)
                script = (
                    "const C = require(" + json.dumps(str(ROOT / "docs" / "app.js")) + ");"
                    "const data = " + json.dumps(data) + ";"
                    "const res = C.check(data);"
                    "const rep = { label: res.model.label || '', analysis: C.analyze(res.model), "
                    "comparison: C.compare(res.model), warnings: res.warnings };"
                    "const xlsx = Buffer.from(C.buildXlsx(rep)).toString('base64');"
                    "const csv = C.renderSheetsCsv(rep);"
                    "process.stdout.write(JSON.stringify({ xlsx, csv }));"
                )
                proc = subprocess.run([NODE, "-e", script], capture_output=True, text=True, check=True)
                js_out = json.loads(proc.stdout)

                # Formula CSV matches Python byte-for-byte
                self.assertEqual(js_out["csv"], render_sheets_csv(py_report))

                # Browser-built .xlsx is a valid ZIP/OOXML workbook with identical sheets, formulas & values
                js_wb = parse_workbook(base64.b64decode(js_out["xlsx"]))
                py_wb = parse_workbook(render_xlsx(py_report))
                self.assertEqual(js_wb["names"], REQUIRED_ZIP_PARTS)
                self.assertEqual(js_wb["sheets"], py_wb["sheets"])


if __name__ == "__main__":
    unittest.main()
