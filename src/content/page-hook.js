(() => {
  'use strict';

  // Runs in the page's MAIN world at document_start.
  // 1. Response filter: removes ads from the homepage recommendation API and
  //    Bilibili-inserted search links from comment APIs before the site's own
  //    code renders them (fetch and XMLHttpRequest).
  // 2. Native “不感兴趣” bridge for the homepage card buttons.
  // The isolated-world ad filter publishes enabled categories as JSON in
  // <html data-btf-hook>; missing config means defaults (all on).

  if (globalThis.BTFPageHook) {
    return;
  }

  const CONFIG_ATTRIBUTE = 'data-btf-hook';
  const COUNTER_ATTRIBUTE = 'data-btf-hook-removed';
  const FEED_URL = /\/x\/web-interface\/(?:wbi\/)?index\/top\/(?:feed\/)?rcmd/;
  const COMMENT_URL = /\/x\/v2\/reply(?:\/|\?|$)/;

  function config() {
    try {
      const raw = document.documentElement?.getAttribute(CONFIG_ATTRIBUTE);
      return raw ? JSON.parse(raw) : { feed: true, comment: true };
    } catch {
      return { feed: true, comment: true };
    }
  }

  function countRemoved(count) {
    const root = document.documentElement;
    if (!count || !root) {
      return;
    }
    root.setAttribute(COUNTER_ATTRIBUTE, String(Number(root.getAttribute(COUNTER_ATTRIBUTE) || 0) + count));
  }

  function hasContent(value) {
    return Boolean(value && typeof value === 'object' && Object.keys(value).length);
  }

  function isAdItem(item) {
    if (!item || typeof item !== 'object') {
      return false;
    }
    return [item.goto, item.card_goto, item.card_type].some(value => /^ad(?:$|[_-])/i.test(value))
      || [true, 1, '1', 'true'].includes(item.is_ad)
      || Number(item.ad_id) > 0
      || hasContent(item.business_info)
      || hasContent(item.ad_info);
  }

  // Returns true when the payload was changed.
  function filterFeedPayload(json) {
    const list = json?.data?.item;
    if (!Array.isArray(list)) {
      return false;
    }
    const kept = list.filter((item) => !isAdItem(item));
    const removed = list.length - kept.length;
    if (!removed) {
      return false;
    }
    json.data.item = kept;
    countRemoved(removed);
    return true;
  }

  function isSearchWord(link) {
    return Boolean(link?.extra?.is_word_search)
      || /search\.bilibili\.com\/all/.test(String(link?.pc_url || ''))
      || /bilibili:\/\/search/.test(String(link?.app_url_schema || ''));
  }

  function stripReply(reply, state) {
    if (!reply || typeof reply !== 'object' || state.seen.has(reply)) {
      return;
    }
    state.seen.add(reply);
    const links = reply.content?.jump_url;
    if (links && typeof links === 'object') {
      Object.keys(links).forEach((keyword) => {
        if (isSearchWord(links[keyword])) {
          delete links[keyword];
          state.changed = true;
        }
      });
    }
    (Array.isArray(reply.replies) ? reply.replies : []).forEach((child) => stripReply(child, state));
  }

  function stripCommentPayload(json) {
    const data = json?.data;
    if (!data || typeof data !== 'object') {
      return false;
    }
    const state = { changed: false, seen: new Set() };
    ['cm', 'cm_info'].forEach((key) => {
      if (hasContent(data[key])) {
        delete data[key];
        state.changed = true;
      }
    });
    [data.replies, data.top_replies, data.hots].forEach((list) => {
      (Array.isArray(list) ? list : []).forEach((reply) => stripReply(reply, state));
    });
    [data.root, data.top?.upper, data.top?.admin, data.upper?.top].forEach((reply) => stripReply(reply, state));
    return state.changed;
  }

  function handlerFor(url) {
    const current = config();
    if (current.feed && FEED_URL.test(url)) {
      return filterFeedPayload;
    }
    if (current.comment && COMMENT_URL.test(url)) {
      return stripCommentPayload;
    }
    return null;
  }

  function requestUrl(input) {
    if (typeof input === 'string') return input;
    if (input instanceof URL) return input.href;
    return String(input?.url || '');
  }

  const nativeFetch = globalThis.fetch;
  if (typeof nativeFetch === 'function') {
    globalThis.fetch = async function btfFetch(input, init) {
      const handler = handlerFor(requestUrl(input));
      const response = await nativeFetch.call(this, input, init);
      if (!handler || !response.ok) {
        return response;
      }
      try {
        const json = JSON.parse(await response.clone().text());
        if (!handler(json)) {
          return response;
        }
        const modified = new Response(JSON.stringify(json), {
          status: response.status,
          statusText: response.statusText,
          headers: response.headers
        });
        Object.defineProperties(modified, {
          url: { value: response.url },
          redirected: { value: response.redirected }
        });
        return modified;
      } catch {
        return response;
      }
    };
  }

  const nativeOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function btfOpen(method, url, ...rest) {
    const handler = handlerFor(String(url || ''));
    if (handler) {
      // Registered before the site's own handlers (set after open()), so the
      // body is rewritten before they read it.
      this.addEventListener('readystatechange', () => {
        if (this.readyState !== 4 || this.status < 200 || this.status >= 300) {
          return;
        }
        try {
          const type = this.responseType;
          if (type === 'json') {
            if (this.response) handler(this.response);
            return;
          }
          if (type && type !== 'text') {
            return;
          }
          const json = JSON.parse(this.responseText);
          if (!handler(json)) {
            return;
          }
          const text = JSON.stringify(json);
          Object.defineProperty(this, 'responseText', { configurable: true, get: () => text });
          Object.defineProperty(this, 'response', { configurable: true, get: () => text });
        } catch {
          // Leave unparsable responses untouched.
        }
      });
    }
    return nativeOpen.call(this, method, url, ...rest);
  };

  globalThis.BTFPageHook = Object.freeze({ filterFeedPayload, stripCommentPayload, isAdItem });

  // ---- native “内容不感兴趣” bridge (homepage cards) ----

  const REQUEST_EVENT = 'btf-native-dislike-request';
  const RESPONSE_EVENT = 'btf-native-dislike-response';
  const activeCards = new WeakSet();

  function wait(delay) {
    return new Promise((resolve) => setTimeout(resolve, delay));
  }

  function dispatchPointerPresence(element) {
    if (!element) {
      return;
    }
    ['mouseenter', 'mouseover'].forEach((type) => {
      element.dispatchEvent(new MouseEvent(type, { bubbles: type === 'mouseover', cancelable: true, view: window }));
    });
  }

  function isVisible(element) {
    if (!element?.isConnected) {
      return false;
    }
    const style = getComputedStyle(element);
    const rect = element.getBoundingClientRect();
    return style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0;
  }

  function findContentDislikeOption(anchor) {
    const selector = '.bili-video-card__info--no-interest-panel--item, .bili-live-card__info--no-interest-panel--item';
    const candidates = [...document.querySelectorAll(selector)].filter((element) => (
      element.textContent?.trim() === '内容不感兴趣' && isVisible(element)
    ));
    const anchorRect = anchor.getBoundingClientRect();
    const distance = (element) => {
      const rect = element.getBoundingClientRect();
      return Math.abs(rect.left - anchorRect.left) + Math.abs(rect.top - anchorRect.bottom);
    };
    return candidates.sort((left, right) => distance(left) - distance(right))[0] || null;
  }

  async function waitForElement(readElement, timeout = 1200) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      const element = readElement();
      if (element) {
        return element;
      }
      await wait(40);
    }
    return null;
  }

  function respond(card, requestId, status, message = '') {
    card.dataset.btfNativeDislikeResponseId = requestId;
    card.dataset.btfNativeDislikeStatus = status;
    card.dataset.btfNativeDislikeMessage = message;
    card.dispatchEvent(new Event(RESPONSE_EVENT, { bubbles: true }));
  }

  async function triggerNativeDislike(card, requestId) {
    const nativeCard = card.matches?.('.enable-no-interest') ? card : card.querySelector('.enable-no-interest');
    if (!nativeCard) {
      throw new Error('这张卡片没有 B 站原生“不感兴趣”功能');
    }
    const wrap = nativeCard.querySelector('.bili-video-card__wrap, .bili-live-card__wrap');
    const trigger = nativeCard.querySelector('.bili-video-card__info--no-interest, .bili-live-card__info--no-interest');
    if (!trigger) {
      throw new Error('没有找到 B 站原生“不感兴趣”入口');
    }
    dispatchPointerPresence(wrap || nativeCard);
    dispatchPointerPresence(trigger.parentElement);
    dispatchPointerPresence(trigger);

    const option = await waitForElement(() => findContentDislikeOption(trigger));
    if (!option) {
      throw new Error('B 站原生“不感兴趣”菜单没有展开');
    }
    option.click();

    const applied = await waitForElement(() => {
      const overlay = nativeCard.querySelector('.bili-video-card__no-interest, .bili-live-card__no-interest');
      return isVisible(overlay) ? overlay : null;
    }, 800);
    if (!applied) {
      throw new Error('B 站原生“不感兴趣”状态没有生效');
    }
    respond(card, requestId, 'ok');
  }

  document.addEventListener(REQUEST_EVENT, (event) => {
    // The content script dispatches on the exact card carrying the request id
    // (possibly an outer .floor-single-card / .floor-card wrapper).
    const target = event.target;
    const card = target?.dataset?.btfNativeDislikeRequestId
      ? target
      : target?.closest?.('.feed-card, .bili-feed-card, .floor-single-card, .floor-card, .bili-video-card');
    const requestId = String(card?.dataset.btfNativeDislikeRequestId || '');
    if (!card || !requestId || activeCards.has(card)) {
      return;
    }
    activeCards.add(card);
    triggerNativeDislike(card, requestId)
      .catch((error) => respond(card, requestId, 'error', String(error?.message || error)))
      .finally(() => activeCards.delete(card));
  }, true);
})();
