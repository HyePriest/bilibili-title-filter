const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

class Element {
  constructor() { this.handlers = {}; this.children = []; this.value = ''; }
  addEventListener(name, fn) { this.handlers[name] = fn; }
  append(...children) { this.children.push(...children); }
  replaceChildren() { this.children = []; }
  setAttribute() {}
  focus() { this.focused = true; }
  select() { this.selected = true; }
}
function fixture(store = {}) {
  const list = new Element();
  const input = new Element();
  const root = new Element();
  root.id = 'title-editor';
  root.querySelector = selector => selector === 'input' ? input : list;
  const writes = [];
  const statuses = [];
  let fail = false;
  const source = fs.readFileSync(require('node:path').join(__dirname, '../popup.js'), 'utf8');
  const context = vm.createContext({
    normalizeList: values => [...new Set(values)],
    createElement: () => new Element(),
    storageGet: async () => store,
    storageSet: async (_, values) => {
      if (fail) throw Error('disk full');
      Object.assign(store, structuredClone(values));
    },
    setStatus: message => statuses.push(message),
    navigator: { clipboard: { writeText: async text => { context.copied = text; } } }
  });
  vm.runInContext(source.slice(source.indexOf('  class TagEditor {'), source.indexOf('  async function saveSync')) + '\nglobalThis.Editor = TagEditor;', context);
  const editor = new context.Editor(root, ['甲', '乙', '丙'], new Element(), values => writes.push([...values]));
  return { editor, input, root, list, store, writes, statuses, context, fail: () => { fail = true; } };
}

test('holding Backspace in an empty input cannot delete any saved keyword', async () => {
  const f = fixture();
  await Promise.resolve();
  for (let n = 0; n < 100; n++) f.input.handlers.keydown({ key: 'Backspace', repeat: n > 0 });
  assert.deepEqual([...f.editor.values], ['甲', '乙', '丙']);
  assert.equal(f.writes.length, 0);
});

test('clicking keyword text leaves selection alone; clicking background focuses input', () => {
  const f = fixture();
  f.root.handlers.click({ target: f.list.children[0].children[0] });
  assert.equal(f.input.focused, undefined);
  f.root.handlers.click({ target: f.root });
  assert.equal(f.input.focused, true);
});

test('copy all and Ctrl+A expose newline-separated keywords without changing rules', async () => {
  const f = fixture();
  await f.editor.copyAll();
  assert.equal(f.context.copied, '甲\n乙\n丙');
  f.input.handlers.keydown({ key: 'a', ctrlKey: true, preventDefault() {} });
  assert.equal(f.editor.copyText.selected, true);
  assert.equal(f.writes.length, 0);
});

test('delete only the requested keyword and recover it after reopening', async () => {
  const f = fixture();
  await Promise.resolve();
  await f.editor.remove('乙');
  assert.deepEqual([...f.editor.values], ['甲', '丙']);
  assert.equal(f.store['btfDeletedKeywords:title-editor'][0].value, '乙');
  const reopened = fixture(f.store);
  reopened.editor.setValues(['甲', '丙', '丁']);
  await Promise.resolve();
  await reopened.editor.undoRemove();
  assert.deepEqual([...reopened.editor.values], ['甲', '乙', '丙', '丁']);
  assert.equal(reopened.editor.undoButton.disabled, true);
});

test('backup failure prevents deletion and rule writes', async () => {
  const f = fixture();
  await Promise.resolve();
  f.fail();
  await f.editor.remove('乙');
  assert.deepEqual([...f.editor.values], ['甲', '乙', '丙']);
  assert.equal(f.writes.length, 0);
  assert.match(f.statuses[0], /删除未执行/);
});

test('composition Enter does not prematurely submit a Chinese keyword', () => {
  const f = fixture();
  f.input.value = '中文';
  f.input.handlers.keydown({ key: 'Enter', isComposing: true });
  assert.equal(f.input.value, '中文');
  assert.equal(f.writes.length, 0);
});
