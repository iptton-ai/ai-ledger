// static/shell-mode.js 与 static/tax-tools.js 的纯函数单测（Node，无浏览器）。
// 运行：node --test scripts/test_tax_tools_ui.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

function loadScript(file, sandbox) {
  vm.createContext(sandbox);
  vm.runInContext(readFileSync(new URL('../' + file, import.meta.url), 'utf8'), sandbox, { filename: file });
}

// ── shell-mode.js ──
const shellBox = { console, location: { search: '' } };
shellBox.window = shellBox;
shellBox.globalThis = shellBox;
loadScript('static/shell-mode.js', shellBox);
const ShellMode = shellBox.ShellMode;
const plain = (x) => JSON.parse(JSON.stringify(x));

test('ShellMode：URL ?shell= 优先于服务端，缺省 standalone', () => {
  assert.equal(ShellMode.normalizeShell('DSH'), 'dsh');
  assert.equal(ShellMode.normalizeShell(' standalone '), 'standalone');
  assert.equal(ShellMode.normalizeShell('bogus'), '');
  assert.equal(ShellMode.fromQuery('?shell=dsh'), 'dsh');
  assert.equal(ShellMode.fromQuery('?a=1&shell=standalone'), 'standalone');
  assert.equal(ShellMode.fromQuery('?shell=other'), '');
  assert.deepEqual(plain(ShellMode.resolve({ search: '?shell=dsh', bootShell: 'standalone' })), { shell: 'dsh', source: 'query' });
  assert.deepEqual(plain(ShellMode.resolve({ search: '', bootShell: 'standalone' })), { shell: 'standalone', source: 'server' });
  assert.deepEqual(plain(ShellMode.resolve({ search: '?shell=x', healthShell: 'dsh' })), { shell: 'dsh', source: 'server' });
  assert.deepEqual(plain(ShellMode.resolve({ search: '', bootShell: 'bogus' })), { shell: 'standalone', source: 'default' });
  assert.deepEqual(plain(ShellMode.resolve({ search: '' })), { shell: 'standalone', source: 'default' });
});

// ── tax-tools.js ──
const ttBox = { console };
ttBox.window = ttBox;
ttBox.globalThis = ttBox;
loadScript('static/tax-tools.js', ttBox);
const TT = ttBox.TaxTools;

test('toCents / centsToYuanInput：元转分与四舍五入', () => {
  assert.equal(TT.toCents('10.65'), 1065);
  assert.equal(TT.toCents('1,234.56'), 123456);
  assert.equal(TT.toCents('0.29'), 29);
  assert.equal(TT.toCents('¥100'), 10000);
  assert.equal(TT.toCents(100), 10000);
  assert.equal(TT.toCents(''), null);
  assert.equal(TT.toCents('abc'), null);
  assert.equal(TT.toCents(null), null);
  assert.equal(TT.centsToYuanInput(1065), '10.65');
  assert.equal(TT.centsToYuanInput(0), '0.00');
  assert.equal(TT.centsToYuanInput(null), '');
  assert.equal(TT.centsToYuanInput(-5), '-0.05');
});

test('buildReconciliationPayload：校验 + 元转分 + trim', () => {
  const ok = TT.buildReconciliationPayload({ tax_type: ' 增值税 ', plugin: '100.00', accountant: '95.5', note: ' 核对 ' }, '2026-12');
  assert.equal(ok.ok, true);
  assert.deepEqual(plain(ok.payload), {
    period: '2026-12', tax_type: '增值税',
    plugin_amount_cents: 10000, accountant_amount_cents: 9550, note: '核对',
  });
  assert.equal(TT.buildReconciliationPayload({ tax_type: '', plugin: '1', accountant: '1' }, '2026-12').ok, false);
  assert.equal(TT.buildReconciliationPayload({ tax_type: '增值税', plugin: '', accountant: '1' }, '2026-12').ok, false);
  assert.equal(TT.buildReconciliationPayload({ tax_type: '增值税', plugin: '1', accountant: 'x' }, '2026-12').ok, false);
  assert.equal(TT.buildReconciliationPayload({ tax_type: '增值税', plugin: '1', accountant: '1' }, '2026-13').ok, false);
});

