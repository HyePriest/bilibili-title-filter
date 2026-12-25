// End-to-end checks on simulated Bilibili pages served at the real hostnames.
// Content scripts are injected in manifest order with a mocked chrome.* API.
// Requires Playwright: node tests/extension.e2e.cjs
const { chromium } = require('playwright');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { start } = require('./serve-rendering-tests.cjs');

const ROOT = path.join(__dirname, '..');
const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));

function scriptsFor(url) {
  const host = new URL(url).hostname;
  const entries = manifest.content_scripts.filter((entry) => entry.matches.some((pattern) => pattern.includes(`//${host}/`)));
  return {
    js: entries.flatMap((entry) => entry.js).map((file) => fs.readFileSync(path.join(ROOT, file), 'utf8')),
    css: entries.flatMap((entry) => entry.css || []).map((file) => fs.readFileSync(path.join(ROOT, file), 'utf8'))
  };
}

const chromeMock = (initial) => `
(() => {
  const data = ${JSON.stringify(initial)};
  const listeners = [];
  const area = (name) => ({
    get(defaults, cb) {
      const out = {};
      for (const key of Object.keys(defaults)) out[key] = key in data[name] ? structuredClone(data[name][key]) : defaults[key];
      setTimeout(() => cb(out), 0);
    },
    set(values, cb) {
      const changes = {};
      for (const [key, value] of Object.entries(values)) {
        changes[key] = { oldValue: data[name][key], newValue: structuredClone(value) };
        data[name][key] = structuredClone(value);
      }
      setTimeout(() => { listeners.forEach((listener) => listener(changes, name)); cb && cb(); }, 0);
    }
  });
  window.__store = data;
  window.chrome = {
    runtime: { id: 'e2e', lastError: null, sendMessage(m, cb) { cb && cb(); }, onMessage: { addListener(fn) { (window.__messageListeners ||= []).push(fn); }, removeListener() {} } },
    storage: { sync: area('sync'), local: area('local'), onChanged: { addListener(l) { listeners.push(l); }, removeListener() {} } }
  };
  window.__setStorage = (name, values) => window.chrome.storage[name].set(values);
  window.__getState = () => new Promise((resolve) => (window.__messageListeners || []).forEach((fn) => fn({ type: 'BTF_GET_STATE' }, {}, resolve)));
  window.confirm = () => true;
})();`;

const homeCard = (id, { bvid, title, uid = '100', duration = '10:00', views = '2万', wrapper = 'feed-card', ad = false }) => `
<div class="${wrapper}" id="${id}"><div class="bili-video-card enable-no-interest">
  <div class="bili-video-card__wrap">
    <a href="${ad ? 'https://cm.bilibili.com/cm/api/fees/pc/sync/v2?x=1' : `//www.bilibili.com/video/${bvid}/`}">
      <div class="bili-video-card__image"><div class="bili-video-card__image--wrap"><img src="data:,"></div>
        <div class="bili-video-card__stats"><span class="bili-video-card__stats--item"><span>${views}</span></span>
        <span class="bili-video-card__stats__duration">${duration}</span></div></div>
    </a>
    <h3 class="bili-video-card__info--tit" title="${title}"><a href="//www.bilibili.com/video/${bvid}/">${title}</a></h3>
    ${ad ? '<span class="bili-video-card__info--ad">广告</span>' : ''}
    <a class="bili-video-card__info--owner" href="//space.bilibili.com/${uid}"><span class="bili-video-card__info--author" title="UP${uid}">UP${uid}</span></a>
    <div class="bili-video-card__info--no-interest"></div>
    <div class="bili-video-card__info--no-interest-panel--item" style="display:none">内容不感兴趣</div>
    <div class="bili-video-card__no-interest" style="display:none">已减少推荐</div>
  </div></div></div>`;

const nativeMenuScript = `<script>
document.addEventListener('mouseover', (e) => {
  if (e.target.matches && e.target.matches('.bili-video-card__info--no-interest')) {
    e.target.parentElement.querySelector('.bili-video-card__info--no-interest-panel--item').style.display = 'block';
  }
}, true);
document.addEventListener('click', (e) => {
  if (e.target.matches && e.target.matches('.bili-video-card__info--no-interest-panel--item')) {
    e.target.parentElement.querySelector('.bili-video-card__no-interest').style.display = 'block';
  }
});
</script>`;

const pages = {
  'https://www.bilibili.com/': `<!doctype html><html><head><meta charset="utf-8"></head><body>
