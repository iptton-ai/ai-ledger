#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""AI 账房「新手体验整改」验收脚本（qa-harness）.

用法:
    python3 scripts/e2e_ux_audit.py --base-url http://127.0.0.1:8791 --allow-write
    python3 scripts/e2e_ux_audit.py --base-url http://127.0.0.1:8790 --read-only

安全约束:
  * 对 8790（真实账套）永不发送写请求：自动进入只读模式（跳过 A5；浏览器层拦截一切非 GET 请求）。
  * 浏览器层始终拦截并 abort POST /api/invoices/upload（U4 只验证「请求已发出」，不改库）。
  * A5 只在 --allow-write 且 base_url 是本机回环、非 8790 端口时执行。
  * 报告与截图写入 var/ux-audit/；不改仓库其它文件。

检查项:
  API: A1..A6；UI: U1..U14。每项输出 id / ok / detail / 截图或 JSON 证据。
  退出码: 0 = 无失败（skip 不算失败）；1 = 有失败或运行错误。
"""
from __future__ import annotations

import argparse
import asyncio
import json
import os
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime
from pathlib import Path

try:
    from playwright.async_api import async_playwright, TimeoutError as PlaywrightTimeoutError
except Exception as exc:  # pragma: no cover
    print('需要 playwright（python3 -m pip install playwright && playwright install chromium）: ' + str(exc), file=sys.stderr)
    raise

ROOT = Path(__file__).resolve().parent.parent
DEFAULT_OUT = ROOT / 'var' / 'ux-audit'
PERIOD = '2026-12'
REQUIRED_OVERDUE_IDS = ('books:2026-10', 'social:2026-10', 'iit:2026-10')
NON_LEDGER_TITLES = ('查询当前技能列表', '描述这张图片内容', '查询文件内容', '税务AI软件开发基础知识')
FORBIDDEN_CHAT = ('danger-full-access', 'workspace-write', 'read-only', '已注入', '总 tokens')
SETTINGS_DEFAULT_FORBIDDEN = ('运行 100 条', '审计日志', '66 个标准科目')


def now_iso() -> str:
    return datetime.now().astimezone().isoformat(timespec='seconds')


def jdump(obj, limit: int = 360) -> str:
    try:
        s = json.dumps(obj, ensure_ascii=False, sort_keys=True)
    except Exception:
        s = str(obj)
    if len(s) > limit:
        s = s[:limit] + '…'
    return s


def save_ev(out_dir: Path, name: str, data) -> str:
    try:
        (Path(out_dir) / name).write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding='utf-8')
    except Exception:
        pass
    return name


# ───────────────────────── HTTP (Python 侧) ─────────────────────────

def _http_json(method: str, url: str, body=None, timeout: float = 15.0):
    data = None
    headers = {'Accept': 'application/json'}
    if body is not None:
        data = json.dumps(body).encode('utf-8')
        headers['Content-Type'] = 'application/json'
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            raw = r.read().decode('utf-8', 'replace')
            status = r.status
    except urllib.error.HTTPError as e:
        raw = e.read().decode('utf-8', 'replace')
        status = e.code
    try:
        parsed = json.loads(raw) if raw.strip() else None
    except Exception:
        parsed = None
    return status, parsed, raw


def api_get(base: str, path: str, timeout: float = 15.0):
    status, parsed, raw = _http_json('GET', base.rstrip('/') + path, None, timeout)
    if status >= 400 or parsed is None:
        raise RuntimeError('GET ' + path + ' -> HTTP ' + str(status) + ': ' + raw[:300])
    return parsed


def health_ok(base: str) -> bool:
    try:
        status, parsed, _ = _http_json('GET', base.rstrip('/') + '/api/health', None, 4.0)
        return status == 200 and isinstance(parsed, dict) and bool(parsed.get('ok'))
    except Exception:
        return False


# ───────────────────────── API 契约检查 A1..A6 ─────────────────────────

def check_a1(base: str, out_dir: Path):
    evname = 'evidence-A1-dashboard.json'
    try:
        d = api_get(base, '/api/dashboard?period=2026-12')
    except Exception as e:
        return 'fail', 'GET /api/dashboard?period=2026-12 失败: ' + str(e), []
    save_ev(out_dir, evname, d)
    p = []
    if d.get('has_activity') is not False:
        p.append('has_activity=' + repr(d.get('has_activity')) + '（期望 false）')
    if d.get('voucher_count') != 0:
        p.append('voucher_count=' + repr(d.get('voucher_count')) + '（期望 0）')
    if d.get('data_through') != '2026-11-30':
        p.append('data_through=' + repr(d.get('data_through')) + '（期望 2026-11-30）')
    if d.get('tax_due_cents') != 1313:
        p.append('tax_due_cents=' + repr(d.get('tax_due_cents')) + '（期望 1313）')
    comps = d.get('tax_components') if isinstance(d.get('tax_components'), list) else []
    if len(comps) != 5:
        p.append('tax_components 数量=' + str(len(comps)) + '（期望 5）')
    try:
        csum = sum(int(c.get('cents', 0)) for c in comps if isinstance(c, dict))
    except Exception:
        csum = None
    if csum != 1313:
        p.append('sum(tax_components.cents)=' + repr(csum) + '（期望 1313）')
    if d.get('tax_due_cents') != csum:
        p.append('tax_due_cents=' + repr(d.get('tax_due_cents')) + ' != sum(tax_components)=' + repr(csum))
    overdue = d.get('overdue') if isinstance(d.get('overdue'), list) else []
    oc = d.get('overdue_count')
    if isinstance(oc, bool) or not isinstance(oc, int):
        p.append('overdue_count=' + repr(oc) + '（缺字段或类型错，应为 int）')
    else:
        if oc != len(overdue):
            p.append('overdue_count=' + str(oc) + ' != len(overdue)=' + str(len(overdue)))
        if oc < 3:
            p.append('overdue_count=' + str(oc) + ' < 3')
    od_ids = [o.get('id') for o in overdue if isinstance(o, dict)]
    for rid in REQUIRED_OVERDUE_IDS:
        if rid not in od_ids:
            p.append('overdue 缺 ' + rid)
        else:
            o = next(x for x in overdue if isinstance(x, dict) and x.get('id') == rid)
            if o.get('is_overdue') is not True:
                p.append(rid + '.is_overdue=' + repr(o.get('is_overdue')))
            days = o.get('overdue_days')
            if isinstance(days, bool) or not isinstance(days, int) or days <= 0:
                p.append(rid + '.overdue_days=' + repr(days) + '（应 > 0）')
    bad_flag = [o.get('id') for o in overdue if isinstance(o, dict) and (
        o.get('is_overdue') is not True or isinstance(o.get('overdue_days'), bool) or
        not isinstance(o.get('overdue_days'), int) or (o.get('overdue_days') or 0) <= 0)]
    if bad_flag:
        p.append(str(len(bad_flag)) + ' 条 overdue 的 is_overdue/overdue_days 不合规: ' + str(bad_flag[:5]))
    cash = d.get('cash_breakdown') if isinstance(d.get('cash_breakdown'), dict) else {}
    if cash.get('total_cents') != d.get('cash_cents'):
        p.append('cash_breakdown.total_cents=' + repr(cash.get('total_cents')) + ' != cash_cents=' + repr(d.get('cash_cents')))
    if p:
        return 'fail', '；'.join(p) + ' | 实际: ' + jdump({
            'has_activity': d.get('has_activity'), 'voucher_count': d.get('voucher_count'),
            'data_through': d.get('data_through'), 'tax_due_cents': d.get('tax_due_cents'),
            'tax_components_len': len(comps), 'overdue_count': oc, 'len_overdue': len(overdue),
            'cash_cents': d.get('cash_cents'), 'cash_breakdown': cash}, 420), [evname]
    detail = ('has_activity=false voucher_count=0 data_through=2026-11-30 tax_due_cents=1313 '
              'sum(tax_components)=1313 overdue_count=' + str(oc) + '==len(overdue)=' + str(len(overdue)) +
              ' 含 ' + ', '.join(REQUIRED_OVERDUE_IDS) + '；cash_breakdown.total_cents=' + str(cash.get('total_cents')) + '==cash_cents')
    return 'pass', detail, [evname]


def check_a2(base: str, out_dir: Path):
    evname = 'evidence-A2-tax-summary.json'
    try:
        t = api_get(base, '/api/tax/summary?period=2026-12')
    except Exception as e:
        return 'fail', 'GET /api/tax/summary?period=2026-12 失败: ' + str(e), []
    save_ev(out_dir, evname, t)
    p = []
    comps = t.get('tax_components') if isinstance(t.get('tax_components'), list) else []
    keys = [c.get('key') for c in comps if isinstance(c, dict)]
    if keys != ['vat', 'city_tax', 'surtax', 'cit', 'stamp']:
        p.append('tax_components keys=' + repr(keys) + '（期望 vat,city_tax,surtax,cit,stamp 5 项顺序）')
    if len(comps) != 5:
        p.append('tax_components 数量=' + str(len(comps)) + '（期望 5）')
    try:
        csum = sum(int(c.get('cents', 0)) for c in comps if isinstance(c, dict))
    except Exception:
        csum = None
    if csum != 1313:
        p.append('sum(tax_components.cents)=' + repr(csum) + '（期望 1313）')
    if t.get('tax_due_cents') != 1313:
        p.append('tax_due_cents=' + repr(t.get('tax_due_cents')) + '（期望 1313）')
    if csum != t.get('tax_due_cents'):
        p.append('sum(tax_components)=' + repr(csum) + ' != tax_due_cents=' + repr(t.get('tax_due_cents')))
    stampc = next((c for c in comps if isinstance(c, dict) and c.get('key') == 'stamp'), {})
    if stampc.get('cents') != 1313:
        p.append('tax_components[stamp].cents=' + repr(stampc.get('cents')) + '（期望 1313）')
    stamp = t.get('stamp') if isinstance(t.get('stamp'), dict) else {}
    stval = stamp.get('total_cents', stamp.get('cents'))
    if stval != 1313:
        p.append('stamp.cents/total_cents=' + repr(stval) + '（期望 1313）')
    vat = t.get('vat') if isinstance(t.get('vat'), dict) else {}
    notes = vat.get('notes')
    if isinstance(notes, list):
        ntext = ' '.join(str(x) for x in notes)
    else:
        ntext = str(notes or '')
    if '零申报' not in ntext:
        p.append('vat.notes 未包含「零申报」口径说明')
    if '销售额' not in ntext:
        p.append('vat.notes 的零申报口径未说明「销售额」')
    if 'components_sum_cents' in t and t.get('components_sum_cents') != csum:
        p.append('components_sum_cents=' + repr(t.get('components_sum_cents')) + ' != sum=' + repr(csum))
    if t.get('tax_due_consistent') is False:
        p.append('tax_due_consistent=false')
    if p:
        return 'fail', '；'.join(p) + ' | 实际: ' + jdump({
            'keys': keys, 'sum': csum, 'tax_due_cents': t.get('tax_due_cents'),
            'stamp_cents': stampc.get('cents'), 'stamp_total': stval,
            'vat_notes_has_zero': ('零申报' in ntext)}, 420), [evname]
    detail = ('tax_components 5 项 vat/city_tax/surtax/cit/stamp；sum==tax_due_cents==1313；'
              'stamp.cents=1313；vat.notes 含「零申报」口径说明（有销售额须如实申报，非零申报）')
    return 'pass', detail, [evname]


def _check_obligations_payload(label: str, r):
    p = []
    if not isinstance(r, dict):
        return [label + ': 响应不是 JSON 对象'], [], [], None
    ob = r.get('obligations')
    od = r.get('overdue')
    oc = r.get('overdue_count')
    if not isinstance(ob, list):
        p.append(label + ': obligations 非数组')
        ob = []
    if not isinstance(od, list):
        p.append(label + ': overdue 非数组（缺字段）')
        od = []
    if isinstance(oc, bool) or not isinstance(oc, int):
        p.append(label + ': overdue_count=' + repr(oc) + '（缺字段或类型错）')
    else:
        if oc != len(od):
            p.append(label + ': overdue_count=' + str(oc) + ' != len(overdue)=' + str(len(od)))
        if oc < 3:
            p.append(label + ': overdue_count=' + str(oc) + ' < 3')
    obmap = {o.get('id'): o for o in ob if isinstance(o, dict)}
    odmap = {o.get('id'): o for o in od if isinstance(o, dict)}
    for rid in REQUIRED_OVERDUE_IDS:
        for where, mp in (('obligations', obmap), ('overdue', odmap)):
            o = mp.get(rid)
            if not o:
                p.append(label + ': ' + where + ' 缺 ' + rid)
            else:
                if o.get('is_overdue') is not True:
                    p.append(label + ': ' + rid + '@' + where + '.is_overdue=' + repr(o.get('is_overdue')))
                days = o.get('overdue_days')
                if isinstance(days, bool) or not isinstance(days, int) or days <= 0:
                    p.append(label + ': ' + rid + '@' + where + '.overdue_days=' + repr(days))
    seen_non = False
    order_bad = False
    for o in ob:
        if not isinstance(o, dict):
            continue
        flag = o.get('is_overdue') is True
        if flag and seen_non:
            order_bad = True
        if not flag:
            seen_non = True
    if order_bad:
        p.append(label + ': obligations 中逾期项没有全部排在前面')
    dues = [o.get('due_at') or '' for o in ob if isinstance(o, dict) and o.get('is_overdue') is True]
    if dues != sorted(dues):
        p.append(label + ': 逾期项未按 due_at 升序')
    if isinstance(oc, int) and not isinstance(oc, bool) and oc == len(od):
        prefix_ids = [o.get('id') for o in ob[:oc] if isinstance(o, dict)]
        od_ids = [o.get('id') for o in od if isinstance(o, dict)]
        if set(prefix_ids) != set(od_ids):
            p.append(label + ': obligations 前 ' + str(oc) + ' 条与 overdue 集合不一致')
    return p, ob, od, oc


def check_a3(base: str, out_dir: Path):
    res = {}
    p = []
    for per in ('2026-11', '2026-12'):
        try:
            res[per] = api_get(base, '/api/obligations?period=' + per)
        except Exception as e:
            p.append(per + ': GET /api/obligations 失败: ' + str(e))
            res[per] = None
    save_ev(out_dir, 'evidence-A3-obligations-2026-11.json', res.get('2026-11'))
    save_ev(out_dir, 'evidence-A3-obligations-2026-12.json', res.get('2026-12'))
    evs = ['evidence-A3-obligations-2026-11.json', 'evidence-A3-obligations-2026-12.json']
    info = {}
    for per in ('2026-11', '2026-12'):
        r = res.get(per)
        if r is None:
            continue
        pp, ob, od, oc = _check_obligations_payload(per, r)
        p.extend(pp)
        info[per] = {'oc': oc, 'len_od': len(od), 'len_ob': len(ob)}
    if res.get('2026-11') is not None and res.get('2026-12') is not None:
        r11, r12 = res['2026-11'], res['2026-12']
        oc11, oc12 = r11.get('overdue_count'), r12.get('overdue_count')
        if oc11 != oc12:
            p.append('2026-11 overdue_count=' + repr(oc11) + ' != 2026-12 overdue_count=' + repr(oc12))
        ids11 = {o.get('id') for o in (r11.get('overdue') or []) if isinstance(o, dict)}
        ids12 = {o.get('id') for o in (r12.get('overdue') or []) if isinstance(o, dict)}
        if ids11 != ids12:
            p.append('2026-11 与 2026-12 的 overdue id 集合不一致')
        for rid in REQUIRED_OVERDUE_IDS:
            if rid not in ids11:
                p.append('2026-11 overdue 缺 ' + rid)
            if rid not in ids12:
                p.append('2026-12 overdue 缺 ' + rid)
    if p:
        return 'fail', '；'.join(p) + ' | 实际: ' + jdump(info, 300), evs
    oc = info.get('2026-11', {}).get('oc')
    detail = ('2026-11 与 2026-12: overdue_count=' + str(oc) + '==len(overdue)，逾期数相等；'
              '两期 obligations 均含 ' + ', '.join(REQUIRED_OVERDUE_IDS) +
              '（is_overdue=true、overdue_days>0）；逾期置顶且按 due_at 升序')
    return 'pass', detail, evs


def check_a4(base: str, out_dir: Path):
    evname = 'evidence-A4-close-checklist.json'
    try:
        c = api_get(base, '/api/close/checklist?period=2026-12')
    except Exception as e:
        return 'fail', 'GET /api/close/checklist?period=2026-12 失败: ' + str(e), []
    save_ev(out_dir, evname, c)
    p = []
    if c.get('can_close') is not False:
        p.append('can_close=' + repr(c.get('can_close')) + '（期望 false）')
    items = c.get('items') if isinstance(c.get('items'), list) else []
    by = {it.get('code'): it for it in items if isinstance(it, dict)}
    v = by.get('vouchers')
    b = by.get('bank')
    if not v:
        p.append('items 缺 vouchers')
    else:
        if v.get('state') != 'fail':
            p.append('vouchers.state=' + repr(v.get('state')) + '（期望 fail）')
        if v.get('ok') is not False:
            p.append('vouchers.ok=' + repr(v.get('ok')) + '（期望 false）')
    if not b:
        p.append('items 缺 bank')
    else:
        if b.get('state') != 'na':
            p.append('bank.state=' + repr(b.get('state')) + '（期望 na）')
        if b.get('ok') is not None:
            p.append('bank.ok=' + repr(b.get('ok')) + '（期望 null）')
        if '无法对账' not in str(b.get('detail') or ''):
            p.append('bank.detail=' + repr(b.get('detail')) + ' 未含「无法对账」')
    blockers = c.get('blockers') if isinstance(c.get('blockers'), list) else []
    bcodes = [x.get('code') if isinstance(x, dict) else x for x in blockers]
    if 'vouchers' not in bcodes:
        p.append('blockers 未包含 vouchers: ' + repr(bcodes))
    bad_states = [it.get('code') for it in items if isinstance(it, dict) and it.get('state') not in ('ok', 'fail', 'na')]
    if bad_states:
        p.append('items 缺 state 或非法: ' + repr(bad_states))
    for it in items:
        if not isinstance(it, dict):
            continue
        st = it.get('state')
        ok = it.get('ok')
        if st == 'ok' and ok is not True:
            p.append(str(it.get('code')) + '.ok=' + repr(ok) + ' 与 state=ok 不一致')
        if st == 'fail' and ok is not False:
            p.append(str(it.get('code')) + '.ok=' + repr(ok) + ' 与 state=fail 不一致')
        if st == 'na' and ok is not None:
            p.append(str(it.get('code')) + '.ok=' + repr(ok) + ' 与 state=na 不一致')
    summary = c.get('summary') if isinstance(c.get('summary'), dict) else {}
    if 'summary' not in c or not isinstance(c.get('summary'), dict):
        p.append('缺 summary')
    elif summary.get('voucher_count') != 0:
        p.append('summary.voucher_count=' + repr(summary.get('voucher_count')) + '（期望 0）')
    if p:
        return 'fail', '；'.join(p) + ' | 实际: ' + jdump({
            'can_close': c.get('can_close'),
            'vouchers': {'state': (v or {}).get('state'), 'ok': (v or {}).get('ok')},
            'bank': {'state': (b or {}).get('state'), 'ok': (b or {}).get('ok'), 'detail': (b or {}).get('detail')},
            'blockers': bcodes, 'summary': c.get('summary')}, 420), [evname]
    detail = ('can_close=false；vouchers.state=fail/ok=false；bank.state=na/ok=null 且 detail 含「无法对账」；'
              'blockers 含 vouchers；summary.voucher_count=0；items 全部有合法 state 且与 ok 一致')
    return 'pass', detail, [evname]


def check_a5(base: str, out_dir: Path, allow_write: bool, read_only: bool, port: int, loopback: bool):
    if read_only or port == 8790:
        return 'skip', '只读/8790 模式：不对真实账套发 POST /api/close（需 --allow-write 且为非 8790 的隔离实例）', []
    if not allow_write:
        return 'skip', '未给 --allow-write：跳过写检查 A5（隔离实例加 --allow-write 启用）', []
    if not loopback:
        return 'skip', 'base_url 非本机回环：拒绝写检查 A5', []
    status, body, raw = _http_json('POST', base.rstrip('/') + '/api/close', {'period': '2026-12'}, timeout=15.0)
    evname = save_ev(out_dir, 'evidence-A5-close.json', {'http_status': status, 'body': body, 'raw': raw[:2000]})
    p = []
    if status != 400:
        p.append('HTTP ' + str(status) + '（期望 400）')
    code = body.get('code') if isinstance(body, dict) else None
    if code != 'close_blocked':
        p.append('code=' + repr(code) + '（期望 close_blocked）')
    if isinstance(body, dict) and not body.get('error'):
        p.append('响应缺 error 文案')
    if isinstance(body, dict):
        bl = body.get('blockers')
        if not isinstance(bl, list):
            p.append('响应缺 blockers 数组')
        else:
            bc = [x.get('code') if isinstance(x, dict) else x for x in bl]
            if 'vouchers' not in bc:
                p.append('blockers 未包含 vouchers: ' + repr(bc))
    if p:
        return 'fail', '；'.join(p) + ' | 实际: ' + jdump(body, 300), [evname]
    return 'pass', 'HTTP 400 code=close_blocked；error=' + str(body.get('error'))[:120], [evname]


def _sum_comps(obj):
    comps = obj.get('tax_components') if isinstance(obj, dict) else None
    if not isinstance(comps, list) or not comps:
        return None
    try:
        return sum(int(c.get('cents', 0)) for c in comps if isinstance(c, dict))
    except Exception:
        return None


def check_a6(base: str, out_dir: Path):
    evs = []
    try:
        d = api_get(base, '/api/dashboard?period=2026-12')
        save_ev(out_dir, 'evidence-A6-dashboard.json', d)
        evs.append('evidence-A6-dashboard.json')
        t = api_get(base, '/api/tax/summary?period=2026-12')
        save_ev(out_dir, 'evidence-A6-tax-summary.json', t)
        evs.append('evidence-A6-tax-summary.json')
    except Exception as e:
        return 'fail', 'GET dashboard/tax summary 失败: ' + str(e), evs
    d_tax = d.get('tax_due_cents')
    s_tax = t.get('tax_due_cents')
    dsum = _sum_comps(d)
    ssum = _sum_comps(t)
    p = []
    if None in (d_tax, s_tax, dsum, ssum):
        p.append('字段缺失: dashboard.tax_due_cents=' + repr(d_tax) + ', tax/summary.tax_due_cents=' + repr(s_tax) +
                 ', sum(dashboard.tax_components)=' + repr(dsum) + ', sum(tax_summary.tax_components)=' + repr(ssum))
    else:
        if not (d_tax == s_tax == dsum == ssum):
            p.append('不一致: dashboard.tax_due_cents=' + repr(d_tax) + ', tax/summary.tax_due_cents=' + repr(s_tax) +
                     ', sum(dashboard.tax_components)=' + repr(dsum) + ', sum(tax_summary.tax_components)=' + repr(ssum))
        if d_tax != 1313:
            p.append('tax_due_cents=' + repr(d_tax) + '（期望 1313）')
    if p:
        return 'fail', '；'.join(p), evs
    return 'pass', ('dashboard.tax_due_cents == tax/summary.tax_due_cents == sum(tax_components) == ' +
                    str(d_tax) + '（两端点分项合计均 ' + str(dsum) + '）'), evs


# ───────────────────────── Playwright UI helpers ─────────────────────────

JS_PRELUDE = r"""
const __vis = (e) => {
  if (!e) return false;
  const r = e.getBoundingClientRect();
  const s = getComputedStyle(e);
  if (!r || r.width <= 1 || r.height <= 1) return false;
  if (s.display === 'none' || s.visibility === 'hidden' || Number(s.opacity) === 0) return false;
  let q = e;
  while (q && q !== document.body) {
    const par = q.parentElement;
    if (par && par.tagName === 'DETAILS' && !par.open) {
      const sum = par.querySelector(':scope > summary');
      if (!(sum && sum.contains(e))) return false;
    }
    q = par;
  }
  return true;
};
const __norm = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
const __rect = (e) => { const r = e.getBoundingClientRect(); return {x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height), right: Math.round(r.right), bottom: Math.round(r.bottom)}; };
const __clickSel = 'button, a, [role="button"], [role="menuitem"], [role="menuitemradio"], [role="tab"], summary, [data-act]';
const __clickables = () => Array.from(document.querySelectorAll(__clickSel));
const __rgb = (c) => { const m = String(c || '').match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/); return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null; };
const __reddish = (c) => { const v = __rgb(c); if (!v) return false; return v[0] >= 110 && v[0] > v[1] + 25 && v[0] > v[2] + 25; };
const __grayish = (c) => { const v = __rgb(c); if (!v) return false; const mx = Math.max(v[0], v[1], v[2]), mn = Math.min(v[0], v[1], v[2]); return (mx - mn) <= 45; };
const __findDrawer = () => {
  const cands = [];
  for (const e of document.querySelectorAll('body *')) {
    if (!__vis(e)) continue;
    const r = e.getBoundingClientRect();
    if (r.width >= 380 && r.width <= 420 && r.height >= 250 && r.left < innerWidth - 40 && r.right > innerWidth - 120) {
      const t = e.innerText || '';
      if (t.trim().length >= 10) cands.push(e);
    }
  }
  cands.sort((a, b) => (b.innerText || '').length - (a.innerText || '').length);
  return cands[0] || null;
};
"""


async def eval_js(page, body: str, arg=None):
    src = '(arg) => {\n' + JS_PRELUDE + '\n' + body + '\n}'
    return await page.evaluate(src, arg)


class Harness:
    def __init__(self, page, base: str, out_dir: Path, read_only: bool, uploads: list, label: str = 'desktop'):
        self.page = page
        self.base = base.rstrip('/')
        self.out_dir = Path(out_dir)
        self.read_only = read_only
        self.uploads = uploads
        self.label = label
        self._nav = 0

    async def goto(self, view: str, period: str = PERIOD):
        page = self.page
        if page.url.startswith('about:'):
            await page.goto(self.base + '/?qa=0#/today', wait_until='domcontentloaded', timeout=20000)
            await self._wait_ready()
        try:
            await page.evaluate("(p) => { try { localStorage.setItem('ai-ledger-period', p); } catch (e) {} }", period)
        except Exception:
            pass
        self._nav += 1
        url = self.base + '/?qa=' + str(self._nav) + '#/' + view
        await page.goto(url, wait_until='domcontentloaded', timeout=20000)
        await self._wait_ready()
        try:
            await page.wait_for_load_state('networkidle', timeout=2500)
        except Exception:
            pass
        await page.wait_for_timeout(200)

    async def _wait_ready(self, timeout: int = 9000):
        try:
            await self.page.wait_for_function(
                "() => { const v = document.querySelector('#view'); if (!v) return false; if (v.querySelector('.loading')) return false; return (v.innerText || '').trim().length > 0; }",
                timeout=timeout)
        except PlaywrightTimeoutError:
            pass
        await self.page.wait_for_timeout(150)

    async def text(self) -> str:
        return await self.page.evaluate("() => document.body ? document.body.innerText : ''")

    async def shot(self, name: str, full_page: bool = True):
        path = self.out_dir / name
        try:
            await self.page.screenshot(path=str(path), full_page=full_page)
            return name
        except Exception:
            return None

    async def drawer(self):
        return await eval_js(self.page, r"""
          const d = __findDrawer();
          if (!d) return null;
          const r = d.getBoundingClientRect();
          const chips = Array.from(d.querySelectorAll('*')).filter(__vis).filter(x => {
            const c = String(x.className || '') + ' ' + String(x.id || '');
            return /chip|ctx|context|tag|badge/i.test(c) && __norm(x.innerText || '').length <= 120;
          }).map(x => __norm(x.innerText || '')).filter(Boolean);
          const qs = [];
          let qels = Array.from(d.querySelectorAll('[data-assistant-q]')).filter(__vis);
          if (!qels.length) qels = Array.from(d.querySelectorAll('.assistant-q-list button, .assistant-q-list a')).filter(__vis);
          if (!qels.length) qels = Array.from(d.querySelectorAll('button, a, [role="button"], [class*="chip"], [class*="suggest"], [data-q], [data-question]')).filter(__vis);
          for (const x of qels) {
            const t = __norm(x.innerText || '');
            if (t.length < 4 || t.length > 90) continue;
            if (/继续问|关闭|复制|收起|这页怎么看/.test(t)) continue;
            if (!x.hasAttribute('data-assistant-q') && !x.closest('.assistant-q-list') && !(/[?？]/.test(t) || /^(为什么|怎么|哪|能不能|要不要|是什么)/.test(t))) continue;
            if (!qs.includes(t)) qs.push(t);
          }
          return {tag: d.tagName, cls: String(d.className || ''), id: d.id, w: Math.round(r.width), h: Math.round(r.height),
                  x: Math.round(r.x), right: Math.round(r.right), text: d.innerText || '', chips: chips, questions: qs};
        """)


async def check_u1(h: Harness, base: str):
    p = []
    await h.goto('today')
    text = await h.text()
    shot = await h.shot('shot-U1-today-dec-1440.png')
    shots = [shot] if shot else []
    if '还没有记账' not in text and '最新凭证' not in text:
        p.append('缺空账期文案「还没有记账」/「最新凭证」')
    if '多赚' in text:
        p.append('仍出现「多赚」')
    if '本季估算应缴' not in text:
        p.append('缺「本季估算应缴」')
    if '印花税' not in text:
        p.append('缺「印花税」')
    if '13.13' not in text:
        p.append('缺「13.13」')
    if '截至 2026-11-30' not in text:
        p.append('缺「截至 2026-11-30」')
    if not ('本季已开票' in text or ('开票' in text and ('离' in text or '还差' in text) and '免税额' in text)):
        p.append('缺「本季已开票」或简报人话')
    oc = None
    try:
        d = api_get(base, '/api/dashboard?period=2026-12')
        oc = d.get('overdue_count')
        if isinstance(oc, int) and not isinstance(oc, bool):
            if (str(oc) + ' 项已逾期') not in text:
                p.append('缺「' + str(oc) + ' 项已逾期」（实际 overdue_count）')
        else:
            p.append('dashboard.overdue_count 缺失，无法核对 Today 逾期数量')
    except Exception as e:
        p.append('无法读取 dashboard.overdue_count: ' + str(e))
    if p:
        return 'fail', '；'.join(p), shots
    return 'pass', ('空账期文案 OK；无「多赚」；本季估算应缴/印花税/13.13；' + str(oc) +
                    ' 项已逾期；截至 2026-11-30；简报人话 OK'), shots


async def check_u2(h: Harness, base: str):
    p = []
    await h.goto('tax')
    text = await h.text()
    shot = await h.shot('shot-U2-tax-dec-1440.png')
    shots = [shot] if shot else []
    if '本季估算应缴' not in text:
        p.append('缺「本季估算应缴」')
    if '这个月要交多少税' in text:
        p.append('仍出现「这个月要交多少税」')
    if '印花税' not in text:
        p.append('缺「印花税」')
    if '13.13' not in text:
        p.append('缺「13.13」')
    badge = await eval_js(h.page, r"""
      const cands = [];
      for (const e of document.querySelectorAll('body *')) {
        if (!__vis(e)) continue;
        const t = __norm(e.innerText || '');
        if (!t.includes('已逾期') || t.length > 80) continue;
        const s = getComputedStyle(e);
        let cls = String(e.className || '');
        let q = e.parentElement;
        for (let i = 0; i < 2 && q; i++, q = q.parentElement) cls += ' ' + String(q.className || '');
        cands.push({text: t, tag: e.tagName, cls: cls, color: s.color, bg: s.backgroundColor,
                    red: __reddish(s.color) || __reddish(s.backgroundColor) || /red|danger|overdue/i.test(cls), ...__rect(e)});
      }
      return cands.slice(0, 40);
    """)
    reds = [b for b in (badge or []) if b.get('red')]
    if not badge:
        p.append('未见「已逾期」标记')
    elif not reds:
        p.append('「已逾期」标记未见红色样式（候选=' + jdump(badge[:3], 200) + '）')
    top = await eval_js(h.page, r"""
      const out = [];
      for (const e of document.querySelectorAll('body *')) {
        if (!__vis(e)) continue;
        const t = __norm(e.innerText || '');
        if (!t.includes('逾期') || t.length > 300) continue;
        const r = e.getBoundingClientRect();
        if (r.top < 460) out.push({text: t.slice(0, 140), top: Math.round(r.top), cls: String(e.className || '')});
      }
      out.sort((a, b) => a.top - b.top);
      return out.slice(0, 5);
    """)
    if not top:
        p.append('页面顶部（y<460）未见逾期提示')
    if p:
        return 'fail', '；'.join(p), shots
    return 'pass', ('本季估算应缴；无旧标题；印花税 ¥13.13；红色「已逾期」标记 ' + str(len(reds)) +
                    ' 处；顶部逾期提示 y=' + str(top[0]['top']) + '「' + top[0]['text'][:70] + '」'), shots


async def check_u3(h: Harness, base: str):
    p = []
    await h.goto('close')
    page = h.page
    text = await h.text()
    btn = await eval_js(page, r"""
      const b = Array.from(document.querySelectorAll('button')).find(x => __norm(x.innerText || '').includes('一键结账'));
      if (!b) return null;
      return {text: __norm(b.innerText), disabled: !!b.disabled, ariaDisabled: b.getAttribute('aria-disabled'),
              cls: String(b.className || ''), ...__rect(b)};
    """)
    disabled = bool(btn and (btn.get('disabled') or btn.get('ariaDisabled') == 'true'))
    if not btn:
        p.append('未见「一键结账」按钮')
    elif not disabled:
        p.append('「一键结账」按钮未禁用（disabled=' + str(btn.get('disabled')) + '）')
    if '无法对账' not in text:
        p.append('页面未出现「无法对账」')
    bank = await eval_js(page, r"""
      const starts = Array.from(document.querySelectorAll('body *')).filter(e => __vis(e) && __norm(e.innerText || '').includes('银行对账'));
      starts.sort((a, b) => (a.innerText || '').length - (b.innerText || '').length);
      for (const st of starts) {
        let e = st;
        for (let i = 0; i < 6 && e; i++, e = e.parentElement) {
          const t = e.innerText || '';
          if (t.includes('—') || t.includes('✓') || t.includes('!') || e.getAttribute('data-state') === 'na' || /(^|\s)(check-row|ok|fail|na)(\s|$)/.test(String(e.className || ''))) {
            const dashes = Array.from(e.querySelectorAll('*')).filter(x => __vis(x) && __norm(x.innerText || '') === '—');
            const colors = dashes.map(x => ({color: getComputedStyle(x).color, cls: String(x.className || ''), gray: __grayish(getComputedStyle(x).color)}));
            return {text: __norm(t).slice(0, 300), cls: String(e.className || ''), state: e.getAttribute('data-state'),
                    hasCheck: t.includes('✓'), hasBang: t.includes('!'), dashCount: dashes.length, colors: colors, ...__rect(e)};
          }
        }
      }
      return null;
    """)
    if not bank:
        p.append('未找到「银行对账」清单项')
    else:
        if bank.get('hasCheck'):
            p.append('银行对账项仍显示 ✓（假绿）')
        if bank.get('hasBang'):
            p.append('银行对账项显示 !（应为 na 灰 —）')
        if bank.get('dashCount', 0) < 1 and '—' not in (bank.get('text') or ''):
            p.append('银行对账项未显示灰「—」')
        elif bank.get('dashCount', 0) >= 1:
            gray_ok = any(c.get('gray') for c in bank.get('colors', []))
            cls_blob = (str(bank.get('cls') or '') + ' ' + str(bank.get('state') or '')).lower()
            if not gray_ok and 'na' not in cls_blob:
                p.append('银行对账「—」不是灰色: ' + jdump(bank.get('colors', []), 150))
    action_count = await eval_js(page, r"""
      return __clickables().filter(__vis).filter(e => __norm(e.innerText || '').includes('去处理')).length;
    """)
    if action_count < 1:
        p.append('未见「去处理」链接')
    if not ('未完成' in text or '不能结账' in text or '0 张已过账凭证' in text):
        p.append('未见未完成项说明')
    confirm_shown = False
    if btn and not h.read_only:
        if disabled:
            await eval_js(page, r"""
              const b = Array.from(document.querySelectorAll('button')).find(x => __norm(x.innerText || '').includes('一键结账'));
              if (b) b.click();
              return true;
            """)
        else:
            await eval_js(page, r"""
              const b = Array.from(document.querySelectorAll('button')).find(x => __norm(x.innerText || '').includes('一键结账'));
              if (b) b.click();
              return true;
            """)
        await page.wait_for_timeout(350)
        modal_text = await page.evaluate("() => { const m = document.querySelector('#modal-root'); return m ? m.innerText : ''; }")
        modal_visible = await eval_js(page, r"""
          const m = document.querySelector('#modal-root');
          return !!(m && __vis(m) && __norm(m.innerText || '').length > 0);
        """)
        confirm_shown = ('确认结账' in modal_text) or modal_visible
    if confirm_shown:
        p.append('点击「一键结账」仍弹出结账确认（或打开弹窗）')
    shot = await h.shot('shot-U3-close-dec-1440.png')
    shots = [shot] if shot else []
    if p:
        return 'fail', '；'.join(p), shots
    return 'pass', ('「一键结账」disabled；出现「无法对账」；银行项 na 灰「—」；有未完成项与「去处理」链接；' +
                    ('disabled 点击无结账确认' if not h.read_only else '只读模式未实际点击（disabled 语义）')), shots


async def check_u4(h: Harness, base: str):
    p = []
    page = h.page
    await h.goto('inbox')
    text_before = await h.text()
    old_m = re.search(r'(银行流水|工资表)[^。\n]{0,25}拖到这里', text_before)
    old_promise = bool(old_m)

    async def drop_file(filename: str, mime: str, content: str):
        return await eval_js(page, r"""
          const dt = new DataTransfer();
          dt.items.add(new File([arg.content], arg.name, {type: arg.mime}));
          let target = document.querySelector('#invoice-drop, .drop-zone, [data-drop-zone]');
          if (!target) {
            const all = Array.from(document.querySelectorAll('div, section, main, label'));
            target = all.find(e => { const s = getComputedStyle(e); return __vis(e) && /dashed|dotted/.test(s.borderStyle) && (e.innerText || '').includes('拖'); });
          }
          if (!target) {
            const all = Array.from(document.querySelectorAll('body *')).filter(e => __vis(e) && __norm(e.innerText || '').includes('拖到这里'));
            all.sort((a, b) => (a.innerText || '').length - (b.innerText || '').length);
            target = all[0] || null;
          }
          if (!target) return {ok: false, reason: '未找到拖拽卡片'};
          const fire = (type) => target.dispatchEvent(new DragEvent(type, {bubbles: true, cancelable: true, dataTransfer: dt}));
          fire('dragenter'); fire('dragover'); fire('drop');
          return {ok: true, target: target.id || String(target.className || ''), ...__rect(target)};
        """, {'name': filename, 'mime': mime, 'content': content})

    csv_res = await drop_file('流水.csv', 'text/csv', '交易日期,摘要,交易金额\n2026-12-01,测试,1.00\n')
    await page.wait_for_timeout(600)
    text_after_csv = await h.text()
    toast_text = await page.evaluate("() => Array.from(document.querySelectorAll('.toast, #toast-root > *, [role=status]')).map(e => e.innerText || '').join(' | ')")
    notice = await page.evaluate("() => { const a = document.querySelector('#upload-status, .drop-notice'); return a ? a.innerText : ''; }")
    before_lines = set(x.strip() for x in text_before.split('\n') if x.strip())
    new_lines = [x.strip() for x in text_after_csv.split('\n') if x.strip() and x.strip() not in before_lines]
    new_blob = '\n'.join(new_lines) + '\n' + toast_text + '\n' + notice
    csv_ok = ('银行' in new_blob and '工资' in new_blob)
    shot_csv = await h.shot('shot-U4-inbox-csv-drop-1440.png')
    inv_no = '2699' + str(int(time.time() * 1000)).zfill(16)
    inv = {
        'invoice_no': inv_no, 'invoice_date': '2026-12-10', 'invoice_type': '数电票（普通发票）',
        'seller': '华为云计算技术有限公司', 'seller_tax_no': '91440300708461136T',
        'buyer': '深圳市研翎科技有限公司', 'buyer_tax_no': '91440300MAK50AGB78',
        'amount_cents': 12223, 'tax_cents': 122, 'total_cents': 12345,
        'items': [{'name': '云服务费', 'amount_cents': 12223, 'tax_cents': 122, 'tax_rate': '1%'}],
    }
    try:
        h.uploads.clear()
    except Exception:
        pass
    inv_res = await drop_file('invoice.json', 'application/json', json.dumps(inv, ensure_ascii=False))
    deadline = time.monotonic() + 3.0
    while time.monotonic() < deadline and not h.uploads:
        await page.wait_for_timeout(150)
    invoice_req_ok = any(r.get('method') == 'POST' for r in h.uploads)
    shot_inv = await h.shot('shot-U4-inbox-invoice-drop-1440.png')
    if not csv_res or not csv_res.get('ok'):
        p.append('CSV 拖拽失败: ' + str((csv_res or {}).get('reason')))
    if not csv_ok:
        p.append('CSV drop 后未见含「银行」「工资」的新提示/按钮（新增文本=' + jdump(new_blob[-200:], 200) + '）')
    if not invoice_req_ok:
        p.append('invoice.json drop 后未观察到 POST /api/invoices/upload 请求（uploads=' + jdump(h.uploads, 200) + '）')
    if old_promise and not (csv_ok and invoice_req_ok):
        p.append('页面仍写「银行流水/工资表拖到这里」但拖拽未兑现')
    shots = [s for s in (shot_csv, shot_inv) if s]
    if p:
        return 'fail', '；'.join(p) + ' | 旧拖拽文案=' + str(old_promise), shots
    return 'pass', ('CSV drop 后出现银行/工资提示；invoice.json drop 触发 POST /api/invoices/upload（浏览器层拦截验证）；'
                    '旧拖拽承诺=' + str(old_promise)), shots


async def check_u6(h: Harness, base: str):
    try:
        st = api_get(base, '/api/dsh/status')
    except Exception as e:
        return 'skip', '无法读取 /api/dsh/status，跳过 U6: ' + str(e), []
    if not st.get('connected'):
        return 'skip', 'DSH 未连接（/api/dsh/status.connected=false），按约定跳过 U6', []
    await h.goto('chat')
    await h.page.wait_for_timeout(800)
    text = await h.text()
    lower = text.lower()
    p = []
    hits = [x for x in FORBIDDEN_CHAT if x.lower() in lower]
    if hits:
        p.append('默认对话页出现开发控件文本: ' + ', '.join(hits))
    if '高级设置' not in text:
        p.append('未见「高级设置」或折叠入口')
    title_hits = [t for t in NON_LEDGER_TITLES if t in text]
    if title_hits:
        p.append('侧栏出现非账房会话: ' + ', '.join(title_hits))
    shot = await h.shot('shot-U6-chat-1440.png', full_page=False)
    shots = [shot] if shot else []
    if p:
        return 'fail', '；'.join(p), shots
    return 'pass', '默认对话页无开发控件文本；出现「高级设置」入口；侧栏无 4 个非账房会话标题', shots


async def check_u7(h: Harness, base: str):
    p = []
    page = h.page
    await h.goto('today')
    info = await eval_js(page, r"""
      const cands = __clickables().filter(__vis).filter(e => {
        const t = __norm(e.innerText || '') + ' ' + (e.getAttribute('aria-label') || '') + ' ' + (e.getAttribute('title') || '');
        return t.includes('问账房');
      });
      if (!cands.length) return null;
      cands.sort((a, b) => b.getBoundingClientRect().bottom - a.getBoundingClientRect().bottom);
      const e = cands[0];
      const r = e.getBoundingClientRect();
      const out = {text: __norm(e.innerText || ''), aria: e.getAttribute('aria-label'), tag: e.tagName,
                   cls: String(e.className || ''), right: Math.round(r.right), bottom: Math.round(r.bottom),
                   vw: innerWidth, vh: innerHeight};
      e.click();
      return out;
    """)
    if not info:
        return 'fail', '今天页未找到「问账房」悬浮按钮', []
    if not (info['right'] >= info['vw'] - 140 and info['bottom'] >= info['vh'] - 140):
        p.append('「问账房」按钮不在右下角（right=' + str(info['right']) + '/' + str(info['vw']) + ', bottom=' + str(info['bottom']) + '/' + str(info['vh']) + '）')
    await page.wait_for_timeout(600)
    d = await h.drawer()
    shot_open = await h.shot('shot-U7-assistant-open-1440.png', full_page=False)
    shots = [shot_open] if shot_open else []
    if not d:
        p.append('点击「问账房」后未打开 380–420px 抽屉')
        return 'fail', '；'.join(p), shots
    norm_text = re.sub(r'\s+', '', d.get('text') or '')
    if not (('2026年12月' in norm_text) or ('2026-12' in norm_text)):
        p.append('抽屉内 context chip 未含期间 2026 年 12 月')
    chips = d.get('chips') or []
    chip_period = any(('2026' in c and '12' in c) for c in chips)
    if not chip_period and not (('2026年12月' in norm_text) and ('今天' in norm_text)):
        p.append('未见含期间的 context chip')
    qs = d.get('questions') or []
    if not (3 <= len(qs) <= 4):
        p.append('建议问题数量=' + str(len(qs)) + '（期望 3–4）: ' + jdump(qs[:8], 300))
    # click the deterministic profit question
    click_res = await eval_js(page, r"""
      const d = __findDrawer();
      if (!d) return {ok: false, reason: 'drawer gone'};
      const cands = Array.from(d.querySelectorAll('button, a, [role="button"], [class*="chip"], [class*="suggest"], [data-q], [data-question]')).filter(__vis);
      const norm = (s) => String(s || '').replace(/\s+/g, '');
      let t = cands.find(x => norm(x.innerText).includes('为什么这个月利润是0'));
      if (!t) t = cands.find(x => { const s = norm(x.innerText); return s.includes('利润') && s.includes('为什么'); });
      if (!t) return {ok: false, reason: '未找到「为什么这个月利润是 0」建议问题'};
      const txt = __norm(t.innerText || '');
      t.click();
      return {ok: true, text: txt};
    """)
    before_text = d.get('text') or ''
    if not click_res or not click_res.get('ok'):
        p.append('点击建议问题失败: ' + str((click_res or {}).get('reason')))
    else:
        ans_ok = False
        last_text = ''
        for _ in range(14):
            await page.wait_for_timeout(250)
            d2 = await h.drawer()
            if d2:
                last_text = d2.get('text') or ''
                if ('估算' in last_text) and ('还没有记账' in last_text or '凭证' in last_text) and last_text != before_text:
                    ans_ok = True
                    break
        if not ans_ok:
            p.append('抽屉内确定性回答未同时含「还没有记账」/「凭证」与「估算」: ' + jdump(last_text[-260:], 260))
        shot_ans = await h.shot('shot-U7-assistant-answer-1440.png', full_page=False)
        if shot_ans:
            shots.append(shot_ans)
    # Esc closes
    await page.keyboard.press('Escape')
    await page.wait_for_timeout(450)
    after_esc = await h.drawer()
    if after_esc:
        p.append('按 Esc 后抽屉仍可见（width=' + str(after_esc.get('w')) + '）')
    # presence on other pages
    for view in ('tax', 'settings'):
        await h.goto(view)
        cnt = await eval_js(page, r"""
          return __clickables().filter(__vis).filter(e => {
            const t = __norm(e.innerText || '') + ' ' + (e.getAttribute('aria-label') || '') + ' ' + (e.getAttribute('title') || '');
            return t.includes('问账房');
          }).length;
        """)
        if cnt < 1:
            p.append(view + ' 页未见「问账房」按钮')
    if p:
        return 'fail', '；'.join(p), shots
    return 'pass', ('右下角「问账房」打开抽屉 w=' + str(d.get('w')) + 'px；含期间 context chip；建议问题 ' +
                    str(len(qs)) + ' 个；点「' + str(click_res.get('text')) + '」得到含「还没有记账/凭证」与「估算」的回答；Esc 可关；税务/设置页也有入口'), shots


async def check_u8(h: Harness, base: str):
    p = []
    page = h.page
    shots = []
    seen = 0
    for i in range(3):
        await h.goto('today')
        trig = await eval_js(page, r"""
          const out = [];
          for (const e of __clickables()) {
            if (!__vis(e)) continue;
            const t = __norm(e.innerText || '');
            if (!(t === '为什么' || (t.startsWith('为什么') && t.length <= 8))) continue;
            let q = e, label = '';
            for (let k = 0; k < 5 && q; k++, q = q.parentElement) {
              const pt = q.innerText || '';
              if (/账上还有|赚了多少|利润|估算应缴|要交多少税|本季估算/.test(pt)) { label = __norm(pt).slice(0, 120); break; }
            }
            out.push({e: e, label: label});
          }
          if (!out.length) return [];
          const meta = out.map((o, idx) => {
            o.e.setAttribute('data-qa-why', String(idx));
            return {idx: idx, text: __norm(o.e.innerText || ''), label: o.label, ...__rect(o.e)};
          });
          return meta;
        """)
        if len(trig) < 3:
            p.append('今天页「为什么」触发器数量=' + str(len(trig)) + '（期望 3：账上还有/利润/税）')
            break
        t = trig[i]
        label = t.get('label') or ''
        if '账上还有' in label:
            topic = 'cash'
        elif any(k in label for k in ('税', '估算', '应缴', '税额')):
            topic = 'tax'
        else:
            topic = 'profit'
        before_hash = await page.evaluate("() => location.hash")
        await eval_js(page, r"""
          const e = document.querySelector('[data-qa-why="' + arg + '"]');
          if (e) e.click();
          return !!e;
        """, str(t['idx']))
        await page.wait_for_timeout(650)
        after_hash = await page.evaluate("() => location.hash")
        d = await h.drawer()
        shot = await h.shot('shot-U8-why-' + topic + '-1440.png', full_page=False)
        if shot:
            shots.append(shot)
        if 'reports' in (after_hash or '') or 'tax' in (after_hash or ''):
            p.append('点击「为什么」(' + topic + ') 仍跳转: hash ' + str(before_hash) + ' -> ' + str(after_hash))
        elif after_hash != before_hash:
            p.append('点击「为什么」(' + topic + ') 后 hash 变化: ' + str(after_hash))
        if not d:
            p.append('点击「为什么」(' + topic + ') 未打开 380–420px 抽屉')
        else:
            dt = d.get('text') or ''
            dnorm = re.sub(r'\s+', '', dt)
            if '2026-11-30' not in dt:
                p.append('「为什么」(' + topic + ') 抽屉未见数据截至日 2026-11-30')
            if not re.search(r'1001|1002|1012|科目|公式|取数|来源|字段|tax_components|dashboard\.|statements\.|voucher_count|data_through|分项合计', dt):
                p.append('「为什么」(' + topic + ') 抽屉未见公式/取数/科目')
            if topic == 'cash':
                missing = [c for c in ('1001', '1002', '1012') if c not in dt]
                if missing:
                    p.append('账上还有抽屉缺科目: ' + ', '.join(missing))
        await page.keyboard.press('Escape')
        await page.wait_for_timeout(350)
        if await h.drawer():
            p.append('「为什么」(' + topic + ') 抽屉按 Esc 未关闭')
        seen += 1
    if p:
        return 'fail', '；'.join(p), shots
    return 'pass', '今天页 3 个「为什么」（账上还有/利润/税）均打开抽屉、不跳报表/税务页；含取数科目/公式与数据截至日 2026-11-30；账上还有含 1001/1002/1012；Esc 可关', shots


async def check_u9(h: Harness, base: str):
    p = []
    page = h.page
    await h.goto('tax')
    cands = await eval_js(page, r"""
      const out = [];
      for (const e of document.querySelectorAll('body *')) {
        if (!__vis(e)) continue;
        const t = __norm(e.innerText || '');
        if (!t || t.length > 24) continue;
        if (!/小规模纳税人|六税两费|累计预扣|试算平衡|未达账项/.test(t)) continue;
        const s = getComputedStyle(e);
        const underline = s.textDecorationLine.includes('underline') && (s.textDecorationStyle === 'dashed' || s.textDecorationStyle === 'dotted');
        const border = (s.borderBottomStyle === 'dashed' || s.borderBottomStyle === 'dotted') && parseFloat(s.borderBottomWidth) > 0;
        const cls = String(e.className || '');
        const attr = e.hasAttribute('data-term') || e.hasAttribute('data-glossary');
        if (underline || border || attr || /term|glossary/i.test(cls)) {
          out.push({tag: e.tagName, text: t, cls: cls, underline: underline, border: border,
                    deco: s.textDecorationLine + ' ' + s.textDecorationStyle + ' ' + s.borderBottomStyle});
        }
      }
      return out.slice(0, 30);
    """)
    if not cands:
        shot = await h.shot('shot-U9-term-bubble-1440.png', full_page=False)
        return 'fail', '税务页未找到带虚线下划线的术语（小规模纳税人/六税两费/累计预扣/试算平衡/未达账项）', [shot] if shot else []
    pick = cands[0]
    await eval_js(page, r"""
      const t = arg.text;
      const all = Array.from(document.querySelectorAll('body *')).filter(__vis).filter(e => __norm(e.innerText || '') === t);
      all.sort((a, b) => (a.innerText || '').length - (b.innerText || '').length);
      // prefer the term-styled element
      let el = null;
      for (const e of all) {
        const s = getComputedStyle(e);
        const cls = String(e.className || '');
        if ((s.textDecorationLine.includes('underline') && (s.textDecorationStyle === 'dashed' || s.textDecorationStyle === 'dotted')) ||
            ((s.borderBottomStyle === 'dashed' || s.borderBottomStyle === 'dotted') && parseFloat(s.borderBottomWidth) > 0) ||
            /term|glossary/i.test(cls) || e.hasAttribute('data-term')) { el = e; break; }
      }
      if (!el) el = all[0];
      if (!el) return {ok: false};
      window.__qaBefore = new Set(Array.from(document.querySelectorAll('body *')).filter(__vis).map(e => __norm(e.innerText || '')).filter(t => t.length > 0));
      el.setAttribute('data-qa-term', '1');
      el.click();
      return {ok: true, tag: el.tagName, text: __norm(el.innerText || '')};
    """, {'text': pick['text']})
    await page.wait_for_timeout(500)
    new_bubbles = await eval_js(page, r"""
      const before = window.__qaBefore || new Set();
      const out = [];
      for (const e of document.querySelectorAll('body *')) {
        if (!__vis(e)) continue;
        const t = __norm(e.innerText || '');
        if (t.length < 6 || t.length > 700) continue;
        if (before.has(t)) continue;
        const r = e.getBoundingClientRect();
        out.push({text: t.slice(0, 300), tag: e.tagName, cls: String(e.className || ''), role: e.getAttribute('role'), ...__rect(e)});
      }
      out.sort((a, b) => a.text.length - b.text.length);
      return out.slice(0, 20);
    """)
    shot = await h.shot('shot-U9-term-bubble-1440.png', full_page=False)
    shots = [shot] if shot else []
    good = []
    for b in new_bubbles or []:
        t = b.get('text') or ''
        if re.search(r'小规模纳税人|增值税|销售额|征收率|附加|预扣|借贷|未达|纳税人|简易计税|年应', t):
            good.append(b)
    if not good:
        p.append('点击术语「' + pick['text'] + '」后未出现释义气泡（新增可见文本=' + jdump([b.get('text') for b in (new_bubbles or [])[:3]], 200) + '）')
    if p:
        return 'fail', '；'.join(p), shots
    return 'pass', ('术语「' + pick['text'] + '」带虚线下划线（' + pick.get('deco', '') + '）；点击出现释义气泡：' +
                    jdump(good[0].get('text'), 160)), shots


async def check_u10(h: Harness, base: str):
    p = []
    page = h.page
    try:
        vd = api_get(base, '/api/vouchers?limit=500')
    except Exception as e:
        return 'fail', 'GET /api/vouchers?limit=500 失败: ' + str(e), []
    vs = vd.get('vouchers') if isinstance(vd.get('vouchers'), list) else []
    posted = [v for v in vs if isinstance(v, dict) and v.get('status') == 'posted' and v.get('no')]
    if not posted:
        return 'fail', '账套没有已过账凭证可用于搜索测试', []
    v = posted[0]
    vno = str(v.get('no'))
    summary = str(v.get('summary') or '')
    snippet = None
    for n in (4, 6, 8, 10, 12):
        cand = re.sub(r'\s+', '', summary)[:n]
        if len(cand) < 4:
            continue
        cnt = sum(1 for x in vs if isinstance(x, dict) and cand in re.sub(r'\s+', '', str(x.get('summary') or '')))
        if 1 <= cnt < len(vs):
            snippet = cand
            break
    await h.goto('ledger/all')
    before = await page.locator('#view table tbody tr').count()
    if before < 1:
        return 'fail', '账本（全部期间）未显示凭证表格行（rows=0）', []
    found = await eval_js(page, r"""
      const ins = Array.from(document.querySelectorAll('#view input, #view [role="searchbox"]')).filter(__vis);
      let el = null;
      for (const i of ins) {
        const type = (i.getAttribute('type') || 'text').toLowerCase();
        const ph = (i.getAttribute('placeholder') || '') + ' ' + (i.getAttribute('aria-label') || '');
        if (type === 'search' || i.getAttribute('role') === 'searchbox' || /搜索|搜|凭证号|摘要|关键字|关键词/.test(ph)) { el = i; break; }
      }
      if (!el) return null;
      el.setAttribute('data-qa-search', '1');
      return {placeholder: el.getAttribute('placeholder') || '', type: el.getAttribute('type') || '', tag: el.tagName};
    """)
    if not found:
        shot = await h.shot('shot-U10-ledger-search-1440.png')
        return 'fail', '账本页未找到搜索框（input[type=search] 或 placeholder 含搜索/凭证号/摘要）', [shot] if shot else []
    loc = page.locator('[data-qa-search="1"]').first
    await loc.fill(vno)
    await page.wait_for_timeout(900)
    after1 = await page.locator('#view table tbody tr').count()
    rows_text1 = await page.evaluate("() => Array.from(document.querySelectorAll('#view table tbody tr')).map(r => r.innerText || '')")
    all_match1 = bool(rows_text1) and all(vno in re.sub(r'\s+', '', r) or vno in r for r in rows_text1)
    if not (0 < after1 < before):
        p.append('按凭证号「' + vno + '」搜索后行数未减少: ' + str(before) + ' -> ' + str(after1))
    if rows_text1 and not all_match1:
        p.append('按凭证号搜索后仍有不匹配行: ' + jdump([r[:60] for r in rows_text1 if vno not in r][:2], 180))
    shot = await h.shot('shot-U10-ledger-search-1440.png')
    shots = [shot] if shot else []
    detail2 = ''
    if snippet:
        await loc.fill(snippet)
        await page.wait_for_timeout(900)
        after2 = await page.locator('#view table tbody tr').count()
        rows_text2 = await page.evaluate("() => Array.from(document.querySelectorAll('#view table tbody tr')).map(r => r.innerText || '')")
        all_match2 = bool(rows_text2) and all(snippet in re.sub(r'\s+', '', r) for r in rows_text2)
        if not (0 < after2 < before):
            p.append('按摘要片段「' + snippet + '」搜索后行数未减少: ' + str(before) + ' -> ' + str(after2))
        if rows_text2 and not all_match2:
            p.append('按摘要片段搜索后仍有不匹配行')
        detail2 = '；摘要片段「' + snippet + '」-> ' + str(after2) + ' 行'
    if p:
        return 'fail', '；'.join(p), shots
    return 'pass', ('账本搜索框存在（placeholder=' + str(found.get('placeholder')) + '）；凭证号「' + vno + '」: ' +
                    str(before) + ' -> ' + str(after1) + ' 行且全部匹配' + detail2), shots


async def check_u11(h: Harness, base: str, out_dir: Path):
    p = []
    page = h.page
    await h.goto('payroll')
    info = await eval_js(page, r"""
      const c = __clickables().filter(__vis).filter(e => /下载.*模板|模板.*下载|下载CSV模板/.test(__norm(e.innerText || '')));
      if (!c.length) return null;
      const e = c[0];
      e.setAttribute('data-qa-dl', '1');
      return {text: __norm(e.innerText || ''), tag: e.tagName, cls: String(e.className || '')};
    """)
    shot = await h.shot('shot-U11-payroll-1440.png')
    shots = [shot] if shot else []
    if not info:
        return 'fail', '工资页未找到「下载模板」按钮', shots
    note = ''
    try:
        async with page.expect_download(timeout=6000) as dl_info:
            await page.locator('[data-qa-dl="1"]').first.click()
        dl = await dl_info.value
        fname = dl.suggested_filename or ''
        savep = Path(out_dir) / 'payroll-template.csv'
        await dl.save_as(str(savep))
        content = savep.read_text(encoding='utf-8-sig', errors='replace')
        note = '下载文件=' + fname + '（' + str(len(content)) + ' 字节）'
        if not fname.lower().endswith('.csv'):
            p.append('下载文件名不是 CSV: ' + fname)
        if '姓名' not in content or '应发' not in content:
            p.append('下载的 CSV 内容缺「姓名/应发」表头: ' + jdump(content[:120], 120))
    except PlaywrightTimeoutError:
        note = '按钮存在，但 6s 内未捕获 download 事件（按任务口径按钮存在即可）'
    except Exception as e:
        note = '按钮存在，下载尝试异常: ' + str(e)
    await page.wait_for_timeout(300)
    if p:
        return 'fail', '；'.join(p), shots
    return 'pass', '工资页有「' + info['text'] + '」按钮；' + note, shots


async def check_u12(h: Harness, base: str):
    p = []
    page = h.page
    await h.goto('settings')
    await page.wait_for_timeout(500)

    def markers(text):
        # 折叠摘要「高级设置（连接 / 评测 / 科目表 / 审计日志）」本身含「审计日志」字样，
        # 先去掉摘要短语，避免把摘要误判为高级内容已显示。
        cleaned = re.sub(r'高级设置[（(][^）)]*[）)]', '', text)
        return {
            'run': '运行 100 条' in cleaned,
            'subj': '66 个标准科目' in cleaned,
            'audit': ('哈希链完整' in cleaned) or ('哈希链断裂' in cleaned) or ('审计日志' in cleaned),
        }

    text0 = await h.text()
    m0 = markers(text0)
    if m0['run']:
        p.append('默认设置页直接出现「运行 100 条」')
    if m0['subj']:
        p.append('默认设置页直接出现「66 个标准科目」')
    if m0['audit']:
        p.append('默认设置页直接出现「审计日志」内容')
    shot0 = await h.shot('shot-U12-settings-default-1440.png')
    shots = [shot0] if shot0 else []
    adv = await eval_js(page, r"""
      const c = __clickables().filter(__vis).filter(e => {
        const t = __norm(e.innerText || '');
        return t.includes('高级设置') || (t.includes('高级') && t.length <= 14);
      });
      if (!c.length) return null;
      c.sort((a, b) => (a.innerText || '').length - (b.innerText || '').length);
      const e = c[0];
      e.setAttribute('data-qa-adv', '1');
      const info = {text: __norm(e.innerText || ''), tag: e.tagName, cls: String(e.className || '')};
      e.click();
      return info;
    """)
    if not adv:
        return 'fail', '；'.join(p + ['未见「高级设置」或折叠入口']), shots
    await page.wait_for_timeout(600)
    text1 = await h.text()
    m1 = markers(text1)
    if not m1['run']:
        p.append('展开高级后仍看不到「运行 100 条」')
    if not m1['subj']:
        p.append('展开高级后仍看不到「66 个标准科目」')
    if not m1['audit']:
        p.append('展开高级后仍看不到「审计日志」内容')
    shot1 = await h.shot('shot-U12-settings-advanced-1440.png')
    if shot1:
        shots.append(shot1)
    if p:
        return 'fail', '；'.join(p), shots
    return 'pass', '默认设置页不出现「运行 100 条/审计日志/66 个标准科目」内容；点击「' + adv['text'] + '」展开后三者均可见', shots


async def check_u13(h: Harness, base: str):
    p = []
    page = h.page
    await h.goto('today')
    await eval_js(page, r"""
      const b = document.querySelector('#period-btn') || __clickables().filter(__vis).find(e => __norm(e.innerText || '').includes('账期'));
      if (b) b.click();
      return !!b;
    """)
    await page.wait_for_timeout(350)
    pop = await eval_js(page, r"""
      const pop = Array.from(document.querySelectorAll('.popover, [role="menu"], .pop, dialog[open]')).find(__vis) || null;
      const root = pop || document.body;
      const items = Array.from(root.querySelectorAll('button, a, [role="menuitem"], [role="menuitemradio"], .pop-item')).filter(__vis);
      const labels = items.map(e => __norm(e.innerText || '')).filter(Boolean);
      return {popOpen: !!pop, popCls: pop ? String(pop.className || '') : '', labels: labels.slice(0, 80),
              popText: pop ? __norm(pop.innerText || '').slice(0, 600) : ''};
    """)
    shot = await h.shot('shot-U13-period-menu-1440.png', full_page=False)
    shots = [shot] if shot else []
    labels = pop.get('labels') or []
    has_cur = any(l == '本月' or l.startswith('本月') for l in labels)
    has_prev = any(l == '上月' or l.startswith('上月') for l in labels)
    if not has_cur:
        p.append('期间下拉未见「本月」按钮（labels=' + jdump(labels[:12], 200) + '）')
    if not has_prev:
        p.append('期间下拉未见「上月」按钮（labels=' + jdump(labels[:12], 200) + '）')
    if has_cur and has_prev:
        # click 上月 -> expect period 2026-11
        clicked = await eval_js(page, r"""
          const pop = Array.from(document.querySelectorAll('.popover, [role="menu"], .pop, dialog[open]')).find(__vis) || document.body;
          const items = Array.from(pop.querySelectorAll('button, a, [role="menuitem"], [role="menuitemradio"], .pop-item')).filter(__vis);
          const t = items.find(e => __norm(e.innerText || '').startsWith('上月'));
          if (!t) return false;
          t.click();
          return true;
        """)
        await page.wait_for_timeout(700)
        per_after = await page.evaluate("() => { try { return localStorage.getItem('ai-ledger-period'); } catch (e) { return null; } }")
        label_after = await page.evaluate("() => { const e = document.querySelector('#period-label'); return e ? e.innerText : ''; }")
        if not (per_after == '2026-11' or '11' in str(label_after)):
            p.append('点击「上月」后期间未切到 2026-11（localStorage=' + str(per_after) + ', label=' + str(label_after) + '）')
        # reopen and click 本月 -> back to 2026-12
        await eval_js(page, r"""
          const b = document.querySelector('#period-btn') || __clickables().filter(__vis).find(e => __norm(e.innerText || '').includes('账期'));
          if (b) b.click();
          return !!b;
        """)
        await page.wait_for_timeout(350)
        await eval_js(page, r"""
          const pop = Array.from(document.querySelectorAll('.popover, [role="menu"], .pop, dialog[open]')).find(__vis) || document.body;
          const items = Array.from(pop.querySelectorAll('button, a, [role="menuitem"], [role="menuitemradio"], .pop-item')).filter(__vis);
          const t = items.find(e => __norm(e.innerText || '').startsWith('本月'));
          if (t) t.click();
          return !!t;
        """)
        await page.wait_for_timeout(700)
        per_after2 = await page.evaluate("() => { try { return localStorage.getItem('ai-ledger-period'); } catch (e) { return null; } }")
        if per_after2 != '2026-12':
            p.append('点击「本月」后期间未回到 2026-12（localStorage=' + str(per_after2) + '）')
    await h.goto('today', PERIOD)
    if p:
        return 'fail', '；'.join(p), shots
    return 'pass', '期间下拉有「本月」「上月」按钮；点击「上月」切到 2026-11、点击「本月」回到 2026-12', shots


async def check_u14(h: Harness, base: str):
    try:
        r = api_get(base, '/api/obligations?period=2026-12')
    except Exception as e:
        return 'skip', '无法读取 /api/obligations 判断 U14 数据前提: ' + str(e), []
    obs = r.get('obligations') if isinstance(r.get('obligations'), list) else []
    target = None
    for o in obs:
        if isinstance(o, dict) and o.get('status') == 'done' and '未见回执' in str(o.get('note') or ''):
            target = o
            break
    if not target:
        return 'skip', '当前数据中没有 done 且 note 含「未见回执」的义务，按约定跳过 U14', []
    page = h.page
    await h.goto('tax')
    row = await eval_js(page, r"""
      const rows = Array.from(document.querySelectorAll('.ob-row, [data-obligation-row], .obligation-row, li, tr, .card'))
        .filter(e => __vis(e) && (e.innerText || '').includes('未见回执') && (e.innerText || '').includes('截止'));
      rows.sort((a, b) => (a.innerText || '').length - (b.innerText || '').length);
      if (!rows.length) return null;
      const r = rows[0];
      r.scrollIntoView({ block: 'center' });
      const t = r.innerText || '';
      const badges = Array.from(r.querySelectorAll('*')).filter(__vis).filter(x => {
        const s = __norm(x.innerText || '');
        return ['已完成', '待核验', '已标记待核验', '待回执核验', '已标记完成（待核验）'].includes(s);
      }).map(x => ({text: __norm(x.innerText || ''), cls: String(x.className || ''), color: getComputedStyle(x).color}));
      return {text: __norm(t).slice(0, 500), hasDone: t.includes('已完成'), hasPending: t.includes('待核验'), badges: badges};
    """)
    await page.wait_for_timeout(150)
    shot = await h.shot('shot-U14-receipt-pending-1440.png', full_page=False)
    shots = [shot] if shot else []
    if not row:
        return 'fail', '税务页未找到含「未见回执」的义务行（期望出现「待核验」）', shots
    p = []
    if not row.get('hasPending'):
        p.append('「未见回执」义务行未显示「待核验」: ' + jdump(row.get('text'), 200))
    if row.get('hasDone'):
        p.append('「未见回执」义务行仍显示「已完成」')
    for b in row.get('badges', []):
        if b.get('text') == '已完成':
            p.append('仍存在「已完成」badge: ' + jdump(b, 120))
    if p:
        return 'fail', '；'.join(p), shots
    return 'pass', 'done 且 note 含「未见回执」的义务（' + str(target.get('id')) + '）显示「待核验」，未显示绿色「已完成」', shots


# ───────────────────────── runner ─────────────────────────

API_NAMES = {
    'A1': 'dashboard 2026-12 空账期/税额/逾期/现金契约',
    'A2': 'tax/summary 2026-12 五项税额与零申报口径',
    'A3': 'obligations 2026-11/12 逾期不消失且置顶',
    'A4': 'close/checklist 2026-12 三态与 blockers',
    'A5': 'POST /api/close 被 400 close_blocked 拦截（隔离实例）',
    'A6': 'dashboard 与 tax/summary 应缴合计对拍',
}
UI_NAMES = {
    'U1': '今天 2026-12 空账期文案/税额/逾期/截至日',
    'U2': '税务 2026-12 本季估算应缴/印花税/逾期红标/顶部提示',
    'U3': '月结 2026-12 禁用一键结账/银行 na/去处理/不弹确认',
    'U4': '收件箱拖拽：CSV 提示 + invoice.json 上传请求',
    'U5': '手机 390x844 导航入口可达税务/报表/对话 + 无横向滚动',
    'U6': '对话页默认隐藏开发控件/高级设置入口/无杂会话',
    'U7': '悬浮助手：入口/抽屉宽度/context chip/建议问题/确定性回答/Esc',
    'U8': '解释抽屉：三个「为什么」不跳页 + 公式取数 + 截至日',
    'U9': '术语虚线下划线点击出释义气泡',
    'U10': '账本搜索：凭证号/摘要片段过滤',
    'U11': '工资模板下载 CSV',
    'U12': '设置默认简洁、高级设置展开可见',
    'U13': '期间下拉有本月/上月快捷按钮',
    'U14': '未见回执的 done 义务显示待核验而非已完成',
}


async def run_ui(args, base, out_dir: Path, read_only: bool, report, add_check):
    only = set(x.strip() for x in args.only.split(',') if x.strip()) if args.only else None
    uploads = []
    browser_errors = []
    desktop_ctx = None
    mobile_ctx = None

    async def guard(route):
        req = route.request
        url = req.url
        method = req.method
        path = urllib.parse.urlparse(url).path
        if path.endswith('/api/invoices/upload') and method == 'POST':
            uploads.append({'url': url, 'method': method, 'post_data_len': len(req.post_data or '')})
            await route.abort()
            return
        if read_only and method not in ('GET', 'HEAD', 'OPTIONS'):
            if path == '/api/dsh/rpc' and method == 'POST':
                try:
                    payload = json.loads(req.post_data or '{}')
                    if payload.get('method') in ('session/list', 'session/search', 'session/get',
                                                 'session/attachment', 'models/catalog', 'permissionPresets/catalog',
                                                 'speech/catalog', 'skills/list', 'agentPresets/list'):
                        await route.continue_()
                        return
                except Exception:
                    pass
            await route.abort()
            return
        await route.continue_()

    async def run_one(h: Harness, cid: str, coro_factory, extra_shots=None):
        if only and cid not in only:
            return
        try:
            status, detail, shots = await coro_factory(h)
            add_check(cid, UI_NAMES[cid], status, detail, screenshots=shots or [])
        except Exception as e:
            import traceback
            tb = traceback.format_exc(limit=3).replace('\n', ' | ')
            shot = await h.shot('shot-' + cid + '-error-' + ('390' if h.label == 'mobile' else '1440') + '.png', full_page=False)
            add_check(cid, UI_NAMES[cid], 'fail', '检查执行异常: ' + type(e).__name__ + ': ' + str(e) + ' | ' + tb[-500:],
                      screenshots=[shot] if shot else [])

    async with async_playwright() as pw:
        browser = await pw.chromium.launch(headless=True)
        try:
            desktop_ctx = await browser.new_context(viewport={'width': 1440, 'height': 1000}, locale='zh-CN')
            await desktop_ctx.route('**/*', guard)
            page = await desktop_ctx.new_page()
            page.on('pageerror', lambda e: browser_errors.append('pageerror: ' + str(e)[:300]))
            page.on('console', lambda m: browser_errors.append('console: ' + str(m.text)[:300]) if m.type == 'error' else None)
            hd = Harness(page, base, out_dir, read_only, uploads, 'desktop')
            await page.goto(base + '/?qa=0#/today', wait_until='domcontentloaded', timeout=20000)
            await hd._wait_ready()
            await run_one(hd, 'U1', lambda h: check_u1(h, base))
            await run_one(hd, 'U2', lambda h: check_u2(h, base))
            await run_one(hd, 'U3', lambda h: check_u3(h, base))
            await run_one(hd, 'U4', lambda h: check_u4(h, base))
            await run_one(hd, 'U6', lambda h: check_u6(h, base))
            await run_one(hd, 'U7', lambda h: check_u7(h, base))
            await run_one(hd, 'U8', lambda h: check_u8(h, base))
            await run_one(hd, 'U9', lambda h: check_u9(h, base))
            await run_one(hd, 'U10', lambda h: check_u10(h, base))
            await run_one(hd, 'U11', lambda h: check_u11(h, base, out_dir))
            await run_one(hd, 'U12', lambda h: check_u12(h, base))
            await run_one(hd, 'U13', lambda h: check_u13(h, base))
            await run_one(hd, 'U14', lambda h: check_u14(h, base))

            if not only or 'U5' in only:
                mobile_ctx = await browser.new_context(viewport={'width': 390, 'height': 844}, locale='zh-CN',
                                                       is_mobile=True, has_touch=True, device_scale_factor=2)
                await mobile_ctx.route('**/*', guard)
                mpage = await mobile_ctx.new_page()
                mpage.on('pageerror', lambda e: browser_errors.append('mobile pageerror: ' + str(e)[:300]))
                hm = Harness(mpage, base, out_dir, read_only, uploads, 'mobile')
                await mpage.goto(base + '/?qa=0#/today', wait_until='domcontentloaded', timeout=20000)
                await hm._wait_ready()
                await run_one(hm, 'U5', lambda h: check_u5(h, base))
        finally:
            try:
                if desktop_ctx:
                    await desktop_ctx.close()
            except Exception:
                pass
            try:
                if mobile_ctx:
                    await mobile_ctx.close()
            except Exception:
                pass
            await browser.close()
    return browser_errors


async def check_u5(h: Harness, base: str):
    p = []
    page = h.page
    shots = []
    await h.goto('today')

    async def overflow(label: str):
        m = await page.evaluate("() => ({sw: document.documentElement.scrollWidth, bw: document.body ? document.body.scrollWidth : 0, iw: window.innerWidth})")
        if m['sw'] > m['iw'] + 1 or m['bw'] > m['iw'] + 1:
            p.append(label + ' 横向溢出: scrollWidth=' + str(m['sw']) + ', body.scrollWidth=' + str(m['bw']) + ', innerWidth=' + str(m['iw']))
        return m

    m0 = await overflow('今天页')
    s_today = await h.shot('shot-U5-mobile-today-390.png', full_page=False)
    if s_today:
        shots.append(s_today)

    async def open_nav():
        return await eval_js(page, r"""
          const vis = __clickables().filter(__vis);
          const direct = vis.filter(e => ['税务', '报表', '对话'].some(x => __norm(e.innerText || '') === x));
          if (direct.length) return {alreadyOpen: true, trigger: '', labels: vis.map(e => __norm(e.innerText || '')).filter(Boolean)};
          const trig = vis.find(e => {
            const t = __norm(e.innerText || '') + ' ' + (e.getAttribute('aria-label') || '') + ' ' + (e.getAttribute('title') || '');
            return /页面|菜单|导航|更多|目录|打开/.test(t);
          });
          if (!trig) return {alreadyOpen: false, trigger: '', labels: []};
          const info = {alreadyOpen: false, trigger: __norm(trig.innerText || '') + ' ' + (trig.getAttribute('aria-label') || ''), id: trig.id || '', cls: String(trig.className || '')};
          trig.click();
          return info;
        """)

    async def click_nav_label(label: str):
        return await eval_js(page, r"""
          const vis = __clickables().filter(__vis);
          const exact = vis.filter(e => __norm(e.innerText || '') === arg);
          if (!exact.length) return {ok: false, candidates: vis.map(e => __norm(e.innerText || '')).filter(Boolean).slice(0, 40)};
          const e = exact[exact.length - 1];
          e.click();
          return {ok: true, tag: e.tagName, href: e.getAttribute('href') || '', cls: String(e.className || '')};
        """, label)

    first_nav_shot = False
    for label, route in (('税务', 'tax'), ('报表', 'reports'), ('对话', 'chat')):
        await h.goto('today')
        st = await open_nav()
        await page.wait_for_timeout(400)
        if not first_nav_shot:
            sn = await h.shot('shot-U5-mobile-nav-390.png', full_page=False)
            if sn:
                shots.append(sn)
            first_nav_shot = True
        ck = await click_nav_label(label)
        if not ck or not ck.get('ok'):
            p.append('手机导航未找到入口「' + label + '」（trigger=' + jdump(st, 160) + '）')
            continue
        await page.wait_for_timeout(650)
        hash_ = await page.evaluate("() => location.hash")
        if route not in (hash_ or ''):
            p.append('点击「' + label + '」后 hash=' + str(hash_) + '（期望含 ' + route + '）')
        await overflow(label + '页')
        if route == 'tax':
            s = await h.shot('shot-U5-mobile-tax-390.png', full_page=False)
            if s:
                shots.append(s)
        # wait render settle
        try:
            await h._wait_ready(timeout=3000)
        except Exception:
            pass

    if p:
        return 'fail', '；'.join(p), shots
    return 'pass', ('390x844 今天页有手机导航入口；经入口可到税务、报表、对话；今天/税务/报表/对话页均无横向滚动'
                    '（今天 scrollWidth=' + str(m0['sw']) + ' <= innerWidth=' + str(m0['iw']) + '）'), shots


def write_reports(out_dir: Path, report: dict):
    (out_dir / 'report.json').write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding='utf-8')
    checks = report['checks']
    passed = sum(1 for c in checks if c['status'] == 'pass')
    failed = sum(1 for c in checks if c['status'] == 'fail')
    skipped = sum(1 for c in checks if c['status'] == 'skip')
    lines = []
    lines.append('# AI 账房 · 新手体验整改 UX 验收报告')
    lines.append('')
    lines.append('- base_url: ' + report['base_url'])
    lines.append('- 开始: ' + report['started_at'])
    lines.append('- 结束: ' + report['finished_at'] + '（耗时 ' + str(report.get('duration_sec', 0)) + 's）')
    lines.append('- 模式: ' + ('只读（只读检查；不向 8790 发写请求）' if report.get('read_only') else '隔离实例（allow_write=' + str(report.get('allow_write')) + '）'))
    lines.append('- 汇总: 通过 ' + str(passed) + ' / 失败 ' + str(failed) + ' / 跳过 ' + str(skipped) + '（共 ' + str(len(checks)) + '）')
    lines.append('')
    lines.append('| ID | 检查 | 结果 | 详情 | 证据 |')
    lines.append('|---|---|---|---|---|')
    for c in checks:
        res = {'pass': '✅ PASS', 'fail': '❌ FAIL', 'skip': '⏭️ SKIP'}.get(c['status'], c['status'])
        detail = str(c.get('detail', '')).replace('|', '\\|').replace('\n', ' ')
        ev = []
        for s in c.get('screenshots', []):
            ev.append('[截图](' + s + ')')
        for e in c.get('evidence', []):
            ev.append('[' + e + '](' + e + ')')
        lines.append('| ' + c['id'] + ' | ' + c['name'] + ' | ' + res + ' | ' + detail + ' | ' + ' '.join(ev) + ' |')
    lines.append('')
    if failed:
        lines.append('## 失败项')
        lines.append('')
        for c in checks:
            if c['status'] == 'fail':
                lines.append('- ' + c['id'] + ' ' + c['name'] + ': ' + str(c.get('detail', '')))
        lines.append('')
    if skipped:
        lines.append('## 跳过项')
        lines.append('')
        for c in checks:
            if c['status'] == 'skip':
                lines.append('- ' + c['id'] + ' ' + c['name'] + ': ' + str(c.get('detail', '')))
        lines.append('')
    if report.get('browser_errors'):
        lines.append('## 浏览器错误（参考）')
        lines.append('')
        for e in report['browser_errors'][:20]:
            lines.append('- ' + e.replace('\n', ' '))
        lines.append('')
    (out_dir / 'report.md').write_text('\n'.join(lines) + '\n', encoding='utf-8')


async def amain(args) -> int:
    base = args.base_url.rstrip('/')
    parsed = urllib.parse.urlparse(base)
    port = parsed.port or (443 if parsed.scheme == 'https' else 80)
    host = parsed.hostname or ''
    loopback = host in ('127.0.0.1', 'localhost', '::1')
    read_only = bool(args.read_only) or port == 8790
    out_dir = Path(args.out_dir).resolve()
    out_dir.mkdir(parents=True, exist_ok=True)
    for p in out_dir.glob('shot-*.png'):
        try:
            p.unlink()
        except Exception:
            pass

    report = {
        'base_url': base,
        'started_at': now_iso(),
        'allow_write': bool(args.allow_write),
        'read_only': read_only,
        'port': port,
        'loopback': loopback,
        'summary': {},
        'checks': [],
        'browser_errors': [],
    }
    t0 = time.monotonic()
    only = set(x.strip() for x in args.only.split(',') if x.strip()) if args.only else None

    def add_check(cid, name, status, detail, screenshots=None, evidence=None):
        rec = {
            'id': cid,
            'name': name,
            'ok': True if status == 'pass' else (False if status == 'fail' else None),
            'status': status,
            'detail': detail,
            'screenshots': screenshots or [],
            'evidence': evidence or [],
        }
        report['checks'].append(rec)
        label = {'pass': 'PASS', 'fail': 'FAIL', 'skip': 'SKIP'}.get(status, status.upper())
        one_line = re.sub(r'\s+', ' ', str(detail)).strip()
        if len(one_line) > 600:
            one_line = one_line[:600] + '…'
        print(label + ' ' + cid + ' ' + one_line, flush=True)

    def add_api(cid, fn):
        if only and cid not in only:
            return
        try:
            status, detail, ev = fn()
        except Exception as e:
            import traceback
            status, detail, ev = 'fail', '检查执行异常: ' + type(e).__name__ + ': ' + str(e) + ' | ' + traceback.format_exc(limit=2).replace('\n', ' | '), []
        add_check(cid, API_NAMES[cid], status, detail, evidence=ev)

    if not health_ok(base):
        print('FAIL 无法连接 base_url: ' + base + '（/api/health 不可达）', flush=True)
        for cid, nm in list(API_NAMES.items()) + list(UI_NAMES.items()):
            if only and cid not in only:
                continue
            add_check(cid, nm, 'fail', 'base_url 不可达: ' + base + '/api/health')
        report['finished_at'] = now_iso()
        report['duration_sec'] = round(time.monotonic() - t0, 1)
        report['summary'] = summarize(report['checks'])
        write_reports(out_dir, report)
        return 1

    if not args.ui_only:
        add_api('A1', lambda: check_a1(base, out_dir))
        add_api('A2', lambda: check_a2(base, out_dir))
        add_api('A3', lambda: check_a3(base, out_dir))
        add_api('A4', lambda: check_a4(base, out_dir))
        add_api('A5', lambda: check_a5(base, out_dir, bool(args.allow_write), read_only, port, loopback))
        add_api('A6', lambda: check_a6(base, out_dir))

    if not args.api_only:
        errs = await run_ui(args, base, out_dir, read_only, report, add_check)
        report['browser_errors'] = errs[:50]

    report['finished_at'] = now_iso()
    report['duration_sec'] = round(time.monotonic() - t0, 1)
    report['summary'] = summarize(report['checks'])
    write_reports(out_dir, report)
    print('SUMMARY ' + json.dumps(report['summary'], ensure_ascii=False), flush=True)
    print('REPORT ' + str(out_dir / 'report.json') + ' | ' + str(out_dir / 'report.md'), flush=True)
    return 1 if report['summary']['failed'] > 0 else 0


def summarize(checks):
    return {
        'total': len(checks),
        'passed': sum(1 for c in checks if c['status'] == 'pass'),
        'failed': sum(1 for c in checks if c['status'] == 'fail'),
        'skipped': sum(1 for c in checks if c['status'] == 'skip'),
    }


def parse_args(argv=None):
    ap = argparse.ArgumentParser(description='AI 账房 新手体验整改 UX 验收（API 契约 + Playwright UI 走查）')
    ap.add_argument('--base-url', default=os.environ.get('UX_BASE_URL', 'http://127.0.0.1:8791'))
    ap.add_argument('--allow-write', action='store_true', help='允许 A5 对隔离实例 POST /api/close（8790 永远拒绝）')
    ap.add_argument('--read-only', action='store_true', help='强制只读模式：跳过 A5，浏览器层拦截非 GET 请求')
    ap.add_argument('--out-dir', default=str(DEFAULT_OUT))
    ap.add_argument('--api-only', action='store_true')
    ap.add_argument('--ui-only', action='store_true')
    ap.add_argument('--only', default='', help='只运行指定 id，逗号分隔（调试用）')
    return ap.parse_args(argv)


def main(argv=None) -> int:
    args = parse_args(argv)
    try:
        return asyncio.run(amain(args))
    except KeyboardInterrupt:
        return 1


if __name__ == '__main__':
    sys.exit(main())
