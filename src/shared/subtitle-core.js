(() => {
  'use strict';

  // Subtitle extraction core (formerly the standalone “B站字幕提取器” popup).
  // Reads subtitles that Bilibili already generated for a video (including
  // “中文 AI”); never performs speech recognition and never uploads anything.
  // UI code lives in src/popup/subtitle-panel.js.

  const BVID_PATTERN = /\/video\/(BV[a-zA-Z0-9]{10})(?:\/|\?|#|$)/;
  const MIXIN_TAB = [46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49, 33, 9, 42, 19,
    29, 28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21,
    56, 59, 6, 63, 57, 62, 11, 36, 20, 34, 44, 52];
  const TIMEOUT = 14000;

  function sanitizeName(value) {
    return String(value ?? '').replace(/[<>:"/\\|?*\x00-\x1F]/g, '_').trim().slice(0, 80) || 'bilibili-subtitles';
  }

  function normalizeUrl(value) {
    if (typeof value !== 'string') return '';
    if (value.startsWith('//')) return `https:${value}`;
    if (value.startsWith('/')) return `https://www.bilibili.com${value}`;
    return value;
  }

  function trustedSubtitleUrl(value) {
    try {
      const url = new URL(normalizeUrl(value));
      return url.protocol === 'https:'
        && (url.hostname.endsWith('.hdslb.com') || url.hostname === 'subtitle.bilibili.com' || url.hostname === 'api.bilibili.com')
        && /\/((bfs\/)?(?:ai_)?subtitle)\//i.test(url.pathname);
    } catch {
      return false;
    }
  }

  function toTrack(raw, source) {
    const url = normalizeUrl(raw?.subtitle_url || raw?.url || '');
    if (!trustedSubtitleUrl(url)) return null;
    const lan = String(raw.lan || '');
    const name = String(raw.lan_doc || raw.label || raw.lan || '字幕');
    return { url, lan, name, ai: raw.ai_type === 1 || /ai|自动/i.test(`${lan} ${name}`), source };
  }

  function pickBestTrack(list) {
    const score = (track) => (/ai-zh/i.test(track.lan) ? 8 : 0)
      + (/中文|zh-hans|zh-cn|zh-/i.test(`${track.name} ${track.lan}`) ? 4 : 0)
      + (track.ai ? 1 : 0);
    return [...list].sort((a, b) => score(b) - score(a))[0];
  }

  function mergeTracks(existing, next) {
    const seen = new Set(existing.map((track) => track.url));
    const result = [...existing];
    next.forEach((track) => {
      if (track && !seen.has(track.url)) {
        result.push(track);
        seen.add(track.url);
      }
    });
    return result;
  }

  // RFC 1321 MD5, used for Bilibili's WBI signature (ASCII query strings).
  function md5(message) {
    const bytes = new TextEncoder().encode(message);
    const length = Math.ceil((bytes.length + 9) / 64) * 64;
    const buffer = new Uint8Array(length);
    buffer.set(bytes);
    buffer[bytes.length] = 0x80;
    const view = new DataView(buffer.buffer);
    const bitLength = BigInt(bytes.length) * 8n;
    view.setUint32(length - 8, Number(bitLength & 0xffffffffn), true);
    view.setUint32(length - 4, Number((bitLength >> 32n) & 0xffffffffn), true);
    const shifts = [7, 12, 17, 22, 5, 9, 14, 20, 4, 11, 16, 23, 6, 10, 15, 21];
    const K = Array.from({ length: 64 }, (_, i) => Math.floor(Math.abs(Math.sin(i + 1)) * 2 ** 32) >>> 0);
    let a0 = 0x67452301; let b0 = 0xefcdab89; let c0 = 0x98badcfe; let d0 = 0x10325476;
    for (let offset = 0; offset < length; offset += 64) {
      let a = a0; let b = b0; let c = c0; let d = d0;
      const X = Array.from({ length: 16 }, (_, i) => view.getUint32(offset + 4 * i, true));
      for (let i = 0; i < 64; i += 1) {
        let f; let g; let shift;
        if (i < 16) { f = (b & c) | (~b & d); g = i; shift = shifts[i % 4]; }
        else if (i < 32) { f = (d & b) | (~d & c); g = (5 * i + 1) % 16; shift = shifts[4 + i % 4]; }
        else if (i < 48) { f = b ^ c ^ d; g = (3 * i + 5) % 16; shift = shifts[8 + i % 4]; }
        else { f = c ^ (b | ~d); g = (7 * i) % 16; shift = shifts[12 + i % 4]; }
        const z = (a + f + K[i] + X[g]) | 0;
        const rotated = (z << shift) | (z >>> (32 - shift));
        a = d; d = c; c = b; b = (b + rotated) | 0;
      }
      a0 = (a0 + a) | 0; b0 = (b0 + b) | 0; c0 = (c0 + c) | 0; d0 = (d0 + d) | 0;
    }
    return [a0, b0, c0, d0]
      .map((value) => [0, 8, 16, 24].map((n) => ((value >>> n) & 255).toString(16).padStart(2, '0')).join(''))
      .join('');
  }

  function basenameKey(url) {
    const filename = new URL(url).pathname.split('/').pop() || '';
    return filename.split('.')[0];
  }

  function wbiMixinKey(imgUrl, subUrl) {
    const seed = basenameKey(imgUrl) + basenameKey(subUrl);
    return MIXIN_TAB.map((index) => seed[index] || '').join('').slice(0, 32);
  }

  function signQuery(params, mixinKey, now = Date.now()) {
    const all = { ...params, wts: String(Math.floor(now / 1000)) };
    const query = Object.entries(all)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(String(value).replace(/[!'()*]/g, ''))}`)
      .join('&');
    return `${query}&w_rid=${md5(query + mixinKey)}`;
  }

  // Minimal protobuf reader for /x/v2/subtitle/web/view.
  function getFields(bytes, start, end) {
    const result = [];
    let index = start;
    const varint = (label) => {
      let value = 0; let shift = 0;
      while (true) {
        if (index >= end || shift > 35) throw new Error(`Protobuf ${label}格式异常`);
        const byte = bytes[index++];
        value += (byte & 127) * 2 ** shift;
        if (!(byte & 128)) return value;
        shift += 7;
      }
    };
    while (index < end) {
      const tag = varint('标签');
      const field = tag >>> 3;
      const wire = tag & 7;
      if (wire === 2) {
        const size = varint('长度');
        const from = index; const to = index + size;
        if (to > end) throw new Error('Protobuf 内容截断');
        result.push({ field, wire, from, to });
        index = to;
      } else if (wire === 0) {
        const from = index;
        do { if (index >= end) throw new Error('Protobuf varint 截断'); } while (bytes[index++] & 128);
        result.push({ field, wire, from, to: index });
      } else if (wire === 1 || wire === 5) {
        const size = wire === 1 ? 8 : 4;
        if (index + size > end) throw new Error('Protobuf 定长字段截断');
        result.push({ field, wire, from: index, to: index + size });
        index += size;
      } else {
        throw new Error(`不支持的 Protobuf 字段类型 ${wire}`);
      }
    }
    return result;
  }

  function parseSubtitleProto(buffer) {
    const bytes = new Uint8Array(buffer);
    const decoder = new TextDecoder();
    const root = getFields(bytes, 0, bytes.length).find((item) => item.field === 1 && item.wire === 2);
    if (!root) return [];
    const tracks = [];
    getFields(bytes, root.from, root.to)
      .filter((item) => item.field === 3 && item.wire === 2)
      .forEach((item) => {
        const entry = {};
        getFields(bytes, item.from, item.to).forEach((field) => {
          if (field.wire !== 2) return;
          const text = decoder.decode(bytes.slice(field.from, field.to));
          if (field.field === 3) entry.lan = text;
          if (field.field === 4) entry.lan_doc = text;
          if (field.field === 5) entry.subtitle_url = text;
        });
        const track = toTrack(entry, '新版字幕接口');
        if (track) tracks.push(track);
      });
    return tracks;
  }

  // Only accept player-loaded subtitle URLs that embed this video's aid/cid.
  function tracksFromResources(resources, aid, cid) {
    const cidText = String(cid);
    const aidCid = `${aid}${cid}`;
    return (resources || [])
      .filter((url) => trustedSubtitleUrl(url) && (url.includes(cidText) || url.includes(aidCid)))
      .map((url) => toTrack({ url, lan: 'ai-zh', lan_doc: '播放器已加载的字幕（请确认内容）' }, '播放器资源'))
      .filter(Boolean);
  }

  function parseCues(doc) {
    if (!Array.isArray(doc?.body)) throw new Error('字幕 JSON 中没有 body 数组');
    const rows = doc.body
      .map((row) => ({ from: Number(row.from), to: Number(row.to), content: String(row.content || '').trim() }))
      .filter((row) => row.content && Number.isFinite(row.from) && Number.isFinite(row.to) && row.from >= 0 && row.to >= row.from)
      .sort((a, b) => a.from - b.from || a.to - b.to);
    const seen = new Set();
    return rows.filter((row) => {
      const key = `${row.from}|${row.to}|${row.content}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }

  function timestamp(seconds, separator = '') {
    const millis = Math.round(seconds * 1000);
    const h = Math.floor(millis / 3600000);
    const m = Math.floor((millis % 3600000) / 60000);
    const s = Math.floor((millis % 60000) / 1000);
    const ms = millis % 1000;
    const pad = (n) => String(n).padStart(2, '0');
    const base = `${pad(h)}:${pad(m)}:${pad(s)}`;
    return separator ? `${base}${separator}${String(ms).padStart(3, '0')}` : base;
  }

  // Infer boundaries locally without changing the source cues or their timing.
  function punctuateCues(cues) {
    const end = /[。！？!?…][”’」』）]*$/u;
    const marked = /[，。！？、；：…,.!?:;—～][”’」』）]*$/u;
    let length = 0;
    return cues.map((cue, i) => {
      const text = cue.content;
      const next = cues[i + 1];
      const following = next?.content || '';
      const gap = next ? next.from - cue.to : Infinity;
      length += text.length;
      let mark = '';
      if (/\p{Script=Han}/u.test(text) && !marked.test(text)
          && !/^[，。！？、；：…,.!?:;”’」』）]/u.test(following)) {
        const joins = next && gap < 0.8 && (
          /(?:看看|看一下|聊聊|讲讲|介绍一下|告诉大家|取决于|意味着|所谓的)$/u.test(text)
          ||
          /(?:我们|你们|他们|这个|那个|一个|关于|通过|为了|因为|如果|比如说|就是|是|的|把|被|在|和|与|从|对|让|很|要|会|能|到|给|跟|比|或|将|了一个|[（“《])$/u.test(text)
          || /^(?:的|了|着|吗|呢|么|吧|啊|嘛|的话|以及)/u.test(following)
          || (/[a-zA-Z0-9]$/.test(text) && /^[a-zA-Z0-9年月日个万亿%]/.test(following))
        );
        if (/[吗嗎]$|(?:为什么|怎么|什么|哪|谁|多少|如何|是不是|能不能).*呢$|(?:怎么办|怎么回事|对不对|好不好|是不是)$|^(?:为什么|凭什么|这是什么|你觉得呢)$/u.test(text)) {
          mark = '？';
        } else if (!joins) {
          if (!next || gap >= 0.8 || length >= 42 || /^(?:接下来|下面我们|大家好|最后我们|总之)/.test(following)) mark = '。';
          else if (gap >= 0.25 || text.length >= 6 || /^(?:大家好|朋友们|首先|其次|最后|其实|所以|但是|然后|那么)$/.test(text)
              || /^(?:但是|可是|因为|所以|然后|而且|那么|不过|如果|我们|今天)/.test(following)) mark = '，';
        }
      }
      if (end.test(text + mark)) length = 0;
      return mark ? { ...cue, content: text + mark } : cue;
    });
  }

  // Joins cues without rewriting them; long paragraphs break after 。！？
  function articleText(cues) {
    let result = '';
    cues.forEach(({ content }) => {
      if (!content) return;
      if (!result) { result = content; return; }
      const space = /[A-Za-z0-9]$/.test(result) && /^[A-Za-z0-9]/.test(content);
      const paragraph = /[。！？!?]$/.test(result.trimEnd()) && result.split('\n\n').at(-1).length > 80;
      result += (paragraph ? '\n\n' : space ? ' ' : '') + content;
    });
    return result;
  }

  function formatText(cues, format) {
    if (format === 'lines') return cues.map((cue) => cue.content).join('\n');
    if (format === 'timestamp') return cues.map((cue) => `[${timestamp(cue.from)}] ${cue.content}`).join('\n');
    return articleText(cues);
  }

  function srtText(cues) {
    return cues.map((cue, index) => (
      `${index + 1}\n${timestamp(cue.from, ',')} --> ${timestamp(cue.to, ',')}\n${cue.content}\n`
    )).join('\n');
  }

  function vttText(cues) {
    return `WEBVTT\n\n${cues.map((cue) => (
      `${timestamp(cue.from, '.')} --> ${timestamp(cue.to, '.')}\n${cue.content}\n`
    )).join('\n')}`;
  }

  function markdownText(video, trackName, body) {
    const page = video?.page > 1 ? `?p=${video.page}` : '';
    return `# ${video?.title || 'B站视频字幕'}\n\n- 视频：https://www.bilibili.com/video/${video?.bvid || ''}/${page}\n- 字幕：${trackName || '未知'}\n\n${body}\n`;
  }

  function fileName(video, extension) {
    return `${sanitizeName(video?.title || video?.bvid || 'subtitle')}${video?.page > 1 ? `-P${video.page}` : ''}.${extension}`;
  }

  // ---- network (extension pages only) ----

  async function getJSON(url, options = {}) {
    const response = await fetch(url, { credentials: 'include', cache: 'no-store', signal: AbortSignal.timeout(TIMEOUT), ...options });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const json = await response.json();
    if (typeof json.code === 'number' && json.code !== 0) {
      throw new Error(`接口错误 ${json.code}${json.message ? `：${json.message}` : ''}`);
    }
    return json;
  }

  async function fetchSignedTracks(aid, cid) {
    // Logged-out nav returns -101 but still carries wbi_img.
    const response = await fetch('https://api.bilibili.com/x/web-interface/nav', {
      credentials: 'include', cache: 'no-store', signal: AbortSignal.timeout(TIMEOUT)
    });
    if (!response.ok) throw new Error(`WBI 配置请求 HTTP ${response.status}`);
    const wbi = (await response.json())?.data?.wbi_img;
    if (!wbi?.img_url || !wbi?.sub_url) throw new Error('未获取到 WBI 签名密钥');
    const mixin = wbiMixinKey(wbi.img_url, wbi.sub_url);
    if (mixin.length !== 32) throw new Error('WBI 密钥不完整');
    const json = await getJSON(`https://api.bilibili.com/x/player/wbi/v2?${signQuery({ aid: String(aid), cid: String(cid) }, mixin)}`);
    return (json?.data?.subtitle?.subtitles || []).map((item) => toTrack(item, '签名接口')).filter(Boolean);
  }

  async function fetchProtoTracks(aid, cid) {
    const url = new URL('https://api.bilibili.com/x/v2/subtitle/web/view');
    Object.entries({
      oid: String(cid), pid: String(aid), type: '1', context_ext: '{"video_type":1}',
      cur_production_type: '0', playlist_switch: '0'
    }).forEach(([key, value]) => url.searchParams.set(key, value));
    const response = await fetch(url, { credentials: 'include', cache: 'no-store', signal: AbortSignal.timeout(TIMEOUT) });
    if (!response.ok) throw new Error(`新版字幕接口 HTTP ${response.status}`);
    if ((response.headers.get('content-type') || '').includes('json')) {
      const body = await response.json();
      throw new Error(`新版字幕接口 ${body.code ?? '错误'}`);
    }
    return parseSubtitleProto(await response.arrayBuffer());
  }

  async function fetchView(bvid) {
    const json = await getJSON(`https://api.bilibili.com/x/web-interface/view?bvid=${encodeURIComponent(bvid)}`);
    if (!json?.data?.bvid || json.data.bvid.toLowerCase() !== bvid.toLowerCase()) throw new Error('视频 BV 号校验失败');
    return json.data;
  }

  async function fetchCues(url) {
    if (!trustedSubtitleUrl(url)) throw new Error('字幕 URL 不在允许的 B 站域名内');
    return parseCues(await getJSON(url, { credentials: 'omit' }));
  }

  // Resolves bvid/aid/cid for the page shown in `tab`. `pageState` is what the
  // MAIN-world probe returned (window.__INITIAL_STATE__ and loaded resources).
  async function resolveVideo(tabUrl, pageState = {}) {
    const match = String(tabUrl || '').match(BVID_PATTERN);
    if (!match) throw new Error('当前标签页不是 B 站视频页；请先打开要提取的视频。');
    const bvid = match[1];
    const page = Number(new URL(tabUrl).searchParams.get('p') || '1');
    let raw;
    try {
      raw = await fetchView(bvid);
    } catch (error) {
      if (pageState.video?.bvid?.toLowerCase() !== bvid.toLowerCase()) {
        throw new Error(`无法确认视频信息：${error.message}。请刷新视频页面后重试。`);
      }
      raw = pageState.video;
    }
    const pages = raw.pages || [];
    const pageInfo = pages.find((item) => Number(item.page) === page);
    if (page > 1 && !pageInfo) throw new Error(`无法确认第 ${page} P 对应的 cid，请刷新视频页面后重试。`);
    const cid = pageInfo?.cid || raw.cid;
    if (!raw.aid || !cid) throw new Error('未获取到当前视频的 aid/cid。');
    return {
      bvid,
      aid: raw.aid,
      cid,
      page,
      part: pageInfo?.part || '',
      title: raw.title || String(pageState.title || '').replace(/_哔哩哔哩.*$/, ''),
      resources: pageState.resources || []
    };
  }

  // Tries the signed player API, then the protobuf API, then resources the
  // player already loaded. `onProgress` receives status text.
  async function findTracks(video, onProgress = () => {}) {
    let tracks = [];
    const errors = [];
    onProgress('正在读取带签名的字幕列表…');
    try { tracks = mergeTracks(tracks, await fetchSignedTracks(video.aid, video.cid)); }
    catch (error) { errors.push(error.message); }
    if (!tracks.length) {
      onProgress('签名接口没有返回字幕，尝试新版字幕接口…');
      try { tracks = mergeTracks(tracks, await fetchProtoTracks(video.aid, video.cid)); }
      catch (error) { errors.push(`新版接口：${error.message}`); }
    }
    if (!tracks.length) {
      onProgress('尝试识别播放器已经加载的字幕文件…');
      tracks = mergeTracks(tracks, tracksFromResources(video.resources, video.aid, video.cid));
    }
    return { tracks, errors };
  }

  // Runs in the page's MAIN world through chrome.scripting.executeScript.
  function probePage() {
    const state = window.__INITIAL_STATE__?.videoData;
    const resources = performance.getEntriesByType('resource').map((entry) => entry.name)
      .filter((name) => /\/(?:bfs\/)?(?:ai_)?subtitle\//i.test(name))
      .slice(-120);
    return {
      video: state ? {
        bvid: state.bvid,
        aid: state.aid,
        cid: state.cid,
        title: state.title,
        pages: Array.isArray(state.pages) ? state.pages.map((p) => ({ cid: p.cid, page: p.page, part: p.part })) : []
      } : null,
      title: document.title,
      resources
    };
  }

  globalThis.BTFSubtitle = Object.freeze({
    BVID_PATTERN,
    sanitizeName,
    normalizeUrl,
    trustedSubtitleUrl,
    toTrack,
    pickBestTrack,
    mergeTracks,
    md5,
    wbiMixinKey,
    signQuery,
    parseSubtitleProto,
    tracksFromResources,
    parseCues,
    punctuateCues,
    timestamp,
    articleText,
    formatText,
    srtText,
    vttText,
    markdownText,
    fileName,
    fetchCues,
    resolveVideo,
    findTracks,
    probePage
  });
})();