test('buildSettlementPayload：原币主单位数字与可选 net/note', () => {
  const r = TT.buildSettlementPayload({
    platform: 'google-play', period: '2026-12', currency: 'usd', fx_rate: '7.1',
    gross: '100', commission: '10.65', tax: '0', note: ' 12 月 ',
  }, '2026-11');
  assert.equal(r.ok, true);
  assert.deepEqual(plain(r.payload), {
    platform: 'google-play', period: '2026-12', currency: 'USD', fx_rate: 7.1,
    gross: 100, commission: 10.65, tax: 0, note: '12 月',
  });
  assert.equal('net' in r.payload, false, 'net 留空时不发送');
  const withNet = TT.buildSettlementPayload({ platform: 'google-play', period: '2026-12', currency: 'USD', fx_rate: '7.1', gross: '100', commission: '10.65', tax: '0', net: '89.35' }, '2026-12');
  assert.equal(withNet.ok, true);
  assert.equal(withNet.payload.net, 89.35);
  const defaults = TT.buildSettlementPayload({ platform: 'rustore', currency: 'rub', fx_rate: '0.08', gross: '1000' }, '2026-11');
  assert.equal(defaults.ok, true);
  assert.equal(defaults.payload.period, '2026-11');
  assert.equal(defaults.payload.currency, 'RUB');
  assert.equal(defaults.payload.commission, 0);
  assert.equal(defaults.payload.tax, 0);
  assert.equal(TT.buildSettlementPayload({ platform: 'other', currency: 'USD', fx_rate: '0', gross: '1' }, '2026-12').ok, false);
  assert.equal(TT.buildSettlementPayload({ platform: 'other', currency: 'USD', fx_rate: '7', gross: '' }, '2026-12').ok, false);
  assert.equal(TT.buildSettlementPayload({ platform: 'other', currency: 'USD', fx_rate: '7', gross: '1', commission: '-1' }, '2026-12').ok, false);
  assert.equal(TT.buildSettlementPayload({ platform: 'other', currency: 'USD', fx_rate: '7', gross: '1', period: '2026/12' }, '2026-12').ok, false);
});

test('normalizeEntryLines：兼容 *_cents 与主单位 debit/credit', () => {
  const entry = {
    summary: '跨境结算 Google Play 2026-12（USD）',
    lines: [
      { account: '1002', account_name: '银行存款', debit_cents: 63439, credit_cents: 0, memo: '到账' },
      { account: '5603.01', account_name: '财务费用—手续费', debit_cents: 7562, credit_cents: 0 },
      { account: '5001', account_name: '主营业务收入', debit_cents: 0, credit_cents: 71000 },
      { account: '5603.01', account_name: '财务费用—手续费', debit_cents: 0, credit_cents: 1, memo: '汇率折算舍入差额' },
    ],
    debit_cents: 71001, credit_cents: 71001, balanced: true,
  };
  const lines = TT.normalizeEntryLines(entry);
  assert.equal(lines.length, 4);
  assert.equal(lines[0].account, '1002');
  assert.equal(lines[0].debit_cents, 63439);
  assert.equal(lines[2].credit_cents, 71000);
  assert.equal(lines[3].memo, '汇率折算舍入差额');
  const legacy = TT.normalizeEntryLines({ lines: [{ account: '1002', debit: 634.39, credit: 0 }] });
  assert.equal(legacy[0].debit_cents, 63439);
  assert.deepEqual(plain(TT.normalizeEntryLines(null)), []);
  assert.equal(TT.normalizeEntryLines([{ account: '5001', credit_cents: 5 }]).length, 1);
});

test('warningText / safeHttpUrl / guideStepText', () => {
  assert.equal(TT.warningText(''), '');
  assert.equal(TT.warningText(null), '');
  assert.equal(TT.warningText('net 偏差'), 'net 偏差');
  assert.equal(TT.warningText(['a', 'b']), 'a；b');
  assert.equal(TT.safeHttpUrl('https://etax.chinatax.gov.cn/'), 'https://etax.chinatax.gov.cn/');
  assert.equal(TT.safeHttpUrl('javascript:alert(1)'), '');
  assert.equal(TT.safeHttpUrl(''), '');
  assert.equal(TT.guideStepText('登录电子税务局'), '登录电子税务局');
  assert.equal(TT.guideStepText({ text: '进入申报页' }), '进入申报页');
  assert.equal(TT.guideStepText({ step: '提交' }), '提交');
});

