(() => {
  'use strict';

  // Video card discovery and reading. Pure DOM helpers, parameterised by the
  // page profile so the same code serves the homepage, video-page
  // recommendations, search results and the popular pages.

  const Special = globalThis.BTFSpecialTypes;
  const Matcher = globalThis.BTFMatcher;

  const PROFILES = Object.freeze({
    home: {
      id: 'home', label: '首页', scope: 'main',
      quality: true, special: true, actions: true, feedLoader: true
    },
    video: {
      id: 'video', label: '播放页推荐',
      scope: '.right-container, .recommend-list-v1, .rec-list, .recommend-list-container, #reco_list',
      quality: false, special: false, actions: false, feedLoader: false
    },
    search: {
      id: 'search', label: '搜索结果',
      scope: '.search-content, .search-page, .search-layout, main',
      quality: false, special: false, actions: false, feedLoader: false
    },
    popular: {
      id: 'popular', label: '热门 / 排行榜',
      scope: '.popular-container, .popular-video-container, .rank-container, .rank-list, main',
      quality: false, special: false, actions: false, feedLoader: false
    }
  });

  function detectProfile(loc = location) {
    const path = loc.pathname;
    if (loc.hostname === 'search.bilibili.com') return PROFILES.search;
    if (path === '/' || path === '/index.html') return PROFILES.home;
    if (/^\/(?:video|list|bangumi\/play)\//.test(path)) return PROFILES.video;
    if (/^\/v\/popular\//.test(path)) return PROFILES.popular;
    return null;
  }

  const CARD_SELECTOR = [
    '.feed-card', '.bili-feed-card', '.bili-video-card', '.video-card', '.floor-single-card',
    '.floor-card', '.small-item', '.rank-item', '.popular-video-card', '.video-page-card-small'
  ].join(',');
  const OUTER_CARD_SELECTOR = '.feed-card, .bili-feed-card, .floor-single-card, .floor-card';
  const SEARCH_SLOT = '.video-list.row > [class*="col_"]';
  const MEDIA_LINK_SELECTOR = [
    'a[href*="/video/"]', 'a[href*="/cheese/"]', 'a[href*="cheese.bilibili.com"]', 'a[href*="live.bilibili.com"]'
  ].join(',');
  const BADGE_CANDIDATE_SELECTOR = [
    '[class*="badge"]', '[class*="tag"]', '[class*="label"]', '[data-badge]', '[data-tag]', '[data-label]'
  ].join(',');
  const GENERIC_SPECIAL_BADGE_SELECTOR = [
    '.bili-video-card__image--badge', '[class*="image"][class*="badge"]',
    '[class*="cover"][class*="badge"]', '[class*="pic"][class*="badge"]'
  ].join(',');
  const TITLE_SELECTORS = [
    '.bili-video-card__info--tit', '.video-name', 'a.title', 'a[href*="/video/"][title]', '.title'
  ];
  const OWNER_SELECTORS = [
    '.bili-video-card__info--author', 'a.bili-video-card__info--owner', 'a.up-name', '.up-name',
    '.upname .name', '.up-name__text', 'a[href*="space.bilibili.com/"]'
  ];
  const DURATION_SELECTOR = [
    '.bili-video-card__stats__duration', '.duration', '.length', '.video-card__duration', '.bili-video-card__duration'
  ].join(',');
  const VIEWS_SELECTOR = [
    '.bili-video-card__stats--item', '.playinfo', '.play-text', '.video-stat .play', '.data-box.play'
  ].join(',');
  const TITLE_SELECTOR = TITLE_SELECTORS.join(',');
  const OWNER_SELECTOR = OWNER_SELECTORS.join(',');
  const MUTATION_RELEVANT_SELECTOR = [CARD_SELECTOR, MEDIA_LINK_SELECTOR, GENERIC_SPECIAL_BADGE_SELECTOR].join(',');
  const POPUP_EXCLUDE = 'header, .bili-header, .v-popover, .header-popover';

  function normalizeUrl(value) {
    if (!value) return '';
    try {
      return new URL(value, location.href).href;
    } catch {
      return value.startsWith('//') ? `${location.protocol}${value}` : value;
    }
  }

  function getBvid(url) {
    const match = String(url || '').match(/\/video\/(BV[0-9A-Za-z]{10})/i);
    return match ? `BV${match[1].slice(2)}` : '';
  }

  function getLiveRoomId(url) {
    return String(url || '').match(/live\.bilibili\.com\/(\d+)/i)?.[1] || '';
  }

  function queryWithin(root, selector) {
    const elements = [];
    if (root?.nodeType === Node.ELEMENT_NODE && root.matches(selector)) elements.push(root);
    root?.querySelectorAll?.(selector).forEach((element) => elements.push(element));
    return elements;
  }

  function create(profile) {
    const scopeSelector = profile.scope;

    function isWithinScope(element) {
      return Boolean(element?.closest?.(scopeSelector) && !element.closest(POPUP_EXCLUDE));
    }

    function hasImagePreview(element) {
      return Boolean(element?.matches?.('img') || element?.querySelector?.('img'));
    }

    function hasMediaPreview(element) {
      return Boolean(element?.querySelector?.('img')
        && (element.matches?.(MEDIA_LINK_SELECTOR) || element.querySelector?.(MEDIA_LINK_SELECTOR)));
    }

    function isPlausibleCardCandidate(element) {
      if (!element || !isWithinScope(element) || element.matches?.(`html, body, header, nav, #i_cecream, ${scopeSelector}`)) {
        return false;
      }
      const known = [...element.querySelectorAll(CARD_SELECTOR)];
      const independent = known.filter((candidate, index) => (
        !known.some((other, otherIndex) => otherIndex !== index && other.contains(candidate))
      ));
      if (independent.length > 1 || element.querySelectorAll(MEDIA_LINK_SELECTOR).length > 2) {
        return false;
      }
      const rect = element.getBoundingClientRect();
      return !(rect.width > innerWidth * 0.8 && rect.height > innerHeight * 0.8);
    }

    function closestMediaCard(element, allowImageOnly = false) {
      const known = element.closest?.(CARD_SELECTOR);
      if (known) {
        return known.closest(OUTER_CARD_SELECTOR) || known;
      }
      let node = element;
      for (let depth = 0; depth < 8 && node?.parentElement; depth += 1) {
        const hasPreview = allowImageOnly ? hasImagePreview(node) : hasMediaPreview(node);
        if (hasPreview && node.matches?.('article, li, [class*="card"]') && isPlausibleCardCandidate(node)) {
          return node;
        }
        node = node.parentElement;
      }
      return null;
    }

    function normalizeCardElement(element) {
      if (!element) return null;
      const known = element.matches?.(CARD_SELECTOR) ? element : element.closest?.(CARD_SELECTOR);
      if (!known) {
        const mediaLink = element.matches?.(MEDIA_LINK_SELECTOR) ? element : element.querySelector?.(MEDIA_LINK_SELECTOR);
        const card = mediaLink ? closestMediaCard(mediaLink) : null;
        return isWithinScope(card) ? card : null;
      }
      const card = known.closest('.feed-card')
        || known.closest('.bili-feed-card')
        || known.closest('.floor-single-card')
        || known.closest('.floor-card')
        || known.closest('.bili-video-card')
        || known;
      return isWithinScope(card) ? card : null;
    }

    function specialTypeFromElement(element, specialIndex) {
      return Special.matchTextValues([
        element.textContent,
        element.getAttribute('title'),
        element.getAttribute('aria-label'),
        element.getAttribute('data-badge'),
        element.getAttribute('data-tag'),
        element.getAttribute('data-label'),
        element.querySelector?.('img[alt]')?.getAttribute('alt')
      ], specialIndex);
    }

    // Map<card, specialTypeHint>
    function collectCards(root, specialIndex) {
      const cards = new Map();
      const add = (card, hint = '') => {
        if (card && isWithinScope(card)) cards.set(card, cards.get(card) || hint);
      };
      queryWithin(root, CARD_SELECTOR).forEach((element) => add(normalizeCardElement(element)));
      queryWithin(root, MEDIA_LINK_SELECTOR).forEach((link) => {
        const card = closestMediaCard(link);
        if (card && (card.querySelector('img') || link.querySelector('img'))) add(card);
      });
      if (profile.special && specialIndex?.size) {
        queryWithin(root, GENERIC_SPECIAL_BADGE_SELECTOR).forEach((element) => {
          const type = specialTypeFromElement(element, specialIndex);
          const card = type ? closestMediaCard(element, true) : null;
          if (card && hasImagePreview(card)) add(card, type);
        });
      }
      return cards;
    }

    function readTitleInfo(card) {
      for (const selector of TITLE_SELECTORS) {
        const element = card.matches(selector) ? card : card.querySelector(selector);
        if (!element) continue;
        const title = (element.getAttribute('title') || element.textContent || '').trim();
        if (!title) continue;
        const link = element.closest('a') || card.querySelector('a[href*="/video/"]');
        return { title, url: normalizeUrl(link?.getAttribute('href') || '') };
      }
      return { title: '', url: normalizeUrl(card.querySelector('a[href*="/video/"]')?.getAttribute('href') || '') };
    }

    function readOwnerInfo(card) {
      let ownerElement = null;
      for (const selector of OWNER_SELECTORS) {
        ownerElement = card.querySelector(selector);
        if (ownerElement) break;
      }
      const ownerLink = ownerElement?.closest('a[href*="space.bilibili.com/"]')
        || card.querySelector('a[href*="space.bilibili.com/"]');
      const href = normalizeUrl(ownerLink?.getAttribute('href') || '');
      const upUid = href.match(/space\.bilibili\.com\/(\d+)/)?.[1] || '';
      const upName = (
        ownerElement?.getAttribute('title')
        || ownerElement?.querySelector?.('[title]')?.getAttribute('title')
        || ownerElement?.textContent
        || ''
      ).trim();
      return { upName, upUid, ownerElement, ownerLink };
    }

    function readCover(card) {
      const image = card.querySelector('img');
      return normalizeUrl(image?.currentSrc || image?.getAttribute('src') || image?.getAttribute('data-src') || '');
    }

    function readStats(card) {
      const durationText = card.querySelector(DURATION_SELECTOR)?.textContent || '';
      const viewsNode = card.querySelector(VIEWS_SELECTOR);
      const viewsText = viewsNode?.querySelector('span')?.textContent || viewsNode?.textContent || '';
      return {
        duration: Matcher.parseDuration(durationText),
        views: Matcher.parseCount(viewsText)
      };
    }

    function readSpecialType(card, specialIndex) {
      if (!profile.special || !specialIndex?.size) return '';
      const links = [...card.querySelectorAll('a[href]')]
        .map((link) => normalizeUrl(link.getAttribute('href') || ''))
        .filter(Boolean);
      const urlMatch = Special.matchUrls(links, specialIndex);
      if (urlMatch) return urlMatch;
      const excluded = [
        ...TITLE_SELECTORS.flatMap((selector) => [...card.querySelectorAll(selector)]),
        ...OWNER_SELECTORS.flatMap((selector) => [...card.querySelectorAll(selector)])
      ];
      for (const element of card.querySelectorAll(BADGE_CANDIDATE_SELECTOR)) {
        if (excluded.some((node) => element === node || element.contains(node) || node.contains(element))) continue;
        const match = specialTypeFromElement(element, specialIndex);
        if (match) return match;
      }
      return '';
    }

    function findLayoutSlot(card) {
      return card.closest(SEARCH_SLOT)
        || card.closest('.feed-card')
        || card.closest('.floor-single-card')
        || card.closest('.bili-feed-card')
        || card.closest('.bili-video-card')
        || card.closest('.video-card')
        || card.closest('.floor-card')
        || card.closest('.small-item')
        || card.closest('.rank-item')
        || card.closest('.popular-video-card')
        || card.closest('.video-page-card-small')
        || (isPlausibleCardCandidate(card) ? card : null);
    }

    return {
      profile,
      CARD_SELECTOR,
      MEDIA_LINK_SELECTOR,
      TITLE_SELECTOR,
      OWNER_SELECTOR,
      GENERIC_SPECIAL_BADGE_SELECTOR,
      MUTATION_RELEVANT_SELECTOR,
      isWithinScope,
      isPlausibleCardCandidate,
      normalizeCardElement,
      collectCards,
      readTitleInfo,
      readOwnerInfo,
      readCover,
      readStats,
      readSpecialType,
      findLayoutSlot
    };
  }

  globalThis.BTFCards = Object.freeze({
    PROFILES,
    detectProfile,
    create,
    normalizeUrl,
    getBvid,
    getLiveRoomId,
    queryWithin
  });
})();
