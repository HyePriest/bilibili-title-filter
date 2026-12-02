'use strict';
// node tests/record-groups.test.cjs
const assert = require('node:assert/strict');
const path = require('node:path');
require(path.join(__dirname, '..', 'record-groups.js'));
const { groupRecords } = globalThis.BTFRecordGroups;

const groups = groupRecords([
  { id: 1, title: '纪录片', reasons: [{ type: 'specialType' }] },
  { id: 2, reasons: [{ type: 'titleKeyword' }, { type: 'specialType' }] },
  { id: 3, reasons: [{ type: 'upUid' }] },
  { id: 4, reasons: [{ type: 'quality' }] }
]);
assert.deepEqual(groups.map((g) => g.records.map((r) => r.id)), [[2, 4], [1], [3]]);
console.log('record-groups tests passed');
