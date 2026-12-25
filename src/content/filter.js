(() => {
  'use strict';

  // Video filtering: UP / video blocklists, keywords, duration and view
  // thresholds on every supported page; special card types and the quality
  // score on the homepage. Hidden cards collapse their whole grid item.

  const Config = globalThis.BTFConfig;
  const Cards = globalThis.BTFCards;
  const Matcher = globalThis.BTFMatcher;
  const Quality = globalThis.BTFQuality;
  const Special = globalThis.BTFSpecialTypes;
  const { SYNC_KEYS, LOCAL_KEYS, UID_NAME } = Config;

  const profile = Cards.detectProfile();
  if (!profile) {
    return;
  }
  const cards = Cards.create(profile);

  const HISTORY_LIMIT = 100;
  const CACHE_LIMIT = 500;
  const CACHE_MAX_AGE = 7 * 24 * 60 * 60 * 1000;
  const ERROR_CACHE_AGE = 10 * 60 * 1000;
  const SEEN_LIMIT = 1000;
  // Only appearances in this window count as "recently recommended"; reloads
  // within SEEN_GAP of the last counted appearance are not recounted.
  const SEEN_WINDOW = 3 * 24 * 60 * 60 * 1000;
  const SEEN_GAP = 30 * 60 * 1000;
  const MAX_QUALITY_FETCHES = 2;
  const MIN_FETCH_INTERVAL = 300;
  const RATE_LIMIT_BACKOFF = 5 * 60 * 1000;
  const RATE_LIMIT_CODES = new Set([-352, -412, -799]);
  const CONTEXT_ERROR = '扩展上下文已失效，请重新加载扩展和页面';

  let settings = Config.readSettings({}, {}).settings;
  let currentRecords = [];
  let pendingHistory = [];
  let scheduled = false;
  let filterFrame = 0;
  let fullScanRequested = true;
  let historySaveTimer = 0;
  let cacheSaveTimer = 0;
  let seenSaveTimer = 0;
  let lastStateSignature = '';
  let qualityCache = {};
  let seenVideos = {};
  let activeQualityFetches = 0;
  let pumpTimer = 0;
  let lastFetchStart = 0;
  let rateLimitedUntil = 0;
  let pageObserver = null;
  let feedLoader = null;
  let actions = null;
  let disposed = false;
  let indexes = buildIndexes(settings);
  const qualityQueue = [];
  const pendingQuality = new Set();
  const sessionRecorded = new Set();
  const sessionSeen = new Set();
  const temporarilyShown = new Set();
  const pendingCards = new Map();
  const cardStates = new Map();

  // ---------- extension context & storage ----------

  function disposeInvalidatedContext() {
    if (disposed) return;
    disposed = true;
    scheduled = false;
    cancelAnimationFrame(filterFrame);
    feedLoader?.dispose();
    exposure?.disconnect();
    cardStates.forEach((state, card) => clearCardVisualState(card, state));
    cardStates.clear();
    pendingCards.clear();
    [historySaveTimer, cacheSaveTimer, seenSaveTimer, pumpTimer].forEach(clearTimeout);
    pumpTimer = 0;
    pageObserver?.disconnect();
    qualityQueue.length = 0;
    pendingQuality.clear();
  }

  function hasValidExtensionContext() {
    if (disposed) return false;
    try {
      if (!chrome.runtime?.id) {
        disposeInvalidatedContext();
        return false;
      }
      return true;
    } catch {
      disposeInvalidatedContext();
      return false;
    }
  }

  function callStorage(area, method, argument, { strict }) {
    return new Promise((resolve, reject) => {
      const fail = (error) => (strict ? reject(error) : resolve(method === 'get' ? argument : undefined));
      if (!hasValidExtensionContext()) {
        fail(new Error(CONTEXT_ERROR));
        return;
      }
      try {
        chrome.storage[area][method](argument, (result) => {
          try {
            const lastError = chrome.runtime.lastError;
            if (lastError) {
              fail(new Error(lastError.message));
              return;
            }
            resolve(method === 'get' ? (result || argument) : undefined);
          } catch {
            disposeInvalidatedContext();
            fail(new Error(CONTEXT_ERROR));
          }
        });
      } catch (error) {
        disposeInvalidatedContext();
        fail(error);
      }
    });
  }

  const storage = {
    get: (area, defaults) => callStorage(area, 'get', defaults, { strict: false }),
    getStrict: (area, defaults) => callStorage(area, 'get', defaults, { strict: true }),
    set: (area, values) => callStorage(area, 'set', values, { strict: true }),
    setQuiet: (area, values) => callStorage(area, 'set', values, { strict: false })
  };

  // ---------- settings & indexes ----------

  function buildIndexes(current) {
    const upByUid = new Map();
    const upByName = new Map();
    const nameByName = new Map();
    current.blockedUps.forEach((item) => {
      if (item.uid) upByUid.set(String(item.uid), item);
      if (item.name && !UID_NAME.test(item.name)) upByName.set(Matcher.fold(item.name), item);
    });
    current.blockedUpNames.forEach((name) => nameByName.set(Matcher.fold(name), name));
    return {
      upByUid,
      upByName,
      nameByName,
      videos: new Map(current.blockedVideos.map((item) => [item.bvid, item])),
      title: Matcher.compile(current.titleKeywords),
      up: Matcher.compile(current.upKeywords),
      category: Matcher.compile(current.categoryKeywords),
      tag: Matcher.compile(current.tagKeywords),
      special: Special.compile(current.specialTypes)
    };
  }

  function isActive() {
    return settings.enabled && (profile.id === 'home' || settings.filterScope[profile.id] !== false);
  }

  // API data (view / tags) is fetched on the homepage only, and only when a
  // rule needs it: quality score, category / tag keywords, or a duration /
  // view threshold the card itself does not show.
  function needsApiData(stats) {
    if (!profile.quality) return false;
    const filter = settings.videoFilter;
    const missingStats = ((filter.minDuration || filter.maxDuration) && stats.duration === null)
      || (filter.minViews && stats.views === null);
    return Boolean(settings.qualityEnabled
      || settings.categoryKeywords.length
      || settings.tagKeywords.length
      || missingStats);
  }

  async function loadSettings(includeCaches = true) {
    const syncData = await storage.get('sync', Config.syncDefaults());
    const localDefaults = Config.localRuleDefaults();
    if (includeCaches) {
      Object.assign(localDefaults, { [LOCAL_KEYS.qualityCache]: {}, [LOCAL_KEYS.seenVideos]: {} });
    }
    const localData = await storage.get('local', localDefaults);
    const { settings: next, migrations } = Config.readSettings(syncData, localData);
    if (migrations[SYNC_KEYS.specialTypesVersion]) {
      storage.setQuiet('sync', {
        [SYNC_KEYS.specialTypes]: migrations[SYNC_KEYS.specialTypes],
        [SYNC_KEYS.specialTypesVersion]: migrations[SYNC_KEYS.specialTypesVersion]
      });
    }
    settings = next;
    indexes = buildIndexes(settings);
    if (includeCaches) {
      const cache = localData[LOCAL_KEYS.qualityCache];
      const seen = localData[LOCAL_KEYS.seenVideos];
      qualityCache = cache && typeof cache === 'object' ? cache : {};
      seenVideos = seen && typeof seen === 'object' ? seen : {};
    }
  }

  // ---------- quality data ----------

  function queueCacheSave() {
    if (!hasValidExtensionContext()) return;
    // A continuous stream of scores must not postpone saving until scrolling stops.
    if (cacheSaveTimer) return;
    cacheSaveTimer = setTimeout(async () => {
      cacheSaveTimer = 0;
      if (!hasValidExtensionContext()) return;
      // Merge with entries other tabs saved; newest fetch wins.
      const data = await storage.get('local', { [LOCAL_KEYS.qualityCache]: {} });
      const stored = data[LOCAL_KEYS.qualityCache] && typeof data[LOCAL_KEYS.qualityCache] === 'object'
        ? data[LOCAL_KEYS.qualityCache] : {};
      const merged = { ...stored };
      Object.entries(qualityCache).forEach(([bvid, entry]) => {
        if (Number(entry?.fetchedAt || 0) >= Number(merged[bvid]?.fetchedAt || 0)) merged[bvid] = entry;
      });
      qualityCache = Object.fromEntries(Object.entries(merged)
        .sort((a, b) => Number(b[1]?.fetchedAt || 0) - Number(a[1]?.fetchedAt || 0))
        .slice(0, CACHE_LIMIT));
      storage.setQuiet('local', { [LOCAL_KEYS.qualityCache]: qualityCache });
    }, 600);
  }

  function recentSeenTimes(entry, now = Date.now()) {
    // Older versions stored { count, lastSeen }; keep only the timestamp.
    const times = Array.isArray(entry?.times) ? entry.times : (entry?.lastSeen ? [entry.lastSeen] : []);
    return times.map(Number)
      .filter((time) => Number.isFinite(time) && now - time < SEEN_WINDOW)
      .sort((a, b) => a - b)
      .slice(-10);
  }

  function queueSeenSave() {
    if (!hasValidExtensionContext()) return;
    clearTimeout(seenSaveTimer);
    seenSaveTimer = setTimeout(async () => {
      if (!hasValidExtensionContext()) return;
      const data = await storage.get('local', { [LOCAL_KEYS.seenVideos]: {} });
      const stored = data[LOCAL_KEYS.seenVideos] && typeof data[LOCAL_KEYS.seenVideos] === 'object'
        ? data[LOCAL_KEYS.seenVideos] : {};
      const now = Date.now();
      const merged = { ...stored };
      Object.entries(seenVideos).forEach(([bvid, entry]) => {
        const times = [...new Set([...recentSeenTimes(stored[bvid], now), ...recentSeenTimes(entry, now)])]
          .sort((a, b) => a - b).slice(-10);
        merged[bvid] = {
          times,
          lastSeen: Math.max(Number(entry?.lastSeen || 0), Number(stored[bvid]?.lastSeen || 0))
        };
      });
      seenVideos = Object.fromEntries(Object.entries(merged)
        .sort((a, b) => Number(b[1]?.lastSeen || 0) - Number(a[1]?.lastSeen || 0))
        .slice(0, SEEN_LIMIT));
      storage.setQuiet('local', { [LOCAL_KEYS.seenVideos]: seenVideos });
    }, 600);
  }

  function markSeen(bvid) {
    if (!bvid) return 0;
    const now = Date.now();
    const times = recentSeenTimes(seenVideos[bvid], now);
    if (!sessionSeen.has(bvid)) {
      sessionSeen.add(bvid);
      const last = times[times.length - 1];
      if (!last || now - last >= SEEN_GAP) times.push(now);
      seenVideos[bvid] = { times, lastSeen: now };
      queueSeenSave();
    }
    return times.length;
  }

  function getCachedQuality(bvid) {
    const cached = qualityCache[bvid];
    if (!cached) return null;
    const maxAge = cached.error ? ERROR_CACHE_AGE : CACHE_MAX_AGE;
    if (Date.now() - Number(cached.fetchedAt || 0) > maxAge) {
      delete qualityCache[bvid];
      return null;
    }
    return cached;
  }

  function recentTagError(entry) {
    return Boolean(entry?.tagErrorAt && Date.now() - Number(entry.tagErrorAt) < ERROR_CACHE_AGE);
  }

  async function fetchJson(url) {
    const response = await fetch(url, { credentials: 'include' });
    if (!response.ok) {
      const error = new Error(`HTTP ${response.status}`);
      error.rateLimited = response.status === 412 || response.status === 429;
      throw error;
    }
    const result = await response.json();
    if (result.code !== 0) {
      const error = new Error(result.message || `API ${result.code}`);
      error.rateLimited = RATE_LIMIT_CODES.has(Number(result.code));
      throw error;
    }
    return result.data;
  }

  async function fetchQuality(bvid) {
    const existing = qualityCache[bvid] || {};
    try {
      let detail = existing;
      if (!existing.duration || !existing.stat) {
        const data = await fetchJson(`https://api.bilibili.com/x/web-interface/view?bvid=${encodeURIComponent(bvid)}`);
        detail = {
          fetchedAt: Date.now(),
          aid: Number(data?.aid || 0),
          duration: Number(data?.duration || 0),
          tname: String(data?.tname || ''),
          pubdate: Number(data?.pubdate || 0),
          stat: {
            view: Number(data?.stat?.view || 0),
            coin: Number(data?.stat?.coin || 0),
            favorite: Number(data?.stat?.favorite || 0),
            like: Number(data?.stat?.like || 0),
            reply: Number(data?.stat?.reply || 0)
          },
          tags: Array.isArray(existing.tags) ? existing.tags : [],
          tagsFetched: Boolean(existing.tagsFetched)
        };
      }
      if (settings.enabled && settings.tagKeywords.length && !detail.tagsFetched && !recentTagError(detail)) {
        try {
          const tags = await fetchJson(`https://api.bilibili.com/x/tag/archive/tags?bvid=${encodeURIComponent(bvid)}`);
          detail.tags = Array.isArray(tags) ? tags.map((item) => String(item?.tag_name || '')).filter(Boolean) : [];
          detail.tagsFetched = true;
          delete detail.tagError;
          delete detail.tagErrorAt;
        } catch (error) {
          // Retry later instead of caching "no tags" for a week.
          if (error?.rateLimited) rateLimitedUntil = Date.now() + RATE_LIMIT_BACKOFF;
          detail.tags = [];
          detail.tagsFetched = false;
          detail.tagError = String(error?.message || error);
          detail.tagErrorAt = Date.now();
        }
      }
      detail.fetchedAt = Date.now();
      qualityCache[bvid] = detail;
    } catch (error) {
      if (error?.rateLimited) rateLimitedUntil = Date.now() + RATE_LIMIT_BACKOFF;
      qualityCache[bvid] = { ...existing, fetchedAt: Date.now(), error: true, errorMessage: String(error?.message || error) };
    } finally {
      pendingQuality.delete(bvid);
      activeQualityFetches -= 1;
      if (hasValidExtensionContext()) {
        queueCacheSave();
        // Re-check only the cards showing this video, not the whole feed.
        let queued = false;
        cardStates.forEach((state, card) => {
          if (state.bvid === bvid && card.isConnected) queued = queueCardForFilter(card) || queued;
        });
        if (queued) scheduleFilter();
        pumpQualityQueue();
      }
    }
  }

  function pumpQualityQueue() {
    if (!hasValidExtensionContext() || !isActive() || pumpTimer) return;
    while (activeQualityFetches < MAX_QUALITY_FETCHES && qualityQueue.length) {
      const now = Date.now();
      // Space requests out and back off after Bilibili's risk-control codes.
      const wait = Math.max(rateLimitedUntil - now, lastFetchStart + MIN_FETCH_INTERVAL - now);
      if (wait > 0) {
        pumpTimer = setTimeout(() => {
          pumpTimer = 0;
          pumpQualityQueue();
        }, wait);
        return;
      }
      lastFetchStart = now;
      activeQualityFetches += 1;
      fetchQuality(qualityQueue.shift());
    }
  }

  function queueQuality(bvid) {
    if (!hasValidExtensionContext() || !bvid || pendingQuality.has(bvid)) return;
    const cached = getCachedQuality(bvid);
    if (cached?.error) return;
    const needsTags = settings.tagKeywords.length && !cached?.tagsFetched && !recentTagError(cached);
    if (cached && !needsTags) return;
    pendingQuality.add(bvid);
    qualityQueue.push(bvid);
    pumpQualityQueue();
  }

  // ---------- rules ----------

  // Once a recommendation has been on screen, a late score must not shift
  // every following card. Track exposure even when the user scrolls back up.
  const exposure = profile.quality ? new IntersectionObserver(entries => {
    for (const entry of entries) {
      const rating = cardStates.get(entry.target)?.rating;
      if (!rating || !entry.isIntersecting || entry.time < rating.started) continue;
      rating.locked = true;
      exposure.unobserve(entry.target);
    }
  }) : null;

  function stableRating(quality, context) {
    const { card, state } = context;
    const mode = settings.qualityMode;
    const previous = state.rating;
    if (previous?.mode === mode && previous.locked) return previous.result;
    const result = Quality.evaluate(quality || {}, context, mode);
    if (!state.bvid) return result;
    if (!previous || previous.mode !== mode) {
      state.rating = { mode, result, started: performance.now(), locked: result.hidden };
      if (!result.hidden) exposure.observe(card);
      else exposure.unobserve(card);
    } else if (result.hidden) {
      // The observer callback can trail a fast scroll by a frame.
      if (card.getBoundingClientRect().top >= innerHeight) previous.result = result;
      previous.locked = true;
      exposure.unobserve(card);
    } else {
      previous.result = result;
    }
    return state.rating.result;
  }

  function buildReasons(info, quality, context, includeApiRules = true) {
    const reasons = [];
    if (context.specialType) {
      reasons.push({ type: 'specialType', label: `特殊类型：${context.specialType}` });
    }
    if (info.bvid && indexes.videos.has(info.bvid)) {
      reasons.push({ type: 'video', label: '屏蔽视频' });
    }
    const foldedName = Matcher.fold(info.upName);
    const byUid = indexes.upByUid.get(String(info.upUid));
    // A name saved alongside a UID only stands in when the card has no UID;
    // otherwise a different UP who later takes that name would be blocked.
    const byRecordName = foldedName && !info.upUid ? indexes.upByName.get(foldedName) : null;
    const exactName = foldedName ? indexes.nameByName.get(foldedName) : '';
    const blocked = byUid || byRecordName;
    if (blocked) {
      reasons.push({ type: byUid ? 'upUid' : 'upName', label: `屏蔽名单：${blocked.name || info.upName || `UID ${blocked.uid}`}` });
    } else if (info.upName && exactName) {
      reasons.push({ type: 'upName', label: `屏蔽名单：${exactName}` });
    }
    const upKeyword = Matcher.match(info.upName, indexes.up);
    if (upKeyword) reasons.push({ type: 'upKeyword', label: `UP关键词：${upKeyword}` });
    const titleKeyword = Matcher.match(info.title, indexes.title);
    if (titleKeyword) reasons.push({ type: 'titleKeyword', label: `标题关键词：${titleKeyword}` });

    const filter = settings.videoFilter;
    const duration = context.stats.duration ?? (quality && !quality.error && quality.duration ? quality.duration : null);
    const views = context.stats.views ?? (quality && !quality.error && quality.stat ? quality.stat.view : null);
    if (duration !== null && duration > 0) {
      if (filter.minDuration && duration < filter.minDuration) {
        reasons.push({ type: 'duration', label: `时长 ${Matcher.formatDuration(duration)} 短于 ${Matcher.formatDuration(filter.minDuration)}` });
      } else if (filter.maxDuration && duration > filter.maxDuration) {
        reasons.push({ type: 'duration', label: `时长 ${Matcher.formatDuration(duration)} 超过 ${Matcher.formatDuration(filter.maxDuration)}` });
      }
    }
    if (views !== null && filter.minViews && views < filter.minViews) {
      reasons.push({ type: 'views', label: `播放 ${Matcher.formatCount(views)} 低于 ${Matcher.formatCount(filter.minViews)}` });
    }

    if (!includeApiRules || !profile.quality) return reasons;

    if (quality && !quality.error) {
      const category = Matcher.match(quality.tname, indexes.category);
      if (category) reasons.push({ type: 'categoryKeyword', label: `分区关键词：${category}` });
      const tag = (quality.tags || []).find((item) => Matcher.match(item, indexes.tag));
      if (tag) reasons.push({ type: 'tagKeyword', label: `标签关键词：${tag}` });
    }
    if (settings.qualityEnabled) {
      const result = stableRating(quality, context);
      if (result.hidden) {
        reasons.push({ type: 'quality', label: `质量分${result.score}（阈值${result.threshold}）` });
        result.details.filter((item) => item.points < 0)
          .forEach((item) => reasons.push({ type: 'qualityDetail', label: item.label }));
      }
    }
    return reasons;
  }

  function recordKey(info) {
    return info.bvid || info.url || `${info.upUid || info.upName}::${info.title}`;
  }

  function buildRecord(card, reasons, info) {
    return {
      id: recordKey(info),
      bvid: info.bvid,
      title: info.title || '未读取到标题',
      url: info.url,
      cover: cards.readCover(card),
      upName: info.upName || (info.upUid ? `UID ${info.upUid}` : '未读取到UP名称'),
      upUid: info.upUid,
      page: profile.id,
      reasons,
      matchedAt: Date.now()
    };
  }

  // ---------- history & messaging ----------

  function queueHistorySave() {
    if (!hasValidExtensionContext()) return;
    clearTimeout(historySaveTimer);
    historySaveTimer = setTimeout(async () => {
      if (!hasValidExtensionContext() || !pendingHistory.length) return;
      // Read the stored list first so “清空记录” in the popup and records
      // written by other tabs are respected instead of overwritten.
      const additions = pendingHistory.slice().reverse();
      pendingHistory = [];
      const data = await storage.get('local', { [LOCAL_KEYS.history]: [] });
      const stored = Array.isArray(data[LOCAL_KEYS.history]) ? data[LOCAL_KEYS.history] : [];
      const ids = new Set(additions.map((item) => item.id));
      storage.setQuiet('local', {
        [LOCAL_KEYS.history]: [...additions, ...stored.filter((item) => !ids.has(item?.id))].slice(0, HISTORY_LIMIT)
      });
    }, 350);
  }

  function addToHistory(record) {
    if (sessionRecorded.has(record.id)) return;
    sessionRecorded.add(record.id);
    pendingHistory.push(record);
    queueHistorySave();
  }

  function stateMessage() {
    return { active: true, enabled: isActive(), page: profile.id, pageLabel: profile.label, records: currentRecords };
  }

  function broadcastState() {
    if (!hasValidExtensionContext()) return;
    const signature = JSON.stringify(currentRecords.map((record) => [record.id, record.title, record.upUid, record.reasons]));
    if (signature === lastStateSignature) return;
    lastStateSignature = signature;
    try {
      chrome.runtime.sendMessage({ type: 'BTF_STATE_CHANGED', ...stateMessage() }, () => {
        try {
          void chrome.runtime.lastError;
        } catch {
          disposeInvalidatedContext();
        }
      });
    } catch {
      disposeInvalidatedContext();
    }
  }

  // ---------- visibility ----------

  function getCardState(card) {
    let state = cardStates.get(card);
    if (!state) {
      state = { record: null, slot: null, bvid: '' };
      cardStates.set(card, state);
    }
    return state;
  }

  function releaseSlot(slot) {
    slot?.removeAttribute('data-btf-hidden-slot');
    slot?.removeAttribute('data-btf-held-slot');
    slot?.removeAttribute('aria-hidden');
  }

  function clearCardVisualState(card, state) {
    releaseSlot(state?.slot);
    card.removeAttribute('data-btf-filtered');
    if (state) {
      state.slot = null;
      state.record = null;
      state.itemKey = '';
    }
  }

  function applyCardVisibility(card, state, shouldHide, keepPosition) {
    if (!shouldHide) {
      releaseSlot(state.slot);
      state.slot = null;
      card.removeAttribute('data-btf-filtered');
      return;
    }
    let slot = state.slot;
    if (!slot?.isConnected || (slot !== card && !slot.contains(card)) || !cards.isPlausibleCardCandidate(slot)) {
      slot = cards.findLayoutSlot(card);
    }
    if (!slot || !cards.isPlausibleCardCandidate(slot)) {
      clearCardVisualState(card, state);
      return;
    }
    if (state.slot && state.slot !== slot) releaseSlot(state.slot);
    state.slot = slot;
    if (keepPosition) slot.setAttribute('data-btf-held-slot', 'true');
    else slot.removeAttribute('data-btf-held-slot');
    if (slot.getAttribute('data-btf-hidden-slot') !== 'true') {
      slot.setAttribute('data-btf-hidden-slot', 'true');
      slot.setAttribute('aria-hidden', 'true');
    }
    if (card.getAttribute('data-btf-filtered') !== 'true') card.setAttribute('data-btf-filtered', 'true');
  }

  function buildSameUpIndexes(list) {
    const result = new Map();
    if (!profile.quality || !settings.qualityEnabled) return result;
    const counts = new Map();
    list.forEach((card) => {
      if (!card.isConnected) return;
      const owner = cards.readOwnerInfo(card);
      const key = owner.upUid || Matcher.fold(owner.upName);
      const index = key ? Number(counts.get(key) || 0) + 1 : 1;
      if (key) counts.set(key, index);
      result.set(card, index);
    });
    return result;
  }

  const NATIVE_FEEDBACK = '.bili-video-card__no-interest, .bili-live-card__no-interest';

  function hasNativeFeedback(card) {
    const overlay = card.querySelector(NATIVE_FEEDBACK);
    if (!overlay || !overlay.getClientRects().length) return false;
    const style = getComputedStyle(overlay);
    return style.visibility !== 'hidden' && style.display !== 'none';
  }

  function processCard(card, specialTypeHint, sameUpIndex) {
    const state = getCardState(card);
    const titleInfo = cards.readTitleInfo(card);
    const ownerInfo = cards.readOwnerInfo(card);
    const specialType = profile.special ? (specialTypeHint || cards.readSpecialType(card, indexes.special)) : '';
    if (!(titleInfo.title || titleInfo.url || ownerInfo.upUid || specialType)) {
      // Bilibili reuses card nodes while fetching the next recommendations.
      // Remove stale actions before this node is reused for another author.
      actions?.removeButtons(card);
      exposure?.unobserve(card);
      state.rating = null;
      state.bvid = '';
      clearCardVisualState(card, state);
      return;
    }
    // Bilibili owns its feedback panel, including its links and undo control.
    const nativeFeedback = profile.actions && hasNativeFeedback(card);
    if (profile.actions) {
      if (nativeFeedback && indexes.upByUid.has(String(ownerInfo.upUid))) actions.removeButtons(card);
      else actions.ensureButtons(card, ownerInfo, titleInfo);
    }

    const bvid = Cards.getBvid(titleInfo.url);
    if (state.rating && (state.bvid !== bvid || !settings.qualityEnabled || state.rating.mode !== settings.qualityMode)) {
      exposure.unobserve(card);
      state.rating = null;
    }
    state.bvid = bvid;
    const info = { ...titleInfo, upName: ownerInfo.upName, upUid: ownerInfo.upUid, bvid };
    const seenCount = profile.quality && settings.qualityEnabled ? markSeen(bvid) : 0;
    const context = { card, state, sameUpIndex, seenCount, specialType, stats: cards.readStats(card) };
    // Cards already hidden by local rules do not need API data.
    if (needsApiData(context.stats) && !buildReasons(info, null, context, false).length) {
      queueQuality(bvid);
    }
    const reasons = buildReasons(info, getCachedQuality(bvid), context);
    const record = reasons.length ? buildRecord(card, reasons, info) : null;
    const key = recordKey(info);
    const shouldHide = Boolean(record && !nativeFeedback && !temporarilyShown.has(record.id));
    // Late blocklist updates can hit several cards at once. Do not collapse
    // already rendered cells above or inside the viewport. New cards pack normally.
    let keepPosition = false;
    if (profile.id === 'home' && shouldHide && state.itemKey === key) {
      if (state.slot) {
        keepPosition = state.slot.hasAttribute('data-btf-held-slot');
      } else {
        const rect = card.getBoundingClientRect();
        keepPosition = rect.height > 0 && rect.top < innerHeight;
      }
    }
    state.itemKey = key;
    state.record = record;
    if (record) addToHistory(record);
    applyCardVisibility(card, state, shouldHide, keepPosition);
  }

  function queueCardForFilter(card, specialTypeHint = '') {
    const normalized = cards.normalizeCardElement(card);
    if (!normalized?.isConnected) return false;
    pendingCards.set(normalized, pendingCards.get(normalized) || specialTypeHint);
    getCardState(normalized);
    return true;
  }

  function queueCardsFromRoot(root) {
    let queued = false;
    cards.collectCards(root, indexes.special).forEach((hint, card) => {
      queued = queueCardForFilter(card, hint) || queued;
    });
    return queued;
  }

  function filterPage() {
    scheduled = false;
    filterFrame = 0;
    if (!hasValidExtensionContext() || !isActive()) return;

    const wasFullScan = fullScanRequested;
    const toProcess = wasFullScan ? cards.collectCards(document, indexes.special) : new Map(pendingCards);
    fullScanRequested = false;
    pendingCards.clear();
    toProcess.forEach((_hint, card) => getCardState(card));

    const fullScanSet = wasFullScan ? new Set(toProcess.keys()) : null;
    cardStates.forEach((state, card) => {
      if (!card.isConnected || (fullScanSet && !fullScanSet.has(card))) {
        clearCardVisualState(card, state);
        exposure?.unobserve(card);
        cardStates.delete(card);
      }
    });

    const sameUp = buildSameUpIndexes([...cardStates.keys()]);
    toProcess.forEach((hint, card) => {
      if (!card.isConnected) return;
      try {
        processCard(card, hint, sameUp.get(card) || 1);
      } catch {
        // One malformed card must not stop updates for the entire feed.
        clearCardVisualState(card, cardStates.get(card));
      }
    });

    currentRecords = [...cardStates.entries()]
      .filter(([card, state]) => card.isConnected && state.record)
      .map(([, state]) => state.record);
    broadcastState();
    feedLoader?.schedule();
  }

  function scheduleFilter() {
    if (!hasValidExtensionContext() || !isActive() || scheduled) return;
    scheduled = true;
    filterFrame = requestAnimationFrame(() => {
      try {
        filterPage();
      } catch {
        disposeInvalidatedContext();
      }
    });
  }

  function requestFullFilter() {
    fullScanRequested = true;
    scheduleFilter();
  }

  // ---------- mutations ----------

  function isExtensionUiNode(node) {
    const element = node?.nodeType === Node.ELEMENT_NODE ? node : node?.parentElement;
    return Boolean(element?.closest?.('[data-btf-ui="true"]'));
  }

  function elementHasRelevantContent(element) {
    if (!element || isExtensionUiNode(element)) return false;
    return Boolean(element.matches?.(cards.MUTATION_RELEVANT_SELECTOR)
      || element.querySelector?.(cards.MUTATION_RELEVANT_SELECTOR));
  }

  function mutationNeedsFilter(mutation) {
    const target = mutation.target?.nodeType === Node.ELEMENT_NODE ? mutation.target : mutation.target?.parentElement;
    if (!target || isExtensionUiNode(target)) return false;
    if (mutation.attributeName === 'style' || mutation.attributeName === 'hidden') {
      return profile.actions && target.matches(NATIVE_FEEDBACK) && cards.isWithinScope(target);
    }
    if (!cards.isWithinScope(target)) {
      // A newly mounted/replaced scope container is reported on its parent.
      return mutation.type === 'childList' && [...mutation.addedNodes, ...mutation.removedNodes]
        .some((node) => node.nodeType === Node.ELEMENT_NODE && (
          node.matches(profile.scope) || node.querySelector(profile.scope)
        ));
    }
    const withinCard = target.closest(cards.CARD_SELECTOR);
    if (mutation.type === 'characterData') {
      return Boolean(withinCard && (
        target.closest(cards.TITLE_SELECTOR)
        || target.closest(cards.OWNER_SELECTOR)
        || target.closest(cards.GENERIC_SPECIAL_BADGE_SELECTOR)
      ));
    }
    if (mutation.type === 'attributes') {
      if (mutation.attributeName === 'class' || mutation.attributeName.startsWith('data-')) {
        // Class removal can turn a badge back into an ordinary element.
        return Boolean(withinCard);
      }
      return Boolean(target.matches(cards.MEDIA_LINK_SELECTOR) || (withinCard && (
        target.matches(cards.CARD_SELECTOR)
        || target.closest(cards.TITLE_SELECTOR)
        || target.closest(cards.OWNER_SELECTOR)
        || target.closest(cards.GENERIC_SPECIAL_BADGE_SELECTOR)
      )));
    }
    const changed = [...mutation.addedNodes, ...mutation.removedNodes].filter((node) => !isExtensionUiNode(node));
    if (!changed.length) return false;
    if (withinCard) return true;
    return changed.some((node) => elementHasRelevantContent(node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement));
  }

  function handlePageMutations(mutations) {
    let needsFilter = false;
    mutations.forEach((mutation) => {
      if (!mutationNeedsFilter(mutation)) return;
      needsFilter = true;
      const target = mutation.target?.nodeType === Node.ELEMENT_NODE ? mutation.target : mutation.target?.parentElement;
      const targetCard = cards.normalizeCardElement(target);
      if (targetCard) queueCardForFilter(targetCard);
      mutation.addedNodes.forEach((node) => {
        if (!isExtensionUiNode(node) && node.nodeType === Node.ELEMENT_NODE) queueCardsFromRoot(node);
      });
    });
    if (needsFilter) scheduleFilter();
  }

  // ---------- lifecycle ----------

  function applyEnabledState() {
    pageObserver?.disconnect();
    if (!isActive()) {
      cancelAnimationFrame(filterFrame);
      filterFrame = 0;
      scheduled = false;
      feedLoader?.dispose();
      exposure?.disconnect();
      feedLoader = null;
      qualityQueue.splice(0).forEach((bvid) => pendingQuality.delete(bvid));
      clearTimeout(pumpTimer);
      pumpTimer = 0;
      cardStates.forEach((state, card) => {
        clearCardVisualState(card, state);
        actions?.removeButtons(card);
      });
      cardStates.clear();
      pendingCards.clear();
      document.querySelectorAll('.btf-card-actions').forEach((element) => element.remove());
      currentRecords = [];
      broadcastState();
      return;
    }
    if (profile.feedLoader) {
      feedLoader ||= globalThis.BTFFeedLoader.create({ isActive: () => isActive() && hasValidExtensionContext() });
    }
    pageObserver?.observe(document.documentElement, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ['href', 'title', 'class', 'style', 'hidden', 'data-badge', 'data-tag', 'data-label']
    });
    requestFullFilter();
  }

  async function reloadChangedSettings() {
    if (!hasValidExtensionContext()) return;
    await loadSettings(false);
    if (hasValidExtensionContext()) applyEnabledState();
  }

  const RELEVANT_SYNC = new Set([
    SYNC_KEYS.enabled, SYNC_KEYS.titleKeywords, SYNC_KEYS.upKeywords, SYNC_KEYS.categoryKeywords,
    SYNC_KEYS.tagKeywords, SYNC_KEYS.specialTypes, SYNC_KEYS.specialTypesVersion, SYNC_KEYS.qualityEnabled,
    SYNC_KEYS.qualityMode, SYNC_KEYS.videoFilter, SYNC_KEYS.filterScope, SYNC_KEYS.legacyTitleKeywords
  ]);
  const RELEVANT_LOCAL = new Set([LOCAL_KEYS.blockedUpNames, LOCAL_KEYS.blockedUps, LOCAL_KEYS.blockedVideos]);

  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (!hasValidExtensionContext()) return;
    const relevant = areaName === 'sync' ? RELEVANT_SYNC : areaName === 'local' ? RELEVANT_LOCAL : null;
    if (relevant && Object.keys(changes).some((key) => relevant.has(key))) reloadChangedSettings();
  });

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!hasValidExtensionContext()) return;
    if (message?.type === 'BTF_GET_STATE') {
      sendResponse(stateMessage());
      return;
    }
    if (message?.type === 'BTF_SHOW_ONCE' && message.id) {
      temporarilyShown.add(message.id);
      requestFullFilter();
      sendResponse({ ok: true });
    }
  });

  function waitForDocumentRoot() {
    if (document.documentElement) return Promise.resolve();
    return new Promise((resolve) => {
      const observer = new MutationObserver(() => {
        if (document.documentElement) {
          observer.disconnect();
          resolve();
        }
      });
      observer.observe(document, { childList: true });
    });
  }

  async function init() {
    await waitForDocumentRoot();
    await loadSettings();
    if (!hasValidExtensionContext()) return;
    if (profile.actions) {
      actions = globalThis.BTFActions.create({
        cards,
        storage,
        getBlockedUp: (uid) => indexes.upByUid.get(String(uid)),
        onBlockedUpSaved: (list) => {
          settings.blockedUps = Config.normalizeBlockedUps(list);
          indexes = buildIndexes(settings);
        },
        refilter: requestFullFilter
      });
    }
    pageObserver = new MutationObserver(handlePageMutations);
    applyEnabledState();
  }

  init().catch(() => disposeInvalidatedContext());
})();
