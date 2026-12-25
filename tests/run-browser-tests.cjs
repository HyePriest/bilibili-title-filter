// Runs every browser test page in headless Chromium and prints the results.
// Requires Playwright: node tests/run-browser-tests.cjs
const { chromium } = require('playwright');
const { start } = require('./serve-rendering-tests.cjs');

const pages = [
  ['/', '#summary'],
  ['/?late', '#summary'],
  ['/?off', '#summary'],
  ['/index.html?mode=normal', '#status'],
  ['/index.html?mode=slow', '#status'],
  ['/index.html?mode=failure', '#status'],
  ['/index.html?mode=far', '#status'],
  ['/index.html?mode=staggered', '#status'],
  ['/index.html?mode=disabled', '#status'],
  ['/ad-filter.test.html', '#results'],
  ['/ad-filter.test.html?disabled', '#results']
];

(async () => {
  const server = await start();
  const base = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch(process.env.BROWSER_CHANNEL ? { channel: process.env.BROWSER_CHANNEL } : {});
  let failed = 0;
  for (const [url, selector] of pages) {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.goto(base + url);
    let text = '';
    try {
      await page.waitForFunction((sel) => /(PASS|FAIL)[: ]|checks, \d+ failures/.test(document.querySelector(sel)?.textContent || ''), selector, { timeout: 30000 });
      text = await page.textContent(selector);
    } catch {
      text = `TIMEOUT ${await page.textContent('body').catch(() => '')}`.slice(0, 600);
    }
    const failures = await page.$$eval('.fail, li.fail', (items) => items.map((item) => item.textContent)).catch(() => []);
    const bad = /FAIL|TIMEOUT/.test(text) || /[1-9]\d* failures/.test(text) || errors.length;
    if (bad) failed += 1;
    console.log(`${bad ? '✗' : '✓'} ${url}: ${text.split('\n')[0]}`);
    if (bad) {
      [...failures, ...errors.map((error) => `pageerror: ${error}`)].forEach((line) => console.log(`    ${line}`));
      if (selector === '#results') console.log(text);
    }
    await page.close();
  }
  await browser.close();
  server.close();
  process.exit(failed ? 1 : 0);
})();
