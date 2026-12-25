(() => {
  'use strict';

  const base = '/x/polymer/web-dynamic/v1/';
  const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
  const profile = () => document.querySelector('a[href*="space.bilibili.com/"][href*="/fans/follow"]');
  const account = () => document.cookie.match(/(?:^|;\s*)DedeUserID=(\d+)/)?.[1]
    || profile()?.href.match(/space\.bilibili\.com\/(\d+)\//)?.[1];
  const now = () => Math.floor(Date.now() / 1000);
  const host = document.createElement('div');
  host.id = 'btf-follow-updates';
  const root = host.attachShadow({ mode: 'open' });
  root.innerHTML = `
    <style>
      :host{display:block;font:13px/1.5 system-ui,sans-serif;color:var(--text2,#61666d)}
      nav{display:flex;gap:14px;align-items:center;padding:5px 16px 10px}
      button,input{font:inherit;color:inherit;border:0;background:none;min-width:0}
      button{cursor:pointer;white-space:nowrap;padding:3px 0}
      button:hover,button[aria-pressed=true]{color:var(--brand_blue,#00aeec)}
      button:disabled{opacity:.5;cursor:default}
      input{width:154px;margin-left:auto;padding:4px 10px;border-radius:6px;background:var(--graph_bg_regular,#f1f2f3)}
      #extra{display:flex;align-items:center;gap:16px;padding:0 16px 10px;font-size:12px;color:var(--text3,#9499a0)}
      #info{margin-right:auto}
      #extra[hidden]{display:none}
    </style>
    <nav>
      <button id="all"></button>
      <button id="new"></button>
      <input type="search" placeholder="搜索 UP 主或 UID" aria-label="搜索 UP 主或 UID">
      <button id="toggle">展开 ⌄</button>
    </nav>
    <div id="extra" hidden><span id="info" role="status"></span><button id="refresh">刷新</button><button id="clear">全部已读</button></div>`;
  const $ = selector => root.querySelector(selector);
  const search = $('input');
  let enabled = false, session, onlyNew = false, expanded = false;
  function unread(s, id) {
    const seen = Math.max(s.read.all || 0, s.read[id] || 0);
    const latest = s.latest.get(id);
    if (latest && latest > seen) return true;
    return s.flags.get(id) === true && (!seen || s.read.reset?.[id] >= seen || now() - seen > 86400);
  }

  function expand(value) {
    expanded = value;
    session.bar.classList.toggle('btf-open', value);
    $('#toggle').textContent = value ? '收起 ⌃' : '展开 ⌄';
    $('#toggle').setAttribute('aria-expanded', value);
    $('#extra').hidden = !value && !session.error;
    session.viewport.scrollTo(0, 0);
  }

  function render(reset = false) {
    const s = session;
    if (!s) return;
    const query = search.value.trim().toLowerCase();
    const fresh = [], rest = [];
    for (const [id, user] of s.people) {
      (unread(s, id) ? fresh : rest).push(user);
    }
    fresh.sort((a,b) => (s.latest.get(b.id) || 0) - (s.latest.get(a.id) || 0));
    $('#all').textContent = '全部关注 ' + s.people.size;
    $('#new').textContent = '有更新 ' + fresh.length;
    $('#all').setAttribute('aria-pressed', !onlyNew);
    $('#new').setAttribute('aria-pressed', onlyNew);
    $('#clear').disabled = !fresh.length || s.busy;
    $('#refresh').disabled = s.busy;
    $('#extra').hidden = !expanded && !s.error;
    if (s.busy) $('#info').textContent = s.loaded ? '正在检查更新…' : '正在加载关注…';
    if (s.people.size < 2) return;
    if (reset) {
      s.keepOrder = false;
      s.limit = 60;
      s.viewport.scrollTo(0,0);
    }
    const people = fresh.concat(rest);
    let matches = (onlyNew ? fresh : people).filter(u =>
      u.id.includes(query) || u.uname.toLowerCase().includes(query));
    // Preserve the current browsing order across reads and automatic checks.
    // Newly found matches join the end until the user explicitly re-filters.
    if (s.keepOrder) {
      const ids = new Set(s.matches.map(u => u.id));
      for (const u of matches) ids.add(u.id);
      matches = Array.from(ids, id => s.people.get(id)).filter(Boolean);
    }
    s.matches = matches;
    const visible = matches.slice(0, s.limit);
    // DynUpList unmounts when given fewer than two entries. Hide padding via CSS.
    for (const user of people) {
      if (visible.length >= 2) break;
      if (!visible.includes(user)) visible.push(user);
    }
    const list = visible.map(u => ({
      mid: Number(u.id), uname: u.uname, face: u.face, has_update: unread(s, u.id)
    }));
    const detail = JSON.stringify(list);
    if (detail !== s.sent) {
      if (s.bar.dispatchEvent(new CustomEvent('btf:up-list', {bubbles:true, cancelable:true, detail}))) {
        s.retry = true;
        return;
      }
      s.retry = false;
      s.sent = detail;
      s.visible = visible;
    }
    s.bar.dataset.count = matches.length;
    if (host.parentNode !== s.bar) {
      s.bar.classList.add('btf-follow-bar');
      s.bar.append(host);
    }
  }

  function bind(s) {
    const signal = s.controller.signal;
    s.viewport.addEventListener('scroll', () => {
      const v = s.viewport;
      const near = expanded ? v.scrollHeight-v.scrollTop-v.clientHeight < 250
        : v.scrollWidth-v.scrollLeft-v.clientWidth < 600;
      if (near && s.matches?.length > s.limit) {
        s.limit += 60;
        render();
      }
    }, {signal, passive:true});
    s.bar.addEventListener('click', event => {
      const item = event.target.closest('.bili-dyn-up-list__item');
      if (!item || !s.visible) return;
      const index = [...s.bar.querySelectorAll('.bili-dyn-up-list__item')].indexOf(item) - 1;
      const id = s.visible[index]?.id;
      s.keepOrder = true;
      if (id) mark(id);
    }, {signal});
  }
  function mark(id) {
    const s = session;
    if (!s) return;
    if (id === 'all') s.read = { all: now() };
    else {
      s.read[id] = now();
      if (s.read.reset) delete s.read.reset[id];
    }
    chrome.storage.local.set({ [s.key]: s.read });

    render(id === 'all');
  }

  search.oninput = () => { expand(true); render(true); };
  search.onkeydown = event => {
    event.stopPropagation();
    if (event.key === 'Escape') { search.value = ''; expand(false); render(true); }
    if (event.key === 'Enter' && session.matches?.length === 1)
      session.bar.querySelectorAll('.bili-dyn-up-list__item')[1]?.click();
  };
  $('#toggle').onclick = () => expand(!expanded);
  $('#all').onclick = $('#new').onclick = event => {
    onlyNew = event.currentTarget.id === 'new';
    render(true);
  };
  $('#clear').onclick = () => mark('all');
  $('#refresh').onclick = () => {
    render(true);
    refresh(session, true);
  };

  async function api(s, path, params) {
    const controller = new AbortController();
    const abort = () => controller.abort();
    const timer = setTimeout(abort, 15000);
    if (session !== s || account() !== s.uid) abort();
    s.controller.signal.addEventListener('abort', abort);
    try {
      const response = await fetch('https://api.bilibili.com' + path + '?' + new URLSearchParams(params), {
        credentials: 'include', signal: controller.signal
      });
      const json = await response.json();
      if (session !== s || account() !== s.uid || json.code !== 0 || !json.data) throw Error('数据不可用');
      return json.data;
    } finally {
      clearTimeout(timer);
      s.controller.signal.removeEventListener('abort', abort);
    }
  }

  async function following(s) {
    const people = new Map();
    for (let pn = 1; ; pn++) {
      const data = await api(s, '/x/relation/followings', { vmid: s.uid, pn, ps: 50, order: 'desc' });
      const before = people.size;
      for (const user of data.list || []) {
        const id = String(user.mid);
        if (/^\d+$/.test(id)) people.set(id, { id, uname: user.uname || id, face: user.face });
      }
      if (people.size >= data.total || (data.total == null && data.list?.length < 50)) {
        s.people = people;
        s.loaded = Date.now();
        chrome.storage.local.set({ [s.listKey]: { loaded:s.loaded, people:[...people.values()] } });
        render();
        return;
      }
      if (people.size === before) throw Error('关注分页不完整');
      if (!s.loaded) {
        s.people = people;
        render();
      }
      await pause(400);
    }
  }

  async function portal(s) {
    const data = await api(s, base + 'portal', { up_list_more: 1 });
    let page = data.up_list;
    const offsets = new Set();
    const flags = new Map();
    while (page) {
      for (const u of Array.isArray(page) ? page : page.items || []) {
        const id = String(u.mid);
        flags.set(id, !!u.has_update);
        // A cleared server flag followed by a new one supersedes the local read.
        const seen = Math.max(s.read.all || 0, s.read[id] || 0);
        if (!u.has_update && seen && s.read.reset?.[id] !== seen) {
          (s.read.reset ??= {})[id] = seen;
          s.dirty = true;
        }
      }
      if (!page.has_more) {
        s.flags = flags;
        chrome.storage.local.set({ [s.flagsKey]: Object.fromEntries(flags) });
        render();
        return;
      }
      // Keep cached flags for pages that haven't arrived yet.
      for (const [id, flag] of flags) s.flags.set(id, flag);
      render();
      if (!page.offset || offsets.has(page.offset)) throw Error('更新分页不完整');
      offsets.add(page.offset);
      await pause(400);
      page = await api(s, base + 'uplist', { offset: page.offset, platform: 'web' });
    }
  }

  async function recent(s) {
    let offset = '';
    for (let page = 1; page <= 8; page++) {
      const data = await api(s, base + 'feed/all', {
        type: 'all', platform: 'web', timezone_offset: new Date().getTimezoneOffset(), page,
        ...(offset ? { offset } : {})
      });
      let oldest = Infinity;
      for (const item of data.items || []) {
        const author = item.modules?.module_author;
        const id = String(author?.mid), ts = Number(author?.pub_ts);
        // The feed can arrive before the corresponding page of follows.
        if (!(ts > 0) || !/^\d+$/.test(id)) continue;
        oldest = Math.min(oldest, ts);
        if (ts >= s.start) s.latest.set(id, Math.max(ts, s.latest.get(id) || 0));
      }
      render();
      if (!data.has_more || !data.offset || offset === data.offset || oldest < s.since) break;
      offset = data.offset;
      await pause(450);
    }
    s.since = Math.floor(s.at / 1000) - 60;
  }

  async function refresh(s, force = false) {
    if (!s || s.busy) return;
    s.busy = true;
    s.at = Date.now();
    $('#info').textContent = '';
    render();
    const errors = [];
    async function run(fn, message) {
      try { await fn(s); } catch { errors.push(message); }
    }
    const jobs = [run(portal, '网页红点获取失败'), run(recent, '近期动态获取失败')];
    if (force || !s.loaded || Date.now() - s.loaded > 1800000)
      jobs.push(run(following, '关注列表未完整加载'));
    await Promise.all(jobs);
    if (session !== s) return;
    if (s.dirty) {
      chrome.storage.local.set({ [s.key]: s.read });
      s.dirty = false;
    }
    if (s.loaded) {
      for (const id of s.latest.keys()) if (!s.people.has(id)) s.latest.delete(id);
      chrome.storage.local.set({ [s.cache]: Object.fromEntries(s.latest) });
    }
    s.busy = false;
    s.error = errors.length > 0;
    $('#info').textContent = errors.length ? errors.join('，') + '，请稍后刷新' : '网页红点 + 近期动态（最多 8 页）';
    render();
  }

  function sync() {
    const bar = enabled && location.pathname === '/' && document.querySelector('.bili-dyn-up-list');
    const viewport = bar && bar.querySelector('.bili-dyn-up-list__window');
    const uid = viewport && account();
    if (session && (uid !== session.uid || session.bar !== bar)) {
      session.controller.abort();
      session.bar.dispatchEvent(new CustomEvent('btf:up-list', { bubbles:true }));
      session.bar.classList.remove('btf-follow-bar','btf-open');
      delete session.bar.dataset.count;
      session = null;
      host.remove();
    }
    if (!uid) return;
    if (session?.retry) render();
    if (!session) {
      onlyNew = false;
      search.value = '';
      const start = now() - 86400;
      expanded = false;
      const s = session = { uid, bar, viewport, limit:60, start, since: start, key: 'btfRead:' + uid, read: {}, busy: true,
        people: new Map(), flags: new Map(), latest: new Map(), controller: new AbortController() };
      render();
      bind(s);
      s.cache = 'btfLatest:' + uid;
      s.listKey = 'btfFollowing:' + uid;
      s.flagsKey = 'btfFlags:' + uid;
      chrome.storage.local.get({ [s.key]: {}, [s.cache]: {}, [s.listKey]: null, [s.flagsKey]: {} }, data => {
        if (session !== s) return;
        s.read = data[s.key];
        s.latest = new Map(Object.entries(data[s.cache]));
        s.flags = new Map(Object.entries(data[s.flagsKey]));
        const saved = data[s.listKey];
        if (Array.isArray(saved?.people) && saved.loaded > 0) {
          s.people = new Map(saved.people.map(user => [user.id, user]));
          s.loaded = saved.loaded;
        }
        s.busy = false;
        refresh(s);
      });
    } else if (!document.hidden && Date.now() - session.at > 180000) refresh(session);
  }

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'sync' && changes.btfEnabled) {
      enabled = changes.btfEnabled.newValue !== false;
      sync();
    }
    if (area === 'local' && changes[session?.key]) {
      session.read = changes[session.key].newValue || {};
      render();
    }
  });
  chrome.storage.sync.get({ btfEnabled: true }, data => {
    enabled = data.btfEnabled;
    sync();
    // The site mounts the avatar bar asynchronously after document_idle.
    if (enabled && !session && location.pathname === '/') {
      const observer = new MutationObserver(() => {
        sync();
        if (session || !enabled) observer.disconnect();
      });
      observer.observe(document.body, {childList:true, subtree:true});
      setTimeout(() => observer.disconnect(), 10000);
    }
    setInterval(sync, 2000);
    document.addEventListener('visibilitychange', sync);
  });
})();