<header class="bili-header"><ul class="left-entry"><li><a href="https://game.bilibili.com/">游戏中心</a></li><li id="home-entry"><a href="https://www.bilibili.com/">首页</a></li></ul></header>
<div class="adblock-tips" id="adblock-tips">检测到广告拦截</div>
<main><div class="container" style="display:grid;grid-template-columns:repeat(4,220px);gap:10px">
<div class="recommended-swipe" id="swipe">轮播</div>
${homeCard('c1', { bvid: 'BV1Normal001', title: '正常视频', uid: '111' })}
${homeCard('c2', { bvid: 'BV1Blocked01', title: '被屏蔽的视频' })}
${homeCard('c3', { bvid: 'BV1Short0001', title: '短视频', duration: '0:30' })}
${homeCard('c4', { bvid: 'BV1LowView01', title: '冷门视频', views: '500' })}
${homeCard('c5', { bvid: 'BV1Episode01', title: '某剧 第3集' })}
${homeCard('c6', { bvid: 'BV1Advert001', title: '推广内容', ad: true })}
${homeCard('c7', { bvid: 'BV1FloorCd01', title: '楼层卡片', uid: '333', wrapper: 'floor-single-card' })}
</div></main>
${nativeMenuScript}
<script>
(async () => {
  const feed = await fetch('https://api.bilibili.com/x/web-interface/wbi/index/top/feed/rcmd?ps=3').then((r) => r.json());
  window.__feedIds = feed.data.item.map((item) => item.bvid);
  const xhr = new XMLHttpRequest();
  xhr.open('GET', 'https://api.bilibili.com/x/web-interface/wbi/index/top/feed/rcmd?ps=3&xhr=1');
  xhr.onload = () => { window.__xhrIds = JSON.parse(xhr.responseText).data.item.map((item) => item.bvid); };
  xhr.send();
  const reply = await fetch('https://api.bilibili.com/x/v2/reply/wbi/main?oid=1').then((r) => r.json());
  window.__replyLinks = Object.keys(reply.data.replies[0].content.jump_url);
  window.__replyChildLinks = Object.keys(reply.data.replies[0].replies[0].content.jump_url);
})();
</script></body></html>`,
  'https://www.bilibili.com/video/BV1Current01/': `<!doctype html><html><head><meta charset="utf-8"></head><body>
<div id="bilibili-player"></div>
<div class="right-container"><div class="video-card-ad-small" id="side-ad">推广</div><div id="slide_ad">图片广告</div>
<div class="rec-list">
  <div class="video-page-card-small" id="v1"><div class="pic-box"><a href="/video/BV1SideBlk01/"><img src="data:,"><span class="duration">05:00</span></a></div>
    <div class="info"><a href="/video/BV1SideBlk01/"><p class="title" title="侧栏被拉黑UP">侧栏被拉黑UP</p></a>
    <div class="upname"><a href="//space.bilibili.com/444/"><span class="name">坏UP</span></a></div><div class="playinfo">3.4万</div></div></div>
  <div class="video-page-card-small" id="v2"><div class="pic-box"><a href="/video/BV1SideOk001/"><img src="data:,"><span class="duration">05:00</span></a></div>
    <div class="info"><a href="/video/BV1SideOk001/"><p class="title" title="侧栏正常">侧栏正常</p></a>
    <div class="upname"><a href="//space.bilibili.com/555/"><span class="name">好UP</span></a></div><div class="playinfo">3.4万</div></div></div>
</div></div></body></html>`,
  'https://search.bilibili.com/all?keyword=test': `<!doctype html><html><head><meta charset="utf-8"></head><body>
<div class="search-content"><div class="video-list row">
  <div class="col_3" id="s1"><div class="bili-video-card"><a href="//www.bilibili.com/video/BV1Search001/"><img src="data:,"></a>
    <h3 class="bili-video-card__info--tit" title="搜索被拉黑">搜索被拉黑</h3><a class="bili-video-card__info--owner" href="//space.bilibili.com/444"><span class="bili-video-card__info--author">坏UP</span></a></div></div>
  <div class="col_3" id="s2"><div class="bili-video-card"><a href="//www.bilibili.com/video/BV1Search002/"><img src="data:,"></a>
    <h3 class="bili-video-card__info--tit" title="搜索正常">搜索正常</h3><a class="bili-video-card__info--owner" href="//space.bilibili.com/555"><span class="bili-video-card__info--author">好UP</span></a></div></div>
