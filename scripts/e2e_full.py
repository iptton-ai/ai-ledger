import asyncio, sys
from playwright.async_api import async_playwright

BASE='http://127.0.0.1:8790'
OUT='/Users/zxnap/研翎科技有限公司/ai-ledger/shots'

async def main():
    async with async_playwright() as p:
        b = await p.chromium.launch()
        page = await b.new_page(viewport={'width':1440,'height':1000})
        errors=[]
        page.on('pageerror', lambda e: errors.append('pageerror:'+str(e)))
        page.on('console', lambda m: errors.append('console:'+m.text) if m.type=='error' else None)
        await page.goto(BASE+'/', wait_until='networkidle'); await page.wait_for_timeout(500)
        print('1 home pending rows:', await page.locator('.decide-row').count())
        # chip -> chat
        await page.click('button[data-act="quick"][data-text="华为云 12 月发票，帮我记一下"]')
        await page.wait_for_url('**/#/chat/*'); await page.wait_for_timeout(800)
        print('2 chat proposals:', await page.locator('.proposal').count())
        await page.click('.proposal button[data-act="why"]'); await page.wait_for_timeout(200)
        print('3 why visible:', await page.locator('.pc-why:not(.hidden)').count())
        await page.screenshot(path=OUT+'/08-chat-why.png', full_page=True)
        await page.click('.proposal button[data-act="confirm"]'); await page.wait_for_timeout(1200)
        print('4 receipt:', (await page.locator('.pc-receipt').inner_text()).replace(chr(10),' / '))
        await page.screenshot(path=OUT+'/08b-chat-confirmed.png', full_page=True)
        # ledger + voucher modal + reverse
        await page.goto(BASE+'/#/ledger', wait_until='networkidle'); await page.wait_for_timeout(600)
        print('5 ledger rows:', await page.locator('table tbody tr').count())
        await page.screenshot(path=OUT+'/04-ledger.png', full_page=True)
        await page.click('table tbody tr.clickable'); await page.wait_for_timeout(500)
        await page.screenshot(path=OUT+'/04b-voucher-modal.png', full_page=True)
        await page.click('.modal button[data-act="reverse-voucher"]'); await page.wait_for_timeout(300)
        await page.fill('#reverse-reason', '测试：录错了，冲销重记'); await page.click('[data-act="reverse-confirm"]'); await page.wait_for_timeout(1000)
        print('6 after reverse rows:', await page.locator('table tbody tr').count())
        await page.screenshot(path=OUT+'/04c-ledger-reversed.png', full_page=True)
        # new chat -> payroll
        await page.goto(BASE+'/#/chat', wait_until='networkidle'); await page.wait_for_timeout(500)
        await page.fill('#chat-input', '12 月工资还是 5000'); await page.press('#chat-input', 'Enter'); await page.wait_for_timeout(1500)
        print('7 payroll proposals:', await page.locator('.proposal').count())
        await page.screenshot(path=OUT+'/09-payroll.png', full_page=True)
        # revise first proposal
        await page.click('.proposal button[data-act="revise"]'); await page.wait_for_timeout(300)
        await page.fill('#revise-text', '这笔算差旅费，不是办公费'); await page.click('[data-act="revise-confirm"]'); await page.wait_for_timeout(1200)
        print('8 revised title:', await page.locator('.modal .pc-title').inner_text())
        await page.screenshot(path=OUT+'/09b-revise.png', full_page=True)
        await page.click('.modal [data-act="close-modal"]')
        # confirm first payroll proposal
        await page.click('.proposal button[data-act="confirm"]'); await page.wait_for_timeout(1300)
        print('9 receipts:', await page.locator('.pc-receipt').count())
        # reports Dec after confirm
        await page.goto(BASE+'/#/reports', wait_until='networkidle'); await page.wait_for_timeout(600)
        print('10 reports card:', (await page.locator('.card').first.inner_text())[:120].replace(chr(10),' '))
        # switch to 2026-11
        await page.click('#period-btn'); await page.click('[data-act="period-pick"][data-period="2026-11"]'); await page.wait_for_timeout(900)
        print('11 Nov report card:', (await page.locator('.card').first.inner_text())[:120].replace(chr(10),' '))
        await page.screenshot(path=OUT+'/05-reports-nov.png', full_page=True)
        # tax Dec with special override
        await page.click('#period-btn'); await page.click('[data-act="period-pick"][data-period="2026-12"]'); await page.wait_for_timeout(800)
        await page.goto(BASE+'/#/tax', wait_until='networkidle'); await page.wait_for_timeout(600)
        await page.fill('#tax-special', '10000'); await page.click('[data-act="tax-recalc"]'); await page.wait_for_timeout(700)
        print('12 tax with special 10000:', (await page.locator('.tax-big .num').inner_text()))
        await page.screenshot(path=OUT+'/06-tax-recalc.png', full_page=True)
        # close / reopen
        await page.goto(BASE+'/#/close', wait_until='networkidle'); await page.wait_for_timeout(600)
        print('13 close checklist items:', await page.locator('.check-row').count())
        btn = page.locator('[data-act="close-period"]')
        print('14 close btn disabled:', await btn.is_disabled())
        if not await btn.is_disabled():
            await btn.click(); await page.wait_for_timeout(300); await page.click('[data-act="close-confirm"]'); await page.wait_for_timeout(900)
            print('15 after close sub:', await page.locator('.sub').inner_text())
            await page.click('[data-act="reopen-period"]'); await page.wait_for_timeout(300)
            await page.fill('#reopen-reason', '测试：重开补记'); await page.click('[data-act="reopen-confirm"]'); await page.wait_for_timeout(900)
            print('16 after reopen sub:', await page.locator('.sub').inner_text())
        await page.screenshot(path=OUT+'/07-close.png', full_page=True)
        print('ERRORS:', errors)
        await b.close()

asyncio.run(main())
