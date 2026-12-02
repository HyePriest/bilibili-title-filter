'use strict';
// node tests/shared-state.test.cjs
const assert = require('node:assert/strict');
const path = require('node:path');
require(path.join(__dirname, '..', 'src', 'shared', 'shared-state.js'));
const S = globalThis.BTFSharedState;

const up = (uid, name, source = 'manual') => ({ uid, name, source });
const base = S.normalizeSettings({
  titleKeywords: ['a', 'b'],
  blockedUps: [up('100', 'X'), up('200', 'Y')],
  blockedUpNames: ['N1'],
  blockedOrder: ['uid:100', 'uid:200', 'name:n1']
});

// Chrome deleted keyword "b" and UP 200; Edge added keyword "c" and UP 300.
const local = S.normalizeSettings({ ...base, titleKeywords: ['a'], blockedUps: [up('100', 'X')], blockedOrder: ['uid:100', 'name:n1'] });
const remote = S.normalizeSettings({ ...base, titleKeywords: ['a', 'b', 'c'], blockedUps: [...base.blockedUps, up('300', 'Z')], blockedOrder: ['uid:300', ...base.blockedOrder] });

const merged = S.threeWayMerge(base, local, remote);
assert.deepEqual(merged.titleKeywords.sort(), ['a', 'c']);
assert.deepEqual(merged.blockedUps.map((u) => u.uid).sort(), ['100', '300']);
assert.ok(!merged.blockedOrder.includes('uid:200'), 'deleted UP removed from order');
assert.ok(merged.blockedOrder.includes('uid:300'));

// Union fallback still resurrects (by design) when no snapshot is usable.
const union = S.mergeForSync({ lastRevision: null, base: null }, local, { revision: 5, settings: remote });
assert.ok(union.blockedUps.some((u) => u.uid === '200'));

// Empty/new file never deletes local items even if a stale snapshot exists.
const fresh = S.mergeForSync({ lastRevision: 7, base }, local, { revision: 0, settings: S.normalizeSettings({}) });
assert.deepEqual(fresh.titleKeywords, ['a']);

// Re-adding an item deleted earlier works: it is absent from the new base.
const base2 = merged;
const local2 = S.normalizeSettings({ ...base2, titleKeywords: [...base2.titleKeywords, 'b'] });
const again = S.mergeForSync({ lastRevision: 9, base: base2 }, local2, { revision: 9, settings: base2 });
assert.ok(again.titleKeywords.includes('b'));

// Official flag is kept when either side has it.
const off = S.threeWayMerge(base, S.normalizeSettings({ ...base, blockedUps: [up('100', 'X', 'official'), up('200', 'Y')] }), base);
assert.equal(off.blockedUps.find((u) => u.uid === '100').source, 'official');

// One-digit UIDs are accepted.
assert.equal(S.normalizeSettings({ blockedUps: [up('7', 'S')] }).blockedUps.length, 1);

// Blocked videos: three-way merge propagates deletions and keeps additions.
const vbase = S.normalizeSettings({ blockedVideos: [{ bvid: 'BV1aaaaaaaaa' }, { bvid: 'BV1bbbbbbbbb' }] });
const vlocal = S.normalizeSettings({ blockedVideos: [{ bvid: 'BV1aaaaaaaaa' }] });
const vremote = S.normalizeSettings({ blockedVideos: [...vbase.blockedVideos, { bvid: 'BV1ccccccccc', title: 'C' }] });
assert.deepEqual(S.threeWayMerge(vbase, vlocal, vremote).blockedVideos.map((v) => v.bvid).sort(), ['BV1aaaaaaaaa', 'BV1ccccccccc']);
assert.equal(S.mergeSettings(vlocal, vremote).blockedVideos.length, 3);
// Files written by older versions (no blockedVideos) still load.
assert.deepEqual(S.normalizeSettings({ titleKeywords: ['x'] }).blockedVideos, []);

console.log('shared-state tests passed');
