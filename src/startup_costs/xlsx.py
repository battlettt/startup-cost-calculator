"""Zero-dependency OOXML (.xlsx) and live-formula CSV (.csv) exporters.

Uses only the Python standard library (``zipfile``, ``xml.sax.saxutils``,
``csv``, ``io``) to generate a two-sheet Excel / Google Sheets / Apple Numbers
workbook:

  * ``Summary`` -- side-by-side scenario comparison driven by live spreadsheet
    formulas (``SUM``, ``IF``, ``IFERROR``, ``ROUND``, ``ROUNDUP``, ``MIN``),
    paired with exact cached ``<v>`` values from ``startup_costs``.
  * ``Inputs`` -- editable assumptions (starting cash, contingency %, unit
    price, variable cost, monthly sales, fixed-cost override) and itemized
    one-time and monthly recurring costs per scenario.

Also provides :func:`render_sheets_csv`, a single-sheet formula-CSV export that
imports directly into Google Sheets or Excel with live formulas intact.
"""

import csv
import io
import zipfile
from xml.sax.saxutils import escape as _xml_escape

from .calculations import CURRENCY_SYMBOLS

FOOTER = (
    "These figures are only as good as the assumptions entered. This is a "
    "planning estimate, not financial advice and not market data."
)

# Row indices on the Inputs sheet (fixed layout for global + scenario assumptions)
INPUT_ROW_CURRENCY = 5
INPUT_ROW_CASH = 6
INPUT_ROW_CONTINGENCY = 7

INPUT_ROW_OT_FACTOR = 11
INPUT_ROW_MO_FACTOR = 12
INPUT_ROW_PRICE = 13
INPUT_ROW_VAR_COST = 14
INPUT_ROW_VOLUME = 15
INPUT_ROW_FIXED_OVERRIDE = 16

INPUT_ROW_OT_HEADER = 19
INPUT_ROW_OT_START = 20

# Row indices on the Summary sheet
SUMMARY_ROW_HEADER = 5
SUMMARY_ROW_DESC = 6
SUMMARY_ROW_OT_SUBTOTAL = 8
SUMMARY_ROW_CONTINGENCY = 9
SUMMARY_ROW_OT_TOTAL = 10
SUMMARY_ROW_CASH = 11
SUMMARY_ROW_CASH_AFTER = 12
SUMMARY_ROW_SHORTFALL = 13
SUMMARY_ROW_BURN = 15
SUMMARY_ROW_RUNWAY = 16
SUMMARY_ROW_PRICE = 18
SUMMARY_ROW_VAR_COST = 19
SUMMARY_ROW_MARGIN = 20
SUMMARY_ROW_MARGIN_PCT = 21
SUMMARY_ROW_FIXED_BASIS = 22
SUMMARY_ROW_BE_UNITS = 23
SUMMARY_ROW_BE_REVENUE = 24
SUMMARY_ROW_VOLUME = 25
SUMMARY_ROW_PROFIT = 26
SUMMARY_ROW_PAYBACK = 27
SUMMARY_ROW_RUNWAY_REV = 28

# Style indices in xl/styles.xml
S_NORMAL = 0
S_TITLE = 1
S_BANNER = 2
S_NOTE = 3
S_SECTION = 4
S_TH_LEFT = 5
S_TH_RIGHT = 6
S_TEXT = 7
S_TEXT_MUTED = 8
S_INPUT_TEXT = 9
S_INPUT_CURR = 10
S_INPUT_PCT = 11
S_INPUT_INT = 12
S_INPUT_FACTOR = 13
S_CURR = 14
S_CURR_TOTAL = 15
S_LABEL_TOTAL = 16
S_PCT = 17
S_INT = 18
S_INT_HIGHLIGHT = 19
S_DEC = 20
S_DEC_HIGHLIGHT = 21
S_STATUS = 22
S_STATUS_HIGHLIGHT = 23
S_CURR_HIGHLIGHT = 24
S_DESC = 25
S_LABEL_HIGHLIGHT = 26

_ILLEGAL_XML_CHARS = {
    code: None
    for code in range(0x20)
    if code not in (0x09, 0x0A, 0x0D)
}


def col_letter(index):
    """Convert a 1-based column index to Excel column letters (1 -> 'A')."""
    if index < 1:
        raise ValueError("column index must be >= 1")
    letters = []
    while index > 0:
        index, rem = divmod(index - 1, 26)
        letters.append(chr(65 + rem))
    return "".join(reversed(letters))


def _clean_xml_text(value):
    return str(value).translate(_ILLEGAL_XML_CHARS)


def _xe(value):
    return _xml_escape(_clean_xml_text(value), {'"': "&quot;"})


def _num_str(value):
    """Compact XML numeric string (avoids trailing .0 on whole numbers)."""
    if isinstance(value, bool):
        raise ValueError("boolean is not a valid spreadsheet number")
    if isinstance(value, int):
        return str(value)
    if float(value).is_integer() and abs(value) < 1e15:
        return str(int(value))
    return repr(float(value))


def _currency_numfmt(currency):
    sym = CURRENCY_SYMBOLS.get(currency)
    if sym:
        quoted = '"' + sym + '"'
    else:
        safe = _clean_xml_text(currency).replace('"', "")
        quoted = '"' + safe + ' "'
    return f"{quoted}#,##0.00;-{quoted}#,##0.00;{quoted}0.00"


def _effective_scenarios(report):
    scenarios = report["comparison"]["scenarios"]
    if scenarios:
        return scenarios
    return [{
        "name": "standard",
        "description": "The plan as entered.",
        "one_time_factor": 1,
        "monthly_factor": 1,
        "overrides": [],
        "revenue_overrides": None,
        "analysis": report["analysis"],
    }]


class _SharedStrings:
    def __init__(self):
        self._index = {}
        self._values = []

    def add(self, text):
        clean = _clean_xml_text(text)
        idx = self._index.get(clean)
        if idx is None:
            idx = len(self._values)
            self._index[clean] = idx
            self._values.append(clean)
        return idx

    def to_xml(self):
        parts = [
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
            f'<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" '
            f'count="{len(self._values)}" uniqueCount="{len(self._values)}">',
        ]
        for text in self._values:
            escaped = _xml_escape(text)
            if text != text.strip() or "\n" in text:
                parts.append(f'<si><t xml:space="preserve">{escaped}</t></si>')
            else:
                parts.append(f"<si><t>{escaped}</t></si>")
        parts.append("</sst>")
        return "".join(parts)


