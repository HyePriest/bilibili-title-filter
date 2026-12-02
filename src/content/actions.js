(() => {
  'use strict';

  // Card action buttons on the homepage:
  //  - 屏蔽视频: submits Bilibili's native “内容不感兴趣” (so the recommender
  //    learns) and adds the video to the extension's video blocklist.
  //  - 拉黑UP: native “内容不感兴趣”, the official account blacklist, and the
  //    extension's UP blocklist, after confirmation.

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
    toast.dataset.hideTimer = String(setTimeout(() => {
      toast.classList.remove('btf-action-toast--visible');
    }, tone === 'error' ? 5000 : 3000));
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
  //        onBlockedUpSaved(list), onBlockedVideoSaved(list), refilter() }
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
        credentials: 'include',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
        body: body.toString()
      });
      if (!response.ok) throw new Error(`B站接口请求失败（HTTP ${response.status}）`);
      const result = await response.json();
      if (Number(result?.code) !== 0) throw new Error(result?.message || `B站接口返回错误 ${result?.code}`);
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

    async function saveBlockedVideo(video) {
      const data = await ctx.storage.getStrict('local', {
        [LOCAL_KEYS.blockedVideos]: [],
        [LOCAL_KEYS.sharedMeta]: null
      });
      const current = Array.isArray(data[LOCAL_KEYS.blockedVideos]) ? data[LOCAL_KEYS.blockedVideos] : [];
      const next = [
        { bvid: video.bvid, title: video.title, upName: video.upName, addedAt: Date.now() },
        ...current.filter((item) => item?.bvid !== video.bvid)
      ];
      await ctx.storage.set('local', {
        [LOCAL_KEYS.blockedVideos]: next,
        [LOCAL_KEYS.sharedMeta]: sharedMetaDirty(data[LOCAL_KEYS.sharedMeta])
      });
      ctx.onBlockedVideoSaved(next);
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
      if (!globalThis.confirm(
        `确定拉黑“${upName}”吗？\n\n`
        + '1. 对当前内容标记“内容不感兴趣”\n'
        + '2. 将该 UP 加入 B 站官方拉黑名单和插件屏蔽名单'
      )) return;

      inProgress.add(`up:${upUid}`);
      button.disabled = true;
      button.textContent = '处理中…';
      let noInterest = false;
      let official = false;
      try {
        await requestNotInterested(feedbackFromButton(button), card);
        noInterest = true;
        await requestOfficialBlock(upUid);
        official = true;
        await saveOfficialBlockedUp(upUid, upName);
        button.textContent = '已拉黑';
        showToast(`已提交不感兴趣，并拉黑屏蔽：${upName}`, 'success');
        ctx.refilter();
      } catch (error) {
        const message = error?.message || error;
        if (official) {
          button.textContent = '已拉黑';
          showToast(`B站两项操作已完成，但插件名单保存失败：${message}`, 'error');
        } else if (noInterest) {
          button.disabled = false;
          button.textContent = '重试拉黑';
          showToast(`已提交不感兴趣，但拉黑失败：${message}`, 'error');
        } else {
          button.disabled = false;
          button.textContent = '拉黑UP';
          showToast(`操作失败，未拉黑且插件名单未修改：${message}`, 'error');
        }
      } finally {
        inProgress.delete(`up:${upUid}`);
      }
    }

    async function handleBlockVideo(button) {
      const bvid = String(button.dataset.bvid || '');
      if (!bvid || inProgress.has(`video:${bvid}`)) return;
      const card = ctx.cards.normalizeCardElement(button);
      inProgress.add(`video:${bvid}`);
      button.disabled = true;
      button.textContent = '处理中…';
      let nativeError = '';
      try {
        // Best effort: the recommender learns from it, but the extension's
        // own blocklist works even if the native menu is unavailable.
        try {
          await requestNotInterested(feedbackFromButton(button), card);
        } catch (error) {
          nativeError = String(error?.message || error);
        }
        await saveBlockedVideo({
          bvid,
          title: String(button.dataset.title || ''),
          upName: String(button.dataset.upName || '')
        });
        showToast(nativeError
          ? `已屏蔽该视频（未能提交 B 站不感兴趣：${nativeError}）`
          : '已屏蔽该视频，并告诉 B 站“内容不感兴趣”', nativeError ? 'info' : 'success');
        ctx.refilter();
      } catch (error) {
        button.disabled = false;
        button.textContent = '屏蔽视频';
        showToast(`屏蔽失败：${error?.message || error}`, 'error');
      } finally {
        inProgress.delete(`video:${bvid}`);
      }
    }

    function makeButton(className, onClick) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = className;
      button.setAttribute('data-btf-ui', 'true');
      // Buttons may sit inside the cover link: never let a click navigate.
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

    function coverHost(card) {
      return card.querySelector('.bili-video-card__image--wrap')
        || card.querySelector('.bili-video-card__image')
        || card.querySelector('a[href*="/video/"]:has(img)');
    }

    function removeButtons(card) {
      card.querySelector('.btf-card-actions')?.remove();
      card.removeAttribute('data-btf-card-ui');
    }

    function ensureButtons(card, ownerInfo, titleInfo) {
      const upUid = String(ownerInfo.upUid || '');
      const bvid = Cards.getBvid(titleInfo.url);
      const feedback = readFeedbackTarget(card, titleInfo);
      const canBlockUp = /^\d+$/.test(upUid) && Boolean(feedback);
      if (!bvid && !canBlockUp) {
        removeButtons(card);
        return;
      }
      let container = card.querySelector('.btf-card-actions');
      if (!container) {
        container = document.createElement('span');
        container.className = 'btf-card-actions';
        container.setAttribute('data-btf-ui', 'true');
        container.append(
          makeButton('btf-block-video-button', handleBlockVideo),
          makeButton('btf-block-up-button', handleBlockUp)
        );
        const host = coverHost(card);
        if (host) {
          if (getComputedStyle(host).position === 'static') host.setAttribute('data-btf-action-host', 'true');
          host.append(container);
        } else {
          const placement = ownerInfo.ownerLink || ownerInfo.ownerElement;
          if (!placement?.parentElement) return;
          container.classList.add('btf-card-actions--inline');
          placement.insertAdjacentElement('afterend', container);
        }
      }
      const upName = ownerInfo.upName || `UID ${upUid}`;
      const videoButton = container.querySelector('.btf-block-video-button');
      const upButton = container.querySelector('.btf-block-up-button');
      [videoButton, upButton].forEach((button) => {
        button.dataset.feedbackGoto = feedback?.goto || '';
        button.dataset.feedbackBvid = feedback?.bvid || '';
        button.dataset.feedbackId = feedback?.id || '';
      });

      videoButton.hidden = !bvid;
      videoButton.dataset.bvid = bvid;
      videoButton.dataset.title = titleInfo.title || '';
      videoButton.dataset.upName = ownerInfo.upName || '';
      videoButton.title = '屏蔽这个视频，并提交 B 站“内容不感兴趣”';
      videoButton.setAttribute('aria-label', videoButton.title);
      if (!inProgress.has(`video:${bvid}`)) {
        videoButton.disabled = false;
        videoButton.textContent = '屏蔽视频';
      }

      upButton.hidden = !canBlockUp;
      const official = ctx.getBlockedUp(upUid)?.source === 'official';
      upButton.dataset.upUid = upUid;
      upButton.dataset.upName = upName;
      upButton.title = official ? `${upName} 已在 B站拉黑名单中` : `标记内容不感兴趣，并拉黑屏蔽 ${upName}`;
      upButton.setAttribute('aria-label', upButton.title);
      if (!inProgress.has(`up:${upUid}`)) {
        upButton.disabled = official;
        upButton.textContent = official ? '已拉黑' : '拉黑UP';
      }
      card.setAttribute('data-btf-card-ui', 'true');
    }

    return { ensureButtons, removeButtons, showToast };
  }

  globalThis.BTFActions = Object.freeze({ create, showToast });
})();
