(() => {
  'use strict';

  const Config = globalThis.BTFConfig;
  const Matcher = globalThis.BTFMatcher;
  const Shared = globalThis.BTFSharedState;
  const { SYNC_KEYS, LOCAL_KEYS, UID_NAME } = Config;
  const SHARED_SYNC_KEYS = new Set([
    SYNC_KEYS.titleKeywords, SYNC_KEYS.upKeywords, SYNC_KEYS.categoryKeywords,
    SYNC_KEYS.tagKeywords, SYNC_KEYS.specialTypes
  ]);
  const QUALITY_TEXT = {
    loose: '宽松：质量分低于30时隐藏，只处理非常明显的低质视频。',
    standard: '标准：质量分低于42时隐藏，综合投币、收藏、点赞和重复推荐。',
    strict: '严格：质量分低于52时隐藏，首页会明显减少。'
  };

  const state = {
    ...Config.readSettings({}, {}).settings,
    currentRecords: [],
    history: [],
    recordMode: 'current',
    listMode: 'ups',
    activeTab: null,
    pageState: null,
    adState: null
  };

  let statusTimer = 0;
  const editors = {};
  let sharedDirectoryHandle = null;
  let sharedReady = false;
  let sharedWriteTimer = 0;
  let sharedWriteChain = Promise.resolve();
  let subtitlePanel = null;

  const $ = (selector) => document.querySelector(selector);
  const pageStatus = $('#page-status');
  const saveStatus = $('#save-status');
  const recordList = $('#record-list');
  const upList = $('#up-list');
  const upSearch = $('#up-search');
  const videoList = $('#video-list');
  const videoSearch = $('#video-search');
  const blockInput = $('#block-input');
  const videoInput = $('#video-input');
  const importButton = $('#import-blacklist');
  const importStatus = $('#import-status');
  const sharedIndicator = $('#shared-state-indicator');
  const sharedDetail = $('#shared-state-detail');
  const openSharedSettingsButton = $('#open-shared-settings');
  const refreshSharedStateButton = $('#refresh-shared-state');

  // ---------- helpers ----------

  function storageGet(area, defaults) {
    return new Promise((resolve) => chrome.storage[area].get(defaults, resolve));
  }

  function storageSet(area, values) {
    return new Promise((resolve, reject) => {
      chrome.storage[area].set(values, () => {
        if (chrome.runtime.lastError) {
          reject(new Error(chrome.runtime.lastError.message));
          return;
        }
        resolve();
      });
    });
  }

  function setStatus(message, isError = false) {
    clearTimeout(statusTimer);
    saveStatus.textContent = message;
    saveStatus.classList.toggle('error', isError);
    if (message) {
      statusTimer = setTimeout(() => {
        saveStatus.textContent = '';
        saveStatus.classList.remove('error');
      }, 2600);
    }
  }

  function createElement(tag, className, text) {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (text !== undefined) element.textContent = text;
    return element;
  }

  function formatTime(timestamp) {
    if (!timestamp) return '';
    return new Intl.DateTimeFormat('zh-CN', {
      month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit'
    }).format(new Date(timestamp));
  }

  // ---------- blocklist order ----------

  function blockedOrderKey(entry) {
    const uid = String(entry?.uid || '').trim();
    if (uid) return `uid:${uid}`;
    const name = String(entry?.name || '').trim().toLocaleLowerCase();
    return name ? `name:${name}` : '';
  }

  function touchBlockedOrder(entries) {
    const touched = (Array.isArray(entries) ? entries : [entries]).map(blockedOrderKey).filter(Boolean);
    const touchedSet = new Set(touched);
    state.blockedOrder = Config.normalizeBlockedOrder([
      ...touched,
      ...state.blockedOrder.filter((key) => !touchedSet.has(key))
    ]);
  }

  function removeFromBlockedOrder(entry) {
    const key = blockedOrderKey(entry);
    state.blockedOrder = state.blockedOrder.filter((item) => item !== key);
  }

  // ---------- shared state file ----------

  function sharedSettingsSnapshot() {
    return Shared.normalizeSettings({
      titleKeywords: state.titleKeywords,
      upKeywords: state.upKeywords,
      categoryKeywords: state.categoryKeywords,
      tagKeywords: state.tagKeywords,
      specialTypes: state.specialTypes,
      blockedUpNames: state.blockedUpNames,
      blockedUps: state.blockedUps,
      blockedOrder: state.blockedOrder,
      blockedVideos: state.blockedVideos
    });
  }

  async function getSharedMeta() {
    const data = await storageGet('local', { [LOCAL_KEYS.sharedMeta]: { lastRevision: null, dirty: false } });
    const meta = data[LOCAL_KEYS.sharedMeta];
    return meta && typeof meta === 'object'
      ? { lastRevision: meta.lastRevision ?? null, dirty: meta.dirty === true, base: meta.base || null }
      : { lastRevision: null, dirty: false, base: null };
  }

  function setSharedMeta(meta) {
    return storageSet('local', { [LOCAL_KEYS.sharedMeta]: meta });
  }

  function renderSharedState(status, detail, folderName = '') {
    const connected = status === 'connected';
    const warning = status === 'warning';
    sharedIndicator.textContent = connected ? '已连接' : warning ? '需授权' : status === 'busy' ? '更新中' : '未连接';
    sharedIndicator.classList.toggle('connected', connected);
    sharedIndicator.classList.toggle('warning', warning);
    sharedDetail.textContent = detail;
    openSharedSettingsButton.textContent = warning ? '完成长期授权' : '共享文件设置';
    refreshSharedStateButton.disabled = !connected;
    if (connected && folderName) {
      sharedDetail.textContent = `${folderName}\\${Shared.FILE_NAME} · 规则变更会自动写入`;
    }
  }

  function refreshEditorsFromState() {
    editors.title?.setValues(state.titleKeywords);
    editors.up?.setValues(state.upKeywords);
    editors.category?.setValues(state.categoryKeywords);
    editors.tag?.setValues(state.tagKeywords);
    editors.special?.setValues(state.specialTypes);
    renderLists();
  }

  async function applySharedSettings(settings) {
    const next = Shared.normalizeSettings(settings);
    Object.assign(state, next);
    const writes = Config.sharedStorageWrites(next);
    await Promise.all([storageSet('sync', writes.sync), storageSet('local', writes.local)]);
    refreshEditorsFromState();
  }

  async function mergeSharedState(forceMerge = false) {
    if (!sharedDirectoryHandle) return;
    renderSharedState('busy', '正在读取并合并共享状态……');
    const remote = await Shared.read(sharedDirectoryHandle);
    const meta = await getSharedMeta();
    const local = sharedSettingsSnapshot();
    let envelope = remote;
    if (forceMerge || meta.lastRevision === null || meta.dirty || remote.revision === 0) {
      const next = Shared.mergeForSync(meta, local, remote);
      envelope = await Shared.write(sharedDirectoryHandle, next, remote.revision);
      await applySharedSettings(next);
    } else if (remote.revision !== meta.lastRevision) {
      await applySharedSettings(remote.settings);
    }
    await setSharedMeta({ lastRevision: envelope.revision, dirty: false, base: envelope.settings });
    sharedReady = true;
    renderSharedState('connected', '', sharedDirectoryHandle.name);
  }

  async function initializeSharedState() {
    try {
      sharedDirectoryHandle = await Shared.getStoredDirectory();
      if (!sharedDirectoryHandle) {
        renderSharedState('disconnected', '可选：在设置页选择共享文件夹，让 Chrome 与 Edge 同步规则。');
        return;
      }
      if (!await Shared.verifyPermission(sharedDirectoryHandle, false)) {
        renderSharedState('warning', '文件夹入口已保存；请到共享文件设置中完成长期授权。');
        return;
      }
      await mergeSharedState(false);
    } catch (error) {
      sharedReady = false;
      renderSharedState('warning', error.message);
    }
  }

  function openSharedSettings() {
    chrome.runtime.openOptionsPage();
  }

  async function refreshSharedStateNow() {
    try {
      if (!sharedDirectoryHandle) {
        openSharedSettings();
        return;
      }
      if (!await Shared.verifyPermission(sharedDirectoryHandle, false)) {
        renderSharedState('warning', '请先在共享文件设置中完成长期授权。');
        openSharedSettings();
        return;
      }
      await mergeSharedState(true);
      setStatus('已读取共享文件并与当前规则合并');
    } catch (error) {
      if (error?.name !== 'AbortError') {
        renderSharedState('warning', error.message);
        setStatus(`更新失败：${error.message}`, true);
      }
    }
  }

  async function flushSharedState() {
    if (!sharedDirectoryHandle || !sharedReady) {
      if (sharedDirectoryHandle) {
        const meta = await getSharedMeta();
        await setSharedMeta({ ...meta, dirty: true });
      }
      return;
    }
    const meta = await getSharedMeta();
    const remote = await Shared.read(sharedDirectoryHandle);
    let next = sharedSettingsSnapshot();
    if (meta.lastRevision !== null && remote.revision !== meta.lastRevision) {
      next = Shared.mergeForSync(meta, next, remote);
      await applySharedSettings(next);
    }
    const envelope = await Shared.write(sharedDirectoryHandle, next, remote.revision);
    await setSharedMeta({ lastRevision: envelope.revision, dirty: false, base: envelope.settings });
    renderSharedState('connected', '', sharedDirectoryHandle.name);
  }

  function queueSharedWrite() {
    getSharedMeta().then((meta) => setSharedMeta({ ...meta, dirty: true })).catch(() => {});
    clearTimeout(sharedWriteTimer);
    sharedWriteTimer = setTimeout(() => {
      sharedWriteChain = sharedWriteChain.then(flushSharedState).catch((error) => {
        sharedReady = false;
        renderSharedState('warning', `写入失败：${error.message}`);
        setStatus(`共享文件写入失败：${error.message}`, true);
      });
    }, 450);
  }

  async function saveSync(key, value, message = '') {
    try {
      await storageSet('sync', { [key]: value });
      if (SHARED_SYNC_KEYS.has(key)) queueSharedWrite();
      setStatus(message || (Array.isArray(value) ? `已保存，共 ${value.length} 项` : '设置已保存'));
    } catch (error) {
      setStatus(`保存失败：${error.message}`, true);
    }
  }

  // ---------- tabs ----------

  function activateTab(name) {
    document.querySelectorAll('.tab').forEach((item) => item.classList.toggle('active', item.dataset.tab === name));
    document.querySelectorAll('.panel').forEach((panel) => panel.classList.toggle('active', panel.id === `panel-${name}`));
    if (name === 'records') refreshRecordData();
    if (name === 'subtitle') subtitlePanel?.onActivated();
  }

  function setupTabs() {
    document.querySelectorAll('.tab').forEach((tab) => {
      tab.addEventListener('click', () => activateTab(tab.dataset.tab));
    });
    document.querySelectorAll('[data-record-mode]').forEach((segment) => {
      segment.addEventListener('click', () => {
        state.recordMode = segment.dataset.recordMode;
        document.querySelectorAll('[data-record-mode]').forEach((item) => item.classList.toggle('active', item === segment));
        renderRecords();
      });
    });
    document.querySelectorAll('[data-list-mode]').forEach((segment) => {
      segment.addEventListener('click', () => {
        state.listMode = segment.dataset.listMode;
        document.querySelectorAll('[data-list-mode]').forEach((item) => item.classList.toggle('active', item === segment));
        $('#list-ups').hidden = state.listMode !== 'ups';
        $('#list-videos').hidden = state.listMode !== 'videos';
      });
    });
  }

  // ---------- current page ----------

  function sendTabMessage(message) {
    return new Promise((resolve) => {
      if (!state.activeTab?.id) {
        resolve(null);
        return;
      }
      chrome.tabs.sendMessage(state.activeTab.id, message, (response) => {
        if (chrome.runtime.lastError) {
          resolve(null);
          return;
        }
        resolve(response || null);
      });
    });
  }

  function isBilibiliUrl(url) {
    try {
      const host = new URL(url).hostname;
      return host === 'bilibili.com' || host.endsWith('.bilibili.com');
    } catch {
      return false;
    }
  }

  async function getActiveTab() {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    return tab || null;
  }

  async function loadCurrentPage() {
    const tab = await getActiveTab();
    state.activeTab = tab;
    if (!tab?.id || !isBilibiliUrl(tab.url)) {
      state.pageState = null;
      state.adState = null;
      state.currentRecords = [];
      renderPageSummary();
      renderRecords();
      return;
    }
    const [pageState, adState] = await Promise.all([
      sendTabMessage({ type: 'BTF_GET_STATE' }),
      sendTabMessage({ type: 'BTF_GET_AD_STATE' })
    ]);
    state.pageState = pageState?.active ? pageState : null;
    state.adState = adState?.active ? adState : null;
    state.currentRecords = state.enabled && Array.isArray(pageState?.records) ? pageState.records : [];
    renderPageSummary();
    renderRecords();
  }

  function renderPageSummary() {
    const tab = state.activeTab;
    const onBilibili = tab && isBilibiliUrl(tab.url);
    const ads = state.adState;
    const page = state.pageState;
    const adCount = ads ? Number(ads.hiddenCards || 0) + Number(ads.removedFromFeed || 0) : null;
    $('#stat-hidden').textContent = page ? String(state.currentRecords.length) : '—';
    $('#stat-ads').textContent = adCount === null ? '—' : String(adCount);
    $('#stat-blocked').textContent = String(blocklistCount() + state.blockedVideos.length);
    let text;
    let detail;
    if (!state.enabled) {
      text = '总开关已关闭，规则已保留';
      detail = '广告与视频均正常显示。';
    } else if (!onBilibili) {
      text = '打开 B 站页面后开始净化';
      detail = '支持首页、播放页、搜索、热门、动态和个人空间。';
    } else if (!ads && !page) {
      text = '请刷新当前 B 站页面以启用插件';
      detail = '插件更新或刚安装后，已打开的页面需要刷新一次。';
    } else {
      text = page ? `${page.pageLabel}：已隐藏 ${state.currentRecords.length} 个视频` : '页面广告净化中';
      detail = page && !page.enabled
        ? `“${page.pageLabel}”不在生效范围内，可在“规则 → 生效范围”开启。`
        : `本页拦截广告 ${adCount ?? 0} 处${ads?.removedFromFeed ? `（其中 ${ads.removedFromFeed} 条在推荐数据中直接剔除）` : ''}。`;
    }
    pageStatus.textContent = text;
    $('#page-detail').textContent = detail;
  }

  async function refreshRecordData() {
    const data = await storageGet('local', { [LOCAL_KEYS.history]: [] });
    state.history = Array.isArray(data[LOCAL_KEYS.history]) ? data[LOCAL_KEYS.history] : [];
    await loadCurrentPage();
  }

  // ---------- ad options ----------

  function renderAdOptions() {
    const container = $('#ad-options');
    $('#ads-enabled').checked = state.adsEnabled;
    container.classList.toggle('disabled', !state.adsEnabled || !state.enabled);
    if (!container.childElementCount) {
      Config.AD_CATEGORIES.forEach((category) => {
        const row = createElement('label', 'option-row');
        const text = createElement('span');
        text.append(createElement('b', '', category.label), createElement('small', '', category.hint));
        const toggle = createElement('span', 'switch small');
        const input = createElement('input');
        input.type = 'checkbox';
        input.dataset.adOption = category.id;
        input.addEventListener('change', async () => {
          state.adOptions = { ...state.adOptions, [category.id]: input.checked };
          await saveSync(SYNC_KEYS.adOptions, state.adOptions, `${category.label}：${input.checked ? '已开启' : '已关闭'}`);
          setTimeout(loadCurrentPage, 300);
        });
        toggle.append(input, createElement('span'));
        row.append(text, toggle);
        container.append(row);
      });
    }
    container.querySelectorAll('[data-ad-option]').forEach((input) => {
      input.checked = Boolean(state.adOptions[input.dataset.adOption]);
    });
  }

  // ---------- rules ----------

  function renderQualityControls() {
    $('#quality-enabled').checked = state.qualityEnabled;
    $('.quality-modes').classList.toggle('disabled', !state.qualityEnabled);
    document.querySelectorAll('[data-quality-mode]').forEach((button) => {
      button.classList.toggle('active', button.dataset.qualityMode === state.qualityMode);
    });
    $('#quality-description').textContent = state.qualityEnabled
      ? QUALITY_TEXT[state.qualityMode]
      : '质量过滤已关闭，关键词、名单、时长、特殊类型、分区和标签规则仍然生效。';
  }

  function renderVideoFilter() {
    const filter = state.videoFilter;
    $('#min-duration').value = filter.minDuration ? String(filter.minDuration) : '';
    $('#max-duration').value = filter.maxDuration ? String(Math.round(filter.maxDuration / 60)) : '';
    $('#min-views').value = filter.minViews ? String(filter.minViews) : '';
    ['#min-duration', '#max-duration', '#min-views'].forEach((id) => { $(id).placeholder = '0（不限）'; });
  }

  async function saveVideoFilter(next, message) {
    state.videoFilter = Config.normalizeVideoFilter(next);
    renderVideoFilter();
    await saveSync(SYNC_KEYS.videoFilter, state.videoFilter, message || '时长与播放量设置已保存');
  }

  function readVideoFilterInputs() {
    return {
      minDuration: Number($('#min-duration').value || 0),
      maxDuration: Number($('#max-duration').value || 0) * 60,
      minViews: Number($('#min-views').value || 0)
    };
  }

  function renderScope() {
    document.querySelectorAll('[data-scope]').forEach((input) => {
      input.checked = state.filterScope[input.dataset.scope] !== false;
    });
  }

  function renderEnabledControl() {
    $('#filter-enabled').checked = state.enabled;
    $('#filter-enabled-label').textContent = state.enabled ? '已开启' : '已关闭';
    document.body.classList.toggle('master-off', !state.enabled);
    renderAdOptions();
  }

  function keywordValidator(value) {
    return Matcher.isValidKeyword(value) ? '' : `“${value}”不是有效的正则表达式`;
  }

  function setupEditors() {
    const deps = { storageGet, storageSet, setStatus, createElement, normalizeList: Config.normalizeList, validate: keywordValidator };
    const make = (name, rootId, countId, key, values) => {
      editors[name] = new globalThis.BTFTagEditor($(rootId), values, $(countId), (next) => {
        state[key] = next;
        saveSync(SYNC_KEYS[key], next);
      }, deps);
    };
    make('title', '#title-editor', '#title-keyword-count', 'titleKeywords', state.titleKeywords);
    make('up', '#up-editor', '#up-keyword-count', 'upKeywords', state.upKeywords);
    make('category', '#category-editor', '#category-keyword-count', 'categoryKeywords', state.categoryKeywords);
    make('tag', '#tag-editor', '#tag-keyword-count', 'tagKeywords', state.tagKeywords);
    make('special', '#special-type-editor', '#special-type-count', 'specialTypes', state.specialTypes);
  }

  // ---------- UP blocklist ----------

  function blocklistCount() {
    const uidNames = new Set(state.blockedUps
      .map((item) => String(item.name || '').trim().toLocaleLowerCase())
      .filter((name) => name && !UID_NAME.test(name)));
    return state.blockedUps.length + state.blockedUpNames.filter((name) => !uidNames.has(name.toLocaleLowerCase())).length;
  }

  function isUpBlocked(record) {
    if (record.upUid && state.blockedUps.some((item) => String(item.uid) === String(record.upUid))) return true;
    // Names stored with a UID only stand in when this record has no UID;
    // otherwise another UP who later takes the same name would match.
    const names = [
      ...state.blockedUpNames,
      ...(record.upUid ? [] : state.blockedUps.map((item) => item.name).filter((name) => name && !UID_NAME.test(name)))
    ];
    const target = String(record.upName || '').toLocaleLowerCase();
    return names.some((name) => name.toLocaleLowerCase() === target);
  }

  function isVideoBlocked(record) {
    return Boolean(record.bvid && state.blockedVideos.some((item) => item.bvid === record.bvid));
  }

  async function saveBlocklist(message = '') {
    try {
      await storageSet('local', {
        [LOCAL_KEYS.blockedUpNames]: state.blockedUpNames,
        [LOCAL_KEYS.blockedUps]: state.blockedUps,
        [LOCAL_KEYS.blockedOrder]: state.blockedOrder
      });
      queueSharedWrite();
      renderLists();
      renderRecords();
      setStatus(message || `屏蔽名单已保存，共 ${blocklistCount()} 项`);
    } catch (error) {
      setStatus(`保存失败：${error.message}`, true);
    }
  }

  async function saveVideoBlocklist(message) {
    try {
      await storageSet('local', { [LOCAL_KEYS.blockedVideos]: state.blockedVideos });
      queueSharedWrite();
      renderLists();
      renderRecords();
      setStatus(message);
    } catch (error) {
      setStatus(`保存失败：${error.message}`, true);
    }
  }

  async function blockRecordUp(record) {
    if (record.upUid) {
      const upName = record.upName && record.upName !== '未读取到UP名称' ? record.upName : `UID ${record.upUid}`;
      state.blockedUps = [
        { uid: String(record.upUid), name: upName, source: 'manual' },
        ...state.blockedUps.filter((item) => String(item.uid) !== String(record.upUid))
      ];
      state.blockedUpNames = state.blockedUpNames.filter((name) => name.toLocaleLowerCase() !== upName.toLocaleLowerCase());
      touchBlockedOrder({ uid: record.upUid });
    } else if (record.upName && record.upName !== '未读取到UP名称') {
      state.blockedUpNames = Config.normalizeList([record.upName, ...state.blockedUpNames]);
      touchBlockedOrder({ name: record.upName });
    }
    await saveBlocklist('已加入屏蔽名单');
  }

  async function blockRecordVideo(record) {
    if (!record.bvid) return;
    state.blockedVideos = [
      { bvid: record.bvid, title: record.title, upName: record.upName, addedAt: Date.now() },
      ...state.blockedVideos.filter((item) => item.bvid !== record.bvid)
    ];
    await saveVideoBlocklist('已屏蔽该视频');
  }

  function parseBlockEntry(value) {
    const text = String(value || '').trim();
    if (!text) return null;
    const linkUid = text.match(/space\.bilibili\.com\/(\d+)/i)?.[1];
    if (linkUid) return { type: 'uid', uid: linkUid, name: `UID ${linkUid}` };
    const namedUid = text.match(/^(.+?)\s*[|｜]\s*(?:UID\s*[:：]?\s*)?(\d+)$/i);
    if (namedUid) return { type: 'uid', uid: namedUid[2], name: namedUid[1].trim() || `UID ${namedUid[2]}` };
    const directUid = text.match(/^(?:UID\s*[:：]?\s*)?(\d+)$/i)?.[1];
    if (directUid) return { type: 'uid', uid: directUid, name: `UID ${directUid}` };
    return { type: 'name', name: text };
  }

  async function fetchApi(url) {
    const response = await fetch(url, { credentials: 'include' });
    if (!response.ok) return null;
    const result = await response.json();
    return result.code === 0 ? result.data : null;
  }

  async function resolveUpName(uid) {
    try {
      return String((await fetchApi(`https://api.bilibili.com/x/web-interface/card?mid=${encodeURIComponent(uid)}`))?.card?.name || '').trim();
    } catch {
      return '';
    }
  }

  async function addBlockEntry() {
    const entries = blockInput.value.split(/\r?\n/).map(parseBlockEntry).filter(Boolean);
    if (!entries.length) {
      setStatus('请输入UP名称、UID或空间链接', true);
      return;
    }
    for (const entry of entries) {
      if (entry.type === 'uid') {
        const existing = state.blockedUps.find((item) => String(item.uid) === entry.uid);
        let { name } = entry;
        if (UID_NAME.test(name)) {
          name = existing?.name && !UID_NAME.test(existing.name) ? existing.name : await resolveUpName(entry.uid) || name;
        }
        state.blockedUps = [
          { uid: entry.uid, name, source: existing?.source === 'official' ? 'official' : 'manual' },
          ...state.blockedUps.filter((item) => String(item.uid) !== entry.uid)
        ];
        if (name && !UID_NAME.test(name)) {
          state.blockedUpNames = state.blockedUpNames.filter((item) => item.toLocaleLowerCase() !== name.toLocaleLowerCase());
        }
        touchBlockedOrder({ uid: entry.uid });
      } else {
        const coveredByUid = state.blockedUps.find((item) => String(item.name || '').toLocaleLowerCase() === entry.name.toLocaleLowerCase());
        if (coveredByUid) {
          touchBlockedOrder({ uid: coveredByUid.uid });
        } else {
          state.blockedUpNames = Config.normalizeList([entry.name, ...state.blockedUpNames]);
          touchBlockedOrder({ name: entry.name });
        }
      }
    }
    blockInput.value = '';
    await saveBlocklist(`已添加 ${entries.length} 项屏蔽条件`);
  }

  async function addVideoEntry() {
    const values = videoInput.value.split(/[\s,，]+/).map(Config.normalizeBvid).filter(Boolean);
    if (!values.length) {
      setStatus('请输入BV号或视频链接', true);
      return;
    }
    videoInput.disabled = true;
    try {
      for (const bvid of values) {
        const existing = state.blockedVideos.find((item) => item.bvid === bvid);
        let title = existing?.title || '';
        let upName = existing?.upName || '';
        if (!title) {
          try {
            const data = await fetchApi(`https://api.bilibili.com/x/web-interface/view?bvid=${encodeURIComponent(bvid)}`);
            title = String(data?.title || '');
            upName = String(data?.owner?.name || '');
          } catch {
            // Title is optional; the BV id alone is enough to block.
          }
        }
        state.blockedVideos = [
          { bvid, title, upName, addedAt: Date.now() },
          ...state.blockedVideos.filter((item) => item.bvid !== bvid)
        ];
      }
      videoInput.value = '';
      await saveVideoBlocklist(`已屏蔽 ${values.length} 个视频`);
    } finally {
      videoInput.disabled = false;
    }
  }

  function renderUpList() {
    const query = upSearch.value.trim().toLocaleLowerCase();
    const uidNames = new Set(state.blockedUps
      .map((item) => String(item.name || '').trim().toLocaleLowerCase())
      .filter((name) => name && !UID_NAME.test(name)));
    const manualNames = state.blockedUpNames
      .filter((name) => !uidNames.has(name.toLocaleLowerCase()))
      .map((name) => ({ type: 'name', name, uid: '', source: 'manual' }));
    const uidEntries = state.blockedUps
      .map((item) => ({ ...item, type: 'uid' }))
      .sort((a, b) => Number(a.source === 'official') - Number(b.source === 'official'));
    const orderIndex = new Map(state.blockedOrder.map((key, index) => [key, index]));
    const allItems = [...manualNames, ...uidEntries]
      .map((item, fallbackIndex) => ({ item, fallbackIndex }))
      .sort((a, b) => {
        const aIndex = orderIndex.get(blockedOrderKey(a.item));
        const bIndex = orderIndex.get(blockedOrderKey(b.item));
        if (aIndex !== undefined || bIndex !== undefined) {
          return (aIndex ?? Number.MAX_SAFE_INTEGER) - (bIndex ?? Number.MAX_SAFE_INTEGER);
        }
        return a.fallbackIndex - b.fallbackIndex;
      })
      .map(({ item }) => item);
    const items = allItems.filter((item) => !query
      || String(item.uid || '').includes(query)
      || String(item.name || '').toLocaleLowerCase().includes(query));
    $('#block-count').textContent = String(allItems.length);
    upList.replaceChildren();
    if (!items.length) {
      upList.append(createElement('div', 'empty-state', allItems.length ? '没有匹配的屏蔽项' : '屏蔽名单为空'));
      return;
    }
    const fragment = document.createDocumentFragment();
    items.forEach((up) => {
      const row = createElement('div', 'up-item');
      row.append(createElement('strong', '', up.name || `UID ${up.uid}`));
      const meta = createElement('div', 'up-meta', up.uid ? `UID ${up.uid}` : '按完整名称精确屏蔽');
      meta.append(createElement('span', 'source-badge', up.source === 'official' ? 'B站拉黑' : up.uid ? '名称 + UID' : '仅名称'));
      row.append(meta);
      const remove = createElement('button', 'delete-up', '×');
      remove.type = 'button';
      remove.title = '从屏蔽名单移除';
      remove.addEventListener('click', async () => {
        if (up.type === 'uid') {
          state.blockedUps = state.blockedUps.filter((item) => String(item.uid) !== String(up.uid));
          state.blockedUpNames = state.blockedUpNames.filter((name) => name.toLocaleLowerCase() !== String(up.name || '').toLocaleLowerCase());
        } else {
          state.blockedUpNames = state.blockedUpNames.filter((name) => name !== up.name);
        }
        removeFromBlockedOrder(up);
        await saveBlocklist('已从屏蔽名单移除');
      });
      row.append(remove);
      fragment.append(row);
    });
    upList.append(fragment);
  }

  function renderVideoList() {
    const query = videoSearch.value.trim().toLocaleLowerCase();
    const all = [...state.blockedVideos].sort((a, b) => Number(b.addedAt || 0) - Number(a.addedAt || 0));
    const items = all.filter((item) => !query
      || item.bvid.toLocaleLowerCase().includes(query)
      || item.title.toLocaleLowerCase().includes(query)
      || item.upName.toLocaleLowerCase().includes(query));
    $('#video-count').textContent = String(all.length);
    videoList.replaceChildren();
    if (!items.length) {
      videoList.append(createElement('div', 'empty-state', all.length ? '没有匹配的视频' : '还没有屏蔽视频。可在首页封面上点“屏蔽视频”，或在上方粘贴 BV 号。'));
      return;
    }
    const fragment = document.createDocumentFragment();
    items.forEach((video) => {
      const row = createElement('div', 'up-item');
      const title = createElement('a', 'video-link', video.title || video.bvid);
      title.href = `https://www.bilibili.com/video/${video.bvid}/`;
      title.target = '_blank';
      title.rel = 'noreferrer';
      row.append(title);
      row.append(createElement('div', 'up-meta', [video.upName, video.bvid, video.addedAt ? formatTime(video.addedAt) : ''].filter(Boolean).join(' · ')));
      const remove = createElement('button', 'delete-up', '×');
      remove.type = 'button';
      remove.title = '取消屏蔽';
      remove.addEventListener('click', async () => {
        state.blockedVideos = state.blockedVideos.filter((item) => item.bvid !== video.bvid);
        await saveVideoBlocklist('已取消屏蔽该视频');
      });
      row.append(remove);
      fragment.append(row);
    });
    videoList.append(fragment);
  }

  function renderLists() {
    renderUpList();
    renderVideoList();
    $('#stat-blocked').textContent = String(blocklistCount() + state.blockedVideos.length);
  }

  async function importOfficialBlacklist() {
    importButton.disabled = true;
    importStatus.textContent = '正在读取……';
    try {
      const imported = [];
      const pageSize = 50;
      for (let page = 1; page <= 100; page += 1) {
        const response = await fetch(`https://api.bilibili.com/x/relation/blacks?pn=${page}&ps=${pageSize}&re_version=0`, { credentials: 'include' });
        if (!response.ok) throw new Error(`请求失败（${response.status}）`);
        const result = await response.json();
        if (result.code === -101) throw new Error('请先登录B站账号');
        if (result.code !== 0 || !result.data) throw new Error(result.message || `接口返回错误 ${result.code}`);
        const list = Array.isArray(result.data.list) ? result.data.list : [];
        list.forEach((item) => {
          if (item.mid) imported.push({ uid: String(item.mid), name: item.uname || `UID ${item.mid}`, source: 'official' });
        });
        const total = Number(result.data.total || 0);
        if (!list.length || list.length < pageSize || (total > 0 && imported.length >= total)) break;
      }
      const existingUids = new Set(state.blockedUps.map((item) => String(item.uid)));
      const newlyImported = imported.filter((item) => !existingUids.has(String(item.uid)));
      const merged = new Map();
      state.blockedUps.filter((item) => item.source !== 'official').forEach((item) => merged.set(String(item.uid), item));
      imported.forEach((item) => {
        if (!merged.has(String(item.uid))) merged.set(String(item.uid), item);
      });
      state.blockedUps = [...merged.values()];
      if (newlyImported.length) touchBlockedOrder(newlyImported);
      await saveBlocklist(`已同步 ${imported.length} 人`);
      importStatus.textContent = `已同步 ${imported.length} 人`;
    } catch (error) {
      importStatus.textContent = error.message;
      setStatus(`同步失败：${error.message}`, true);
    } finally {
      importButton.disabled = false;
    }
  }

  // ---------- records ----------

  function createRecordItem(record) {
    const item = createElement('article', 'record-item');
    if (record.cover) {
      const image = createElement('img', 'record-cover');
      image.src = record.cover;
      image.alt = '';
      image.referrerPolicy = 'no-referrer';
      item.append(image);
    } else {
      item.append(createElement('div', 'record-cover'));
    }
    const info = createElement('div', 'record-info');
    info.append(
      createElement('p', 'record-title', record.title),
      createElement('p', 'record-up', `${record.upName}${record.upUid ? ` · UID ${record.upUid}` : ''}`)
    );
    if (state.recordMode === 'history') info.append(createElement('p', 'record-up', formatTime(record.matchedAt)));
    item.append(info);

    const reasons = createElement('div', 'reason-list');
    (record.reasons || []).forEach((reason) => reasons.append(createElement('span', `reason ${reason.type || ''}`, reason.label)));
    item.append(reasons);

    const actions = createElement('div', 'record-actions');
    if (record.url) {
      const open = createElement('a', '', '打开');
      open.href = record.url;
      open.target = '_blank';
      open.rel = 'noreferrer';
      actions.append(open);
    }
    if (state.recordMode === 'current') {
      const show = createElement('button', '', '本次显示');
      show.type = 'button';
      show.addEventListener('click', async () => {
        const response = await sendTabMessage({ type: 'BTF_SHOW_ONCE', id: record.id });
        if (response?.ok) {
          show.textContent = '已显示';
          show.disabled = true;
          setStatus('该视频已在当前页面恢复显示');
        }
      });
      actions.append(show);
    }
    if (record.bvid) {
      const blocked = isVideoBlocked(record);
      const blockVideo = createElement('button', '', blocked ? '视频已屏蔽' : '屏蔽视频');
      blockVideo.type = 'button';
      blockVideo.disabled = blocked;
      blockVideo.addEventListener('click', () => blockRecordVideo(record));
      actions.append(blockVideo);
    }
    const upBlocked = isUpBlocked(record);
    const blockUp = createElement('button', '', upBlocked ? 'UP已屏蔽' : '屏蔽UP');
    blockUp.type = 'button';
    blockUp.disabled = upBlocked;
    blockUp.addEventListener('click', () => blockRecordUp(record));
    actions.append(blockUp);
    item.append(actions);
    return item;
  }

  function renderRecords() {
    const records = state.recordMode === 'current' ? state.currentRecords : state.history;
    recordList.replaceChildren();
    if (!records.length) {
      let text = '最近还没有屏蔽记录。';
      if (state.recordMode === 'current') {
        text = !state.enabled ? '总开关已关闭，视频正常显示。'
          : state.pageState ? '当前页面没有被隐藏的视频。'
            : '当前页面不是首页、播放页、搜索或热门页，或需要刷新页面。';
      }
      recordList.append(createElement('div', 'empty-state', text));
      return;
    }
    globalThis.BTFRecordGroups.groupRecords(records).forEach((group) => {
      if (!group.records.length) return;
      const section = createElement('section', 'record-group');
      section.dataset.recordGroup = group.id;
      const heading = createElement('div', 'record-group-heading');
      heading.append(createElement('h2', '', group.title), createElement('span', 'count-pill', String(group.records.length)));
      section.append(heading, createElement('p', 'record-group-description', group.description));
      const list = createElement('div', 'record-list');
      group.records.forEach((record) => list.append(createRecordItem(record)));
      section.append(list);
      recordList.append(section);
    });
  }

  async function clearHistory() {
    state.history = [];
    await storageSet('local', { [LOCAL_KEYS.history]: [] });
    renderRecords();
    setStatus('屏蔽记录已清空');
  }

  // ---------- data & events ----------

  async function loadData() {
    const syncData = await storageGet('sync', Config.syncDefaults());
    const localData = await storageGet('local', { ...Config.localRuleDefaults(), [LOCAL_KEYS.history]: [] });
    const { settings, migrations } = Config.readSettings(syncData, localData);
    Object.assign(state, settings);
    state.history = Array.isArray(localData[LOCAL_KEYS.history]) ? localData[LOCAL_KEYS.history] : [];
    if (Object.keys(migrations).length) await storageSet('sync', migrations);
  }

  function bindActions() {
    $('#filter-enabled').addEventListener('change', async (event) => {
      const checkbox = event.target;
      checkbox.disabled = true;
      try {
        await storageSet('sync', { [SYNC_KEYS.enabled]: checkbox.checked });
        state.enabled = checkbox.checked;
        if (!state.enabled) state.currentRecords = [];
        renderEnabledControl();
        setTimeout(loadCurrentPage, 300);
        setStatus(state.enabled ? '已开启：广告与过滤规则生效' : '已关闭：页面恢复原样，规则保留');
      } catch (error) {
        renderEnabledControl();
        setStatus(`保存失败：${error.message}`, true);
      } finally {
        checkbox.disabled = false;
      }
    });
    $('#ads-enabled').addEventListener('change', async (event) => {
      state.adsEnabled = event.target.checked;
      renderAdOptions();
      await saveSync(SYNC_KEYS.adsEnabled, state.adsEnabled, state.adsEnabled ? '去广告已开启' : '去广告已关闭');
      setTimeout(loadCurrentPage, 300);
    });
    $('#quality-enabled').addEventListener('change', async (event) => {
      state.qualityEnabled = event.target.checked;
      renderQualityControls();
      await saveSync(SYNC_KEYS.qualityEnabled, state.qualityEnabled);
    });
    document.querySelectorAll('[data-quality-mode]').forEach((button) => {
      button.addEventListener('click', async () => {
        state.qualityMode = button.dataset.qualityMode;
        renderQualityControls();
        await saveSync(SYNC_KEYS.qualityMode, state.qualityMode);
      });
    });
    ['#min-duration', '#max-duration', '#min-views'].forEach((id) => {
      $(id).addEventListener('change', () => saveVideoFilter(readVideoFilterInputs()));
    });
    document.querySelectorAll('[data-preset-duration]').forEach((button) => {
      button.addEventListener('click', () => saveVideoFilter(
        { ...state.videoFilter, minDuration: Number(button.dataset.presetDuration) },
        `已屏蔽 ${button.dataset.presetDuration} 秒以内的视频`
      ));
    });
    document.querySelectorAll('[data-preset-views]').forEach((button) => {
      button.addEventListener('click', () => saveVideoFilter(
        { ...state.videoFilter, minViews: Number(button.dataset.presetViews) },
        `已屏蔽播放量低于 ${button.dataset.presetViews} 的视频`
      ));
    });
    $('[data-preset-clear]').addEventListener('click', () => saveVideoFilter({}, '时长与播放量不再限制'));
    document.querySelectorAll('[data-scope]').forEach((input) => {
      input.addEventListener('change', () => {
        state.filterScope = { ...state.filterScope, [input.dataset.scope]: input.checked };
        saveSync(SYNC_KEYS.filterScope, state.filterScope, '生效范围已保存');
      });
    });
    $('#add-block').addEventListener('click', addBlockEntry);
    blockInput.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && !event.isComposing) addBlockEntry();
    });
    blockInput.addEventListener('paste', (event) => {
      const text = event.clipboardData?.getData('text') || '';
      if (!text.includes('\n')) return;
      event.preventDefault();
      blockInput.value = text;
      addBlockEntry();
    });
    $('#add-video').addEventListener('click', addVideoEntry);
    videoInput.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && !event.isComposing) addVideoEntry();
    });
    importButton.addEventListener('click', importOfficialBlacklist);
    upSearch.addEventListener('input', renderUpList);
    videoSearch.addEventListener('input', renderVideoList);
    $('#clear-history').addEventListener('click', clearHistory);
    openSharedSettingsButton.addEventListener('click', openSharedSettings);
    refreshSharedStateButton.addEventListener('click', refreshSharedStateNow);

    chrome.runtime.onMessage.addListener((message, sender) => {
      if (message?.type !== 'BTF_STATE_CHANGED') return;
      if (state.activeTab?.id && sender.tab?.id && sender.tab.id !== state.activeTab.id) return;
      state.pageState = message;
      state.currentRecords = state.enabled && Array.isArray(message.records) ? message.records : [];
      renderPageSummary();
      renderRecords();
    });

    chrome.storage.onChanged.addListener((changes, areaName) => {
      if (areaName === 'sync' && changes[SYNC_KEYS.enabled]) {
        state.enabled = changes[SYNC_KEYS.enabled].newValue !== false;
        renderEnabledControl();
        setTimeout(loadCurrentPage, 300);
      }
      if (areaName !== 'local') return;
      if (changes[LOCAL_KEYS.blockedUps]) state.blockedUps = Config.normalizeBlockedUps(changes[LOCAL_KEYS.blockedUps].newValue);
      if (changes[LOCAL_KEYS.blockedUpNames]) state.blockedUpNames = Config.normalizeList(changes[LOCAL_KEYS.blockedUpNames].newValue);
      if (changes[LOCAL_KEYS.blockedOrder]) state.blockedOrder = Config.normalizeBlockedOrder(changes[LOCAL_KEYS.blockedOrder].newValue);
      if (changes[LOCAL_KEYS.blockedVideos]) state.blockedVideos = Config.normalizeBlockedVideos(changes[LOCAL_KEYS.blockedVideos].newValue);
      if ([LOCAL_KEYS.blockedUps, LOCAL_KEYS.blockedUpNames, LOCAL_KEYS.blockedOrder, LOCAL_KEYS.blockedVideos].some((key) => changes[key])) {
        renderLists();
        renderRecords();
      }
      if (changes[LOCAL_KEYS.history]) {
        state.history = Array.isArray(changes[LOCAL_KEYS.history].newValue) ? changes[LOCAL_KEYS.history].newValue : [];
        if (state.recordMode === 'history') renderRecords();
      }
    });
  }

  async function init() {
    setupTabs();
    await loadData();
    setupEditors();
    renderEnabledControl();
    renderQualityControls();
    renderVideoFilter();
    renderScope();
    bindActions();
    renderLists();
    renderRecords();
    subtitlePanel = globalThis.BTFSubtitlePanel.create({ getActiveTab });
    const tab = await getActiveTab();
    state.activeTab = tab;
    // On a video page the popup opens on the subtitle tab.
    if (subtitlePanel.showTab(tab)) activateTab('subtitle');
    await loadCurrentPage();
    await initializeSharedState();
  }

  init().catch((error) => {
    pageStatus.textContent = '插件初始化失败';
    setStatus(error.message, true);
  });
})();