class _SheetBuilder:
    """Minimal OOXML worksheet builder with strict row/column ordering."""

    def __init__(self, shared_strings):
        self._ss = shared_strings
        self._rows = {}
        self._row_heights = {}
        self._merges = []
        self._col_widths = {}

    def set_col_width(self, col_idx, width):
        self._col_widths[col_idx] = max(self._col_widths.get(col_idx, 0), width)

    def set_row_height(self, row_idx, height):
        self._row_heights[row_idx] = height

    def merge(self, r1, c1, r2, c2):
        self._merges.append(f"{col_letter(c1)}{r1}:{col_letter(c2)}{r2}")

    def _put(self, row_idx, col_idx, cell_xml):
        self._rows.setdefault(row_idx, {})[col_idx] = cell_xml

    def blank(self, row_idx, col_idx, style=S_NORMAL):
        ref = f"{col_letter(col_idx)}{row_idx}"
        self._put(row_idx, col_idx, f'<c r="{ref}" s="{style}"/>')

    def text(self, row_idx, col_idx, value, style=S_TEXT):
        ref = f"{col_letter(col_idx)}{row_idx}"
        idx = self._ss.add(value)
        self._put(row_idx, col_idx, f'<c r="{ref}" t="s" s="{style}"><v>{idx}</v></c>')

    def number(self, row_idx, col_idx, value, style=S_CURR):
        ref = f"{col_letter(col_idx)}{row_idx}"
        self._put(row_idx, col_idx, f'<c r="{ref}" s="{style}"><v>{_num_str(value)}</v></c>')

    def formula(self, row_idx, col_idx, expr, cached_value, style_num, style_str=None):
        """Write an Excel formula cell with its exact cached value."""
        ref = f"{col_letter(col_idx)}{row_idx}"
        expr_clean = expr[1:] if expr.startswith("=") else expr
        f_xml = f"<f>{_xml_escape(expr_clean)}</f>"
        if isinstance(cached_value, str):
            style = style_str if style_str is not None else style_num
            v_xml = f"<v>{_xml_escape(_clean_xml_text(cached_value))}</v>"
            self._put(row_idx, col_idx, f'<c r="{ref}" t="str" s="{style}">{f_xml}{v_xml}</c>')
        else:
            v_xml = f"<v>{_num_str(cached_value)}</v>"
            self._put(row_idx, col_idx, f'<c r="{ref}" s="{style_num}">{f_xml}{v_xml}</c>')

    def fill_banner(self, row_idx, c1, c2, text, style):
        self.text(row_idx, c1, text, style)
        for c in range(c1 + 1, c2 + 1):
            self.blank(row_idx, c, style)
        if c2 > c1:
            self.merge(row_idx, c1, row_idx, c2)

    def to_xml(self, tab_selected=False):
        max_row = max(self._rows) if self._rows else 1
        max_col = max((max(cols) for cols in self._rows.values() if cols), default=1)
        dim = f"A1:{col_letter(max_col)}{max_row}"
        selected_attr = ' tabSelected="1"' if tab_selected else ""

        parts = [
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
            '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">',
            f'<dimension ref="{dim}"/>',
            f'<sheetViews><sheetView{selected_attr} workbookViewId="0"/></sheetViews>',
            '<sheetFormatPr defaultRowHeight="20"/>',
        ]
        if self._col_widths:
            parts.append("<cols>")
            for col_idx in sorted(self._col_widths):
                w = self._col_widths[col_idx]
                parts.append(
                    f'<col min="{col_idx}" max="{col_idx}" width="{w:.2f}" customWidth="1"/>'
                )
            parts.append("</cols>")

        parts.append("<sheetData>")
        for row_idx in sorted(self._rows):
            cols = self._rows[row_idx]
            ht = self._row_heights.get(row_idx)
            ht_attr = f' ht="{ht}" customHeight="1"' if ht is not None else ""
            parts.append(f'<row r="{row_idx}"{ht_attr}>')
            for col_idx in sorted(cols):
                parts.append(cols[col_idx])
            parts.append("</row>")
        parts.append("</sheetData>")

        if self._merges:
            parts.append(f'<mergeCells count="{len(self._merges)}">')
            for ref in self._merges:
                parts.append(f'<mergeCell ref="{ref}"/>')
            parts.append("</mergeCells>")

        parts.append("</worksheet>")
        return "".join(parts)


def _styles_xml(currency):
    curr_fmt = _xe(_currency_numfmt(currency))
    return (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
        '<numFmts count="6">'
        f'<numFmt numFmtId="164" formatCode="{curr_fmt}"/>'
        '<numFmt numFmtId="165" formatCode="#,##0"/>'
        '<numFmt numFmtId="166" formatCode="#,##0.00"/>'
        '<numFmt numFmtId="167" formatCode="0.00"/>'
        '<numFmt numFmtId="168" formatCode="0.0%"/>'
        '<numFmt numFmtId="169" formatCode="0.00&quot;x&quot;"/>'
        '</numFmts>'
        '<fonts count="8">'
        '<font><sz val="11"/><color rgb="FF1F2328"/><name val="Calibri"/></font>'
        '<font><b/><sz val="14"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font>'
        '<font><b/><sz val="10"/><color rgb="FF8A4B00"/><name val="Calibri"/></font>'
        '<font><i/><sz val="10"/><color rgb="FF57606A"/><name val="Calibri"/></font>'
        '<font><b/><sz val="11"/><color rgb="FF1F3864"/><name val="Calibri"/></font>'
        '<font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font>'
        '<font><sz val="11"/><color rgb="FF0B5CAD"/><name val="Calibri"/></font>'
        '<font><b/><sz val="11"/><color rgb="FF1F2328"/><name val="Calibri"/></font>'
        '</fonts>'
        '<fills count="8">'
        '<fill><patternFill patternType="none"/></fill>'
        '<fill><patternFill patternType="gray125"/></fill>'
        '<fill><patternFill patternType="solid"><fgColor rgb="FF1F3864"/><bgColor indexed="64"/></patternFill></fill>'
        '<fill><patternFill patternType="solid"><fgColor rgb="FFFFF8E1"/><bgColor indexed="64"/></patternFill></fill>'
        '<fill><patternFill patternType="solid"><fgColor rgb="FFD9E2F3"/><bgColor indexed="64"/></patternFill></fill>'
        '<fill><patternFill patternType="solid"><fgColor rgb="FF2F5597"/><bgColor indexed="64"/></patternFill></fill>'
        '<fill><patternFill patternType="solid"><fgColor rgb="FFEEF4FB"/><bgColor indexed="64"/></patternFill></fill>'
        '<fill><patternFill patternType="solid"><fgColor rgb="FFF2F4F8"/><bgColor indexed="64"/></patternFill></fill>'
        '</fills>'
        '<borders count="3">'
        '<border><left/><right/><top/><bottom/><diagonal/></border>'
        '<border>'
        '<left style="thin"><color rgb="FFD0D7DE"/></left>'
        '<right style="thin"><color rgb="FFD0D7DE"/></right>'
        '<top style="thin"><color rgb="FFD0D7DE"/></top>'
        '<bottom style="thin"><color rgb="FFD0D7DE"/></bottom>'
        '<diagonal/>'
        '</border>'
        '<border>'
        '<left style="thin"><color rgb="FFD0D7DE"/></left>'
        '<right style="thin"><color rgb="FFD0D7DE"/></right>'
        '<top style="thin"><color rgb="FF1F3864"/></top>'
        '<bottom style="double"><color rgb="FF1F3864"/></bottom>'
        '<diagonal/>'
        '</border>'
        '</borders>'
        '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>'
        '<cellXfs count="27">'
        # 0: S_NORMAL
        '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>'
        # 1: S_TITLE
        '<xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1" applyAlignment="1">'
        '<alignment horizontal="left" vertical="center"/></xf>'
        # 2: S_BANNER
        '<xf numFmtId="0" fontId="2" fillId="3" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1">'
        '<alignment horizontal="left" vertical="center" wrapText="1"/></xf>'
        # 3: S_NOTE
        '<xf numFmtId="0" fontId="3" fillId="0" borderId="0" xfId="0" applyFont="1" applyAlignment="1">'
        '<alignment horizontal="left" vertical="center"/></xf>'
        # 4: S_SECTION
        '<xf numFmtId="0" fontId="4" fillId="4" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1">'
        '<alignment horizontal="left" vertical="center"/></xf>'
        # 5: S_TH_LEFT
        '<xf numFmtId="0" fontId="5" fillId="5" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1">'
        '<alignment horizontal="left" vertical="center"/></xf>'
        # 6: S_TH_RIGHT
        '<xf numFmtId="0" fontId="5" fillId="5" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1">'
        '<alignment horizontal="right" vertical="center"/></xf>'
        # 7: S_TEXT
        '<xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyFont="1" applyBorder="1" applyAlignment="1">'
        '<alignment horizontal="left" vertical="center"/></xf>'
        # 8: S_TEXT_MUTED
        '<xf numFmtId="0" fontId="3" fillId="0" borderId="1" xfId="0" applyFont="1" applyBorder="1" applyAlignment="1">'
        '<alignment horizontal="left" vertical="center" wrapText="1"/></xf>'
        # 9: S_INPUT_TEXT
        '<xf numFmtId="0" fontId="6" fillId="6" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1">'
        '<alignment horizontal="right" vertical="center"/></xf>'
        # 10: S_INPUT_CURR
        '<xf numFmtId="164" fontId="6" fillId="6" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1">'
        '<alignment horizontal="right" vertical="center"/></xf>'
        # 11: S_INPUT_PCT
        '<xf numFmtId="168" fontId="6" fillId="6" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1">'
        '<alignment horizontal="right" vertical="center"/></xf>'
        # 12: S_INPUT_INT
        '<xf numFmtId="165" fontId="6" fillId="6" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1">'
        '<alignment horizontal="right" vertical="center"/></xf>'
        # 13: S_INPUT_FACTOR
        '<xf numFmtId="169" fontId="6" fillId="6" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1">'
        '<alignment horizontal="right" vertical="center"/></xf>'
        # 14: S_CURR
        '<xf numFmtId="164" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyBorder="1" applyAlignment="1">'
        '<alignment horizontal="right" vertical="center"/></xf>'
        # 15: S_CURR_TOTAL
        '<xf numFmtId="164" fontId="7" fillId="7" borderId="2" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1">'
        '<alignment horizontal="right" vertical="center"/></xf>'
        # 16: S_LABEL_TOTAL
        '<xf numFmtId="0" fontId="7" fillId="7" borderId="2" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1">'
        '<alignment horizontal="left" vertical="center"/></xf>'
        # 17: S_PCT
        '<xf numFmtId="168" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyBorder="1" applyAlignment="1">'
        '<alignment horizontal="right" vertical="center"/></xf>'
        # 18: S_INT
        '<xf numFmtId="165" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyBorder="1" applyAlignment="1">'
        '<alignment horizontal="right" vertical="center"/></xf>'
        # 19: S_INT_HIGHLIGHT
        '<xf numFmtId="165" fontId="4" fillId="7" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1">'
        '<alignment horizontal="right" vertical="center"/></xf>'
        # 20: S_DEC
        '<xf numFmtId="167" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyBorder="1" applyAlignment="1">'
        '<alignment horizontal="right" vertical="center"/></xf>'
        # 21: S_DEC_HIGHLIGHT
        '<xf numFmtId="167" fontId="4" fillId="7" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1">'
        '<alignment horizontal="right" vertical="center"/></xf>'
        # 22: S_STATUS
        '<xf numFmtId="0" fontId="3" fillId="0" borderId="1" xfId="0" applyFont="1" applyBorder="1" applyAlignment="1">'
        '<alignment horizontal="right" vertical="center"/></xf>'
        # 23: S_STATUS_HIGHLIGHT
        '<xf numFmtId="0" fontId="2" fillId="3" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1">'
        '<alignment horizontal="right" vertical="center"/></xf>'
        # 24: S_CURR_HIGHLIGHT
        '<xf numFmtId="164" fontId="4" fillId="7" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1">'
        '<alignment horizontal="right" vertical="center"/></xf>'
        # 25: S_DESC
        '<xf numFmtId="0" fontId="3" fillId="7" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1">'
        '<alignment horizontal="left" vertical="center" wrapText="1"/></xf>'
        # 26: S_LABEL_HIGHLIGHT
        '<xf numFmtId="0" fontId="4" fillId="7" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1">'
        '<alignment horizontal="left" vertical="center"/></xf>'
        '</cellXfs>'
        '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>'
        '</styleSheet>'
    )


