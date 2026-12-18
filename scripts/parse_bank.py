#!/usr/bin/env python3
"""把银行流水 xlsx/xls 的首个 sheet 转成 JSON 二维数组（首行表头），供 src/bank.rs 调用。

用法: python3 scripts/parse_bank.py <file.xlsx|file.xls>
输出: stdout 上的 JSON 数组（行 × 单元格字符串），全空行已剔除。
依赖: xlsx -> openpyxl（缺失时回退 pandas）；xls -> xlrd（缺失时回退 pandas）。
"""
import sys
import json
import datetime
import decimal


def cell_to_str(v):
    if v is None:
        return ""
    if isinstance(v, (datetime.datetime, datetime.date)):
        if isinstance(v, datetime.datetime):
            if v.hour == 0 and v.minute == 0 and v.second == 0 and v.microsecond == 0:
                return v.strftime("%Y-%m-%d")
            return v.strftime("%Y-%m-%d %H:%M:%S")
        return v.strftime("%Y-%m-%d")
    if isinstance(v, bool):
        return "TRUE" if v else "FALSE"
    if isinstance(v, float):
        if v != v:  # NaN
            return ""
        if v == int(v):
            return str(int(v))
        return format(v, ".10g")
    if isinstance(v, decimal.Decimal):
        return format(v, "f")
    return str(v).strip()


def read_xlsx(path):
    try:
        import openpyxl
        wb = openpyxl.load_workbook(path, read_only=True, data_only=True)
        try:
            ws = wb.worksheets[0]
            rows = [[cell_to_str(c) for c in row] for row in ws.iter_rows(values_only=True)]
        finally:
            wb.close()
        return rows
    except ImportError:
        import pandas as pd
        df = pd.read_excel(path, sheet_name=0, header=None, dtype=object)
        return [[cell_to_str(c) for c in row] for row in df.values.tolist()]


def read_xls(path):
    try:
        import xlrd
        wb = xlrd.open_workbook(path)
        sh = wb.sheet_by_index(0)
        rows = []
        for r in range(sh.nrows):
            row = []
            for c in range(sh.ncols):
                cell = sh.cell(r, c)
                if cell.ctype == xlrd.XL_CELL_DATE:
                    try:
                        dt = xlrd.xldate_as_datetime(cell.value, wb.datemode)
                        row.append(cell_to_str(dt))
                    except Exception:
                        row.append(cell_to_str(cell.value))
                else:
                    row.append(cell_to_str(cell.value))
            rows.append(row)
        return rows
    except ImportError:
        import pandas as pd
        df = pd.read_excel(path, sheet_name=0, header=None, dtype=object)
        return [[cell_to_str(c) for c in row] for row in df.values.tolist()]


def main():
    if len(sys.argv) < 2:
        sys.stderr.write("usage: parse_bank.py <file.xlsx|file.xls>\n")
        return 2
    path = sys.argv[1]
    if path.lower().endswith(".xls"):
        rows = read_xls(path)
    else:
        rows = read_xlsx(path)
    rows = [r for r in rows if any(str(c).strip() for c in r)]
    sys.stdout.write(json.dumps(rows, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
