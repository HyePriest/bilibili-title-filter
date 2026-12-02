'use strict';

// Service worker: keeps the static ad-network ruleset in step with the
// popup's switches (master switch, ad switch and the “拦截广告网络请求”
// category). Everything else runs in content scripts and the popup.

importScripts('src/shared/special-types.js', 'src/shared/config.js');

const Config = globalThis.BTFConfig;
const { SYNC_KEYS } = Config;
const RULESET = 'ad-network';

async function syncRuleset() {
  const data = await chrome.storage.sync.get({
    [SYNC_KEYS.enabled]: true,
    [SYNC_KEYS.adsEnabled]: true,
    [SYNC_KEYS.adOptions]: null
  });
  const active = Config.activeAdOptions({
    enabled: data[SYNC_KEYS.enabled],
    adsEnabled: data[SYNC_KEYS.adsEnabled],
    adOptions: data[SYNC_KEYS.adOptions]
  }).network;
  const enabled = await chrome.declarativeNetRequest.getEnabledRulesets();
  if (active && !enabled.includes(RULESET)) {
    await chrome.declarativeNetRequest.updateEnabledRulesets({ enableRulesetIds: [RULESET] });
  } else if (!active && enabled.includes(RULESET)) {
    await chrome.declarativeNetRequest.updateEnabledRulesets({ disableRulesetIds: [RULESET] });
  }
}

function syncSafely() {
  syncRuleset().catch((error) => console.warn('B站净化助手：无法更新网络拦截规则', error));
}

chrome.runtime.onInstalled.addListener(syncSafely);
chrome.runtime.onStartup.addListener(syncSafely);
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'sync' && [SYNC_KEYS.enabled, SYNC_KEYS.adsEnabled, SYNC_KEYS.adOptions].some((key) => changes[key])) {
    syncSafely();
  }
});
