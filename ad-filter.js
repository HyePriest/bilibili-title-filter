(() => {
  'use strict';

  // Independent of homepage rules; also runs on video and search pages.
  const HIDDEN = 'data-btf-ad-hidden';
  const ENABLED = 'data-btf-ads-enabled';
  const AD_SLOT = [
    '.video-card-ad-small', '.video-card-ad', '.ad-report',
    '#slide_ad', '.slide-ad-exp', '.ad-floor-exp', '.strip-ad',
    '.bili-video-card__info--ad'
  ].join(',');
  const CARD = [
    '.feed-card', '.bili-feed-card', '.bili-video-card', '.floor-single-card',
    '.video-page-card-small', '.video-card', '.video-item'
  ].join(',');
  const MARKER = [
    '.ad-icon', '.ad-tag', '.ad-label', '.bili-video-card__stats--text',
    '.bili-video-card__info--ad-creative',
    '[class*="badge"]', '[data-is-ad="true"]', '[data-is-ad="1"]'
  ].join(',');
  const LINK = 'a[href*="cm.bilibili.com"],a[href*="/cm/api/"]';
  const SEARCH_SLOT = '.video-list.row > [class*="col_"]';
  const CANDIDATE = `${AD_SLOT},${CARD},${MARKER},${LINK},${SEARCH_SLOT}`;
  // The player (danmaku, progress, time display) mutates constantly; skipping it
  // keeps video pages cheap. No ad slot this script targets lives inside it.
  const EXCLUDED = [
    'header', '.bili-header', '#biliMainHeader', '#comment', '.comment-container', '.reply-list',
    '#bilibili-player', '.bpx-player-container', '#playerWrap', '.bpx-player-dm-wrap'
  ].join(',');
  const pending = new Set();
  const hidden = new Set();
  let enabled = false;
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
    each(element, LINK, link => { if (isAdLink(link)) matched = true; });
    each(element, MARKER, marker => {
      if (marker.matches('.ad-icon,.ad-tag,.ad-label,.bili-video-card__info--ad-creative,[data-is-ad="true"],[data-is-ad="1"]')
        || /^(广告|推广)$/.test(marker.textContent.trim())) matched = true;
    });
    return matched;
  }

  function slotFor(element) {
    // Collapse the outer grid item, not just its cover or link.
    return element.closest(SEARCH_SLOT)
      || element.closest('.feed-card')
      || element.closest('.floor-single-card')
      || element.closest('.bili-feed-card')
      || element.closest('.video-card-ad-small,.video-card-ad')
      || element.closest(CARD)
      || element.closest(AD_SLOT);
  }

  function reconcile(slot) {
    if (slot.isConnected && !slot.closest(EXCLUDED) && hasAdEvidence(slot)) {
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
    each(root, CANDIDATE, element => {
      const slot = slotFor(element);
      if (slot) slots.add(slot);
    });
    slots.forEach(reconcile);
  }

  function flush() {
    timer = 0;
    if (!enabled || disposed) return;
    if (!chrome.runtime?.id) { dispose(); return; }
    // Removing an ad marker or recycling a card must restore normal content.
    hidden.forEach(reconcile);
    const roots = [...pending];
    pending.clear();
    roots.forEach(root => {
      if (root.isConnected && !roots.some(other => other !== root && other.contains(root))) scan(root);
    });
  }

  function queue(root) {
    if (!enabled || !root) return;
    pending.add(root);
    if (!timer) timer = setTimeout(flush, 50);
  }

  const observer = new MutationObserver(records => {
    for (const record of records) {
      const target = record.target.nodeType === 1 ? record.target : record.target.parentElement;
      if (!target || target.closest(EXCLUDED)) continue;
      // Batch relevant subtrees instead of rescanning the document on player ticks.
      const owner = slotFor(target);
      if (owner) queue(owner);
      else if (hidden.has(target)) queue(target);
      if (record.type === 'childList') {
        record.addedNodes.forEach(node => {
          if (node.nodeType === 1 && (node.matches(CANDIDATE) || node.querySelector(CANDIDATE))) queue(node);
        });
        const removedHiddenSlot = hidden.size > 0 && [...record.removedNodes].some(node =>
          node.nodeType === 1 && [...hidden].some(slot => node === slot || node.contains(slot)));
        if (removedHiddenSlot && !timer) timer = setTimeout(flush, 50);
      } else if (!owner && target.matches(CANDIDATE)) {
        queue(target);
      }
    }
  });

  function applyEnabled(value) {
    if (disposed) return;
    enabled = value !== false;
    observer.disconnect();
    clearTimeout(timer);
    timer = 0;
    pending.clear();
    if (!enabled) {
      document.documentElement?.removeAttribute(ENABLED);
      hidden.forEach(slot => slot.removeAttribute(HIDDEN));
      hidden.clear();
      return;
    }
    document.documentElement?.setAttribute(ENABLED, 'true');
    scan(document);
    observer.observe(document, {
      childList: true, subtree: true, characterData: true,
      attributes: true, attributeFilter: ['class', 'id', 'href', 'data-is-ad']
    });
  }

  function onSettings(changes, area) {
    if (area === 'sync' && changes.btfEnabled) {
      settingsRevision += 1;
      applyEnabled(changes.btfEnabled.newValue);
    }
  }

  function dispose() {
    applyEnabled(false);
    disposed = true;
    chrome.storage.onChanged.removeListener(onSettings);
    chrome.runtime.onMessage.removeListener(onMessage);
  }

  function onMessage(message, _sender, respond) {
    if (message?.type === 'BTF_GET_AD_STATE') {
      respond({ active: !disposed, enabled });
    }
  }

  chrome.runtime.onMessage.addListener(onMessage);
  chrome.storage.onChanged.addListener(onSettings);
  const revision = settingsRevision;
  chrome.storage.sync.get({ btfEnabled: true }, result => {
    if (chrome.runtime.lastError || revision !== settingsRevision) return;
    applyEnabled(result.btfEnabled);
  });
  document.addEventListener('DOMContentLoaded', () => {
    if (enabled) applyEnabled(true);
  }, { once: true });
})();
