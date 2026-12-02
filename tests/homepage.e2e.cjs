// 需要 Playwright：npm i -D playwright && npx playwright install chromium
// node tests/homepage.e2e.cjs
const { chromium } = require('playwright');
const http = require('http');
const fs = require('fs');
const path = require('path');
const EXT = process.argv[2] || path.join(__dirname, '..');
const card = (i, title, uid, wrapper = 'feed-card') => `
<div class="${wrapper}"><div class="bili-video-card enable-no-interest" id="c${i}">
  <div class="bili-video-card__wrap">
    <a href="//www.bilibili.com/video/BV1xx${i}"><img src="data:,"></a>
    <h3 class="bili-video-card__info--tit" title="${title}">${title}</h3>
    <a class="bili-video-card__info--owner" href="//space.bilibili.com/${uid}"><span class="bili-video-card__info--author" title="UP${uid}">UP${uid}</span></a>
    <div class="bili-video-card__info--no-interest"></div>
    <div class="bili-video-card__info--no-interest-panel--item" style="display:none">内容不感兴趣</div>
    <div class="bili-video-card__no-interest" style="display:none">已减少推荐</div>
  </div></div></div>`;
const html = `<!doctype html><html><body><main><div class="feed" style="display:grid;grid-template-columns:repeat(4,200px)">
${card(1,'普通视频',111)}${card(2,'大型纪录片 第一集',222)}${card(3,'楼层卡片',333,'floor-single-card')}
</div></main>
<script>
document.addEventListener('mouseover', e => {
  if (e.target.matches && e.target.matches('.bili-video-card__info--no-interest')) {
    e.target.parentElement.querySelector('.bili-video-card__info--no-interest-panel--item').style.display='block';
  }
}, true);
document.addEventListener('click', e => {
  if (e.target.matches('.bili-video-card__info--no-interest-panel--item')) {
    e.target.parentElement.querySelector('.bili-video-card__no-interest').style.display='block';
  }
});
</script></body></html>`;
const server = http.createServer((q, r) => { r.setHeader('content-type','text/html; charset=utf-8'); r.end(html); }).listen(0);
const mock = `
(() => {
  const data = { sync: {}, local: {} }; const listeners = [];
  const area = (name) => ({
    get(defaults, cb) { const out = {}; for (const k of Object.keys(defaults)) out[k] = k in data[name] ? structuredClone(data[name][k]) : defaults[k]; setTimeout(() => cb(out), 0); },
    set(values, cb) { const changes = {}; for (const [k,v] of Object.entries(values)) { changes[k] = { oldValue: data[name][k], newValue: structuredClone(v) }; data[name][k] = structuredClone(v); } setTimeout(() => { listeners.forEach(l => l(changes, name)); cb && cb(); }, 0); }
  });
  window.__store = data;
  window.__setLocal = (v) => window.chrome.storage.local.set(v);
  window.chrome = { runtime: { id: 'x', lastError: null, sendMessage(m, cb) { cb && cb(); }, onMessage: { addListener() {} } },
    storage: { sync: area('sync'), local: area('local'), onChanged: { addListener(l) { listeners.push(l); }, removeListener() {} } } };
  window.confirm = () => true;
})();`;
(async () => {
  const browser = await chromium.launch();
  const page = await browser.newPage();
  const apiCalls = [];
  await page.route('https://api.bilibili.com/**', (route) => {
    const url = route.request().url(); apiCalls.push(route.request().method() + ' ' + url);
    const body = url.includes('relation/modify') ? { code: 0 }
      : { code: 0, data: { aid: 1, duration: 100, tname: '知识', stat: { view: 10000, coin: 300, favorite: 200, like: 900, reply: 10 } } };
    route.fulfill({ contentType: 'application/json', body: JSON.stringify(body) });
  });
  await page.addInitScript(mock);
  await page.addInitScript({ content: 'document.cookie = "bili_jct=tok";' });
  for (const f of ['special-types.js','quality.js','feed-loader.js','content.js','page-bridge.js']) {
    await page.addInitScript({ content: fs.readFileSync(path.join(EXT, f), 'utf8') });
  }
  await page.goto(`http://localhost:${server.address().port}/`);
  await page.waitForTimeout(1500);
  const hidden = await page.$$eval('[data-btf-hidden-slot="true"] .bili-video-card', els => els.map(e => e.id));
  console.log('hidden cards:', hidden);
  console.log('api calls:', apiCalls);
  let hist = await page.evaluate(() => (window.__store.local.btfBlockedHistory || []).map(r => r.title));
  console.log('history:', hist);

  // Popup clears history, then a new matching card appears.
  await page.evaluate(() => window.__setLocal({ btfBlockedHistory: [] }));
  await page.waitForTimeout(100);
  await page.evaluate((h) => { document.querySelector('.feed').insertAdjacentHTML('beforeend', h); }, card(4,'大型纪录片 第二集',444));
  await page.waitForTimeout(1200);
  hist = await page.evaluate(() => (window.__store.local.btfBlockedHistory || []).map(r => r.title));
  console.log('history after clear + new card:', hist);

  // Block button on the floor-single-card wrapper.
  await page.hover('#c3');
  await page.click('#c3 .btf-block-up-button');
  await page.waitForTimeout(2500);
  const btn = await page.textContent('#c3 .btf-block-up-button').catch(() => '(button gone)');
  const toast = await page.textContent('[data-btf-action-toast]').catch(() => '');
  console.log('floor card button:', btn, '| toast:', toast);
  console.log('blocked ups:', await page.evaluate(() => window.__store.local.btfBlockedUps));
  console.log('seen entry:', await page.evaluate(() => window.__store.local.btfSeenVideos?.BV1XX1));
  await browser.close(); server.close();
})().catch(e => { console.error(e); process.exit(1); });
