'use strict';

// ─── Badge updater ────────────────────────────────────────────────────────────

async function updateBadge() {
  try {
    const tabs = await chrome.tabs.query({});
    const count = tabs.filter(t => {
      const url = t.url || '';
      return (
        !url.startsWith('chrome://') &&
        !url.startsWith('chrome-extension://') &&
        !url.startsWith('about:') &&
        !url.startsWith('edge://') &&
        !url.startsWith('brave://')
      );
    }).length;

    await chrome.action.setBadgeText({ text: count > 0 ? String(count) : '' });
    if (count === 0) return;

    let color;
    if (count <= 10)      color = '#3d7a4a';
    else if (count <= 20) color = '#b8892e';
    else                  color = '#b35a5a';

    await chrome.action.setBadgeBackgroundColor({ color });
  } catch {
    chrome.action.setBadgeText({ text: '' });
  }
}

// ─── Visit tracking ───────────────────────────────────────────────────────────

async function recordVisit(tabId) {
  try {
    const tab = await chrome.tabs.get(tabId);
    if (!tab || !tab.url) return;
    const url = tab.url;
    if (url.startsWith('chrome') || url.startsWith('about:') || url.startsWith('chrome-extension://')) return;

    let hostname;
    try { hostname = new URL(url).hostname; } catch { return; }
    if (!hostname) return;

    const today = new Date().toISOString().slice(0, 10);
    const { visitLog = {} } = await chrome.storage.local.get('visitLog');
    if (!visitLog[today]) visitLog[today] = {};
    visitLog[today][hostname] = (visitLog[today][hostname] || 0) + 1;

    // Keep only the last 14 days
    const days = Object.keys(visitLog).sort();
    if (days.length > 14) {
      for (const d of days.slice(0, days.length - 14)) delete visitLog[d];
    }

    await chrome.storage.local.set({ visitLog });
  } catch {}
}

// ─── Tab registry (for zombie detection) ─────────────────────────────────────

async function registerTabUrl(url) {
  if (!url) return;
  if (url.startsWith('chrome') || url.startsWith('about:') || url.startsWith('chrome-extension://')) return;

  try {
    const { tabRegistry = {} } = await chrome.storage.local.get('tabRegistry');
    if (!tabRegistry[url]) {
      const now = new Date().toISOString();
      tabRegistry[url] = { firstSeen: now, lastActivated: now };
    }

    // Cap at 1000 entries — evict the oldest first-seen
    const keys = Object.keys(tabRegistry);
    if (keys.length > 1000) {
      const sorted = keys.sort((a, b) => tabRegistry[a].firstSeen.localeCompare(tabRegistry[b].firstSeen));
      for (const k of sorted.slice(0, keys.length - 1000)) delete tabRegistry[k];
    }

    await chrome.storage.local.set({ tabRegistry });
  } catch {}
}

async function touchTabLastActivated(tabId) {
  try {
    const tab = await chrome.tabs.get(tabId);
    if (!tab || !tab.url) return;
    const { tabRegistry = {} } = await chrome.storage.local.get('tabRegistry');
    if (tabRegistry[tab.url]) {
      tabRegistry[tab.url].lastActivated = new Date().toISOString();
      await chrome.storage.local.set({ tabRegistry });
    }
  } catch {}
}

// ─── Focus mode blocking ──────────────────────────────────────────────────────

async function checkFocusBlock(tabId, url) {
  try {
    const { focusMode } = await chrome.storage.local.get('focusMode');
    if (!focusMode || !focusMode.active) return;

    // Check if Pomodoro session has expired
    if (focusMode.pomodoroEndAt) {
      const endAt = new Date(focusMode.pomodoroEndAt);
      if (new Date() >= endAt) {
        // Session over — deactivate focus mode
        await chrome.storage.local.set({ focusMode: { ...focusMode, active: false, pomodoroEndAt: null } });
        return;
      }
    }

    let hostname;
    try { hostname = new URL(url).hostname; } catch { return; }

    const blockedDomains = focusMode.blockedDomains || [];
    const isBlocked = blockedDomains.some(d => hostname === d || hostname.endsWith('.' + d));
    if (!isBlocked) return;

    // Skip if already on the redirect page (avoid redirect loop)
    if (url.includes('chrome-extension://') && url.includes('blocked=1')) return;

    const extensionId = chrome.runtime.id;
    const redirectUrl = `chrome-extension://${extensionId}/index.html?blocked=1&domain=${encodeURIComponent(hostname)}`;
    await chrome.tabs.update(tabId, { url: redirectUrl });
  } catch {}
}

// ─── Event listeners ──────────────────────────────────────────────────────────

chrome.runtime.onInstalled.addListener(() => updateBadge());
chrome.runtime.onStartup.addListener(() => updateBadge());

chrome.tabs.onCreated.addListener((tab) => {
  if (tab.url) registerTabUrl(tab.url);
  updateBadge();
});

chrome.tabs.onRemoved.addListener(() => updateBadge());

chrome.tabs.onActivated.addListener(async ({ tabId }) => {
  updateBadge();
  await recordVisit(tabId);
  await touchTabLastActivated(tabId);
});

chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  if (changeInfo.status === 'complete' && tab.url) {
    registerTabUrl(tab.url);
    await checkFocusBlock(tabId, tab.url);
  }
  updateBadge();
});

// ─── Initial run ─────────────────────────────────────────────────────────────

updateBadge();