def _content_types_xml():
    return (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
        '<Default Extension="xml" ContentType="application/xml"/>'
        '<Override PartName="/xl/workbook.xml" '
        'ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'
        '<Override PartName="/xl/worksheets/sheet1.xml" '
        'ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>'
        '<Override PartName="/xl/worksheets/sheet2.xml" '
        'ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>'
        '<Override PartName="/xl/styles.xml" '
        'ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>'
        '<Override PartName="/xl/sharedStrings.xml" '
        'ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/>'
        '</Types>'
    )


def _root_rels_xml():
    return (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
        '<Relationship Id="rId1" '
        'Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" '
        'Target="xl/workbook.xml"/>'
        '</Relationships>'
    )


def _workbook_xml():
    return (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" '
        'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
        '<sheets>'
        '<sheet name="Summary" sheetId="1" r:id="rId1"/>'
        '<sheet name="Inputs" sheetId="2" r:id="rId2"/>'
        '</sheets>'
        '<calcPr calcId="191029" fullCalcOnLoad="1"/>'
        '</workbook>'
    )


def _workbook_rels_xml():
    return (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
        '<Relationship Id="rId1" '
        'Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" '
        'Target="worksheets/sheet1.xml"/>'
        '<Relationship Id="rId2" '
        'Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" '
        'Target="worksheets/sheet2.xml"/>'
        '<Relationship Id="rId3" '
        'Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" '
        'Target="styles.xml"/>'
        '<Relationship Id="rId4" '
        'Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" '
        'Target="sharedStrings.xml"/>'
        '</Relationships>'
    )


def _base_revenue_fields(analysis):
    be = analysis["break_even"]
    if be["status"] == "no_revenue":
        return None
    return {
        "unit_price": be["unit_price"],
        "variable_cost_per_unit": be["variable_cost_per_unit"],
        "monthly_units": be["monthly_units"],
        "fixed_cost_override": be["fixed_costs"] if be["fixed_cost_source"] == "override" else None,
    }


