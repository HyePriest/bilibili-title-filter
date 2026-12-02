const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
['special-types.js', 'config.js', 'matcher.js'].forEach((file) => require(path.join(__dirname, '../src/shared', file)));
const { BTFMatcher: M, BTFConfig: C } = globalThis;

test('substring keywords fold width and case', () => {
  const compiled = M.compile(['ＡＢＣ', '纪录片']);
  assert.equal(M.match('abc 测试', compiled), 'ＡＢＣ');
  assert.equal(M.match('大型纪录片', compiled), '纪录片');
  assert.equal(M.match('普通视频', compiled), '');
});

test('regex keywords match and invalid ones are ignored', () => {
  const compiled = M.compile(['/^【.*?】/', '/第\\d+集$/', '/([/']);
  assert.equal(compiled.length, 2);
  assert.equal(M.match('【搬运】视频', compiled), '/^【.*?】/');
  assert.equal(M.match('某剧 第12集', compiled), '/第\\d+集$/');
  assert.equal(M.match('正常标题', compiled), '');
  assert.equal(M.isValidKeyword('/([/'), false);
  assert.equal(M.isValidKeyword('/a|b/i'), true);
  // A stateful /g flag must not make consecutive tests alternate.
  const sticky = M.compile(['/x/g']);
  assert.equal(M.match('x', sticky), '/x/g');
  assert.equal(M.match('x', sticky), '/x/g');
});

test('count and duration parsing', () => {
  assert.equal(M.parseCount('12.3万'), 123000);
  assert.equal(M.parseCount('1.2亿'), 120000000);
  assert.equal(M.parseCount('8,421'), 8421);
  assert.equal(M.parseCount(''), null);
  assert.equal(M.parseDuration('12:34'), 754);
  assert.equal(M.parseDuration('1:02:03'), 3723);
  assert.equal(M.parseDuration('直播中'), null);
  assert.equal(M.formatDuration(65), '1:05');
  assert.equal(M.formatCount(15000), '1.5万');
});

test('settings migrate from older versions and keep defaults', () => {
  const { settings, migrations } = C.readSettings({ blockedKeywords: ['旧关键词'], btfSpecialTypesVersion: 1, btfSpecialTypes: ['直播'] }, {});
  assert.deepEqual(settings.titleKeywords, ['旧关键词']);
  assert.ok(settings.specialTypes.includes('番剧'));
  assert.equal(migrations.btfSpecialTypesVersion, globalThis.BTFSpecialTypes.VERSION);
  assert.equal(settings.adOptions.feed, true);
  assert.equal(settings.adOptions.header, false);
  assert.deepEqual(settings.videoFilter, { minDuration: 0, maxDuration: 0, minViews: 0 });
  assert.equal(settings.filterScope.video, true);
});

test('ad options follow the master and ad switches', () => {
  assert.equal(C.activeAdOptions({ enabled: true, adsEnabled: true, adOptions: { header: true } }).header, true);
  assert.ok(Object.values(C.activeAdOptions({ enabled: false })).every((value) => value === false));
  assert.ok(Object.values(C.activeAdOptions({ enabled: true, adsEnabled: false })).every((value) => value === false));
});

test('blocked videos and UPs are normalised', () => {
  assert.equal(C.normalizeBvid('https://www.bilibili.com/video/BV1xx411c7mD/?p=2'), 'BV1xx411c7mD');
  assert.equal(C.normalizeBvid('bv1xx411c7mD'), 'BV1xx411c7mD');
  assert.equal(C.normalizeBlockedVideos([{ bvid: 'BV1xx411c7mD' }, { bvid: 'BV1xx411c7mD' }, { bvid: 'x' }]).length, 1);
  assert.equal(C.normalizeBlockedUps([{ uid: '7' }, { uid: 'abc' }]).length, 1);
  assert.deepEqual(C.normalizeVideoFilter({ minDuration: '60', maxDuration: -5, minViews: 'x' }), { minDuration: 60, maxDuration: 0, minViews: 0 });
});
