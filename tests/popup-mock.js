(() => {
  const changes = [];
  const messages = [];
  const record = (id, title, reasons, bvid = '') => ({ id, bvid, title, upName: '测试UP', upUid: '42', matchedAt: Date.now(), reasons });
  const records = [
    record('BV1Keyword01', '大型纪录片：测试关键词视频', [{ type: 'titleKeyword', label: '标题关键词：大型纪录片' }], 'BV1Keyword01'),
    record('low-score', '测试低互动视频', [{ type: 'quality', label: '质量分24（阈值42）' }, { type: 'qualityDetail', label: '投币表现很低' }]),
    record('short', '测试短视频', [{ type: 'duration', label: '时长 0:30 短于 1:00' }]),
    record('anime', '测试番剧推荐', [{ type: 'specialType', label: '特殊类型：番剧' }]),
    record('blacklist', '测试屏蔽名单视频', [{ type: 'upUid', label: '屏蔽名单：测试UP' }])
  ];
  const params = new URLSearchParams(location.search);
  const tabUrl = params.get('tab') || 'https://www.bilibili.com/';
  const values = {
    sync: { btfSpecialTypesVersion: 2 },
    local: {
      btfBlockedHistory: records,
      btfBlockedUps: [{ uid: '42', name: '测试UP', source: 'manual' }],
      btfBlockedVideos: [{ bvid: 'BV1Blocked01', title: '被屏蔽的视频', upName: '某UP', addedAt: Date.now() }]
    }
  };
  window.__mockValues = values;
  const storage = (area) => ({
    get(defaults, callback) { queueMicrotask(() => callback({ ...defaults, ...structuredClone(values[area]) })); },
    set(next, callback) {
      const updates = Object.fromEntries(Object.entries(next).map(([key, value]) => [key, { oldValue: values[area][key], newValue: value }]));
      Object.assign(values[area], structuredClone(next));
      queueMicrotask(() => { callback?.(); changes.forEach((fn) => fn(updates, area)); });
    }
  });
  window.chrome = {
    storage: { sync: storage('sync'), local: storage('local'), onChanged: { addListener(fn) { changes.push(fn); } } },
    runtime: { lastError: null, onMessage: { addListener(fn) { messages.push(fn); } }, openOptionsPage() {} },
    tabs: {
      async query() { return [{ id: 1, url: tabUrl, title: '测试视频_哔哩哔哩_bilibili' }]; },
      sendMessage(_id, message, callback) {
        const enabled = values.sync.btfEnabled !== false;
        if (message.type === 'BTF_GET_STATE') callback({ active: true, enabled, page: 'home', pageLabel: '首页', records: enabled ? records : [] });
        else if (message.type === 'BTF_GET_AD_STATE') callback({ active: true, enabled, hiddenCards: 3, removedFromFeed: 2 });
        else callback({ ok: true });
      }
    },
    scripting: { async executeScript() { return [{ result: {} }]; } }
  };
  window.fetch = () => Promise.reject(new Error('Network disabled in popup test'));
})();
