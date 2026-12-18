import asyncio, sys
from playwright.async_api import async_playwright

OUT = '/Users/zxnap/研翎科技有限公司/ai-ledger/shots'
import os; os.makedirs(OUT, exist_ok=True)

async def main():
    async with async_playwright() as p:
        browser = await p.chromium.launch()
        page = await browser.new_page(viewport={'width': 1440, 'height': 1000}, device_scale_factor=1)
        errors = []
        page.on('console', lambda m: errors.append('console:' + m.type + ':' + m.text) if m.type == 'error' else None)
        page.on('pageerror', lambda e: errors.append('pageerror:' + str(e)))
        await page.goto('http://127.0.0.1:8790/', wait_until='networkidle')
        await page.wait_for_timeout(800)
        await page.screenshot(path=OUT + '/01-today.png', full_page=True)
        print('title:', await page.title())
        print('h1:', await page.inner_text('h1') if await page.query_selector('h1') else None)
        for route, name in [('reports','05-reports'), ('tax','06-tax'), ('close','07-close'), ('ledger','04-ledger'), ('inbox','03-inbox'), ('settings','11-settings')]:
            await page.goto('http://127.0.0.1:8790/#/' + route, wait_until='networkidle')
            await page.wait_for_timeout(700)
            await page.screenshot(path=OUT + '/' + name + '.png', full_page=True)
            print(route, 'ok, h1=', (await page.inner_text('h1'))[:40])
        print('ERRORS:', errors)
        await browser.close()

asyncio.run(main())
