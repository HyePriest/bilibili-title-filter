(() => {
  'use strict';

  // One confirmed action combines native feedback, official blocking and local filtering.

  const { LOCAL_KEYS } = globalThis.BTFConfig;
  const Cards = globalThis.BTFCards;
  const REQUEST_EVENT = 'btf-native-dislike-request';
  const RESPONSE_EVENT = 'btf-native-dislike-response';

  function getCookieValue(name) {
    const prefix = `${name}=`;
    const item = document.cookie.split(';').map((part) => part.trim()).find((part) => part.startsWith(prefix));
    if (!item) return '';
    const value = item.slice(prefix.length);
    try {
      return decodeURIComponent(value);
    } catch {
      return value;
    }
  }

  function showToast(message, tone = 'info') {
    let toast = document.querySelector('[data-btf-action-toast="true"]');
    if (!toast) {
      toast = document.createElement('div');
      toast.setAttribute('data-btf-action-toast', 'true');
      toast.setAttribute('data-btf-ui', 'true');
      toast.setAttribute('role', 'status');
      document.body.appendChild(toast);
    }
    toast.dataset.tone = tone;
    toast.textContent = message;
    toast.classList.add('btf-action-toast--visible');
    clearTimeout(Number(toast.dataset.hideTimer || 0));
    if (tone === 'pending') return;
    toast.dataset.hideTimer = String(setTimeout(() => {
      toast.classList.remove('btf-action-toast--visible');
    }, tone === 'error' ? 8000 : 4000));
  }

  function readFeedbackTarget(card, titleInfo) {
    if (!card.matches?.('.enable-no-interest') && !card.querySelector('.enable-no-interest')) {
      return null;
    }
    const videoUrl = titleInfo?.url
      || Cards.normalizeUrl(card.querySelector('a[href*="/video/"]')?.getAttribute('href') || '');
    const bvid = Cards.getBvid(videoUrl);
    if (bvid) return { goto: 'av', bvid, id: '' };
    const roomId = Cards.getLiveRoomId(
      Cards.normalizeUrl(card.querySelector('a[href*="live.bilibili.com/"]')?.getAttribute('href') || '')
    );
    return roomId ? { goto: 'live', bvid: '', id: roomId } : null;
  }

  // ctx: { cards, storage: { getStrict, set }, getBlockedUp(uid),
  //        onBlockedUpSaved(list), refilter() }
  function create(ctx) {
    const submittedNoInterest = new Set();
    const inProgress = new Set();

    async function requestNotInterested(target, card) {
      if (!target?.goto || !card?.isConnected) {
        throw new Error('没有读取到当前卡片，无法提交不感兴趣');
      }
      const key = target.goto === 'av' ? `av:${target.bvid}` : `live:${target.id}`;
      if (submittedNoInterest.has(key)) return;
      const requestId = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
      await new Promise((resolve, reject) => {
        let timer = 0;
        const cleanup = () => {
          clearTimeout(timer);
          card.removeEventListener(RESPONSE_EVENT, handleResponse);
          delete card.dataset.btfNativeDislikeRequestId;
          delete card.dataset.btfNativeDislikeResponseId;
          delete card.dataset.btfNativeDislikeStatus;
          delete card.dataset.btfNativeDislikeMessage;
        };
        const handleResponse = () => {
          if (card.dataset.btfNativeDislikeResponseId !== requestId) return;
          const status = card.dataset.btfNativeDislikeStatus;
          const message = card.dataset.btfNativeDislikeMessage;
          cleanup();
          if (status === 'ok') resolve();
          else reject(new Error(message || 'B 站原生“不感兴趣”操作失败'));
        };
        card.dataset.btfNativeDislikeRequestId = requestId;
        card.addEventListener(RESPONSE_EVENT, handleResponse);
        timer = setTimeout(() => {
          cleanup();
          reject(new Error('B 站原生“不感兴趣”操作超时'));
        }, 4000);
        card.dispatchEvent(new Event(REQUEST_EVENT, { bubbles: true }));
      });
      submittedNoInterest.add(key);
    }

    async function requestOfficialBlock(upUid) {
      const csrf = getCookieValue('bili_jct');
      if (!csrf) throw new Error('没有读取到登录凭据，请先登录 B 站并刷新首页');
      const body = new URLSearchParams({
        fid: String(upUid),
        act: '5',
        re_src: '11',
        gaia_source: 'web_main',
        spmid: '333.1387.0.0',
        extend_content: JSON.stringify({ entity: 'user', entity_id: String(upUid) }),
        is_from_frontend_component: '1',
        csrf,
        csrf_token: csrf
      });
      const statistics = encodeURIComponent(JSON.stringify({ appId: 100, platform: 5 }));
      const response = await fetch(`https://api.bilibili.com/x/relation/modify?statistics=${statistics}`, {
        method: 'POST',
        signal: AbortSignal.timeout(15000),
        credentials: 'include',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
        body: body.toString()
      });
      if (!response.ok) throw new Error(`B站接口请求失败（HTTP ${response.status}）`);
      const result = await response.json();
      if (result?.code !== 0 && result?.code !== '0') throw new Error(result?.message || `B站接口返回错误 ${result?.code}`);
    }

    function sharedMetaDirty(meta) {
      const value = meta && typeof meta === 'object' ? meta : { lastRevision: null, dirty: false };
      return { ...value, dirty: true };
    }

    async function saveOfficialBlockedUp(upUid, upName) {
      const data = await ctx.storage.getStrict('local', {
        [LOCAL_KEYS.blockedUps]: [],
        [LOCAL_KEYS.blockedOrder]: [],
        [LOCAL_KEYS.sharedMeta]: null
      });
      const current = Array.isArray(data[LOCAL_KEYS.blockedUps]) ? data[LOCAL_KEYS.blockedUps] : [];
      const existing = current.find((item) => String(item?.uid || '') === String(upUid));
      const entry = {
        uid: String(upUid),
        name: String(upName || existing?.name || `UID ${upUid}`).trim() || `UID ${upUid}`,
        source: 'official'
      };
      const next = [entry, ...current.filter((item) => String(item?.uid || '') !== String(upUid))];
      const orderKey = `uid:${upUid}`;
      const order = Array.isArray(data[LOCAL_KEYS.blockedOrder]) ? data[LOCAL_KEYS.blockedOrder] : [];
      await ctx.storage.set('local', {
        [LOCAL_KEYS.blockedUps]: next,
        [LOCAL_KEYS.blockedOrder]: [orderKey, ...order.filter((item) => item !== orderKey)],
        [LOCAL_KEYS.sharedMeta]: sharedMetaDirty(data[LOCAL_KEYS.sharedMeta])
      });
      ctx.onBlockedUpSaved(next);
    }

    function feedbackFromButton(button) {
      return {
        goto: String(button.dataset.feedbackGoto || ''),
        bvid: String(button.dataset.feedbackBvid || ''),
        id: String(button.dataset.feedbackId || '')
      };
    }

    async function handleBlockUp(button) {
      const upUid = String(button.dataset.upUid || '');
      const upName = String(button.dataset.upName || `UID ${upUid}`);
      const card = ctx.cards.normalizeCardElement(button);
      if (!/^\d+$/.test(upUid) || inProgress.has(`up:${upUid}`)) return;
      const feedback = feedbackFromButton(button);
      const detail = feedback.goto
        ? '将先提交“内容不感兴趣”，成功后加入 B 站官方拉黑名单和插件屏蔽名单。'
        : '此卡片没有“不感兴趣”入口，将直接加入 B 站官方拉黑名单和插件屏蔽名单。';
      if (!globalThis.confirm(`确定拉黑“${upName}”吗？\n\n${detail}`)) return;

      inProgress.add(`up:${upUid}`);
      button.disabled = true;
      button.textContent = '处理中…';
      showToast(`正在拉黑“${upName}”…`, 'pending');
      let noInterest = false;
      let official = false;
      try {
        if (feedback.goto) {
          await requestNotInterested(feedback, card);
          noInterest = true;
        }
        await requestOfficialBlock(upUid);
        official = true;
        await saveOfficialBlockedUp(upUid, upName);
        if (button.dataset.upUid === upUid) button.textContent = '已拉黑';
        showToast(`B站拉黑成功，插件已屏蔽“${upName}”`, 'success');
      } catch (error) {
        const message = error?.message || error;
        if (official) {
          button.textContent = '已拉黑';
          showToast(`B站已拉黑“${upName}”，但插件名单保存失败：${message}`, 'error');
        } else {
          button.disabled = false;
          button.textContent = noInterest ? '重试拉黑' : '拉黑';
          const prefix = noInterest ? '已提交不感兴趣。' : '';
          const result = error?.name === 'TimeoutError'
            ? `请求超时，请在B站黑名单中核实是否已拉黑“${upName}”`
            : `拉黑“${upName}”失败：${message}`;
          showToast(prefix + result, 'error');
        }
        return;
      } finally {
        inProgress.delete(`up:${upUid}`);
      }
      ctx.refilter();
    }

    function makeButton(className, onClick) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = className;
      button.setAttribute('data-btf-ui', 'true');
      // Cards may handle clicks on the entire row: never let a click navigate.
      ['mousedown', 'mouseup', 'pointerdown'].forEach((type) => {
        button.addEventListener(type, (event) => event.stopPropagation());
      });
      button.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        onClick(event.currentTarget);
      });
      return button;
    }

    function removeButtons(card) {
      card.querySelectorAll('.btf-card-actions').forEach(node => node.remove());
      card.removeAttribute('data-btf-card-ui');
    }

    function ensureButtons(card, ownerInfo, titleInfo) {
      const upUid = String(ownerInfo.upUid || '');
      const placement = ownerInfo.ownerLink || ownerInfo.ownerElement;
      if (!/^\d+$/.test(upUid) || !placement?.parentElement) {
        removeButtons(card);
        return;
      }
      const upName = ownerInfo.upName || `UID ${upUid}`;
      let group = card.querySelector('.btf-card-actions');
      if (!group) {
        group = document.createElement('span');
        group.dataset.btfUi = 'true';
        group.className = 'btf-card-actions';
        group.append(makeButton('btf-block-up-button', handleBlockUp));
      }
      if (placement.nextElementSibling !== group) placement.after(group);
      const upButton = group.querySelector('.btf-block-up-button');
      const feedback = readFeedbackTarget(card, titleInfo);
      upButton.dataset.feedbackGoto = feedback?.goto || '';
      upButton.dataset.feedbackBvid = feedback?.bvid || '';
      upButton.dataset.feedbackId = feedback?.id || '';
      const official = ctx.getBlockedUp(upUid)?.source === 'official';
      upButton.dataset.upUid = upUid;
      upButton.dataset.upName = upName;
      upButton.title = official ? `${upName} 已在 B站拉黑名单中` : `拉黑屏蔽 ${upName}`;
      upButton.setAttribute('aria-label', upButton.title);
      if (!inProgress.has(`up:${upUid}`)) {
        upButton.disabled = official;
        upButton.textContent = official ? '已拉黑' : '拉黑';
      }
      card.setAttribute('data-btf-card-ui', 'true');
    }

    return { ensureButtons, removeButtons, showToast };
  }

  globalThis.BTFActions = Object.freeze({ create, showToast });
})();
