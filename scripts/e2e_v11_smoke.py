import asyncio
from playwright.async_api import async_playwright
BASE='http://127.0.0.1:8790'
async def main():
    async with async_playwright() as p:
        b = await p.chromium.launch()
        page = await b.new_page(viewport={'width':1440,'height':1000})
        errors=[]
        page.on('pageerror', lambda e: errors.append('pageerror:'+str(e)))
        page.on('console', lambda m: errors.append('console:'+m.text) if m.type=='error' else None)
        await page.goto(BASE+'/', wait_until='networkidle'); await page.wait_for_timeout(500)
        for view in ['bank','assets','payroll','tax','inbox','settings','today']:
            await page.goto(BASE+'/#/'+view, wait_until='networkidle'); await page.wait_for_timeout(700)
            h1 = await page.locator('h1.h1').first.inner_text() if await page.locator('h1.h1').count() else '(no h1)'
            print(view, '->', h1[:60].replace(chr(10),' '), '| err so far:', len(errors))
        print('ERRORS:', errors[:10])
        await b.close()
asyncio.run(main())