def _build_inputs_sheet(report, scenarios, shared_strings):
    """Build Sheet 2 (Inputs) and return (xml_str, layout_info)."""
    ws = _SheetBuilder(shared_strings)
    a = report["analysis"]
    last_col = 3 + len(scenarios)

    ws.set_col_width(1, 34)
    ws.set_col_width(2, 24)
    ws.set_col_width(3, 16)
    for i in range(len(scenarios)):
        ws.set_col_width(4 + i, 16)

    ws.set_row_height(1, 28)
    ws.fill_banner(1, 1, last_col, f"{a['name']} - Editable Inputs", S_TITLE)
    banner_text = report["label"] or "Assumptions only: edit blue cells to update the Summary sheet live."
    ws.set_row_height(2, 24)
    ws.fill_banner(2, 1, last_col, banner_text, S_BANNER if report["label"] else S_NOTE)

    # Global assumptions
    ws.fill_banner(4, 1, last_col, "GLOBAL ASSUMPTIONS (Edit blue cells)", S_SECTION)
    ws.text(INPUT_ROW_CURRENCY, 1, "Currency", S_TEXT)
    ws.text(INPUT_ROW_CURRENCY, 2, "Display code", S_TEXT_MUTED)
    ws.text(INPUT_ROW_CURRENCY, 3, a["currency"], S_INPUT_TEXT)

    ws.text(INPUT_ROW_CASH, 1, "Starting Cash", S_TEXT)
    ws.text(INPUT_ROW_CASH, 2, "Available before opening", S_TEXT_MUTED)
    ws.number(INPUT_ROW_CASH, 3, a["starting_cash"], S_INPUT_CURR)

    ws.text(INPUT_ROW_CONTINGENCY, 1, "Contingency Buffer (%)", S_TEXT)
    ws.text(INPUT_ROW_CONTINGENCY, 2, "Added to one-time subtotal", S_TEXT_MUTED)
    ws.number(INPUT_ROW_CONTINGENCY, 3, a["one_time"]["contingency_pct"] / 100.0, S_INPUT_PCT)

    # Scenario assumptions
    ws.fill_banner(9, 1, last_col, "SCENARIO ASSUMPTIONS", S_SECTION)
    ws.text(10, 1, "Assumption", S_TH_LEFT)
    ws.text(10, 2, "Notes", S_TH_LEFT)
    ws.text(10, 3, "Base Plan", S_TH_RIGHT)
    for i, sc in enumerate(scenarios):
        ws.text(10, 4 + i, sc["name"], S_TH_RIGHT)

    ws.text(INPUT_ROW_OT_FACTOR, 1, "One-Time Cost Factor", S_TEXT)
    ws.text(INPUT_ROW_OT_FACTOR, 2, "Multiplies base one-time items", S_TEXT_MUTED)
    ws.number(INPUT_ROW_OT_FACTOR, 3, 1, S_INPUT_FACTOR)
    for i, sc in enumerate(scenarios):
        ws.number(INPUT_ROW_OT_FACTOR, 4 + i, sc["one_time_factor"], S_INPUT_FACTOR)

    ws.text(INPUT_ROW_MO_FACTOR, 1, "Monthly Cost Factor", S_TEXT)
    ws.text(INPUT_ROW_MO_FACTOR, 2, "Multiplies base monthly items", S_TEXT_MUTED)
    ws.number(INPUT_ROW_MO_FACTOR, 3, 1, S_INPUT_FACTOR)
    for i, sc in enumerate(scenarios):
        ws.number(INPUT_ROW_MO_FACTOR, 4 + i, sc["monthly_factor"], S_INPUT_FACTOR)

    base_rev = _base_revenue_fields(a)
    rev_rows = [
        (INPUT_ROW_PRICE, "Price per Unit", "Selling price per sale", "unit_price", S_INPUT_CURR, S_CURR),
        (INPUT_ROW_VAR_COST, "Variable Cost per Unit", "Direct cost per sale", "variable_cost_per_unit", S_INPUT_CURR, S_CURR),
        (INPUT_ROW_VOLUME, "Expected Monthly Sales (Units)", "Assumed monthly volume", "monthly_units", S_INPUT_INT, S_INT),
        (INPUT_ROW_FIXED_OVERRIDE, "Fixed-Cost Override (Optional)", "Replaces monthly burn in break-even", "fixed_cost_override", S_INPUT_CURR, S_CURR),
    ]
    for row_idx, label, note, key, input_style, formula_style in rev_rows:
        ws.text(row_idx, 1, label, S_TEXT)
        ws.text(row_idx, 2, note, S_TEXT_MUTED)
        base_val = base_rev[key] if base_rev is not None else None
        if base_val is not None:
            ws.number(row_idx, 3, base_val, input_style)
        else:
            ws.blank(row_idx, 3, input_style)

        for i, sc in enumerate(scenarios):
            col_idx = 4 + i
            sc_rev_ov = sc.get("revenue_overrides") or {}
            sc_rev = _base_revenue_fields(sc["analysis"])
            sc_val = sc_rev[key] if sc_rev is not None else None
            if key in sc_rev_ov and sc_rev_ov[key] is not None:
                ws.number(row_idx, col_idx, sc_val, input_style)
            else:
                cached = sc_val if sc_val is not None else ""
                ws.formula(
                    row_idx, col_idx,
                    f'IF($C{row_idx}="","",$C{row_idx})',
                    cached,
                    formula_style,
                    S_STATUS,
                )

    # One-time opening costs
    ws.fill_banner(18, 1, last_col, "ONE-TIME OPENING COSTS (Paid once before or at opening)", S_SECTION)
    ws.text(INPUT_ROW_OT_HEADER, 1, "Item", S_TH_LEFT)
    ws.text(INPUT_ROW_OT_HEADER, 2, "Category", S_TH_LEFT)
    ws.text(INPUT_ROW_OT_HEADER, 3, "Base Amount", S_TH_RIGHT)
    for i, sc in enumerate(scenarios):
        ws.text(INPUT_ROW_OT_HEADER, 4 + i, sc["name"], S_TH_RIGHT)

    ot_items = a["one_time"]["items"]
    ot_start = INPUT_ROW_OT_START
    if ot_items:
        for idx, item in enumerate(ot_items):
            r = ot_start + idx
            ws.text(r, 1, item["name"], S_TEXT)
            ws.text(r, 2, item["category"], S_TEXT_MUTED)
            ws.number(r, 3, item["amount"], S_INPUT_CURR)
            for i, sc in enumerate(scenarios):
                col_idx = 4 + i
                sc_col = col_letter(col_idx)
                overrides = {
                    (o["kind"], o["item"]) for o in sc["overrides"]
                }
                sc_item = sc["analysis"]["one_time"]["items"][idx]
                if ("one_time", item["name"]) in overrides:
                    ws.number(r, col_idx, sc_item["amount"], S_INPUT_CURR)
                else:
                    ws.formula(
                        r, col_idx,
                        f"ROUND($C{r}*{sc_col}${INPUT_ROW_OT_FACTOR},2)",
                        sc_item["amount"],
                        S_CURR,
                    )
        ot_end = ot_start + len(ot_items) - 1
    else:
        r = ot_start
        ws.text(r, 1, "(none entered)", S_TEXT_MUTED)
        ws.text(r, 2, "", S_TEXT_MUTED)
        ws.number(r, 3, 0, S_INPUT_CURR)
        for i in range(len(scenarios)):
            col_idx = 4 + i
            sc_col = col_letter(col_idx)
            ws.formula(
                r, col_idx,
                f"ROUND($C{r}*{sc_col}${INPUT_ROW_OT_FACTOR},2)",
                0,
                S_CURR,
            )
        ot_end = ot_start

    ot_total_row = ot_end + 1
    ws.text(ot_total_row, 1, "One-Time Subtotal", S_LABEL_TOTAL)
    ws.blank(ot_total_row, 2, S_LABEL_TOTAL)
    ws.formula(ot_total_row, 3, f"ROUND(SUM(C{ot_start}:C{ot_end}),2)", a["one_time"]["subtotal"], S_CURR_TOTAL)
    for i, sc in enumerate(scenarios):
        col_idx = 4 + i
        sc_col = col_letter(col_idx)
        ws.formula(
            ot_total_row, col_idx,
            f"ROUND(SUM({sc_col}{ot_start}:{sc_col}{ot_end}),2)",
            sc["analysis"]["one_time"]["subtotal"],
            S_CURR_TOTAL,
        )

    # Monthly recurring costs
    mo_section_row = ot_total_row + 2
    mo_header_row = mo_section_row + 1
    mo_start = mo_header_row + 1

    ws.fill_banner(mo_section_row, 1, last_col, "MONTHLY RECURRING COSTS (Paid every month, sales or not)", S_SECTION)
    ws.text(mo_header_row, 1, "Item", S_TH_LEFT)
    ws.text(mo_header_row, 2, "Category", S_TH_LEFT)
    ws.text(mo_header_row, 3, "Base Amount", S_TH_RIGHT)
    for i, sc in enumerate(scenarios):
        ws.text(mo_header_row, 4 + i, sc["name"], S_TH_RIGHT)

    mo_items = a["monthly"]["items"]
    if mo_items:
        for idx, item in enumerate(mo_items):
            r = mo_start + idx
            ws.text(r, 1, item["name"], S_TEXT)
            ws.text(r, 2, item["category"], S_TEXT_MUTED)
            ws.number(r, 3, item["amount"], S_INPUT_CURR)
            for i, sc in enumerate(scenarios):
                col_idx = 4 + i
                sc_col = col_letter(col_idx)
                overrides = {
                    (o["kind"], o["item"]) for o in sc["overrides"]
                }
                sc_item = sc["analysis"]["monthly"]["items"][idx]
                if ("monthly", item["name"]) in overrides:
                    ws.number(r, col_idx, sc_item["amount"], S_INPUT_CURR)
                else:
                    ws.formula(
                        r, col_idx,
                        f"ROUND($C{r}*{sc_col}${INPUT_ROW_MO_FACTOR},2)",
                        sc_item["amount"],
                        S_CURR,
                    )
        mo_end = mo_start + len(mo_items) - 1
    else:
        r = mo_start
        ws.text(r, 1, "(none entered)", S_TEXT_MUTED)
        ws.text(r, 2, "", S_TEXT_MUTED)
        ws.number(r, 3, 0, S_INPUT_CURR)
        for i in range(len(scenarios)):
            col_idx = 4 + i
            sc_col = col_letter(col_idx)
            ws.formula(
                r, col_idx,
                f"ROUND($C{r}*{sc_col}${INPUT_ROW_MO_FACTOR},2)",
                0,
                S_CURR,
            )
        mo_end = mo_start

    mo_total_row = mo_end + 1
    ws.text(mo_total_row, 1, "Monthly Fixed Burn", S_LABEL_TOTAL)
    ws.blank(mo_total_row, 2, S_LABEL_TOTAL)
    ws.formula(mo_total_row, 3, f"ROUND(SUM(C{mo_start}:C{mo_end}),2)", a["monthly"]["total"], S_CURR_TOTAL)
    for i, sc in enumerate(scenarios):
        col_idx = 4 + i
        sc_col = col_letter(col_idx)
        ws.formula(
            mo_total_row, col_idx,
            f"ROUND(SUM({sc_col}{mo_start}:{sc_col}{mo_end}),2)",
            sc["analysis"]["monthly"]["total"],
            S_CURR_TOTAL,
        )

    layout = {
        "ot_start": ot_start,
        "ot_end": ot_end,
        "ot_total_row": ot_total_row,
        "mo_start": mo_start,
        "mo_end": mo_end,
        "mo_total_row": mo_total_row,
    }
    return ws.to_xml(tab_selected=False), layout


def _runway_cached(runway):
    if runway is None:
        return "N/A"
    if runway["status"] == "shortfall":
        return "Shortfall"
    if runway["status"] == "unlimited":
        return "Unlimited"
    return runway["months"]


