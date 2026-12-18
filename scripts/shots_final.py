import asyncio
from playwright.async_api import async_playwright
BASE='http://127.0.0.1:8790'
OUT='/Users/zxnap/研翎科技有限公司/ai-ledger/docs/screenshots'
import os; os.makedirs(OUT, exist_ok=True)
async def main():
    async with async_playwright() as p:
        b = await p.chromium.launch(); page = await b.new_page(viewport={'width':1440,'height':1000})
        errs=[]; page.on('pageerror', lambda e: errs.append(str(e)))
        await page.goto(BASE+'/', wait_until='networkidle'); await page.wait_for_timeout(500)
        await page.screenshot(path=OUT+'/01-今天.png', full_page=True)
        await page.goto(BASE+'/#/ledger/all', wait_until='networkidle'); await page.wait_for_timeout(700)
        await page.screenshot(path=OUT+'/04-账本-全部期间.png', full_page=True)
        await page.goto(BASE+'/#/inbox', wait_until='networkidle'); await page.wait_for_timeout(600)
        await page.screenshot(path=OUT+'/03-收件箱.png', full_page=True)
        await page.goto(BASE+'/#/tax', wait_until='networkidle'); await page.wait_for_timeout(600)
        await page.screenshot(path=OUT+'/06-税务.png', full_page=True)
        await page.click('#period-btn'); await page.click('[data-act="period-pick"][data-period="2026-11"]'); await page.wait_for_timeout(700)
        await page.goto(BASE+'/#/reports', wait_until='networkidle'); await page.wait_for_timeout(700)
        await page.screenshot(path=OUT+'/05-报表-2026-11.png', full_page=True)
        await page.goto(BASE+'/#/close', wait_until='networkidle'); await page.wait_for_timeout(600)
        await page.screenshot(path=OUT+'/07-月结.png', full_page=True)
        await page.goto(BASE+'/#/settings', wait_until='networkidle'); await page.wait_for_timeout(600)
        await page.screenshot(path=OUT+'/11-设置.png', full_page=True)
        # chat flow
        await page.click('#period-btn'); await page.click('[data-act="period-pick"][data-period="2026-12"]'); await page.wait_for_timeout(600)
        await page.goto(BASE+'/', wait_until='networkidle'); await page.wait_for_timeout(500)
        await page.click('button[data-act="quick"][data-text="华为云 12 月发票，帮我记一下"]')
        await page.wait_for_url('**/#/chat/*'); await page.wait_for_timeout(900)
        await page.screenshot(path=OUT+'/08-AI对话-提案.png', full_page=True)
        await page.click('.proposal button[data-act="confirm"]'); await page.wait_for_timeout(1200)
        await page.screenshot(path=OUT+'/08b-AI对话-已入账.png', full_page=True)
        # close then reopen
        await page.goto(BASE+'/#/close', wait_until='networkidle'); await page.wait_for_timeout(600)
        btn = page.locator('[data-act="close-period"]')
        print('close enabled after confirm:', not await btn.is_disabled())
        if not await btn.is_disabled():
            await btn.click(); await page.wait_for_timeout(300); await page.click('[data-act="close-confirm"]'); await page.wait_for_timeout(900)
            print('closed:', await page.locator('.sub').inner_text())
            await page.screenshot(path=OUT+'/07b-月结-已结账.png', full_page=True)
            await page.click('[data-act="reopen-period"]'); await page.wait_for_timeout(300)
            await page.fill('#reopen-reason', '演示：重开期间补记费用'); await page.click('[data-act="reopen-confirm"]'); await page.wait_for_timeout(900)
            print('reopened:', await page.locator('.sub').inner_text())
        print('errors:', errs)
        await b.close()
asyncio.run(main())