</div></div></body></html>`
};

const feedResponse = {
  code: 0,
  data: { item: [
    { bvid: 'BV1Feed00001', goto: 'av', business_info: null },
    { bvid: 'BV1FeedAd002', goto: 'av', card_goto: 'ad_av' },
    { bvid: 'BV1FeedAd003', goto: 'av', is_ad: 1 },
    { bvid: 'BV1FeedAd001', goto: 'ad', business_info: { id: 1 } },
    { bvid: 'BV1Feed00002', goto: 'av', business_info: { is_ad: true, creative_id: 9 } }
  ] }
};
const replyResponse = {
  code: 0,
  data: { replies: [{
    content: { message: '原神 好玩', jump_url: { 原神: { extra: { is_word_search: true } }, 'BV1xx411c7mD': { title: '视频' } } },
    replies: [{ content: { jump_url: { 崩坏: { pc_url: 'https://search.bilibili.com/all?keyword=崩坏' } } } }]
  }] }
};

async function openPage(browser, url, storage, viewResponse) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const errors = [];
  const apiCalls = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.route(/^https:\/\/(www|search)\.bilibili\.com\//, (route) => {
    const html = pages[route.request().url()];
    if (!html) return route.fulfill({ status: 404, body: '' });
    return route.fulfill({ contentType: 'text/html; charset=utf-8', body: html });
  });
  await page.route('https://api.bilibili.com/**', async (route) => {
    const requestUrl = route.request().url();
    apiCalls.push(`${route.request().method()} ${requestUrl}`);
    let body = { code: 0, data: {} };
    if (viewResponse && requestUrl.includes('/web-interface/view?')) body = await viewResponse();
    else if (requestUrl.includes('/index/top/feed/rcmd')) body = feedResponse;
    else if (requestUrl.includes('/x/v2/reply')) body = replyResponse;
    else if (requestUrl.includes('relation/modify')) body = { code: 0 };
    return route.fulfill({ contentType: 'application/json', body: JSON.stringify(body), headers: { 'access-control-allow-origin': new URL(url).origin, 'access-control-allow-credentials': 'true' } });
  });
  await page.route('https://cm.bilibili.com/**', (route) => route.fulfill({ status: 204, body: '' }));
  await page.addInitScript(chromeMock(storage));
  await page.addInitScript({ content: 'document.cookie = "bili_jct=tok";' });
  const { js, css } = scriptsFor(url);
  for (const content of js) await page.addInitScript({ content });
  await page.addInitScript({ content: `document.addEventListener('DOMContentLoaded', () => { const s = document.createElement('style'); s.textContent = ${JSON.stringify(css.join('\n'))}; document.head.append(s); });` });
  await page.goto(url);
  await page.waitForTimeout(800);
  return { page, errors, apiCalls };
}

const isHidden = (page, selector) => page.$eval(selector, (element) => getComputedStyle(element).display === 'none' || element.closest('[data-btf-hidden-slot="true"]') !== null);

const results = [];
async function check(name, run) {
  try {
    await run();
    results.push(`✓ ${name}`);
  } catch (error) {
    results.push(`✗ ${name}: ${error.message}`);
  }
}

(async () => {
  const browser = await chromium.launch(process.env.BROWSER_CHANNEL ? { channel: process.env.BROWSER_CHANNEL } : {});

  // ---- homepage ----
  const home = await openPage(browser, 'https://www.bilibili.com/', {
    sync: {
      btfTitleKeywords: ['/第\\d+集/'], btfUpKeywords: [], btfQualityEnabled: false,
      btfVideoFilter: { minDuration: 60, minViews: 1000 }, btfSpecialTypes: ['直播'], btfSpecialTypesVersion: 2
    },
    local: { btfBlockedVideos: [{ bvid: 'BV1Blocked01', title: '被屏蔽的视频' }] }
  });
  const hp = home.page;
  await check('首页：正常视频保持显示', async () => assert.equal(await isHidden(hp, '#c1'), false));
  await check('首页：屏蔽视频名单生效', async () => assert.equal(await isHidden(hp, '#c2'), true));
  await check('首页：最短时长过滤', async () => assert.equal(await isHidden(hp, '#c3'), true));
  await check('首页：最低播放量过滤', async () => assert.equal(await isHidden(hp, '#c4'), true));
  await check('首页：正则标题关键词', async () => assert.equal(await isHidden(hp, '#c5'), true));
  await check('首页：广告卡片整格收起', async () => assert.equal(await isHidden(hp, '#c6'), true));
  await check('首页：轮播与“检测到广告拦截”提示隐藏', async () => {
    assert.equal(await isHidden(hp, '#swipe'), true);
    assert.equal(await isHidden(hp, '#adblock-tips'), true);
  });
  await check('首页：顶栏推广入口默认保留', async () => assert.equal(await isHidden(hp, '.left-entry li'), false));
  await check('推荐接口（fetch）剔除广告数据', async () => assert.deepEqual(await hp.evaluate(() => window.__feedIds), ['BV1Feed00001']));
  await check('推荐接口（XHR）剔除广告数据', async () => assert.deepEqual(await hp.evaluate(() => window.__xhrIds), ['BV1Feed00001']));
  await check('评论接口去掉搜索蓝链、保留视频链接', async () => {
    assert.deepEqual(await hp.evaluate(() => window.__replyLinks), ['BV1xx411c7mD']);
    assert.deepEqual(await hp.evaluate(() => window.__replyChildLinks), []);
  });
  await check('首页：记录包含命中原因', async () => {
    const state = await hp.evaluate(() => window.__getState());
    const types = state.records.flatMap((record) => record.reasons.map((reason) => reason.type)).sort();
    assert.deepEqual(types, ['duration', 'titleKeyword', 'video', 'views']);
    assert.equal(state.page, 'home');
  });
  await check('首页：未开启质量过滤时不请求视频接口', async () => {
    assert.equal(home.apiCalls.filter((call) => call.includes('/web-interface/view')).length, 0);
  });

  await check('悬停时作者右侧只有一个拉黑按钮', async () => {
    const group = hp.locator('#c1 .bili-video-card__info--owner + .btf-card-actions');
    assert.deepEqual(await group.locator('button').allTextContents(), ['拉黑']);
    assert.equal(await hp.locator('#c1 .bili-video-card__image button').count(), 0);
    const opacity = () => group.evaluate(el => getComputedStyle(el).opacity);
    await hp.hover('#c7');
    await hp.waitForTimeout(180);
    assert.equal(await opacity(), '0');
    const before = await hp.locator('#c1').boundingBox();
    await hp.hover('#c1');
    await hp.waitForTimeout(180);
    assert.equal(await opacity(), '1');
    assert.equal(await hp.locator('#c7 .btf-card-actions').evaluate(el => getComputedStyle(el).opacity), '0');
    assert.deepEqual(await hp.locator('#c1').boundingBox(), before);
  });
  await check('无不感兴趣入口的首屏卡片仍显示拉黑按钮，取消后不发请求', async () => {
    const count = home.apiCalls.length;
    await hp.evaluate(() => {
      document.querySelector('#c1 .enable-no-interest').classList.remove('enable-no-interest');
      window.confirm = text => { window.__prompt = text; return false; };
    });
    await hp.waitForTimeout(80);
    await hp.click('#c1 .btf-block-up-button', { timeout: 1500 });
    assert.match(await hp.evaluate(() => window.__prompt), /直接加入/);
    assert.equal(home.apiCalls.length, count);
    assert.equal(await hp.locator('.btf-action-toast--visible').count(), 0);
    await hp.evaluate(() => { window.confirm = () => true; });
    await hp.route('**/x/relation/modify**', route => route.fulfill({
      json: { code: -101, message: '请先登录' },
      headers: { 'access-control-allow-origin': 'https://www.bilibili.com', 'access-control-allow-credentials': 'true' }
    }), { times: 1 });
    await hp.click('#c1 .btf-block-up-button');
    const error = hp.locator('.btf-action-toast--visible[data-tone="error"]');
    await error.waitFor({ timeout: 2000 });
    assert.match(await error.innerText(), /UP111.*失败.*请先登录/);
    await hp.evaluate(() => {
      document.querySelector('#c1 .bili-video-card').classList.add('enable-no-interest');
      window.confirm = () => true;
    });
  });
  await hp.hover('#c7');
  await check('楼层卡片保留原生入口，插件只提供拉黑', async () => {
    assert.equal(await hp.locator('#c7 .bili-video-card__info--no-interest').count(), 1);
    assert.deepEqual(await hp.locator('#c7 .btf-card-actions button').allTextContents(), ['拉黑']);
    assert.equal(await hp.locator('.btf-block-video-button').count(), 0);
  });

  await hp.hover('#c1');
  await hp.click('#c1 .btf-block-up-button');
  await hp.waitForTimeout(1500);
  await check('一次确认提交不感兴趣、官方拉黑并屏蔽 UP', async () => {
    assert.match(await hp.locator('.btf-action-toast--visible[data-tone="success"]').innerText({timeout:1500}), /拉黑成功.*UP111/);
    assert.equal(await hp.$eval('#c1 .bili-video-card__no-interest', el => el.style.display), 'block');
    assert.deepEqual(await hp.evaluate(() => window.__store.local.btfBlockedVideos.map(v => v.bvid)), ['BV1Blocked01']);
    assert.ok(home.apiCalls.some((call) => call.startsWith('POST') && call.includes('relation/modify')));
    const ups = await hp.evaluate(() => window.__store.local.btfBlockedUps);
    assert.deepEqual(ups.map((up) => [up.uid, up.source]), [['111', 'official']]);
    assert.equal(await isHidden(hp, '#c1'), false);
    assert.equal(await hp.locator('#c1 .bili-video-card__no-interest').isVisible(), true);
    assert.equal(await hp.locator('#c1 .btf-card-actions').count(), 0);
  });

  await hp.evaluate(() => window.__setStorage('sync', { btfAdOptions: { feed: false, carousel: false } }));
  await hp.waitForTimeout(300);
  await check('关闭“信息流广告”和“轮播”后立即恢复', async () => {
    assert.equal(await isHidden(hp, '#c6'), false);
    assert.equal(await isHidden(hp, '#swipe'), false);
  });
  await hp.evaluate(() => window.__setStorage('sync', { btfEnabled: false }));
  await hp.waitForTimeout(300);
  await check('关闭总开关恢复全部视频并移除按钮', async () => {
    for (const id of ['#c2', '#c3', '#c4', '#c5', '#c7']) assert.equal(await isHidden(hp, id), false, id);
    assert.equal(await hp.$$eval('.btf-card-actions', (items) => items.length), 0);
  });
  await check('首页无脚本错误', async () => assert.deepEqual(home.errors, []));

  // Hold scores until the top row has already scrolled out of view.
  const gridUrl = 'https://www.bilibili.com/?stable-grid';
  const gridCards = Array.from({length: 28}, (_, i) => homeCard('g' + i, {
    bvid: 'BV' + String(i).padStart(10, '0'), uid: String(200 + i), title: '视频' + i
  }));
  pages[gridUrl] = '<main style="display:grid;grid-template-columns:repeat(4,1fr);grid-auto-rows:260px">' + gridCards.join('') + '</main>' + nativeMenuScript;
  let releaseScores;
  const gate = new Promise(resolve => { releaseScores = resolve; });
  const cached = Object.fromEntries(gridCards.flatMap((_, i) => [0, 27].includes(i) ? [] : [
    ['BV' + String(i).padStart(10, '0'), { fetchedAt: Date.now(), duration: 120, stat: {view: 300, like: 20} }]
  ]));
  const grid = await openPage(browser, gridUrl, {
    sync: {btfQualityEnabled:true, btfSpecialTypesVersion:2}, local:{btfQualityCache:cached}
  }, () => gate);
  const gp = grid.page;
  const positions = () => gp.evaluate(() => [...document.querySelectorAll('.feed-card')].slice(0, 20).map(card => {
    const rect = card.getBoundingClientRect();
    return [card.id, rect.left, rect.top + scrollY];
  }));
  const original = await positions();
  await gp.mouse.wheel(0, 360);
  await gp.waitForFunction(() => scrollY > 270);
  releaseScores({code:0, data:{duration:120, stat:{view:100000, like:0, coin:0, favorite:0}}});
  await check('滚动后迟到的低评分不移动已浏览的视频，屏幕下方继续过滤', async () => {
    await gp.waitForSelector('#g27[data-btf-hidden-slot]', {state:'attached',timeout:3500});
    assert.deepEqual(await positions(), original);
    await gp.mouse.wheel(0, -360);
    await gp.waitForFunction(() => scrollY === 0);
    await gp.evaluate(() => document.querySelector('#g0 .bili-video-card').classList.add('updated'));
    await gp.waitForTimeout(150);
    assert.deepEqual(await positions(), original);
    assert.deepEqual(grid.errors, []);
  });
  await check('迟到的评分会缓存，下次同一视频出现时正常过滤', async () => {
    await gp.waitForFunction(() => window.__store.local.btfQualityCache.BV0000000000, null, {timeout:3000});
    await gp.evaluate(html => document.querySelector('main').insertAdjacentHTML('beforeend', html), gridCards[0].replace('id="g0"', 'id="repeat"'));
    await gp.waitForSelector('#repeat[data-btf-hidden-slot]', {state:'attached',timeout:2000});
  });
  await check('慢速拉黑后同一 UP 的两个已显示位置保留，其他卡片不换行换列', async () => {
    const endpoint = '**/x/relation/modify**';
    let finish;
    const response = new Promise(resolve => { finish = resolve; });
    await gp.route(endpoint, async route => {
      await response;
      await route.fulfill({json:{code:0}, headers:{
        'access-control-allow-origin':'https://www.bilibili.com', 'access-control-allow-credentials':'true'
      }});
    });
    await gp.evaluate(() => {
      document.querySelector('#g5 .bili-video-card__info--owner').href = '//space.bilibili.com/201';
    });
    await gp.hover('#g1');
    await gp.click('#g1 .btf-block-up-button');
    const panel = gp.locator('#g1 .bili-video-card__no-interest');
    await panel.waitFor({state:'visible',timeout:2000});
    assert.match(await gp.locator('.btf-action-toast--visible[data-tone="pending"]').innerText({timeout:1500}), /正在拉黑.*UP201/);
    assert.equal(await panel.evaluate(el => getComputedStyle(el).pointerEvents), 'auto');
    await gp.mouse.wheel(0, 450);
    await gp.waitForFunction(() => scrollY >= 400);
    const scroll = await gp.evaluate(() => scrollY);
    assert.deepEqual(await positions(), original);
    finish();
    await gp.waitForSelector('#g5[data-btf-held-slot]', {state:'attached',timeout:2500});
    await gp.waitForTimeout(250);
    assert.equal(await gp.evaluate(() => scrollY), scroll);
    assert.deepEqual(await positions(), original);
    assert.equal(await panel.isVisible(), true);
    assert.equal(await panel.innerText(), '已减少推荐');
    assert.equal(await gp.locator('#g1[aria-hidden], #g1[data-btf-hidden-slot]').count(), 0);
    assert.equal(await gp.locator('#g5 .bili-video-card').isVisible(), false);
    assert.equal(await gp.locator('#g1').evaluate(el => getComputedStyle(el, '::after').content), 'none');
    await gp.evaluate(html => document.querySelector('main').insertAdjacentHTML('beforeend',html),
      gridCards[1].replace('id="g1"', 'id="fresh"'));
    await gp.waitForSelector('#fresh[data-btf-hidden-slot]', {state:'attached',timeout:2000});
    assert.equal(await gp.locator('#fresh').boundingBox(), null);
    await gp.evaluate(() => window.__setStorage('local', {btfBlockedUps:[]}));
    await gp.waitForSelector('#g5 .bili-video-card', {state:'visible',timeout:2000});
    assert.equal(await gp.locator('[data-btf-held-slot], [data-btf-block-pending]').count(), 0);
    assert.deepEqual(grid.errors, []);
  });
  await gp.close();

  // ---- video page ----
  const video = await openPage(browser, 'https://www.bilibili.com/video/BV1Current01/', {
    sync: {}, local: { btfBlockedUps: [{ uid: '444', name: '坏UP', source: 'manual' }] }
  });
  const vp = video.page;
  await check('播放页：拉黑UP的推荐被隐藏', async () => assert.equal(await isHidden(vp, '#v1'), true));
  await check('播放页：正常推荐保留', async () => assert.equal(await isHidden(vp, '#v2'), false));
  await check('播放页：侧栏广告隐藏', async () => {
    assert.equal(await isHidden(vp, '#side-ad'), true);
    assert.equal(await isHidden(vp, '#slide_ad'), true);
  });
  await vp.evaluate(() => window.__setStorage('sync', { btfFilterScope: { video: false } }));
  await vp.waitForTimeout(300);
  await check('播放页：关闭生效范围后恢复', async () => assert.equal(await isHidden(vp, '#v1'), false));
  await check('播放页无脚本错误', async () => assert.deepEqual(video.errors, []));

  // ---- search ----
  const search = await openPage(browser, 'https://search.bilibili.com/all?keyword=test', {
    sync: {}, local: { btfBlockedUps: [{ uid: '444', name: '坏UP', source: 'manual' }] }
  });
  await check('搜索：拉黑UP的结果整列隐藏', async () => {
    assert.equal(await isHidden(search.page, '#s1'), true);
    assert.equal(await isHidden(search.page, '#s2'), false);
  });
  await check('搜索页无脚本错误', async () => assert.deepEqual(search.errors, []));

  // ---- popup ----
  const server = await start();
  const base = `http://127.0.0.1:${server.address().port}`;
  const popup = await browser.newPage({ viewport: { width: 440, height: 600 }, deviceScaleFactor: 1 });
  const popupErrors = [];
  popup.on('pageerror', (error) => popupErrors.push(error.message));
  await popup.goto(`${base}/popup-test.html`);
  await popup.waitForTimeout(600);
  await check('弹窗：概览统计与广告类别', async () => {
    assert.equal(await popup.textContent('#stat-hidden'), '5');
    assert.equal(await popup.textContent('#stat-ads'), '5');
    assert.equal(await popup.$$eval('#ad-options .option-row', (rows) => rows.length), 9);
  });
  await popup.screenshot({ path: path.join(process.env.SHOT_DIR || __dirname, 'popup-overview.png') });
  await popup.click('[data-tab="lists"]');
  await popup.click('[data-list-mode="videos"]');
  await check('弹窗：视频名单', async () => assert.match(await popup.textContent('#video-list'), /被屏蔽的视频/));
  await popup.fill('#video-input', 'https://www.bilibili.com/video/BV1xx411c7mD/');
  await popup.click('#add-video');
  await popup.waitForTimeout(300);
  await check('弹窗：粘贴链接添加屏蔽视频', async () => {
    const stored = await popup.evaluate(() => window.__mockValues.local.btfBlockedVideos.map((item) => item.bvid));
    assert.ok(stored.includes('BV1xx411c7mD'));
  });
  await popup.click('[data-tab="records"]');
  await popup.waitForTimeout(200);
  await check('弹窗：记录分组', async () => assert.equal(await popup.$$eval('.record-group', (groups) => groups.length), 3));
  await popup.screenshot({ path: path.join(process.env.SHOT_DIR || __dirname, 'popup-records.png') });
  await popup.click('[data-tab="rules"]');
  await popup.click('[data-preset-duration]');
  await popup.waitForTimeout(200);
  await check('弹窗：时长预设写入设置', async () => {
    assert.equal(await popup.evaluate(() => window.__mockValues.sync.btfVideoFilter.minDuration), 60);
  });
  await popup.screenshot({ path: path.join(process.env.SHOT_DIR || __dirname, 'popup-rules.png') });
  await popup.click('[data-tab="subtitle"]');
  await check('弹窗：非视频页的字幕提示', async () => assert.match(await popup.textContent('#sub-status'), /只能在/));
  const videoPopup = await browser.newPage({ viewport: { width: 440, height: 600 }, deviceScaleFactor: 1 });
  videoPopup.on('pageerror', (error) => popupErrors.push(error.message));
  await videoPopup.goto(`${base}/popup-test.html?tab=${encodeURIComponent('https://www.bilibili.com/video/BV1xx411c7mD/')}`);
  await videoPopup.waitForTimeout(600);
  await check('弹窗：在视频页打开时自动进入字幕页', async () => {
    assert.equal(await videoPopup.$eval('#panel-subtitle', (panel) => panel.classList.contains('active')), true);
  });
  await videoPopup.screenshot({ path: path.join(process.env.SHOT_DIR || __dirname, 'popup-subtitle.png') });
  await check('弹窗无脚本错误', async () => assert.deepEqual(popupErrors, []));

  await browser.close();
  server.close();
  console.log(results.join('\n'));
  const failed = results.filter((line) => line.startsWith('✗')).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  process.exit(failed ? 1 : 0);
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