def _build_summary_sheet(report, scenarios, layout, shared_strings):
    """Build Sheet 1 (Summary) referencing Inputs via live Excel/Sheets formulas."""
    ws = _SheetBuilder(shared_strings)
    a = report["analysis"]
    n_sc = len(scenarios)
    notes_col = 2 + n_sc

    ws.set_col_width(1, 36)
    for i in range(n_sc):
        ws.set_col_width(2 + i, 18)
    ws.set_col_width(notes_col, 42)

    ws.set_row_height(1, 28)
    ws.fill_banner(1, 1, notes_col, f"{a['name']} - Startup Cost Summary", S_TITLE)
    banner_text = report["label"] or "Planning estimate only - assumptions entered by user."
    ws.set_row_height(2, 24)
    ws.fill_banner(2, 1, notes_col, banner_text, S_BANNER if report["label"] else S_NOTE)
    ws.fill_banner(
        3, 1, notes_col,
        "Every metric below recalculates live from the Inputs tab (edit blue cells on Inputs).",
        S_NOTE,
    )

    ws.text(SUMMARY_ROW_HEADER, 1, "Metric", S_TH_LEFT)
    for i, sc in enumerate(scenarios):
        ws.text(SUMMARY_ROW_HEADER, 2 + i, sc["name"], S_TH_RIGHT)
    ws.text(SUMMARY_ROW_HEADER, notes_col, "How it is calculated", S_TH_LEFT)

    ws.set_row_height(SUMMARY_ROW_DESC, 28)
    ws.text(SUMMARY_ROW_DESC, 1, "Scenario Description", S_DESC)
    for i, sc in enumerate(scenarios):
        ws.text(SUMMARY_ROW_DESC, 2 + i, sc["description"] or "", S_DESC)
    ws.text(SUMMARY_ROW_DESC, notes_col, "Scenario assumptions defined on Inputs", S_DESC)

    # Section: Opening Costs & Cash
    ws.fill_banner(7, 1, notes_col, "OPENING COSTS & CASH", S_SECTION)
    ws.text(SUMMARY_ROW_OT_SUBTOTAL, 1, "Opening Cost (One-Time Subtotal)", S_TEXT)
    ws.text(SUMMARY_ROW_OT_SUBTOTAL, notes_col, "Sum of one-time opening items on Inputs", S_TEXT_MUTED)
    ws.text(SUMMARY_ROW_CONTINGENCY, 1, "Contingency Buffer", S_TEXT)
    ws.text(SUMMARY_ROW_CONTINGENCY, notes_col, "Opening Cost x Contingency %", S_TEXT_MUTED)
    ws.text(SUMMARY_ROW_OT_TOTAL, 1, "Total Opening Cost", S_LABEL_TOTAL)
    ws.text(SUMMARY_ROW_OT_TOTAL, notes_col, "Opening Cost + Contingency Buffer", S_TEXT_MUTED)
    ws.text(SUMMARY_ROW_CASH, 1, "Starting Cash", S_TEXT)
    ws.text(SUMMARY_ROW_CASH, notes_col, "Cash available before opening (Inputs)", S_TEXT_MUTED)
    ws.text(SUMMARY_ROW_CASH_AFTER, 1, "Cash After Opening", S_TEXT)
    ws.text(SUMMARY_ROW_CASH_AFTER, notes_col, "Starting Cash - Total Opening Cost", S_TEXT_MUTED)
    ws.text(SUMMARY_ROW_SHORTFALL, 1, "Opening Shortfall", S_TEXT)
    ws.text(SUMMARY_ROW_SHORTFALL, notes_col, "Extra cash needed just to open (if any)", S_TEXT_MUTED)

    # Section: Monthly Burn & Runway
    ws.fill_banner(14, 1, notes_col, "MONTHLY BURN & RUNWAY", S_SECTION)
    ws.text(SUMMARY_ROW_BURN, 1, "Monthly Fixed Burn", S_LABEL_HIGHLIGHT)
    ws.text(SUMMARY_ROW_BURN, notes_col, "Sum of monthly recurring items on Inputs", S_TEXT_MUTED)
    ws.text(SUMMARY_ROW_RUNWAY, 1, "Cash Runway (Months, No Sales)", S_LABEL_HIGHLIGHT)
    ws.text(SUMMARY_ROW_RUNWAY, notes_col, "Cash After Opening / Monthly Fixed Burn", S_TEXT_MUTED)

    # Section: Unit Economics, Break-Even & Payback
    ws.fill_banner(17, 1, notes_col, "UNIT ECONOMICS, BREAK-EVEN & PAYBACK", S_SECTION)
    ws.text(SUMMARY_ROW_PRICE, 1, "Price per Unit", S_TEXT)
    ws.text(SUMMARY_ROW_PRICE, notes_col, "Selling price from Inputs", S_TEXT_MUTED)
    ws.text(SUMMARY_ROW_VAR_COST, 1, "Variable Cost per Unit", S_TEXT)
    ws.text(SUMMARY_ROW_VAR_COST, notes_col, "Direct variable cost per unit from Inputs", S_TEXT_MUTED)
    ws.text(SUMMARY_ROW_MARGIN, 1, "Gross Margin per Unit", S_LABEL_HIGHLIGHT)
    ws.text(SUMMARY_ROW_MARGIN, notes_col, "Price per Unit - Variable Cost per Unit", S_TEXT_MUTED)
    ws.text(SUMMARY_ROW_MARGIN_PCT, 1, "Gross Margin (%)", S_TEXT)
    ws.text(SUMMARY_ROW_MARGIN_PCT, notes_col, "Gross Margin per Unit / Price per Unit", S_TEXT_MUTED)
    ws.text(SUMMARY_ROW_FIXED_BASIS, 1, "Break-Even Fixed Cost Basis", S_TEXT)
    ws.text(SUMMARY_ROW_FIXED_BASIS, notes_col, "Fixed-Cost Override if set, else Monthly Burn", S_TEXT_MUTED)
    ws.text(SUMMARY_ROW_BE_UNITS, 1, "Break-Even Units / Month", S_LABEL_HIGHLIGHT)
    ws.text(SUMMARY_ROW_BE_UNITS, notes_col, "Fixed Cost Basis / Gross Margin (rounded up)", S_TEXT_MUTED)
    ws.text(SUMMARY_ROW_BE_REVENUE, 1, "Break-Even Monthly Revenue", S_TEXT)
    ws.text(SUMMARY_ROW_BE_REVENUE, notes_col, "(Fixed Cost Basis / Gross Margin) x Price", S_TEXT_MUTED)
    ws.text(SUMMARY_ROW_VOLUME, 1, "Expected Monthly Sales (Units)", S_TEXT)
    ws.text(SUMMARY_ROW_VOLUME, notes_col, "Assumed monthly sales volume from Inputs", S_TEXT_MUTED)
    ws.text(SUMMARY_ROW_PROFIT, 1, "Monthly Net Profit (at Expected Sales)", S_TEXT)
    ws.text(SUMMARY_ROW_PROFIT, notes_col, "(Expected Units x Gross Margin) - Fixed Basis", S_TEXT_MUTED)
    ws.text(SUMMARY_ROW_PAYBACK, 1, "Payback Months", S_LABEL_HIGHLIGHT)
    ws.text(SUMMARY_ROW_PAYBACK, notes_col, "Total Opening Cost / Monthly Net Profit", S_TEXT_MUTED)
    ws.text(SUMMARY_ROW_RUNWAY_REV, 1, "Cash Runway With Expected Sales (Months)", S_TEXT)
    ws.text(SUMMARY_ROW_RUNWAY_REV, notes_col, "Cash After Opening / Net Monthly Burn", S_TEXT_MUTED)

    ot_s, ot_e = layout["ot_start"], layout["ot_end"]
    mo_s, mo_e = layout["mo_start"], layout["mo_end"]

    for i, sc in enumerate(scenarios):
        c_idx = 2 + i
        col = col_letter(c_idx)
        inp_col = col_letter(4 + i)
        sa = sc["analysis"]
        ot = sa["one_time"]
        mo = sa["monthly"]
        rw = sa["runway"]
        be = sa["break_even"]
        rr = sa["runway_with_revenue"]

        # Opening costs & cash
        ws.formula(
            SUMMARY_ROW_OT_SUBTOTAL, c_idx,
            f"ROUND(SUM(Inputs!{inp_col}{ot_s}:{inp_col}{ot_e}),2)",
            ot["subtotal"], S_CURR,
        )
        ws.formula(
            SUMMARY_ROW_CONTINGENCY, c_idx,
            f"ROUND({col}{SUMMARY_ROW_OT_SUBTOTAL}*Inputs!$C${INPUT_ROW_CONTINGENCY},2)",
            ot["contingency_amount"], S_CURR,
        )
        ws.formula(
            SUMMARY_ROW_OT_TOTAL, c_idx,
            f"ROUND(SUM({col}{SUMMARY_ROW_OT_SUBTOTAL}:{col}{SUMMARY_ROW_CONTINGENCY}),2)",
            ot["total"], S_CURR_TOTAL,
        )
        ws.formula(
            SUMMARY_ROW_CASH, c_idx,
            f"Inputs!$C${INPUT_ROW_CASH}",
            sa["starting_cash"], S_CURR,
        )
        ws.formula(
            SUMMARY_ROW_CASH_AFTER, c_idx,
            f"ROUND({col}{SUMMARY_ROW_CASH}-{col}{SUMMARY_ROW_OT_TOTAL},2)",
            rw["cash_after_one_time"], S_CURR,
        )
        ws.formula(
            SUMMARY_ROW_SHORTFALL, c_idx,
            f"IF({col}{SUMMARY_ROW_CASH_AFTER}<0,ROUND(-{col}{SUMMARY_ROW_CASH_AFTER},2),0)",
            rw["shortfall"], S_CURR,
        )

        # Monthly burn & runway
        ws.formula(
            SUMMARY_ROW_BURN, c_idx,
            f"ROUND(SUM(Inputs!{inp_col}{mo_s}:{inp_col}{mo_e}),2)",
            mo["total"], S_CURR_HIGHLIGHT,
        )
        ws.formula(
            SUMMARY_ROW_RUNWAY, c_idx,
            f'IF({col}{SUMMARY_ROW_CASH_AFTER}<0,"Shortfall",'
            f'IF({col}{SUMMARY_ROW_BURN}<=0,"Unlimited",'
            f'IFERROR(ROUND({col}{SUMMARY_ROW_CASH_AFTER}/{col}{SUMMARY_ROW_BURN},2),"Unlimited")))',
            _runway_cached(rw), S_DEC_HIGHLIGHT, S_STATUS_HIGHLIGHT,
        )

        # Unit economics & break-even
        ws.formula(
            SUMMARY_ROW_PRICE, c_idx,
            f'IF(Inputs!{inp_col}{INPUT_ROW_PRICE}="","N/A",Inputs!{inp_col}{INPUT_ROW_PRICE})',
            be["unit_price"] if be["unit_price"] is not None else "N/A",
            S_CURR, S_STATUS,
        )
        ws.formula(
            SUMMARY_ROW_VAR_COST, c_idx,
            f'IF(Inputs!{inp_col}{INPUT_ROW_VAR_COST}="","N/A",Inputs!{inp_col}{INPUT_ROW_VAR_COST})',
            be["variable_cost_per_unit"] if be["variable_cost_per_unit"] is not None else "N/A",
            S_CURR, S_STATUS,
        )
        ws.formula(
            SUMMARY_ROW_MARGIN, c_idx,
            f'IF(OR(NOT(ISNUMBER({col}{SUMMARY_ROW_PRICE})),NOT(ISNUMBER({col}{SUMMARY_ROW_VAR_COST}))),"N/A",'
            f'ROUND({col}{SUMMARY_ROW_PRICE}-{col}{SUMMARY_ROW_VAR_COST},2))',
            be["contribution_margin"] if be["contribution_margin"] is not None else "N/A",
            S_CURR_HIGHLIGHT, S_STATUS_HIGHLIGHT,
        )
        margin_pct_cached = (
            round(be["margin_pct"] / 100.0, 4) if be["margin_pct"] is not None else "N/A"
        )
        ws.formula(
            SUMMARY_ROW_MARGIN_PCT, c_idx,
            f'IF(OR(NOT(ISNUMBER({col}{SUMMARY_ROW_MARGIN})),NOT(ISNUMBER({col}{SUMMARY_ROW_PRICE}))),"N/A",'
            f'IF({col}{SUMMARY_ROW_PRICE}<=0,"N/A",'
            f'IFERROR(ROUND({col}{SUMMARY_ROW_MARGIN}/{col}{SUMMARY_ROW_PRICE},4),"N/A")))',
            margin_pct_cached, S_PCT, S_STATUS,
        )
        ws.formula(
            SUMMARY_ROW_FIXED_BASIS, c_idx,
            f'IF(NOT(ISNUMBER({col}{SUMMARY_ROW_MARGIN})),"N/A",'
            f'IF(Inputs!{inp_col}{INPUT_ROW_FIXED_OVERRIDE}="",{col}{SUMMARY_ROW_BURN},'
            f'ROUND(Inputs!{inp_col}{INPUT_ROW_FIXED_OVERRIDE},2)))',
            be["fixed_costs"] if be["fixed_costs"] is not None else "N/A",
            S_CURR, S_STATUS,
        )

        if be["status"] == "ok":
            be_units_cached = be["units_whole"]
            be_rev_cached = be["revenue"]
        elif be["status"] == "undefined":
            be_units_cached = "Undefined"
            be_rev_cached = "Undefined"
        else:
            be_units_cached = "N/A"
            be_rev_cached = "N/A"

        ws.formula(
            SUMMARY_ROW_BE_UNITS, c_idx,
            f'IF(NOT(ISNUMBER({col}{SUMMARY_ROW_MARGIN})),"N/A",'
            f'IF({col}{SUMMARY_ROW_MARGIN}<=0,"Undefined",'
            f'IFERROR(ROUNDUP(ROUND({col}{SUMMARY_ROW_FIXED_BASIS}/{col}{SUMMARY_ROW_MARGIN},6),0),"Undefined")))',
            be_units_cached, S_INT_HIGHLIGHT, S_STATUS_HIGHLIGHT,
        )
        ws.formula(
            SUMMARY_ROW_BE_REVENUE, c_idx,
            f'IF(NOT(ISNUMBER({col}{SUMMARY_ROW_MARGIN})),"N/A",'
            f'IF({col}{SUMMARY_ROW_MARGIN}<=0,"Undefined",'
            f'IFERROR(ROUND(({col}{SUMMARY_ROW_FIXED_BASIS}/{col}{SUMMARY_ROW_MARGIN})*{col}{SUMMARY_ROW_PRICE},2),"Undefined")))',
            be_rev_cached, S_CURR, S_STATUS,
        )
        ws.formula(
            SUMMARY_ROW_VOLUME, c_idx,
            f'IF(OR(NOT(ISNUMBER({col}{SUMMARY_ROW_MARGIN})),Inputs!{inp_col}{INPUT_ROW_VOLUME}=""),"N/A",'
            f'Inputs!{inp_col}{INPUT_ROW_VOLUME})',
            be["monthly_units"] if be["monthly_units"] is not None else "N/A",
            S_INT, S_STATUS,
        )
        ws.formula(
            SUMMARY_ROW_PROFIT, c_idx,
            f'IF(OR(NOT(ISNUMBER({col}{SUMMARY_ROW_MARGIN})),NOT(ISNUMBER({col}{SUMMARY_ROW_VOLUME}))),"N/A",'
            f'ROUND(ROUND({col}{SUMMARY_ROW_VOLUME}*{col}{SUMMARY_ROW_MARGIN},2)-{col}{SUMMARY_ROW_FIXED_BASIS},2))',
            be["monthly_profit"] if be["monthly_profit"] is not None else "N/A",
            S_CURR, S_STATUS,
        )

        if be["months_status"] == "ok":
            payback_cached = be["months_to_break_even"]
        elif be["months_status"] == "never":
            payback_cached = "Never"
        else:
            payback_cached = "N/A"

        ws.formula(
            SUMMARY_ROW_PAYBACK, c_idx,
            f'IF(NOT(ISNUMBER({col}{SUMMARY_ROW_PROFIT})),"N/A",'
            f'IF({col}{SUMMARY_ROW_PROFIT}<=0,"Never",'
            f'IFERROR(ROUND({col}{SUMMARY_ROW_OT_TOTAL}/{col}{SUMMARY_ROW_PROFIT},2),"Never")))',
            payback_cached, S_DEC_HIGHLIGHT, S_STATUS_HIGHLIGHT,
        )
        ws.formula(
            SUMMARY_ROW_RUNWAY_REV, c_idx,
            f'IF(OR(NOT(ISNUMBER({col}{SUMMARY_ROW_MARGIN})),NOT(ISNUMBER({col}{SUMMARY_ROW_VOLUME}))),"N/A",'
            f'IF({col}{SUMMARY_ROW_CASH_AFTER}<0,"Shortfall",'
            f'IF(ROUND({col}{SUMMARY_ROW_BURN}-ROUND({col}{SUMMARY_ROW_VOLUME}*{col}{SUMMARY_ROW_MARGIN},2),2)<=0,"Unlimited",'
            f'IFERROR(ROUND({col}{SUMMARY_ROW_CASH_AFTER}/ROUND({col}{SUMMARY_ROW_BURN}-ROUND({col}{SUMMARY_ROW_VOLUME}*{col}{SUMMARY_ROW_MARGIN},2),2),2),"Unlimited"))))',
            _runway_cached(rr), S_DEC, S_STATUS,
        )

    # Highlights section
    first_sc = col_letter(2)
    last_sc = col_letter(1 + n_sc)
    ws.fill_banner(30, 1, notes_col, "SCENARIO HIGHLIGHTS", S_SECTION)

    min_ot = min(s["analysis"]["one_time"]["total"] for s in scenarios)
    min_burn = min(s["analysis"]["monthly"]["total"] for s in scenarios)
    winners_by_metric = {w["metric"]: w["statement"] for w in report["comparison"]["winners"]}

    ws.text(31, 1, "Lowest Total Opening Cost", S_TEXT)
    ws.formula(31, 2, f"MIN({first_sc}{SUMMARY_ROW_OT_TOTAL}:{last_sc}{SUMMARY_ROW_OT_TOTAL})", min_ot, S_CURR_HIGHLIGHT)
    for c in range(3, notes_col):
        ws.blank(31, c, S_TEXT)
    ws.text(31, notes_col, winners_by_metric.get("one_time_total", ""), S_TEXT_MUTED)

    ws.text(32, 1, "Lowest Monthly Fixed Burn", S_TEXT)
    ws.formula(32, 2, f"MIN({first_sc}{SUMMARY_ROW_BURN}:{last_sc}{SUMMARY_ROW_BURN})", min_burn, S_CURR_HIGHLIGHT)
    for c in range(3, notes_col):
        ws.blank(32, c, S_TEXT)
    ws.text(32, notes_col, winners_by_metric.get("monthly_burn", ""), S_TEXT_MUTED)

    row_cursor = 33
    for metric, label in (
        ("runway", "Longest Cash Runway"),
        ("break_even_units", "Fewest Break-Even Units / Month"),
    ):
        stmt = winners_by_metric.get(metric)
        if stmt:
            ws.text(row_cursor, 1, label, S_TEXT)
            ws.fill_banner(row_cursor, 2, notes_col, stmt, S_TEXT_MUTED)
            row_cursor += 1

    ws.fill_banner(row_cursor + 1, 1, notes_col, FOOTER, S_NOTE)
    return ws.to_xml(tab_selected=True)


