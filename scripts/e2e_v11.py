import asyncio, time, os
from playwright.async_api import async_playwright

BASE = os.environ.get('AI_LEDGER_BASE', 'http://127.0.0.1:8790')
SHOTS = os.path.join(os.path.dirname(__file__), '..', 'docs', 'screenshots', 'v11')
os.makedirs(SHOTS, exist_ok=True)

async def main():
    async with async_playwright() as p:
        b = await p.chromium.launch()
        page = await b.new_page(viewport={'width':1440,'height':1000})
        errors = []
        page.on('pageerror', lambda e: errors.append('pageerror:' + str(e)))
        page.on('console', lambda m: errors.append('console:' + m.text) if m.type == 'error' else None)
        await page.goto(BASE + '/', wait_until='networkidle'); await page.wait_for_timeout(400)

        # ── 1) 收件箱：上传数电票 XML → 解析 → 生成提案 → 确认入账 ──
        inv_no = '2699' + str(int(time.time() * 1000)).zfill(16)
        spaced = ' '.join(inv_no[i:i+4] for i in range(0, len(inv_no), 4))
        xml = f'''<?xml version="1.0" encoding="UTF-8"?>
<EInvoice><FPHM>{inv_no}</FPHM><KPRQ>2026-12-10</KPRQ><FPLX>数电票（普通发票）</FPLX>
<GMFMC>深圳市研翎科技有限公司</GMFMC><GMFNSRSBH>91440300MAK50AGB78</GMFNSRSBH>
<XSFMC>华为云计算技术有限公司</XSFMC><XSFNSRSBH>91440300708461136T</XSFNSRSBH>
<HJJE>122.23</HJJE><HJSE>1.22</HJSE><JSHJ>123.45</JSHJ></EInvoice>'''
        inv_path = '/tmp/ai_ledger_e2e_invoice.xml'
        open(inv_path, 'w').write(xml)
        await page.goto(BASE + '/#/inbox', wait_until='networkidle'); await page.wait_for_timeout(500)
        await page.set_input_files('#invoice-file', inv_path); await page.wait_for_timeout(1200)
        card = page.locator('.card', has_text=spaced)
        print('1 invoice card count:', await card.count())
        await card.locator('button[data-act="invoice-proposal"]').click(); await page.wait_for_timeout(1000)
        await page.locator('.modal .proposal button[data-act="confirm"]').click(); await page.wait_for_timeout(1300)
        print('2 invoice posted receipt:', (await page.locator('.modal .pc-receipt').first.inner_text()).replace(chr(10), ' ')[:60])
        await page.locator('.modal [data-act="close-modal"]').click(); await page.wait_for_timeout(300)
        await page.screenshot(path=SHOTS + '/25-inbox-upload.png', full_page=True)

        # ── 2) 银行：导入 CSV → 自动匹配 → 余额调节表 ──
        csv = '交易日期,摘要,对方户名,交易金额,收支方向,余额,流水号\n' + f'2026-12-10,云服务费,华为云计算技术有限公司,123.45,支出,1000.00,E2E-{inv_no}-1\n'
        bank_path = '/tmp/ai_ledger_e2e_bank.csv'
        open(bank_path, 'w').write(csv)
        await page.goto(BASE + '/#/bank', wait_until='networkidle'); await page.wait_for_timeout(500)
        await page.set_input_files('#bank-file', bank_path); await page.wait_for_timeout(1200)
        await page.click('[data-act="bank-auto"]'); await page.wait_for_timeout(1200)
        print('3 bank rows:', await page.locator('.table tbody tr').count(), '| matched badges:', await page.locator('text=已匹配').count())
        await page.click('[data-act="bank-reconcile"]'); await page.wait_for_timeout(1000)
        print('4 reconciliation shown:', await page.locator('text=余额调节表').count())
        await page.screenshot(path=SHOTS + '/20-bank.png', full_page=True)

        # ── 3) 资产：新增 → 生成折旧提案 → 收件箱确认 ──
        await page.goto(BASE + '/#/assets', wait_until='networkidle'); await page.wait_for_timeout(500)
        await page.click('[data-act="asset-add"]'); await page.wait_for_timeout(300)
        await page.fill('#as-name', 'E2E 测试笔记本'); await page.fill('#as-cat', '电子设备')
        await page.fill('#as-cost', '6000'); await page.fill('#as-life', '36'); await page.fill('#as-date', '2026-11-15')
        await page.click('[data-act="asset-add-confirm"]'); await page.wait_for_timeout(900)
        await page.click('[data-act="asset-depreciation"]'); await page.wait_for_timeout(1000)
        await page.screenshot(path=SHOTS + '/21-assets.png', full_page=True)
        await page.goto(BASE + '/#/inbox', wait_until='networkidle'); await page.wait_for_timeout(500)
        dep = page.locator('.proposal', has_text='计提折旧').first
        print('5 depreciation proposal visible:', await dep.count())
        await dep.locator('button[data-act="confirm"]').click(); await page.wait_for_timeout(1300)

        # ── 4) 工资：导入 CSV → 生成 3 提案 → 一键确认整组 ──
        pay_path = '/tmp/ai_ledger_e2e_payroll.csv'
        open(pay_path, 'w').write('姓名,应发工资,社保缴费工资,专项附加扣除,深户\n潘祥智,5000,5000,0,是\n')
        await page.goto(BASE + '/#/payroll', wait_until='networkidle'); await page.wait_for_timeout(500)
        await page.set_input_files('#payroll-file', pay_path); await page.wait_for_timeout(1200)
        await page.click('#payroll-import-confirm'); await page.wait_for_timeout(1200)   # 新手体验整改：导入前先预览确认
        await page.click('[data-act="payroll-propose"]'); await page.wait_for_timeout(1200)
        await page.click('[data-act="payroll-confirm"]'); await page.wait_for_timeout(1500)
        print('6 payroll posted badge:', await page.locator('text=已入账').count())
        await page.screenshot(path=SHOTS + '/22-payroll.png', full_page=True)

        # ── 5) 税务：申报包 → 标记已提交 → 归档回执 ──
        await page.goto(BASE + '/#/tax', wait_until='networkidle'); await page.wait_for_timeout(600)
        await page.locator('[data-act="packet"]').first.click(); await page.wait_for_timeout(900)
        await page.click('[data-act="packet-submit"]'); await page.wait_for_timeout(900)
        await page.screenshot(path=SHOTS + '/23-tax-packet.png', full_page=True)
        await page.click('[data-act="packet-receipt-form"]'); await page.wait_for_timeout(300)
        await page.fill('#rc-no', 'E2E-SB-' + inv_no[-6:]); await page.fill('#rc-amt', '0'); await page.fill('#rc-note', 'E2E 回执')
        await page.click('[data-act="packet-receipt-confirm"]'); await page.wait_for_timeout(1200)
        print('7 receipt archived toast:', await page.locator('.toast').count())

        # ── 6) 设置：备份 + 100 条评测 ──
        await page.goto(BASE + '/#/settings', wait_until='networkidle'); await page.wait_for_timeout(600)
        await page.click('details.settings-advanced > summary'); await page.wait_for_timeout(300)   # 新手体验整改：评测/科目表收进高级
        await page.click('[data-act="backup-create"]'); await page.wait_for_timeout(1200)
        await page.click('[data-act="eval-run"]'); await page.wait_for_timeout(1500)
        print('8 eval result:', (await page.locator('#eval-result').inner_text())[:60])
        print('9 backup rows:', await page.locator('[data-act="backup-restore"]').count())
        await page.screenshot(path=SHOTS + '/24-settings-backup.png', full_page=True)

        print('ERRORS:', errors)
        await b.close()
        if errors: raise SystemExit(1)

asyncio.run(main())
