(() => {
  'use strict';

  // Ad blocking for every Bilibili page this extension runs on.
  // - Publishes enabled categories as <html data-btf-ad-*> attributes; the
  //   static slots are hidden by ad-filter.css from the first paint.
  // - Detects mixed video cards that are ads (ad badge, cm.bilibili.com link)
  //   and hides their outer grid item so remaining cards close the gap.
  // - Tells the MAIN-world page hook which API responses to clean.

  const Config = globalThis.BTFConfig;
  const { SYNC_KEYS } = Config;
  const HIDDEN = 'data-btf-ad-hidden';
  const HOOK_ATTRIBUTE = 'data-btf-hook';
  const AD_SLOT = [
    '.video-card-ad-small', '.video-card-ad', '.ad-report',
    '#slide_ad', '.slide-ad-exp', '.ad-floor-exp', '.strip-ad',
    '.bili-video-card__info--ad', '.bili-video-card__ad', '.bili-video-card__image--ad',
    '.bili-ad-card', '.feed-card-ad', '.video-card-ad-large', '.ad-card', '.ad-banner'
  ].join(',');
  const CARD = [
    '.feed-card', '.bili-feed-card', '.bili-video-card', '.floor-single-card',
    '.video-page-card-small', '.video-card', '.video-item', '.floor-card', '.bili-video-card-small'
  ].join(',');
  const STRONG_MARKER = [
    '.ad-badge', '.bili-ad-icon', '.bili-video-card__info--ad-icon', '.bili-video-card__info--ad-tag',
    '[data-ad-id]:not([data-ad-id=""]):not([data-ad-id="0"])', '[data-goto="ad"]', '[data-goto^="ad_"]',
    'svg use[href$="#icon-ad"]', 'svg use[*|href$="#icon-ad"]',
    '.ad-icon', '.ad-tag', '.ad-label', '.bili-video-card__info--ad-creative',
    '.bili-video-card__info--creative-ad', '[data-is-ad="true"]', '[data-is-ad="1"]'
  ].join(',');
  const TEXT_MARKER = [
    '.bili-video-card__stats--text', '[class*="badge"]', '[class*="tag"]', '[class*="label"]',
    '.bili-video-card__info--bottom span', '.floor-title', '[aria-label="广告"]', '[aria-label="推广"]',
    '[data-badge]', '[data-label]', '[data-tag]', 'svg title', 'img[alt="广告"]', 'img[alt="推广"]'
  ].join(',');
  const MARKER = `${STRONG_MARKER},${TEXT_MARKER}`;
  const LINK = 'a[href*="cm.bilibili.com"],a[href*="/cm/api/"]';
  const SEARCH_SLOT = '.video-list.row > [class*="col_"]';
  const CANDIDATE = `${AD_SLOT},${CARD},${MARKER},${LINK},${SEARCH_SLOT}`;
  // The player and comment area mutate constantly and hold no card ads.
  const EXCLUDED = [
    'header', '.bili-header', '#biliMainHeader', '#comment', '.comment-container', '.reply-list',
    '#bilibili-player', '.bpx-player-container', '#playerWrap', '.bpx-player-dm-wrap'
  ].join(',');

  const pending = new Set();
  const hidden = new Set();
  let options = Config.activeAdOptions({});
  let detecting = false;
  let timer = 0;
  let disposed = false;
  let settingsRevision = 0;

  function each(root, selector, callback) {
    if (root.matches?.(selector)) callback(root);
    root.querySelectorAll?.(selector).forEach(callback);
  }

  function isAdLink(element) {
    try {
      const url = new URL(element.getAttribute('href'), location.href);
      return url.hostname === 'cm.bilibili.com'
        || (url.hostname === 'www.bilibili.com' && url.pathname.startsWith('/cm/api/'));
    } catch {
      return false;
    }
  }

  function hasAdEvidence(element) {
    if (element.matches(AD_SLOT) || element.querySelector(AD_SLOT)) return true;
    let matched = false;
    each(element, LINK, (link) => { if (!matched && isAdLink(link)) matched = true; });
    if (matched) return true;
    each(element, MARKER, (marker) => {
      // Text badges count only when they say exactly 广告 / 推广, so titles
      // such as “我为什么讨厌广告” never match.
      if (!matched && (marker.matches(STRONG_MARKER) || [
        marker.textContent, marker.getAttribute('aria-label'), marker.getAttribute('alt'),
        marker.dataset.badge, marker.dataset.label, marker.dataset.tag
      ].some(value => value && /^(广告|推广|商业推广|赞助推广|廣告)$/.test(value.replace(/\s/g, ''))))) {
        matched = true;
      }
    });
    return matched;
  }

  function slotFor(element) {
    // Collapse the outer grid item, not just its cover or link.
    return element.closest(SEARCH_SLOT)
      || element.closest('.feed-card')
      || element.closest('.floor-single-card')
      || element.closest('.bili-feed-card')
      || element.closest('.feed-card-ad,.bili-ad-card,.video-card-ad-large')
      || element.closest('.video-card-ad-small,.video-card-ad')
      || element.closest(CARD)
      || element.closest(AD_SLOT);
  }

  function reconcile(slot) {
    if (detecting && slot.isConnected && !slot.closest(EXCLUDED) && hasAdEvidence(slot)) {
      if (slot.getAttribute(HIDDEN) !== 'true') slot.setAttribute(HIDDEN, 'true');
      hidden.add(slot);
    } else {
      slot.removeAttribute(HIDDEN);
      hidden.delete(slot);
    }
  }

  function scan(root) {
    const slots = new Set();
    const owner = root.nodeType === 1 ? slotFor(root) : null;
    if (owner) slots.add(owner);
    each(root, CANDIDATE, (element) => {
      const slot = slotFor(element);
      if (slot) slots.add(slot);
    });
    slots.forEach(reconcile);
  }

  function contextValid() {
    try {
      return Boolean(chrome.runtime?.id);
    } catch {
      return false;
    }
  }

  function flush() {
    timer = 0;
    if (!detecting || disposed) return;
    if (!contextValid()) { dispose(); return; }
    // Removing an ad marker or recycling a card must restore normal content.
    hidden.forEach(reconcile);
    const roots = [...pending];
    pending.clear();
    roots.forEach((root) => {
      if (root.isConnected && !roots.some((other) => other !== root && other.contains(root))) scan(root);
    });
  }

  function queue(root) {
    if (!detecting || !root) return;
    pending.add(root);
    if (!timer) timer = requestAnimationFrame(flush);
  }

  const observer = new MutationObserver((records) => {
    for (const record of records) {
      const target = record.target.nodeType === 1 ? record.target : record.target.parentElement;
      if (!target || target.closest('[data-btf-ui]') || target.closest(EXCLUDED)) continue;
      if (record.type === 'childList' && [...record.addedNodes, ...record.removedNodes]
        .every(node => node.matches?.('[data-btf-ui]'))) continue;
      // Batch relevant subtrees instead of rescanning the whole document.
      const owner = slotFor(target);
      if (owner) queue(owner);
      else if (hidden.has(target)) queue(target);
      if (record.type === 'childList') {
        record.addedNodes.forEach((node) => {
          if (node.nodeType === 1 && (node.matches(CANDIDATE) || node.querySelector(CANDIDATE))) queue(node);
        });
        const removedHiddenSlot = hidden.size > 0 && [...record.removedNodes].some((node) => (
          node.nodeType === 1 && [...hidden].some((slot) => node === slot || node.contains(slot))
        ));
        if (removedHiddenSlot && !timer) timer = requestAnimationFrame(flush);
      } else if (!owner && target.matches(CANDIDATE)) {
        queue(target);
      }
    }
  });

  function publishAttributes() {
    const root = document.documentElement;
    if (!root) return;
    Config.AD_CATEGORIES.forEach(({ id }) => {
      const attribute = `data-btf-ad-${id.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`;
      if (options[id]) root.setAttribute(attribute, 'true');
      else root.removeAttribute(attribute);
    });
    root.setAttribute(HOOK_ATTRIBUTE, JSON.stringify({ feed: options.feed, comment: options.comment }));
  }

  function apply(nextOptions) {
    if (disposed) return;
    options = nextOptions;
    publishAttributes();
    observer.disconnect();
    cancelAnimationFrame(timer);
    timer = 0;
    pending.clear();
    detecting = Boolean(options.feed);
    if (!detecting) {
      hidden.forEach((slot) => slot.removeAttribute(HIDDEN));
      hidden.clear();
      return;
    }
    if (!document.documentElement) return;
    scan(document);
    observer.observe(document, {
      childList: true, subtree: true, characterData: true,
      attributes: true, attributeFilter: ['class', 'id', 'href', 'data-is-ad', 'data-goto', 'data-ad-id',
        'data-badge', 'data-tag', 'data-label', 'aria-label', 'alt']
    });
  }

  let rawSettings = {};
  function settingsFrom(raw) {
    return Config.activeAdOptions({
      enabled: raw[SYNC_KEYS.enabled],
      adsEnabled: raw[SYNC_KEYS.adsEnabled],
      adOptions: raw[SYNC_KEYS.adOptions]
    });
  }

  function onSettings(changes, area) {
    if (area !== 'sync') return;
    const keys = [SYNC_KEYS.enabled, SYNC_KEYS.adsEnabled, SYNC_KEYS.adOptions].filter((key) => changes[key]);
    if (!keys.length) return;
    settingsRevision += 1;
    keys.forEach((key) => { rawSettings[key] = changes[key].newValue; });
    apply(settingsFrom(rawSettings));
  }

  function onMessage(message, _sender, respond) {
    if (message?.type === 'BTF_GET_AD_STATE') {
      respond({
        active: !disposed,
        enabled: Object.values(options).some(Boolean),
        options,
        hiddenCards: hidden.size,
        removedFromFeed: Number(document.documentElement?.getAttribute('data-btf-hook-removed') || 0)
      });
    }
  }

  function dispose() {
    apply(Config.activeAdOptions({ enabled: false }));
    disposed = true;
    try {
      chrome.storage.onChanged.removeListener(onSettings);
      chrome.runtime.onMessage.removeListener(onMessage);
    } catch {
      // The extension context is already gone.
    }
  }

  chrome.runtime.onMessage.addListener(onMessage);
  chrome.storage.onChanged.addListener(onSettings);
  const revision = settingsRevision;
  chrome.storage.sync.get({
    [SYNC_KEYS.enabled]: true,
    [SYNC_KEYS.adsEnabled]: true,
    [SYNC_KEYS.adOptions]: null
  }, (result) => {
    if (chrome.runtime.lastError || revision !== settingsRevision) return;
    rawSettings = { ...result };
    apply(settingsFrom(rawSettings));
  });
  document.addEventListener('DOMContentLoaded', () => {
    if (detecting) apply(options);
  }, { once: true });
})();