def render_xlsx(report):
    """Render a full report dict into a binary OOXML ``.xlsx`` workbook."""
    scenarios = _effective_scenarios(report)
    currency = report["analysis"]["currency"]
    ss = _SharedStrings()

    # Build Inputs first so we know exact item ranges, then Summary
    inputs_xml, layout = _build_inputs_sheet(report, scenarios, ss)
    summary_xml = _build_summary_sheet(report, scenarios, layout, ss)

    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("[Content_Types].xml", _content_types_xml())
        zf.writestr("_rels/.rels", _root_rels_xml())
        zf.writestr("xl/workbook.xml", _workbook_xml())
        zf.writestr("xl/_rels/workbook.xml.rels", _workbook_rels_xml())
        zf.writestr("xl/styles.xml", _styles_xml(currency))
        zf.writestr("xl/sharedStrings.xml", ss.to_xml())
        zf.writestr("xl/worksheets/sheet1.xml", summary_xml)
        zf.writestr("xl/worksheets/sheet2.xml", inputs_xml)
    return buf.getvalue()


def export_xlsx(model, warnings=()):
    """Convenience helper: build a report from a validated model and return ``.xlsx`` bytes."""
    from .reports import build_report

    return render_xlsx(build_report(model, warnings))


# ---------------------------------------------------------- formula CSV

