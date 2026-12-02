(() => {
  'use strict';

  // Tag-style keyword input used by every keyword list in the popup.
  // Enter / comma / multi-line paste add items; Backspace never deletes saved
  // keywords; deletions are backed up locally (last 100) and can be undone,
  // even after the popup is reopened.
  //
  // deps: { storageGet, storageSet, setStatus, createElement, normalizeList,
  //         validate?(value) -> error message or '' , clipboard? }

  class TagEditor {
    constructor(root, values, counter, onChange, deps) {
      this.root = root;
      this.deps = deps;
      this.list = root.querySelector('.tag-list');
      this.input = root.querySelector('input');
      this.counter = counter;
      this.values = deps.normalizeList(values);
      this.onChange = onChange;
      this.deleted = [];
      this.busy = true;
      this.backupKey = `btfDeletedKeywords:${root.id}`;

      const actions = deps.createElement('div', 'keyword-actions');
      const copy = deps.createElement('button', '', '复制全部');
      copy.type = 'button';
      this.undoButton = deps.createElement('button', '', '撤销删除');
      this.undoButton.type = 'button';
      this.copyText = deps.createElement('textarea', 'keyword-copy');
      this.copyText.readOnly = true;
      this.copyText.hidden = true;
      this.copyText.setAttribute('aria-label', '全部关键词，可按 Ctrl+C 复制');
      actions.append(copy, this.undoButton);
      root.append(actions, this.copyText);
      copy.addEventListener('click', () => this.copyAll());
      this.undoButton.addEventListener('click', () => this.undoRemove());
      this.bind();
      this.render();
      deps.storageGet('local', { [this.backupKey]: [] }).then((data) => {
        this.deleted = Array.isArray(data[this.backupKey]) ? data[this.backupKey] : [];
        this.busy = false;
        this.updateUndo();
      }).catch(() => {
        deps.setStatus('删除备份读取失败，请重新打开后重试', true);
      });
    }

    bind() {
      this.root.addEventListener('click', (event) => {
        if (event.target === this.root || event.target === this.list) this.input.focus();
      });
      this.input.addEventListener('keydown', (event) => {
        if (event.isComposing) return;
        if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'a' && !this.input.value) {
          event.preventDefault();
          this.selectAll();
          return;
        }
        if (event.key === 'Enter' || event.key === ',' || event.key === '，') {
          event.preventDefault();
          this.addFromText(this.input.value);
        }
      });
      this.input.addEventListener('blur', () => {
        if (this.input.value.trim()) this.addFromText(this.input.value);
      });
      this.input.addEventListener('paste', (event) => {
        const text = event.clipboardData?.getData('text') || '';
        if (!/[\n,，]/.test(text)) return;
        event.preventDefault();
        this.addFromText(text);
      });
    }

    addFromText(text) {
      // Regex keywords may contain commas, so only split them on newlines.
      const parts = /^\s*\/.+\/[a-z]*\s*$/i.test(text)
        ? [text]
        : text.split(/[\n,，]+/);
      const additions = parts.map((item) => item.trim()).filter(Boolean);
      const invalid = this.deps.validate ? additions.map((item) => this.deps.validate(item)).find(Boolean) : '';
      if (invalid) {
        this.deps.setStatus(invalid, true);
        return;
      }
      const next = this.deps.normalizeList([...this.values, ...additions]);
      this.input.value = '';
      if (next.length === this.values.length) return;
      this.values = next;
      this.commit();
    }

    updateUndo() {
      this.undoButton.disabled = this.busy || !this.deleted.length;
    }

    selectAll() {
      this.copyText.hidden = false;
      this.copyText.value = this.values.join('\n');
      this.copyText.focus();
      this.copyText.select();
    }

    async copyAll() {
      this.selectAll();
      try {
        await (this.deps.clipboard || navigator.clipboard).writeText(this.copyText.value);
        this.deps.setStatus(`已复制 ${this.values.length} 项`);
      } catch {
        this.deps.setStatus('关键词已选中，请按 Ctrl+C 复制');
      }
    }

    async remove(value) {
      const index = this.values.indexOf(value);
      if (this.busy || index < 0) return;
      this.busy = true;
      this.updateUndo();
      try {
        const deleted = [...this.deleted, { value, index }].slice(-100);
        // Save recovery data before changing either the rules or the shared file.
        await this.deps.storageSet('local', { [this.backupKey]: deleted });
        this.deleted = deleted;
        this.values = this.values.filter((item) => item !== value);
        this.commit();
      } catch (error) {
        this.deps.setStatus(`删除未执行，备份失败：${error.message}`, true);
      } finally {
        this.busy = false;
        this.updateUndo();
      }
    }

    async undoRemove() {
      if (this.busy || !this.deleted.length) return;
      this.busy = true;
      this.updateUndo();
      const item = this.deleted[this.deleted.length - 1];
      try {
        if (!this.values.includes(item.value)) {
          this.values.splice(Math.min(item.index, this.values.length), 0, item.value);
          this.commit();
        }
        const remaining = this.deleted.slice(0, -1);
        await this.deps.storageSet('local', { [this.backupKey]: remaining });
        this.deleted = remaining;
      } catch (error) {
        this.deps.setStatus(`撤销备份更新失败：${error.message}`, true);
      } finally {
        this.busy = false;
        this.updateUndo();
      }
    }

    setValues(values, shouldCommit = false) {
      this.values = this.deps.normalizeList(values);
      this.render();
      if (shouldCommit) this.onChange(this.values);
    }

    commit() {
      this.render();
      this.onChange(this.values);
    }

    render() {
      this.list.replaceChildren();
      this.values.forEach((value) => {
        const isRegex = /^\/.+\/[a-z]*$/i.test(value);
        const tag = this.deps.createElement('span', isRegex ? 'tag regex' : 'tag');
        const label = this.deps.createElement('span', '', value);
        const remove = this.deps.createElement('button', '', '×');
        remove.type = 'button';
        remove.title = `删除 ${value}`;
        remove.addEventListener('click', (event) => {
          event.stopPropagation();
          this.remove(value);
        });
        tag.append(label, remove);
        this.list.append(tag);
      });
      this.counter.textContent = String(this.values.length);
      this.copyText.value = this.values.join('\n');
      this.updateUndo();
    }
  }

  globalThis.BTFTagEditor = TagEditor;
})();
