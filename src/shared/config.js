(() => {
  'use strict';

  // Single source of truth for storage keys, defaults and normalisation.
  // Loaded by content scripts, the popup, the options page and the service
  // worker. Key names are kept from earlier versions so existing rules survive.
  const SYNC_KEYS = Object.freeze({
    enabled: 'btfEnabled',
    adsEnabled: 'btfAdsEnabled',
    adOptions: 'btfAdOptions',
    titleKeywords: 'btfTitleKeywords',
    upKeywords: 'btfUpKeywords',
    categoryKeywords: 'btfCategoryKeywords',
    tagKeywords: 'btfTagKeywords',
    specialTypes: 'btfSpecialTypes',
    specialTypesVersion: 'btfSpecialTypesVersion',
    qualityEnabled: 'btfQualityEnabled',
    qualityMode: 'btfQualityMode',
    videoFilter: 'btfVideoFilter',
    filterScope: 'btfFilterScope',
    legacyTitleKeywords: 'blockedKeywords'
  });

  const LOCAL_KEYS = Object.freeze({
    blockedUpNames: 'btfBlockedUpNames',
    blockedUps: 'btfBlockedUps',
    blockedOrder: 'btfBlockedOrder',
    blockedVideos: 'btfBlockedVideos',
    history: 'btfBlockedHistory',
    qualityCache: 'btfQualityCache',
    seenVideos: 'btfSeenVideos',
    sharedMeta: 'btfSharedFileMeta',
    stats: 'btfStats'
  });

  // Ad categories shown in the popup. `defaultOn` is used for fresh installs
  // and for categories added by later versions.
  const AD_CATEGORIES = Object.freeze([
    { id: 'feed', label: '信息流与搜索广告', hint: '首页推荐、搜索结果中的广告卡片和“推广”视频', defaultOn: true },
    { id: 'carousel', label: '首页大图轮播', hint: '首页左上角的活动 / 推广轮播，空位由视频补齐', defaultOn: true },
    { id: 'sidebar', label: '播放页侧栏与横幅', hint: '右侧推广卡、游戏 / 活动卡、直播小窗、各类横幅', defaultOn: true },
    { id: 'player', label: '播放器内推广浮层', hint: '商品卡、链接 / 投票等商业弹幕浮层、暂停广告', defaultOn: true },
    { id: 'comment', label: '评论区关键词蓝链', hint: '去掉评论里 B 站自动插入的搜索蓝链和评论区活动公告', defaultOn: true },
    { id: 'dynamic', label: '动态页商品广告', hint: '动态里的带货商品卡和推广位', defaultOn: true },
    { id: 'network', label: '拦截广告网络请求', hint: '直接阻止广告与计费上报域名（cm.bilibili.com）', defaultOn: true },
    { id: 'header', label: '顶栏推广入口', hint: '游戏中心、会员购、漫画、赛事、下载客户端、活动入口', defaultOn: false },
    { id: 'hotSearch', label: '搜索框热搜', hint: '顶部搜索框下拉里的“bilibili热搜”', defaultOn: false }
  ]);

  const QUALITY_MODES = Object.freeze(['loose', 'standard', 'strict']);

  const DEFAULTS = Object.freeze({
    enabled: true,
    adsEnabled: true,
    titleKeywords: Object.freeze(['大型纪录片']),
    upKeywords: Object.freeze(['纪录片', '记录片']),
    categoryKeywords: Object.freeze([]),
    tagKeywords: Object.freeze([]),
    qualityEnabled: true,
    qualityMode: 'standard',
    // Durations in seconds; 0 disables the bound.
    videoFilter: Object.freeze({ minDuration: 0, maxDuration: 0, minViews: 0 }),
    // Where blocklists and keywords apply besides the homepage.
    filterScope: Object.freeze({ video: true, search: true, popular: true })
  });

  const UID_NAME = /^UID\s+\d+$/i;

  function normalizeList(value, fallback = []) {
    const list = Array.isArray(value) ? value : fallback;
    return [...new Set(list.map((item) => String(item ?? '').trim()).filter(Boolean))];
  }

  function normalizeBlockedUps(value) {
    if (!Array.isArray(value)) {
      return [];
    }
    const merged = new Map();
    value.forEach((item) => {
      const uid = String(item?.uid ?? '').trim();
      if (!/^\d+$/.test(uid)) {
        return;
      }
      const existing = merged.get(uid);
      merged.set(uid, {
        uid,
        name: String(existing?.name || item?.name || `UID ${uid}`).trim() || `UID ${uid}`,
        source: item?.source === 'official' || existing?.source === 'official' ? 'official' : 'manual'
      });
    });
    return [...merged.values()];
  }

  function normalizeBvid(value) {
    const match = String(value ?? '').match(/BV[0-9A-Za-z]{10}/i);
    return match ? `BV${match[0].slice(2)}` : '';
  }

  function normalizeBlockedVideos(value) {
    if (!Array.isArray(value)) {
      return [];
    }
    const merged = new Map();
    value.forEach((item) => {
      const bvid = normalizeBvid(item?.bvid);
      if (!bvid || merged.has(bvid)) {
        return;
      }
      merged.set(bvid, {
        bvid,
        title: String(item?.title || '').trim().slice(0, 200),
        upName: String(item?.upName || '').trim().slice(0, 80),
        addedAt: Number(item?.addedAt) || 0
      });
    });
    return [...merged.values()];
  }

  function normalizeBlockedOrder(value) {
    return normalizeList(value).filter((key) => /^(?:uid|name):.+/.test(key));
  }

  function defaultBlockedOrder(blockedUps, blockedUpNames) {
    return normalizeList([
      ...blockedUps.filter((item) => item.source !== 'official').map((item) => `uid:${item.uid}`),
      ...[...blockedUpNames].reverse().map((name) => `name:${name.toLocaleLowerCase()}`),
      ...blockedUps.filter((item) => item.source === 'official').map((item) => `uid:${item.uid}`)
    ]);
  }

  function normalizeAdOptions(value) {
    const source = value && typeof value === 'object' ? value : {};
    return Object.fromEntries(AD_CATEGORIES.map((category) => [
      category.id,
      typeof source[category.id] === 'boolean' ? source[category.id] : category.defaultOn
    ]));
  }

  function nonNegativeInt(value, max) {
    const number = Math.floor(Number(value));
    return Number.isFinite(number) && number > 0 ? Math.min(number, max) : 0;
  }

  function normalizeVideoFilter(value) {
    const source = value && typeof value === 'object' ? value : {};
    return {
      minDuration: nonNegativeInt(source.minDuration, 24 * 3600),
      maxDuration: nonNegativeInt(source.maxDuration, 24 * 3600),
      minViews: nonNegativeInt(source.minViews, 1e9)
    };
  }

  function normalizeFilterScope(value) {
    const source = value && typeof value === 'object' ? value : {};
    return Object.fromEntries(Object.entries(DEFAULTS.filterScope).map(([key, fallback]) => [
      key,
      typeof source[key] === 'boolean' ? source[key] : fallback
    ]));
  }

  // Defaults object for chrome.storage.sync.get().
  function syncDefaults() {
    return {
      [SYNC_KEYS.enabled]: DEFAULTS.enabled,
      [SYNC_KEYS.adsEnabled]: DEFAULTS.adsEnabled,
      [SYNC_KEYS.adOptions]: null,
      [SYNC_KEYS.titleKeywords]: null,
      [SYNC_KEYS.upKeywords]: [...DEFAULTS.upKeywords],
      [SYNC_KEYS.categoryKeywords]: [],
      [SYNC_KEYS.tagKeywords]: [],
      [SYNC_KEYS.specialTypes]: [...globalThis.BTFSpecialTypes.DEFAULT_TYPES],
      [SYNC_KEYS.specialTypesVersion]: 0,
      [SYNC_KEYS.qualityEnabled]: DEFAULTS.qualityEnabled,
      [SYNC_KEYS.qualityMode]: DEFAULTS.qualityMode,
      [SYNC_KEYS.videoFilter]: null,
      [SYNC_KEYS.filterScope]: null,
      [SYNC_KEYS.legacyTitleKeywords]: [...DEFAULTS.titleKeywords]
    };
  }

  function localRuleDefaults() {
    return {
      [LOCAL_KEYS.blockedUpNames]: [],
      [LOCAL_KEYS.blockedUps]: [],
      [LOCAL_KEYS.blockedOrder]: [],
      [LOCAL_KEYS.blockedVideos]: []
    };
  }

  // Converts raw storage results into one settings object.
  // `migrations` lists sync writes the caller should persist (special-type
  // defaults added by a newer version, first-run title keywords).
  function readSettings(syncData = {}, localData = {}) {
    const special = globalThis.BTFSpecialTypes;
    const migrations = {};
    const titleSource = syncData[SYNC_KEYS.titleKeywords]
      ?? syncData[SYNC_KEYS.legacyTitleKeywords]
      ?? DEFAULTS.titleKeywords;
    const titleKeywords = normalizeList(titleSource, DEFAULTS.titleKeywords);
    if (syncData[SYNC_KEYS.titleKeywords] === null || syncData[SYNC_KEYS.titleKeywords] === undefined) {
      migrations[SYNC_KEYS.titleKeywords] = titleKeywords;
    }
    let specialTypes = normalizeList(syncData[SYNC_KEYS.specialTypes], special.DEFAULT_TYPES);
    if (Number(syncData[SYNC_KEYS.specialTypesVersion] || 0) < special.VERSION) {
      specialTypes = normalizeList([...specialTypes, ...special.DEFAULT_TYPES]);
      migrations[SYNC_KEYS.specialTypes] = specialTypes;
      migrations[SYNC_KEYS.specialTypesVersion] = special.VERSION;
    }
    const blockedUps = normalizeBlockedUps(localData[LOCAL_KEYS.blockedUps]);
    const blockedUpNames = normalizeList(localData[LOCAL_KEYS.blockedUpNames]);
    const savedOrder = normalizeBlockedOrder(localData[LOCAL_KEYS.blockedOrder]);
    return {
      settings: {
        enabled: syncData[SYNC_KEYS.enabled] !== false,
        adsEnabled: syncData[SYNC_KEYS.adsEnabled] !== false,
        adOptions: normalizeAdOptions(syncData[SYNC_KEYS.adOptions]),
        titleKeywords,
        upKeywords: normalizeList(syncData[SYNC_KEYS.upKeywords], DEFAULTS.upKeywords),
        categoryKeywords: normalizeList(syncData[SYNC_KEYS.categoryKeywords]),
        tagKeywords: normalizeList(syncData[SYNC_KEYS.tagKeywords]),
        specialTypes,
        qualityEnabled: syncData[SYNC_KEYS.qualityEnabled] !== false,
        qualityMode: QUALITY_MODES.includes(syncData[SYNC_KEYS.qualityMode])
          ? syncData[SYNC_KEYS.qualityMode]
          : DEFAULTS.qualityMode,
        videoFilter: normalizeVideoFilter(syncData[SYNC_KEYS.videoFilter]),
        filterScope: normalizeFilterScope(syncData[SYNC_KEYS.filterScope]),
        blockedUpNames,
        blockedUps,
        blockedOrder: savedOrder.length ? savedOrder : defaultBlockedOrder(blockedUps, blockedUpNames),
        blockedVideos: normalizeBlockedVideos(localData[LOCAL_KEYS.blockedVideos])
      },
      migrations
    };
  }

  // Storage writes for the subset of settings kept in the shared state file.
  function sharedStorageWrites(shared) {
    return {
      sync: {
        [SYNC_KEYS.titleKeywords]: shared.titleKeywords,
        [SYNC_KEYS.upKeywords]: shared.upKeywords,
        [SYNC_KEYS.categoryKeywords]: shared.categoryKeywords,
        [SYNC_KEYS.tagKeywords]: shared.tagKeywords,
        [SYNC_KEYS.specialTypes]: shared.specialTypes,
        [SYNC_KEYS.specialTypesVersion]: globalThis.BTFSpecialTypes.VERSION
      },
      local: {
        [LOCAL_KEYS.blockedUpNames]: shared.blockedUpNames,
        [LOCAL_KEYS.blockedUps]: shared.blockedUps,
        [LOCAL_KEYS.blockedOrder]: shared.blockedOrder,
        [LOCAL_KEYS.blockedVideos]: shared.blockedVideos
      }
    };
  }

  // Whether the ad filter should currently run, and with which categories.
  function activeAdOptions(settings) {
    const on = settings.enabled !== false && settings.adsEnabled !== false;
    const options = normalizeAdOptions(settings.adOptions);
    return Object.fromEntries(Object.entries(options).map(([key, value]) => [key, on && value]));
  }

  globalThis.BTFConfig = Object.freeze({
    SYNC_KEYS,
    LOCAL_KEYS,
    DEFAULTS,
    AD_CATEGORIES,
    QUALITY_MODES,
    UID_NAME,
    normalizeList,
    normalizeBlockedUps,
    normalizeBlockedVideos,
    normalizeBlockedOrder,
    normalizeBvid,
    normalizeAdOptions,
    normalizeVideoFilter,
    normalizeFilterScope,
    defaultBlockedOrder,
    syncDefaults,
    localRuleDefaults,
    readSettings,
    sharedStorageWrites,
    activeAdOptions
  });
})();
