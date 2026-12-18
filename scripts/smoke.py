import asyncio
from playwright.async_api import async_playwright
async def main():
    async with async_playwright() as p:
        b = await p.chromium.launch(); page = await b.new_page(viewport={'width':1440,'height':1000})
        errs=[]; page.on('pageerror', lambda e: errs.append(str(e))); page.on('console', lambda m: errs.append(m.text) if m.type=='error' else None)
        await page.goto('http://127.0.0.1:8790/', wait_until='networkidle'); await page.wait_for_timeout(700)
        print('h1:', await page.inner_text('h1'))
        print('mode chip:', await page.inner_text('#ai-mode-chip'))
        print('stat nums:', await page.locator('.stat .num').all_inner_texts())
        print('errors:', errs)
        await b.close()
asyncio.run(main())
