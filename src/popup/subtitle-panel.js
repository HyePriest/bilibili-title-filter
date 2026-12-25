(() => {
  'use strict';

  // “字幕” tab: reads subtitles Bilibili already generated for the active
  // video tab and offers copy / TXT / Markdown / SRT / VTT export.

  const Sub = globalThis.BTFSubtitle;
  const $ = (id) => document.getElementById(id);

  function create({ getActiveTab }) {
    let video = null;
    let tracks = [];
    let cues = [];
    let currentTrack = null;
    let autoReadDone = false;

    function status(message, tone = '') {
      $('sub-status').textContent = message;
      $('sub-status').className = `sub-status ${tone}`;
    }

    function setExportEnabled(enabled) {
      ['sub-copy', 'sub-txt', 'sub-md', 'sub-srt', 'sub-vtt'].forEach((id) => { $(id).disabled = !enabled; });
    }

    function outputCues() {
      const chinese = /^(?:ai-)?zh(?:-|$)/i.test(currentTrack?.lan || '') || /中文|汉语|国语/.test(currentTrack?.name || '');
      return $('sub-punctuate').checked && (chinese || !currentTrack?.lan) ? Sub.punctuateCues(cues) : cues;
    }

    function refreshPreview() {
      $('sub-preview').value = Sub.formatText(outputCues(), $('sub-format').value);
      $('sub-cue-count').textContent = `${cues.length} 条字幕`;
      $('sub-char-count').textContent = `${$('sub-preview').value.length} 字`;
      setExportEnabled(cues.length > 0);
    }

    async function switchTrack() {
      currentTrack = tracks[Number($('sub-track').value)];
      if (!currentTrack) return;
      status(`正在下载「${currentTrack.name}」字幕…`);
      try {
        cues = await Sub.fetchCues(currentTrack.url);
        if (!cues.length) throw new Error('字幕文件没有有效条目');
        refreshPreview();
        status(`读取成功：${cues.length} 条字幕。请核对开头内容与视频一致。`, 'success');
      } catch (error) {
        cues = [];
        refreshPreview();
        status(`字幕正文读取失败：${error.message}。可以重新读取。`, 'error');
      }
    }

    async function probe(tab) {
      try {
        const results = await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          world: 'MAIN',
          func: Sub.probePage
        });
        return results?.[0]?.result || {};
      } catch {
        return {};
      }
    }

    async function read() {
      $('sub-read').disabled = true;
      $('sub-result').hidden = true;
      tracks = [];
      cues = [];
      try {
        status('正在识别当前 B 站视频…');
        const tab = await getActiveTab();
        if (!tab) throw new Error('没有找到当前标签页。');
        video = await Sub.resolveVideo(tab.url, await probe(tab));
        $('sub-video-title').textContent = video.title;
        $('sub-video-id').textContent = `${video.bvid} · P${video.page}${video.part ? ` ${video.part}` : ''} · cid ${video.cid}`;
        const found = await Sub.findTracks(video, status);
        tracks = found.tracks;
        if (!tracks.length) {
          throw new Error('没有找到可确认属于当前视频的字幕。请确认已登录、开启“中文 AI”字幕，播放几秒后重试。'
            + (found.errors.length ? `（接口信息：${found.errors.join('；')}）` : ''));
        }
        const select = $('sub-track');
        select.replaceChildren(...tracks.map((track, index) => {
          const option = document.createElement('option');
          option.value = String(index);
          option.textContent = `${track.name} · ${track.source}`;
          return option;
        }));
        select.value = String(tracks.indexOf(Sub.pickBestTrack(tracks)));
        $('sub-result').hidden = false;
        await switchTrack();
      } catch (error) {
        status(`提取失败：${error.message}`, 'error');
      } finally {
        $('sub-read').disabled = false;
      }
    }

    function download(text, extension) {
      const name = Sub.fileName(video, extension);
      const url = URL.createObjectURL(new Blob(['﻿', text], { type: 'text/plain;charset=utf-8' }));
      const link = document.createElement('a');
      link.href = url;
      link.download = name;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 30000);
      status(`已开始下载：${name}`, 'success');
    }

    async function copy() {
      try {
        await navigator.clipboard.writeText($('sub-preview').value);
        status('已复制预览框中的文案。', 'success');
      } catch {
        $('sub-preview').focus();
        $('sub-preview').select();
        status('自动复制失败，已选中文本，请按 Ctrl+C。', 'error');
      }
    }

    function bind() {
      $('sub-read').addEventListener('click', read);
      $('sub-track').addEventListener('change', switchTrack);
      $('sub-format').addEventListener('change', refreshPreview);
      $('sub-punctuate').addEventListener('change', refreshPreview);
      $('sub-preview').addEventListener('input', () => {
        $('sub-char-count').textContent = `${$('sub-preview').value.length} 字`;
      });
      $('sub-copy').addEventListener('click', copy);
      $('sub-txt').addEventListener('click', () => cues.length && download($('sub-preview').value, 'txt'));
      $('sub-md').addEventListener('click', () => cues.length && download(Sub.markdownText(video, currentTrack?.name, $('sub-preview').value), 'md'));
      $('sub-srt').addEventListener('click', () => cues.length && download(Sub.srtText(outputCues()), 'srt'));
      $('sub-vtt').addEventListener('click', () => cues.length && download(Sub.vttText(outputCues()), 'vtt'));
      setExportEnabled(false);
    }

    // Called with the active tab once the popup knows it.
    function showTab(tab) {
      const match = tab?.url?.match(Sub.BVID_PATTERN);
      if (match) {
        $('sub-video-title').textContent = tab.title?.replace(/_哔哩哔哩.*$/, '') || 'B 站视频';
        $('sub-video-id').textContent = match[1];
        status('已识别 B 站视频，点击“读取当前视频字幕”。');
        $('sub-read').disabled = false;
      } else {
        $('sub-video-title').textContent = '请先打开 B 站视频页面';
        $('sub-video-id').textContent = '';
        status('字幕提取只能在 bilibili.com/video/BV… 页面使用。');
        $('sub-read').disabled = true;
      }
      return Boolean(match);
    }

    // Opening the tab on a video page reads subtitles once automatically.
    function onActivated() {
      if (!autoReadDone && !$('sub-read').disabled) {
        autoReadDone = true;
        read();
      }
    }

    bind();
    return { showTab, onActivated, read };
  }

  globalThis.BTFSubtitlePanel = Object.freeze({ create });
})();