test('renderReconciliationList：列表、差额与删除/编辑按钮', () => {
  const html = TT.renderReconciliationList([
    { id: 'r1', tax_type: '增值税', plugin_amount_cents: 10000, accountant_amount_cents: 10000, diff_cents: 0, note: '一致' },
    { id: 'r2', tax_type: '企业所得税', plugin_amount_cents: 20000, accountant_amount_cents: 15000, diff_cents: 5000, note: '待确认' },
  ]);
  assert.match(html, /增值税/);
  assert.match(html, /企业所得税/);
  assert.match(html, /一致/);
  assert.match(html, /有差异/);
  assert.match(html, /\+¥50\.00/);
  assert.match(html, /data-act="tt-recon-del" data-id="r2"/);
  assert.match(html, /data-act="tt-recon-edit" data-id="r1"/);
  assert.match(TT.renderReconciliationList([]), /还没有对账记录/);
});

test('renderSettlementList：CNY 折算 / warning / entry / XSS 转义', () => {
  const item = {
    id: 'stl_1', platform: 'google-play', platform_name: 'Google Play', period: '2026-12', currency: 'USD',
    fx_rate: 7.1, gross: 100, commission: 10.65, tax: 0, net: 89.35,
    gross_cny_cents: 71000, commission_cny_cents: 7562, tax_cny_cents: 0, net_cny_cents: 63439,
    warning: 'net 与 gross-commission-tax 相差 0.01',
    note: '12 月结算',
    entry: { summary: '跨境结算', lines: [
      { account: '1002', account_name: '银行存款', debit_cents: 63439, credit_cents: 0 },
      { account: '5603.01', account_name: '财务费用—手续费', debit_cents: 7562, credit_cents: 0 },
      { account: '5001', account_name: '主营业务收入', debit_cents: 0, credit_cents: 71000 },
    ], debit_cents: 71001, credit_cents: 71000, balanced: false },
  };
  const html = TT.renderSettlementList([item]);
  assert.match(html, /Google Play/);
  assert.match(html, /¥634\.39/);
  assert.match(html, /¥710\.00/);
  assert.match(html, /¥75\.62/);
  assert.match(html, /入账建议/);
  assert.match(html, /5603\.01/);
  assert.match(html, /财务费用—手续费/);
  assert.match(html, /net 与 gross-commission-tax 相差 0\.01/);
  assert.match(html, /分录借贷不平/);
  assert.match(html, /data-act="tt-settle-del" data-id="stl_1"/);
  const xss = TT.renderSettlementList([{ ...item, id: 'x', platform_name: '<img src=x onerror=alert(1)>', warning: '<b>w</b>', entry: null }]);
  assert.equal(xss.includes('<img'), false);
  assert.equal(xss.includes('<b>w</b>'), false);
  assert.match(TT.renderSettlementList([]), /还没有跨境结算记录/);
});

test('renderGuideHtml：系统名 / 链接 / 步骤 / 回执名，非 http 链接不生成 href', () => {
  const html = TT.renderGuideHtml({
    system_id: 'iit', system_name: '自然人电子税务局（扣缴端）',
    url: 'https://etax.chinatax.gov.cn/', entry: '单位办税 → 个税申报',
    how: ['登录', { text: '核对人员信息' }, { detail: '提交申报' }],
    receipt_name: '个税申报回执',
  }, '12 月个税申报');
  assert.match(html, /怎么做 · 12 月个税申报/);
  assert.match(html, /自然人电子税务局（扣缴端）/);
  assert.match(html, /href="https:\/\/etax\.chinatax\.gov\.cn\/"/);
  assert.match(html, /<ol class="tt-guide-steps"><li>登录<\/li><li>核对人员信息<\/li><li>提交申报<\/li><\/ol>/);
  assert.match(html, /个税申报回执/);
  assert.match(html, /data-act="close-modal"/);
  const bad = TT.renderGuideHtml({ system_name: '<script>x</script>', url: 'javascript:alert(1)', how: ['<b>hi</b>'] });
  assert.equal(bad.includes('<script>'), false);
  assert.equal(bad.includes('href="javascript:'), false);
  assert.equal(bad.includes('<b>hi</b>'), false);
});
