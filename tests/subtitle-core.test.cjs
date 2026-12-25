const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
require(path.join(__dirname, '../src/shared/subtitle-core.js'));
const S = globalThis.BTFSubtitle;

test('md5 matches RFC 1321 vectors', () => {
  assert.equal(S.md5(''), 'd41d8cd98f00b204e9800998ecf8427e');
  assert.equal(S.md5('abc'), '900150983cd24fb0d6963f7d28e17f72');
  assert.equal(S.md5('message digest'), 'f96b697d7cb7938d525a2f31aaf161d0');
});

test('WBI signing sorts parameters and strips reserved characters', () => {
  const key = S.wbiMixinKey('https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png',
    'https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png');
  assert.equal(key, 'ea1db124af3c7062474693fa704f4ff8');
  const query = S.signQuery({ foo: '114', bar: '514', zab: "1919810'" }, key, 1702204169 * 1000);
  assert.equal(query, 'bar=514&foo=114&wts=1702204169&zab=1919810&w_rid=8f6f2b5b3d485fe1886cec6a0be8c5d4');
});

test('only trusted subtitle hosts are accepted', () => {
  assert.ok(S.trustedSubtitleUrl('//aisubtitle.hdslb.com/bfs/ai_subtitle/prod/123.json'));
  assert.ok(!S.trustedSubtitleUrl('https://evil.example.com/bfs/subtitle/1.json'));
  assert.ok(!S.trustedSubtitleUrl('http://i0.hdslb.com/bfs/subtitle/1.json'));
});

test('cues are cleaned, sorted and deduplicated; exports format correctly', () => {
  const cues = S.parseCues({ body: [
    { from: 2.5, to: 4, content: '第二句。' },
    { from: 0, to: 2.5, content: ' 第一句 ' },
    { from: 0, to: 2.5, content: '第一句' },
    { from: 5, to: 4, content: '无效' },
    { from: 6, to: 7, content: '' }
  ] });
  assert.deepEqual(cues.map((cue) => cue.content), ['第一句', '第二句。']);
  assert.equal(S.formatText(cues, 'lines'), '第一句\n第二句。');
  assert.equal(S.formatText(cues, 'timestamp'), '[00:00:00] 第一句\n[00:00:02] 第二句。');
  assert.equal(S.formatText(cues, 'article'), '第一句第二句。');
  assert.equal(S.srtText(cues), '1\n00:00:00,000 --> 00:00:02,500\n第一句\n\n2\n00:00:02,500 --> 00:00:04,000\n第二句。\n');
  assert.match(S.vttText(cues), /^WEBVTT\n\n00:00:00\.000 --> 00:00:02\.500\n第一句/);
  assert.throws(() => S.parseCues({}), /body/);
});

test('player resources are accepted only when they name this video', () => {
  const tracks = S.tracksFromResources([
    'https://aisubtitle.hdslb.com/bfs/ai_subtitle/prod/1112222.json',
    'https://aisubtitle.hdslb.com/bfs/ai_subtitle/prod/999.json'
  ], 111, 2222);
  assert.equal(tracks.length, 1);
  assert.equal(S.fileName({ title: 'a/b:c', page: 2 }, 'srt'), 'a_b_c-P2.srt');
});

test('protobuf subtitle list is parsed', () => {
  const enc = new TextEncoder();
  const field = (number, bytes) => [((number << 3) | 2), bytes.length, ...bytes];
  const entry = [
    ...field(3, enc.encode('ai-zh')),
    ...field(4, enc.encode('中文（自动生成）')),
    ...field(5, enc.encode('//aisubtitle.hdslb.com/bfs/ai_subtitle/prod/1.json'))
  ];
  const root = field(1, field(3, entry));
  const tracks = S.parseSubtitleProto(new Uint8Array(root).buffer);
  assert.equal(tracks.length, 1);
  assert.equal(tracks[0].lan, 'ai-zh');
  assert.equal(tracks[0].url, 'https://aisubtitle.hdslb.com/bfs/ai_subtitle/prod/1.json');
});

test('Chinese punctuation follows pauses and questions without retiming originals', () => {
  const raw = ['大家好', '今天我们来看看', '这个问题', '你听懂了吗', '谢谢大家！'].map((content, i) =>
    ({ from: i * 2, to: i * 2 + (i === 2 ? 1 : 2), content }));
  const out = S.punctuateCues(raw);
  assert.equal(S.articleText(out), '大家好，今天我们来看看这个问题。你听懂了吗？谢谢大家！');
  assert.deepEqual(S.punctuateCues(out), out);
  assert.equal(raw[0].content, '大家好');
  assert.match(S.srtText(out), /00:00:06,000 --> 00:00:08,000\n你听懂了吗？/);
  assert.match(S.vttText(out), /00:00:04\.000 --> 00:00:05\.000\n这个问题。/);
});

test('preserve existing punctuation, fragments and Latin text', () => {
  const run = (...items) => S.articleText(S.punctuateCues(items.map((content, i) => ({content, from:i, to:i+1}))));
  assert.equal(run('这就是我们要找的', '答案'), '这就是我们要找的答案。');
  assert.equal(run('原文已经有标点', '，不用再加。'), '原文已经有标点，不用再加。');
  assert.equal(run('Hello', 'world'), 'Hello world');
  assert.equal(run('现在是2026', '年12月'), '现在是2026年12月。');
});
