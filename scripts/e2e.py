import asyncio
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
        await page.goto(BASE+'/', wait_until='networkidle')
        await page.wait_for_timeout(500)
        # 1. chip -> chat
        await page.click('button[data-act="quick"][data-text="华为云 12 月发票，帮我记一下"]')
        await page.wait_for_url('**/#/chat/*')
        await page.wait_for_timeout(900)
        print('chat title:', await page.inner_text('.chat-head b'))
        print('proposal cards:', await page.locator('.proposal').count())
        await page.screenshot(path=OUT+'/08-chat.png', full_page=True)
        # 2. why toggle
        await page.click('.proposal button[data-act="why"]')
        await page.wait_for_timeout(200)
        print('why visible:', await page.locator('.pc-why:not(.hidden)').count())
        await page.screenshot(path=OUT+'/08-why.png', full_page=True)
        # 3. confirm
        await page.click('.proposal button[data-act="confirm"]')
        await page.wait_for_timeout(1300)
        print('receipt count:', await page.locator('.pc-receipt').count(), '| text:', (await page.locator('.pc-receipt').inner_text() if await page.locator('.pc-receipt').count() else ''))
        await page.screenshot(path=OUT+'/08b-chat-confirmed.png', full_page=True)
        # 4. ledger
        await page.goto(BASE+'/#/ledger', wait_until='networkidle'); await page.wait_for_timeout(600)
        print('ledger rows:', await page.locator('table tbody tr').count())
        await page.screenshot(path=OUT+'/04-ledger.png', full_page=True)
        # 5. open first voucher modal
        await page.click('table tbody tr.clickable')
        await page.wait_for_timeout(600)
        print('modal title:', await page.inner_text('.modal h3'))
        await page.screenshot(path=OUT+'/04b-voucher-modal.png', full_page=True)
        # close modal via button
        await page.click('.modal [data-act="close-modal"]')
        # 6. reports after confirm
        await page.goto(BASE+'/#/reports', wait_until='networkidle'); await page.wait_for_timeout(600)
        print('reports h1:', await page.inner_text('h1'), '| net:', await page.locator('.card').first.inner_text())
        await page.screenshot(path=OUT+'/05-reports-after.png', full_page=True)
        print('ERRORS:', errors)
        await b.close()

asyncio.run(main())
