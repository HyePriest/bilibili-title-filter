(() => {
  'use strict';

  const QUALITY_REASONS = new Set([
    'titleKeyword', 'upKeyword', 'categoryKeyword', 'tagKeyword',
    'quality', 'qualityDetail', 'duration', 'views'
  ]);

  const REASON_TEXT = Object.freeze({
    titleKeyword: '标题',
    upKeyword: 'UP关键词',
    categoryKeyword: '分区',
    tagKeyword: '标签',
    quality: '质量分',
    qualityDetail: '扣分项',
    duration: '时长',
    views: '播放量',
    specialType: '特殊类型',
    upUid: '屏蔽UP',
    upName: '屏蔽UP',
    video: '屏蔽视频'
  });

  function groupRecords(records) {
    const groups = [
      { id: 'quality', title: '质量问题', description: '关键词、时长 / 播放量门槛、质量评分不达标', records: [] },
      { id: 'special', title: '特殊样式', description: '番剧、直播、课堂等特殊推荐卡片', records: [] },
      { id: 'other', title: '屏蔽名单', description: '屏蔽的 UP 与单个视频', records: [] }
    ];
    records.forEach((record) => {
      const reasons = Array.isArray(record.reasons) ? record.reasons : [];
      // Classify by the recorded rule, never by title text (e.g. “纪录片”).
      // Mixed matches appear once under quality, retaining every reason badge.
      const index = reasons.some((reason) => QUALITY_REASONS.has(reason.type)) ? 0
        : reasons.some((reason) => reason.type === 'specialType') ? 1 : 2;
      groups[index].records.push(record);
    });
    return groups;
  }

  globalThis.BTFRecordGroups = { groupRecords, REASON_TEXT };
})();