def _safe_csv_text(text):
    """Prevent accidental formula interpretation in plain user text cells."""
    s = str(text)
    if s and s[0] in ("=", "+", "-", "@"):
        return "'" + s
    return s


def render_sheets_csv(report):
    """Render a single-sheet CSV with live Excel/Google Sheets formulas.

    All assumptions, itemized costs, and scenario comparison KPIs live in one
    sheet with aligned columns (Column C = Base Plan, Columns D+ = scenarios)
    so importing into Google Sheets or opening in Excel recalculates live.
    """
    scenarios = _effective_scenarios(report)
    a = report["analysis"]
    base_rev = _base_revenue_fields(a)
    n_sc = len(scenarios)
    all_cols = [3 + i for i in range(n_sc + 1)]  # C (Base) + D.. (scenarios)

    # Pre-compute exact row numbers for the single-sheet layout
    row_cash = 5
    row_cont = 6

    # Summary block rows
    s_ot_sub = 10
    s_cont = 11
    s_ot_tot = 12
    s_cash = 13
    s_after = 14
    s_shortfall = 15
    s_burn = 16
    s_runway = 17
    s_price = 18
    s_var = 19
    s_margin = 20
    s_margin_pct = 21
    s_fixed_basis = 22
    s_be_units = 23
    s_be_rev = 24
    s_vol = 25
    s_profit = 26
    s_payback = 27
    s_runway_rev = 28

    # Scenario assumptions block rows
    a_ot_factor = 32
    a_mo_factor = 33
    a_price = 34
    a_var = 35
    a_vol = 36
    a_fco = 37

    # One-time items block rows
    ot_items = a["one_time"]["items"]
    ot_start = 41
    ot_count = max(1, len(ot_items))
    ot_end = ot_start + ot_count - 1
    ot_total = ot_end + 1

    # Monthly items block rows
    mo_items = a["monthly"]["items"]
    mo_section = ot_total + 2
    mo_start = mo_section + 2
    mo_count = max(1, len(mo_items))
    mo_end = mo_start + mo_count - 1

    rows = []

    def add_row(*cells):
        formatted = [
            _num_str(c) if isinstance(c, (int, float)) and not isinstance(c, bool) else c
            for c in cells
        ]
        rows.append(formatted)

    # Row 1-3: Header
    add_row(_safe_csv_text(f"Startup Cost Calculator - {a['name']}"))
    add_row(_safe_csv_text(report["label"] or "Assumptions only: edit inputs below to recalculate live."))
    add_row()

    # Row 4-7: Global assumptions
    add_row("Currency", "Display code", _safe_csv_text(a["currency"]))
    add_row("Starting Cash", "Available before opening", a["starting_cash"])
    add_row("Contingency Buffer (%)", "Decimal (e.g. 0.1 = 10%)", a["one_time"]["contingency_pct"] / 100.0)
    add_row()

    # Row 8-9: Scenario summary header
    add_row("SCENARIO COMPARISON (LIVE FORMULAS)")
    add_row("Metric", "Notes", "Base Plan", *[_safe_csv_text(s["name"]) for s in scenarios])

    # Rows 10-28: Live formula KPIs across Base Plan + every scenario
    def kpi_row(label, note, builder):
        add_row(label, note, *[builder(col_letter(c)) for c in all_cols])

    kpi_row("Opening Cost (One-Time Subtotal)", "Sum of one-time costs",
            lambda col: f"=ROUND(SUM({col}{ot_start}:{col}{ot_end}),2)")
    kpi_row("Contingency Buffer", "Opening Cost x Contingency %",
            lambda col: f"=ROUND({col}{s_ot_sub}*$C${row_cont},2)")
    kpi_row("Total Opening Cost", "Opening Cost + Contingency",
            lambda col: f"=ROUND(SUM({col}{s_ot_sub}:{col}{s_cont}),2)")
    kpi_row("Starting Cash", "Cash before opening",
            lambda col: f"=$C${row_cash}")
    kpi_row("Cash After Opening", "Starting Cash - Total Opening Cost",
            lambda col: f"=ROUND({col}{s_cash}-{col}{s_ot_tot},2)")
    kpi_row("Opening Shortfall", "Extra cash needed to open",
            lambda col: f"=IF({col}{s_after}<0,ROUND(-{col}{s_after},2),0)")
    kpi_row("Monthly Fixed Burn", "Sum of monthly recurring costs",
            lambda col: f"=ROUND(SUM({col}{mo_start}:{col}{mo_end}),2)")
    kpi_row("Cash Runway (Months, No Sales)", "Cash After Opening / Monthly Burn",
            lambda col: f'=IF({col}{s_after}<0,"Shortfall",IF({col}{s_burn}<=0,"Unlimited",IFERROR(ROUND({col}{s_after}/{col}{s_burn},2),"Unlimited")))')
    kpi_row("Price per Unit", "Selling price",
            lambda col: f'=IF({col}{a_price}="","N/A",{col}{a_price})')
    kpi_row("Variable Cost per Unit", "Direct cost per sale",
            lambda col: f'=IF({col}{a_var}="","N/A",{col}{a_var})')
    kpi_row("Gross Margin per Unit", "Price - Variable Cost",
            lambda col: f'=IF(OR(NOT(ISNUMBER({col}{s_price})),NOT(ISNUMBER({col}{s_var}))),"N/A",ROUND({col}{s_price}-{col}{s_var},2))')
    kpi_row("Gross Margin (%)", "Gross Margin / Price",
            lambda col: f'=IF(OR(NOT(ISNUMBER({col}{s_margin})),NOT(ISNUMBER({col}{s_price}))),"N/A",IF({col}{s_price}<=0,"N/A",IFERROR(ROUND({col}{s_margin}/{col}{s_price},4),"N/A")))')
    kpi_row("Break-Even Fixed Cost Basis", "Override if set, else Monthly Burn",
            lambda col: f'=IF(NOT(ISNUMBER({col}{s_margin})),"N/A",IF({col}{a_fco}="",{col}{s_burn},ROUND({col}{a_fco},2)))')
    kpi_row("Break-Even Units / Month", "Rounded up to whole units",
            lambda col: f'=IF(NOT(ISNUMBER({col}{s_margin})),"N/A",IF({col}{s_margin}<=0,"Undefined",IFERROR(ROUNDUP(ROUND({col}{s_fixed_basis}/{col}{s_margin},6),0),"Undefined")))')
    kpi_row("Break-Even Monthly Revenue", "Sales needed to cover fixed costs",
            lambda col: f'=IF(NOT(ISNUMBER({col}{s_margin})),"N/A",IF({col}{s_margin}<=0,"Undefined",IFERROR(ROUND(({col}{s_fixed_basis}/{col}{s_margin})*{col}{s_price},2),"Undefined")))')
    kpi_row("Expected Monthly Sales (Units)", "Assumed monthly sales",
            lambda col: f'=IF(OR(NOT(ISNUMBER({col}{s_margin})),{col}{a_vol}=""),"N/A",{col}{a_vol})')
    kpi_row("Monthly Net Profit (at Expected Sales)", "Monthly contribution minus fixed basis",
            lambda col: f'=IF(OR(NOT(ISNUMBER({col}{s_margin})),NOT(ISNUMBER({col}{s_vol}))),"N/A",ROUND(ROUND({col}{s_vol}*{col}{s_margin},2)-{col}{s_fixed_basis},2))')
    kpi_row("Payback Months", "Months to earn back Total Opening Cost",
            lambda col: f'=IF(NOT(ISNUMBER({col}{s_profit})),"N/A",IF({col}{s_profit}<=0,"Never",IFERROR(ROUND({col}{s_ot_tot}/{col}{s_profit},2),"Never")))')
    kpi_row("Cash Runway With Expected Sales (Months)", "Cash After Opening / Net Monthly Burn",
            lambda col: f'=IF(OR(NOT(ISNUMBER({col}{s_margin})),NOT(ISNUMBER({col}{s_vol}))),"N/A",IF({col}{s_after}<0,"Shortfall",IF(ROUND({col}{s_burn}-ROUND({col}{s_vol}*{col}{s_margin},2),2)<=0,"Unlimited",IFERROR(ROUND({col}{s_after}/ROUND({col}{s_burn}-ROUND({col}{s_vol}*{col}{s_margin},2),2),2),"Unlimited"))))')

    # Row 29: Blank
    add_row()
    # Row 30-31: Scenario assumptions header
    add_row("SCENARIO ASSUMPTIONS (EDITABLE)")
    add_row("Assumption", "Notes", "Base Plan", *[_safe_csv_text(s["name"]) for s in scenarios])

    # Row 32-33: Scaling factors
    add_row("One-Time Cost Factor", "Multiplies base one-time items", 1, *[s["one_time_factor"] for s in scenarios])
    add_row("Monthly Cost Factor", "Multiplies base monthly items", 1, *[s["monthly_factor"] for s in scenarios])

    # Row 34-37: Revenue assumptions
    for r_idx, label, note, key in (
        (a_price, "Price per Unit", "Selling price per sale", "unit_price"),
        (a_var, "Variable Cost per Unit", "Direct cost per sale", "variable_cost_per_unit"),
        (a_vol, "Expected Monthly Sales (Units)", "Assumed monthly volume", "monthly_units"),
        (a_fco, "Fixed-Cost Override (Optional)", "Replaces monthly burn in break-even", "fixed_cost_override"),
    ):
        base_val = "" if (base_rev is None or base_rev[key] is None) else base_rev[key]
        sc_vals = []
        for s in scenarios:
            sc_ov = s.get("revenue_overrides") or {}
            sc_rev = _base_revenue_fields(s["analysis"])
            if key in sc_ov and sc_ov[key] is not None:
                sc_vals.append(sc_rev[key])
            else:
                sc_vals.append(f'=IF($C{r_idx}="","",$C{r_idx})')
        add_row(label, note, base_val, *sc_vals)

    # Row 38: Blank
    add_row()
    # Row 39-40: One-time costs header
    add_row("ONE-TIME OPENING COSTS (EDITABLE)")
    add_row("Item", "Category", "Base Amount", *[_safe_csv_text(s["name"]) for s in scenarios])

    if ot_items:
        for idx, item in enumerate(ot_items):
            r = ot_start + idx
            sc_cells = []
            for i, s in enumerate(scenarios):
                sc_col = col_letter(4 + i)
                overrides = {(o["kind"], o["item"]) for o in s["overrides"]}
                if ("one_time", item["name"]) in overrides:
                    sc_cells.append(s["analysis"]["one_time"]["items"][idx]["amount"])
                else:
                    sc_cells.append(f"=ROUND($C{r}*{sc_col}${a_ot_factor},2)")
            add_row(_safe_csv_text(item["name"]), _safe_csv_text(item["category"]), item["amount"], *sc_cells)
    else:
        r = ot_start
        add_row(
            "(none entered)", "", 0,
            *[f"=ROUND($C{r}*{col_letter(4 + i)}${a_ot_factor},2)" for i in range(n_sc)],
        )

    add_row(
        "One-Time Subtotal", "",
        *[f"=ROUND(SUM({col_letter(c)}{ot_start}:{col_letter(c)}{ot_end}),2)" for c in all_cols],
    )

    # Blank + Monthly costs header
    add_row()
    add_row("MONTHLY RECURRING COSTS (EDITABLE)")
    add_row("Item", "Category", "Base Amount", *[_safe_csv_text(s["name"]) for s in scenarios])

    if mo_items:
        for idx, item in enumerate(mo_items):
            r = mo_start + idx
            sc_cells = []
            for i, s in enumerate(scenarios):
                sc_col = col_letter(4 + i)
                overrides = {(o["kind"], o["item"]) for o in s["overrides"]}
                if ("monthly", item["name"]) in overrides:
                    sc_cells.append(s["analysis"]["monthly"]["items"][idx]["amount"])
                else:
                    sc_cells.append(f"=ROUND($C{r}*{sc_col}${a_mo_factor},2)")
            add_row(_safe_csv_text(item["name"]), _safe_csv_text(item["category"]), item["amount"], *sc_cells)
    else:
        r = mo_start
        add_row(
            "(none entered)", "", 0,
            *[f"=ROUND($C{r}*{col_letter(4 + i)}${a_mo_factor},2)" for i in range(n_sc)],
        )

    add_row(
        "Monthly Fixed Burn", "",
        *[f"=ROUND(SUM({col_letter(c)}{mo_start}:{col_letter(c)}{mo_end}),2)" for c in all_cols],
    )

    buf = io.StringIO()
    writer = csv.writer(buf, lineterminator="\n")
    writer.writerows(rows)
    return buf.getvalue()
