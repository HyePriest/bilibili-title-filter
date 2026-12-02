(() => {
  'use strict';

  // Matching helpers shared by the content filter and the popup.
  // A keyword written as /pattern/flags is a regular expression; anything else
  // is a case-insensitive substring after full-width/half-width folding.

  function fold(value) {
    return String(value ?? '').normalize('NFKC').trim().toLocaleLowerCase();
  }

  function parseRegex(text) {
    const match = String(text).trim().match(/^\/(.+)\/([a-z]*)$/i);
    if (!match) {
      return null;
    }
    try {
      const flags = [...new Set(`${match[2].replace(/[gy]/g, '')}iu`)].join('');
      return new RegExp(match[1], flags);
    } catch {
      return null;
    }
  }

  function isValidKeyword(text) {
    const value = String(text ?? '').trim();
    if (!value) {
      return false;
    }
    return !/^\/.+\/[a-z]*$/i.test(value) || Boolean(parseRegex(value));
  }

  function compile(values) {
    const seen = new Set();
    const compiled = [];
    (Array.isArray(values) ? values : []).forEach((raw) => {
      const original = String(raw ?? '').trim();
      if (!original || seen.has(original)) {
        return;
      }
      seen.add(original);
      const regex = parseRegex(original);
      if (regex) {
        compiled.push({ original, regex });
      } else if (!/^\/.+\/[a-z]*$/i.test(original)) {
        compiled.push({ original, needle: fold(original) });
      }
    });
    return compiled;
  }

  // Returns the original keyword that matched, or ''.
  function match(value, compiled) {
    if (!value || !compiled?.length) {
      return '';
    }
    const text = String(value).normalize('NFKC');
    const folded = fold(text);
    for (const item of compiled) {
      if (item.regex ? item.regex.test(text) : (item.needle && folded.includes(item.needle))) {
        return item.original;
      }
    }
    return '';
  }

  // "12.3万" -> 123000, "1.2亿" -> 120000000, "8,421" -> 8421.
  function parseCount(text) {
    const match = String(text ?? '').replace(/[,\s]/g, '').match(/(\d+(?:\.\d+)?)(万|亿|w|k)?/i);
    if (!match) {
      return null;
    }
    const units = { 万: 1e4, w: 1e4, W: 1e4, 亿: 1e8, k: 1e3, K: 1e3 };
    return Math.round(Number(match[1]) * (units[match[2]] || 1));
  }

  // "1:02:03" -> 3723, "12:34" -> 754.
  function parseDuration(text) {
    const match = String(text ?? '').trim().match(/^(?:(\d+):)?(\d{1,2}):(\d{2})$/);
    if (!match) {
      return null;
    }
    return Number(match[1] || 0) * 3600 + Number(match[2]) * 60 + Number(match[3]);
  }

  function formatDuration(seconds) {
    const value = Math.max(0, Math.round(Number(seconds) || 0));
    const h = Math.floor(value / 3600);
    const m = Math.floor((value % 3600) / 60);
    const s = value % 60;
    const pad = (n) => String(n).padStart(2, '0');
    return h ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
  }

  function formatCount(count) {
    const value = Number(count) || 0;
    if (value >= 1e8) return `${(value / 1e8).toFixed(1).replace(/\.0$/, '')}亿`;
    if (value >= 1e4) return `${(value / 1e4).toFixed(1).replace(/\.0$/, '')}万`;
    return String(value);
  }

  globalThis.BTFMatcher = Object.freeze({
    fold,
    parseRegex,
    isValidKeyword,
    compile,
    match,
    parseCount,
    parseDuration,
    formatDuration,
    formatCount
  });
})();
