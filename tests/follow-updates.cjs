const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const path = require('node:path');

(async () => {
  const browser = await chromium.launch({channel: process.env.BROWSER_CHANNEL || 'chrome'});
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(6000);
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    let latest = Math.floor(Date.now()/1000) - 100, fail = false, flag = true;
    let hold, release;
    const requests = [];
    await page.route('https://t.bilibili.com/', r => r.fulfill({
      contentType: 'text/html', body: '<div class="bili-dyn-home--member"><main><div class="bili-dyn-up-list"><div class="bili-dyn-up-list__window"><div class="bili-dyn-up-list__content"></div></div></div></main></div>'
    }));
    await page.route('https://api.bilibili.com/**', async r => {
      const url = new URL(r.request().url());
      const api = url.pathname.split('/').pop();
      const pn = Number(url.searchParams.get('pn'));
      requests.push(api);
      if (hold) await hold;
      const data = {
        followings: {total: 101, list: Array.from({length: pn === 3 ? 1 : 50}, (_, i) => {
          const mid = (pn-1)*50+i+1;
          return {mid, uname: '作者' + mid};
        })},
        portal: {up_list: {items:[{mid:3,has_update:flag}],offset:'next',has_more:true}},
        uplist: {items:[{mid:4,has_update:true}]},
        all: {items:[{modules:{module_author:{mid:101,pub_ts:latest}}},{modules:{module_author:{mid:999,pub_ts:latest}}}]}
      }[api];
      return r.fulfill({headers:{'access-control-allow-origin':'https://t.bilibili.com','access-control-allow-credentials':'true'},
        json:{code: fail && api === 'followings' ? -1 : 0,data}});
    });
    await page.goto('https://t.bilibili.com/');
    await page.evaluate(() => {
      document.cookie = 'DedeUserID=87';
      const bar = document.querySelector('.bili-dyn-up-list');
      const content = bar.querySelector('.bili-dyn-up-list__content');
      bar.__vue__ = {
        upListMore:{value:true},
        handleSelectUp(i) { document.body.dataset.active = i < 0 ? 0 : this.upList[i].mid; },
        get upList() { return this.list || []; },
        set upList(list) {
          this.list = list;
          content.innerHTML = '<div class="shim"></div>';
          [{uname:'全部动态'},...list].forEach((user,i)=>{
            const item = document.createElement('button');
            item.className = 'bili-dyn-up-list__item';
            item.textContent = user.uname;
            item.onclick = () => this.handleSelectUp(i-1);
            content.append(item);
          });
        }
      };
      const store = {};
      window.expireList = () => { store['btfFollowing:87'].loaded -= 31 * 60000; };
      const storage = {get:(d,cb)=>cb({...d,...store}),set:v=>Object.assign(store,structuredClone(v))};
      window.chrome.storage = {sync:storage,local:storage,onChanged:{addListener:f=>window.change=f}};
    });
    await page.addScriptTag({path:path.join(__dirname,'../src/content/follow-bridge.js')});
    await page.addStyleTag({path:path.join(__dirname,'../src/content/follow-updates.css')});
    await page.addScriptTag({path:path.join(__dirname,'../src/content/follow-updates.js')});
    const ready = () => page.waitForSelector('#refresh:enabled',{state:'attached'});
    await ready();
    assert.equal(await page.textContent('#all'),'全部关注 101');
    assert.equal(await page.textContent('#new'),'有更新 3');
    assert.ok(requests.indexOf('all') < requests.lastIndexOf('followings'));
    assert.ok(requests.indexOf('portal') < requests.lastIndexOf('followings'));
    requests.length = 0;
    hold = new Promise(resolve => { release = resolve; });
    await page.evaluate(() => {
      window.change({btfEnabled:{newValue:false}},'sync');
      window.change({btfEnabled:{newValue:true}},'sync');
    });
    // No API can respond yet. Both server flags and feed timestamps should be visible.
    assert.equal(await page.textContent('#all'),'全部关注 101');
    assert.equal(await page.textContent('#new'),'有更新 3');
    assert.ok(await page.isDisabled('#refresh'));
    release();
    await ready();
    assert.ok(!requests.includes('followings'));
    assert.ok(requests.includes('portal') && requests.includes('all'));
    await page.click('#new');
    const items = page.locator('.bili-dyn-up-list__item:visible');
    assert.equal(await items.count(),4);
    await page.click('#all');
    // The site's previous button precedes the scrolling window in paint order.
    const layout = await page.addStyleTag({content:`
      .bili-dyn-up-list {position:relative; width:400px; --bg1:white}
      .bili-dyn-up-list__window {overflow:hidden}
      .bili-dyn-up-list__content {display:flex; width:max-content}
      .shim {width:16px}
      .bili-dyn-up-list__item {width:74px; height:90px}
      .bili-dyn-up-list__nav {position:absolute; left:0; top:0; z-index:1}
      .bili-dyn-up-list__nav__btn {width:24px; height:24px; margin-top:20px}
    `});
    await page.evaluate(() => {
      const v = document.querySelector('.bili-dyn-up-list__window');
      v.insertAdjacentHTML('beforebegin','<div class="bili-dyn-up-list__nav prev"><button class="bili-dyn-up-list__nav__btn">‹</button></div>');
      v.previousElementSibling.firstChild.onclick = () => v.scrollTo(0,0);
      v.scrollLeft = 370;
    });
    const prev = page.locator('.bili-dyn-up-list__nav');
    assert.equal(await prev.evaluate(n => n.nextElementSibling.scrollLeft),370);
    await prev.locator('button').click({timeout:1500});
    assert.equal(await prev.evaluate(n => n.nextElementSibling.scrollLeft),0);
    await prev.evaluate(n => n.remove());
    await layout.evaluate(n => n.remove());
    await page.fill('input','作者101');
    assert.equal(await items.count(),2);
    await items.nth(1).click();
    assert.equal(await page.getAttribute('body','data-active'),'101');
    assert.equal(browser.contexts()[0].pages().length,1);
    await page.getByText('有更新 2').waitFor();
    assert.equal(await page.inputValue('input'),'作者101');
    assert.equal(await page.getAttribute('#toggle','aria-expanded'),'true');
    await items.first().click();
    assert.equal(await page.getAttribute('body','data-active'),'0');
    await page.fill('input','');
    await page.click('#new');
    const before = await items.allTextContents();
    await items.nth(1).click();
    await items.nth(2).click();
    assert.deepEqual(await items.allTextContents(),before);
    assert.equal(await page.getAttribute('#new','aria-pressed'),'true');
    assert.equal(await page.getAttribute('#toggle','aria-expanded'),'true');
    await page.click('#all');
    await page.addStyleTag({content:'.bili-dyn-up-list__item {height:90px} .bili-dyn-up-list__window {width:400px}'});
    const viewport = page.locator('.bili-dyn-up-list__window');
    await viewport.evaluate(v => v.scrollTop = 360);
    const pos = await viewport.evaluate(v => v.scrollTop);
    assert.ok(pos > 0);
    const order = await items.allTextContents();
    await items.nth(22).click();
    await items.nth(23).click();
    assert.equal(await viewport.evaluate(v => v.scrollTop),pos);
    assert.deepEqual(await items.allTextContents(),order);
    await page.click('#toggle');
    await items.nth(1).click();
    await items.nth(2).click();
    assert.deepEqual(await items.allTextContents(),order);
    await page.click('#toggle');
    flag = false;
    await page.click('#refresh');
    await ready();
    flag = true;
    await page.click('#refresh');
    await ready();
    await page.click('#clear');
    await page.getByText('有更新 0').waitFor();
    flag = false;
    await page.click('#refresh');
    await ready();
    assert.equal(await page.textContent('#new'),'有更新 0');
    flag = true;
    latest += 120;
    fail = true;
    await page.click('#refresh');
    await ready();
    assert.equal(await page.textContent('#new'),'有更新 2');
    assert.match(await page.textContent('#info'),/未完整/);
    requests.length = 0;
    await page.evaluate(() => {
      window.change({btfEnabled:{newValue:false}},'sync');
      window.expireList();
      window.change({btfEnabled:{newValue:true}},'sync');
    });
    await ready();
    assert.ok(requests.includes('followings'));
    assert.equal(await page.textContent('#all'),'全部关注 101');
    assert.equal(await page.textContent('#new'),'有更新 2');
    assert.match(await page.textContent('#info'),/未完整/);
    await page.evaluate(()=>window.change({btfEnabled:{newValue:false}},'sync'));
    assert.equal(await page.locator('#btf-follow-updates').count(),0);
    assert.deepEqual(errors,[]);
    console.log('follow updates passed');
  } finally { await browser.close(); }
})();

