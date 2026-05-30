/* ================================================================
   Tab Out — Dashboard App (Pure Extension Edition)

   This file is the brain of the dashboard. Now that the dashboard
   IS the extension page (not inside an iframe), it can call
   chrome.tabs and chrome.storage directly — no postMessage bridge needed.

   What this file does:
   1. Reads open browser tabs directly via chrome.tabs.query()
   2. Groups tabs by domain with a landing pages category
   3. Renders domain cards, banners, and stats
   4. Handles all user actions (close tabs, save for later, focus tab)
   5. Stores "Saved for Later" tabs in chrome.storage.local (no server)
   ================================================================ */

'use strict';


/* ----------------------------------------------------------------
   CHROME TABS — Direct API Access

   Since this page IS the extension's new tab page, it has full
   access to chrome.tabs and chrome.storage. No middleman needed.
   ---------------------------------------------------------------- */

// All open tabs — populated by fetchOpenTabs()
let openTabs = [];

// Closed window sessions keyed by sessionId — populated by renderRecentlyClosed()
let closedWindowMap = new Map();

/**
 * fetchOpenTabs()
 *
 * Reads all currently open browser tabs directly from Chrome.
 * Sets the extensionId flag so we can identify Tab Out's own pages.
 */
async function fetchOpenTabs() {
  try {
    const extensionId = chrome.runtime.id;
    // The new URL for this page is now index.html (not newtab.html)
    const newtabUrl = `chrome-extension://${extensionId}/index.html`;

    const tabs = await chrome.tabs.query({});
    openTabs = tabs.map(t => ({
      id:       t.id,
      url:      t.url,
      title:    t.title,
      windowId: t.windowId,
      active:   t.active,
      // Flag Tab Out's own pages so we can detect duplicate new tabs
      isTabOut: t.url === newtabUrl || t.url === 'chrome://newtab/',
    }));
  } catch {
    // chrome.tabs API unavailable (shouldn't happen in an extension page)
    openTabs = [];
  }
}

/**
 * closeTabsByUrls(urls)
 *
 * Closes all open tabs whose hostname matches any of the given URLs.
 * After closing, re-fetches the tab list to keep our state accurate.
 *
 * Special case: file:// URLs are matched exactly (they have no hostname).
 */
async function closeTabsByUrls(urls) {
  if (!urls || urls.length === 0) return;

  // Separate file:// URLs (exact match) from regular URLs (hostname match)
  const targetHostnames = [];
  const exactUrls = new Set();

  for (const u of urls) {
    if (u.startsWith('file://')) {
      exactUrls.add(u);
    } else {
      try { targetHostnames.push(new URL(u).hostname); }
      catch { /* skip unparseable */ }
    }
  }

  const allTabs = await chrome.tabs.query({});
  const toClose = allTabs
    .filter(tab => {
      const tabUrl = tab.url || '';
      if (tabUrl.startsWith('file://') && exactUrls.has(tabUrl)) return true;
      try {
        const tabHostname = new URL(tabUrl).hostname;
        return tabHostname && targetHostnames.includes(tabHostname);
      } catch { return false; }
    })
    .map(tab => tab.id);

  if (toClose.length > 0) await chrome.tabs.remove(toClose);
  await fetchOpenTabs();
}

/**
 * closeTabsExact(urls)
 *
 * Closes tabs by exact URL match (not hostname). Used for landing pages
 * so closing "Gmail inbox" doesn't also close individual email threads.
 */
async function closeTabsExact(urls) {
  if (!urls || urls.length === 0) return;
  const urlSet = new Set(urls);
  const allTabs = await chrome.tabs.query({});
  const toClose = allTabs.filter(t => urlSet.has(t.url)).map(t => t.id);
  if (toClose.length > 0) await chrome.tabs.remove(toClose);
  await fetchOpenTabs();
}

/**
 * focusTab(url)
 *
 * Switches Chrome to the tab with the given URL (exact match first,
 * then hostname fallback). Also brings the window to the front.
 */
async function focusTab(url) {
  if (!url) return;
  const allTabs = await chrome.tabs.query({});
  const currentWindow = await chrome.windows.getCurrent();

  // Try exact URL match first
  let matches = allTabs.filter(t => t.url === url);

  // Fall back to hostname match
  if (matches.length === 0) {
    try {
      const targetHost = new URL(url).hostname;
      matches = allTabs.filter(t => {
        try { return new URL(t.url).hostname === targetHost; }
        catch { return false; }
      });
    } catch {}
  }

  if (matches.length === 0) return;

  // Prefer a match in a different window so it actually switches windows
  const match = matches.find(t => t.windowId !== currentWindow.id) || matches[0];
  await chrome.tabs.update(match.id, { active: true });
  await chrome.windows.update(match.windowId, { focused: true });
}

/**
 * closeDuplicateTabs(urls, keepOne)
 *
 * Closes duplicate tabs for the given list of URLs.
 * keepOne=true → keep one copy of each, close the rest.
 * keepOne=false → close all copies.
 */
async function closeDuplicateTabs(urls, keepOne = true) {
  const allTabs = await chrome.tabs.query({});
  const toClose = [];

  for (const url of urls) {
    const matching = allTabs.filter(t => t.url === url);
    if (keepOne) {
      const keep = matching.find(t => t.active) || matching[0];
      for (const tab of matching) {
        if (tab.id !== keep.id) toClose.push(tab.id);
      }
    } else {
      for (const tab of matching) toClose.push(tab.id);
    }
  }

  if (toClose.length > 0) await chrome.tabs.remove(toClose);
  await fetchOpenTabs();
}

/**
 * closeTabOutDupes()
 *
 * Closes all duplicate Tab Out new-tab pages except the current one.
 */
async function closeTabOutDupes() {
  const extensionId = chrome.runtime.id;
  const newtabUrl = `chrome-extension://${extensionId}/index.html`;

  const allTabs = await chrome.tabs.query({});
  const currentWindow = await chrome.windows.getCurrent();
  const tabOutTabs = allTabs.filter(t =>
    t.url === newtabUrl || t.url === 'chrome://newtab/'
  );

  if (tabOutTabs.length <= 1) return;

  // Keep the active Tab Out tab in the CURRENT window — that's the one the
  // user is looking at right now. Falls back to any active one, then the first.
  const keep =
    tabOutTabs.find(t => t.active && t.windowId === currentWindow.id) ||
    tabOutTabs.find(t => t.active) ||
    tabOutTabs[0];
  const toClose = tabOutTabs.filter(t => t.id !== keep.id).map(t => t.id);
  if (toClose.length > 0) await chrome.tabs.remove(toClose);
  await fetchOpenTabs();
}


/* ----------------------------------------------------------------
   SAVED FOR LATER — chrome.storage.local

   Replaces the old server-side SQLite + REST API with Chrome's
   built-in key-value storage. Data persists across browser sessions
   and doesn't require a running server.

   Data shape stored under the "deferred" key:
   [
     {
       id: "1712345678901",          // timestamp-based unique ID
       url: "https://example.com",
       title: "Example Page",
       savedAt: "2026-04-04T10:00:00.000Z",  // ISO date string
       completed: false,             // true = checked off (archived)
       dismissed: false              // true = dismissed without reading
     },
     ...
   ]
   ---------------------------------------------------------------- */

/**
 * saveTabForLater(tab)
 *
 * Saves a single tab to the "Saved for Later" list in chrome.storage.local.
 * @param {{ url: string, title: string }} tab
 */
async function saveTabForLater(tab) {
  const { deferred = [] } = await chrome.storage.local.get('deferred');
  deferred.push({
    id:        Date.now().toString(),
    url:       tab.url,
    title:     tab.title,
    savedAt:   new Date().toISOString(),
    completed: false,
    dismissed: false,
  });
  await chrome.storage.local.set({ deferred });
}

/**
 * getSavedTabs()
 *
 * Returns all saved tabs from chrome.storage.local.
 * Filters out dismissed items (those are gone for good).
 * Splits into active (not completed) and archived (completed).
 */
async function getSavedTabs() {
  const { deferred = [] } = await chrome.storage.local.get('deferred');
  const visible = deferred.filter(t => !t.dismissed);
  return {
    active:   visible.filter(t => !t.completed),
    archived: visible.filter(t => t.completed),
  };
}

/**
 * checkOffSavedTab(id)
 *
 * Marks a saved tab as completed (checked off). It moves to the archive.
 */
async function checkOffSavedTab(id) {
  const { deferred = [] } = await chrome.storage.local.get('deferred');
  const tab = deferred.find(t => t.id === id);
  if (tab) {
    tab.completed = true;
    tab.completedAt = new Date().toISOString();
    await chrome.storage.local.set({ deferred });
  }
}

/**
 * dismissSavedTab(id)
 *
 * Marks a saved tab as dismissed (removed from all lists).
 */
async function dismissSavedTab(id) {
  const { deferred = [] } = await chrome.storage.local.get('deferred');
  const tab = deferred.find(t => t.id === id);
  if (tab) {
    tab.dismissed = true;
    await chrome.storage.local.set({ deferred });
  }
}


/* ----------------------------------------------------------------
   UI HELPERS
   ---------------------------------------------------------------- */

/**
 * playCloseSound()
 *
 * Plays a clean "swoosh" sound when tabs are closed.
 * Built entirely with the Web Audio API — no sound files needed.
 * A filtered noise sweep that descends in pitch, like air moving.
 */
function playCloseSound() {
  try {
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    const t = ctx.currentTime;

    // Swoosh: shaped white noise through a sweeping bandpass filter
    const duration = 0.25;
    const buffer = ctx.createBuffer(1, ctx.sampleRate * duration, ctx.sampleRate);
    const data = buffer.getChannelData(0);

    // Generate noise with a natural envelope (quick attack, smooth decay)
    for (let i = 0; i < data.length; i++) {
      const pos = i / data.length;
      // Envelope: ramps up fast in first 10%, then fades out smoothly
      const env = pos < 0.1 ? pos / 0.1 : Math.pow(1 - (pos - 0.1) / 0.9, 1.5);
      data[i] = (Math.random() * 2 - 1) * env;
    }

    const source = ctx.createBufferSource();
    source.buffer = buffer;

    // Bandpass filter sweeps from high to low — creates the "swoosh" character
    const filter = ctx.createBiquadFilter();
    filter.type = 'bandpass';
    filter.Q.value = 2.0;
    filter.frequency.setValueAtTime(4000, t);
    filter.frequency.exponentialRampToValueAtTime(400, t + duration);

    // Volume
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0.15, t);
    gain.gain.exponentialRampToValueAtTime(0.001, t + duration);

    source.connect(filter).connect(gain).connect(ctx.destination);
    source.start(t);

    setTimeout(() => ctx.close(), 500);
  } catch {
    // Audio not supported — fail silently
  }
}

/**
 * shootConfetti(x, y)
 *
 * Shoots a burst of colorful confetti particles from the given screen
 * coordinates (typically the center of a card being closed).
 * Pure CSS + JS, no libraries.
 */
function shootConfetti(x, y) {
  const colors = [
    '#c8713a', // amber
    '#e8a070', // amber light
    '#5a7a62', // sage
    '#8aaa92', // sage light
    '#5a6b7a', // slate
    '#8a9baa', // slate light
    '#d4b896', // warm paper
    '#b35a5a', // rose
  ];

  const particleCount = 17;

  for (let i = 0; i < particleCount; i++) {
    const el = document.createElement('div');

    const isCircle = Math.random() > 0.5;
    const size = 5 + Math.random() * 6; // 5–11px
    const color = colors[Math.floor(Math.random() * colors.length)];

    el.style.cssText = `
      position: fixed;
      left: ${x}px;
      top: ${y}px;
      width: ${size}px;
      height: ${size}px;
      background: ${color};
      border-radius: ${isCircle ? '50%' : '2px'};
      pointer-events: none;
      z-index: 9999;
      transform: translate(-50%, -50%);
      opacity: 1;
    `;
    document.body.appendChild(el);

    // Physics: random angle and speed for the outward burst
    const angle   = Math.random() * Math.PI * 2;
    const speed   = 60 + Math.random() * 120;
    const vx      = Math.cos(angle) * speed;
    const vy      = Math.sin(angle) * speed - 80; // bias upward
    const gravity = 200;

    const startTime = performance.now();
    const duration  = 700 + Math.random() * 200; // 700–900ms

    function frame(now) {
      const elapsed  = (now - startTime) / 1000;
      const progress = elapsed / (duration / 1000);

      if (progress >= 1) { el.remove(); return; }

      const px = vx * elapsed;
      const py = vy * elapsed + 0.5 * gravity * elapsed * elapsed;
      const opacity = progress < 0.5 ? 1 : 1 - (progress - 0.5) * 2;
      const rotate  = elapsed * 200 * (isCircle ? 0 : 1);

      el.style.transform = `translate(calc(-50% + ${px}px), calc(-50% + ${py}px)) rotate(${rotate}deg)`;
      el.style.opacity = opacity;

      requestAnimationFrame(frame);
    }

    requestAnimationFrame(frame);
  }
}

/**
 * animateCardOut(card)
 *
 * Smoothly removes a mission card: fade + scale down, then confetti.
 * After the animation, checks if the grid is now empty.
 */
function animateCardOut(card) {
  if (!card) return;

  const rect = card.getBoundingClientRect();
  shootConfetti(rect.left + rect.width / 2, rect.top + rect.height / 2);

  card.classList.add('closing');
  setTimeout(() => {
    card.remove();
    checkAndShowEmptyState();
  }, 300);
}

/**
 * showToast(message)
 *
 * Brief pop-up notification at the bottom of the screen.
 */
function showToast(message) {
  const toast = document.getElementById('toast');
  document.getElementById('toastText').textContent = message;
  toast.classList.add('visible');
  setTimeout(() => toast.classList.remove('visible'), 2500);
}

/**
 * checkAndShowEmptyState()
 *
 * Shows a cheerful "Inbox zero" message when all domain cards are gone.
 */
function checkAndShowEmptyState() {
  const missionsEl = document.getElementById('openTabsMissions');
  if (!missionsEl) return;

  const remaining = missionsEl.querySelectorAll('.mission-card:not(.closing)').length;
  if (remaining > 0) return;

  missionsEl.innerHTML = `
    <div class="missions-empty-state">
      <div class="empty-checkmark">
        <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="1.5" stroke="currentColor">
          <path stroke-linecap="round" stroke-linejoin="round" d="m4.5 12.75 6 6 9-13.5" />
        </svg>
      </div>
      <div class="empty-title">标签清零了。</div>
      <div class="empty-subtitle">去做点真正重要的事吧。</div>
    </div>
  `;

  const countEl = document.getElementById('openTabsSectionCount');
  if (countEl) countEl.textContent = '0 个域名';
}

/**
 * timeAgo(dateStr)
 *
 * Converts an ISO date string into a human-friendly relative time.
 * "2026-04-04T10:00:00Z" → "2 hrs ago" or "yesterday"
 */
function timeAgo(dateStr) {
  if (!dateStr) return '';
  const then = new Date(dateStr);
  const now  = new Date();
  const diffMins  = Math.floor((now - then) / 60000);
  const diffHours = Math.floor((now - then) / 3600000);
  const diffDays  = Math.floor((now - then) / 86400000);

  if (diffMins < 1)   return 'just now';
  if (diffMins < 60)  return diffMins + ' min ago';
  if (diffHours < 24) return diffHours + ' hr' + (diffHours !== 1 ? 's' : '') + ' ago';
  if (diffDays === 1) return 'yesterday';
  return diffDays + ' days ago';
}

function getGreeting() {
  const hour = new Date().getHours();
  if (hour < 12) return '早上好';
  if (hour < 17) return '下午好';
  return '晚上好';
}

function getDateDisplay() {
  return new Date().toLocaleDateString('zh-CN', {
    weekday: 'long',
    year:    'numeric',
    month:   'long',
    day:     'numeric',
  });
}


/* ----------------------------------------------------------------
   DOMAIN & TITLE CLEANUP HELPERS
   ---------------------------------------------------------------- */

// Map of known hostnames → friendly display names.
const FRIENDLY_DOMAINS = {
  'github.com':           'GitHub',
  'www.github.com':       'GitHub',
  'gist.github.com':      'GitHub Gist',
  'youtube.com':          'YouTube',
  'www.youtube.com':      'YouTube',
  'music.youtube.com':    'YouTube Music',
  'x.com':                'X',
  'www.x.com':            'X',
  'twitter.com':          'X',
  'www.twitter.com':      'X',
  'reddit.com':           'Reddit',
  'www.reddit.com':       'Reddit',
  'old.reddit.com':       'Reddit',
  'substack.com':         'Substack',
  'www.substack.com':     'Substack',
  'medium.com':           'Medium',
  'www.medium.com':       'Medium',
  'linkedin.com':         'LinkedIn',
  'www.linkedin.com':     'LinkedIn',
  'stackoverflow.com':    'Stack Overflow',
  'www.stackoverflow.com':'Stack Overflow',
  'news.ycombinator.com': 'Hacker News',
  'google.com':           'Google',
  'www.google.com':       'Google',
  'mail.google.com':      'Gmail',
  'docs.google.com':      'Google Docs',
  'drive.google.com':     'Google Drive',
  'calendar.google.com':  'Google Calendar',
  'meet.google.com':      'Google Meet',
  'gemini.google.com':    'Gemini',
  'chatgpt.com':          'ChatGPT',
  'www.chatgpt.com':      'ChatGPT',
  'chat.openai.com':      'ChatGPT',
  'claude.ai':            'Claude',
  'www.claude.ai':        'Claude',
  'code.claude.com':      'Claude Code',
  'notion.so':            'Notion',
  'www.notion.so':        'Notion',
  'figma.com':            'Figma',
  'www.figma.com':        'Figma',
  'slack.com':            'Slack',
  'app.slack.com':        'Slack',
  'discord.com':          'Discord',
  'www.discord.com':      'Discord',
  'wikipedia.org':        'Wikipedia',
  'en.wikipedia.org':     'Wikipedia',
  'amazon.com':           'Amazon',
  'www.amazon.com':       'Amazon',
  'netflix.com':          'Netflix',
  'www.netflix.com':      'Netflix',
  'spotify.com':          'Spotify',
  'open.spotify.com':     'Spotify',
  'vercel.com':           'Vercel',
  'www.vercel.com':       'Vercel',
  'npmjs.com':            'npm',
  'www.npmjs.com':        'npm',
  'developer.mozilla.org':'MDN',
  'arxiv.org':            'arXiv',
  'www.arxiv.org':        'arXiv',
  'huggingface.co':       'Hugging Face',
  'www.huggingface.co':   'Hugging Face',
  'producthunt.com':      'Product Hunt',
  'www.producthunt.com':  'Product Hunt',
  'xiaohongshu.com':      '小红书',
  'www.xiaohongshu.com':  '小红书',
  'weibo.com':            '微博',
  'www.weibo.com':        '微博',
  'bilibili.com':         'B站',
  'www.bilibili.com':     'B站',
  'zhihu.com':            '知乎',
  'www.zhihu.com':        '知乎',
  'feishu.cn':            '飞书',
  'www.feishu.cn':        '飞书',
  'lark.com':             '飞书',
  'www.lark.com':         '飞书',
  'dingtalk.com':         '钉钉',
  'www.dingtalk.com':     '钉钉',
  'douyin.com':           '抖音',
  'www.douyin.com':       '抖音',
  'toutiao.com':          '今日头条',
  'www.toutiao.com':      '今日头条',
  'baidu.com':            '百度',
  'www.baidu.com':        '百度',
  'qq.com':               'QQ',
  'www.qq.com':           'QQ',
  'weixin.qq.com':        '微信',
  'douban.com':           '豆瓣',
  'www.douban.com':       '豆瓣',
  'local-files':          'Local Files',
};

function friendlyDomain(hostname) {
  if (!hostname) return '';
  if (FRIENDLY_DOMAINS[hostname]) return FRIENDLY_DOMAINS[hostname];

  if (hostname.endsWith('.substack.com') && hostname !== 'substack.com') {
    return capitalize(hostname.replace('.substack.com', '')) + "'s Substack";
  }
  if (hostname.endsWith('.github.io')) {
    return capitalize(hostname.replace('.github.io', '')) + ' (GitHub Pages)';
  }

  let clean = hostname
    .replace(/^www\./, '')
    .replace(/\.(com|org|net|io|co|ai|dev|app|so|me|xyz|info|us|uk|co\.uk|co\.jp)$/, '');

  return clean.split('.').map(part => capitalize(part)).join(' ');
}

function capitalize(str) {
  if (!str) return '';
  return str.charAt(0).toUpperCase() + str.slice(1);
}

function stripTitleNoise(title) {
  if (!title) return '';
  // Strip leading notification count: "(2) Title"
  title = title.replace(/^\(\d+\+?\)\s*/, '');
  // Strip inline counts like "Inbox (16,359)"
  title = title.replace(/\s*\([\d,]+\+?\)\s*/g, ' ');
  // Strip email addresses (privacy + cleaner display)
  title = title.replace(/\s*[\-\u2010-\u2015]\s*[a-zA-Z0-9._%+\-]+@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,}/g, '');
  title = title.replace(/[a-zA-Z0-9._%+\-]+@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,}/g, '');
  // Clean X/Twitter format
  title = title.replace(/\s+on X:\s*/, ': ');
  title = title.replace(/\s*\/\s*X\s*$/, '');
  return title.trim();
}

function cleanTitle(title, hostname) {
  if (!title || !hostname) return title || '';

  const friendly = friendlyDomain(hostname);
  const domain   = hostname.replace(/^www\./, '');
  const seps     = [' - ', ' | ', ' — ', ' · ', ' – '];

  for (const sep of seps) {
    const idx = title.lastIndexOf(sep);
    if (idx === -1) continue;
    const suffix     = title.slice(idx + sep.length).trim();
    const suffixLow  = suffix.toLowerCase();
    if (
      suffixLow === domain.toLowerCase() ||
      suffixLow === friendly.toLowerCase() ||
      suffixLow === domain.replace(/\.\w+$/, '').toLowerCase() ||
      domain.toLowerCase().includes(suffixLow) ||
      friendly.toLowerCase().includes(suffixLow)
    ) {
      const cleaned = title.slice(0, idx).trim();
      if (cleaned.length >= 5) return cleaned;
    }
  }
  return title;
}

function smartTitle(title, url) {
  if (!url) return title || '';
  let pathname = '', hostname = '';
  try { const u = new URL(url); pathname = u.pathname; hostname = u.hostname; }
  catch { return title || ''; }

  const titleIsUrl = !title || title === url || title.startsWith(hostname) || title.startsWith('http');

  if ((hostname === 'x.com' || hostname === 'twitter.com' || hostname === 'www.x.com') && pathname.includes('/status/')) {
    const username = pathname.split('/')[1];
    if (username) return titleIsUrl ? `Post by @${username}` : title;
  }

  if (hostname === 'github.com' || hostname === 'www.github.com') {
    const parts = pathname.split('/').filter(Boolean);
    if (parts.length >= 2) {
      const [owner, repo, ...rest] = parts;
      if (rest[0] === 'issues' && rest[1]) return `${owner}/${repo} Issue #${rest[1]}`;
      if (rest[0] === 'pull'   && rest[1]) return `${owner}/${repo} PR #${rest[1]}`;
      if (rest[0] === 'blob' || rest[0] === 'tree') return `${owner}/${repo} — ${rest.slice(2).join('/')}`;
      if (titleIsUrl) return `${owner}/${repo}`;
    }
  }

  if ((hostname === 'www.youtube.com' || hostname === 'youtube.com') && pathname === '/watch') {
    if (titleIsUrl) return 'YouTube Video';
  }

  if ((hostname === 'www.reddit.com' || hostname === 'reddit.com' || hostname === 'old.reddit.com') && pathname.includes('/comments/')) {
    const parts  = pathname.split('/').filter(Boolean);
    const subIdx = parts.indexOf('r');
    if (subIdx !== -1 && parts[subIdx + 1]) {
      if (titleIsUrl) return `r/${parts[subIdx + 1]} post`;
    }
  }

  return title || url;
}


/* ----------------------------------------------------------------
   SVG ICON STRINGS
   ---------------------------------------------------------------- */
const ICONS = {
  tabs:    `<svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2" stroke="currentColor"><path stroke-linecap="round" stroke-linejoin="round" d="M3 8.25V18a2.25 2.25 0 0 0 2.25 2.25h13.5A2.25 2.25 0 0 0 21 18V8.25m-18 0V6a2.25 2.25 0 0 1 2.25-2.25h13.5A2.25 2.25 0 0 1 21 6v2.25m-18 0h18" /></svg>`,
  close:   `<svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2" stroke="currentColor"><path stroke-linecap="round" stroke-linejoin="round" d="M6 18 18 6M6 6l12 12" /></svg>`,
  archive: `<svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2" stroke="currentColor"><path stroke-linecap="round" stroke-linejoin="round" d="M20.25 7.5l-.625 10.632a2.25 2.25 0 0 1-2.247 2.118H6.622a2.25 2.25 0 0 1-2.247-2.118L3.75 7.5m6 4.125l2.25 2.25m0 0l2.25 2.25M12 13.875l2.25-2.25M12 13.875l-2.25 2.25M3.375 7.5h17.25c.621 0 1.125-.504 1.125-1.125v-1.5c0-.621-.504-1.125-1.125-1.125H3.375c-.621 0-1.125.504-1.125 1.125v1.5c0 .621.504 1.125 1.125 1.125Z" /></svg>`,
  focus:   `<svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2" stroke="currentColor"><path stroke-linecap="round" stroke-linejoin="round" d="m4.5 19.5 15-15m0 0H8.25m11.25 0v11.25" /></svg>`,
};


/* ----------------------------------------------------------------
   IN-MEMORY STORE FOR OPEN-TAB GROUPS
   ---------------------------------------------------------------- */
let domainGroups = [];
let todayVisits = {};
let tabRegistryData = {};
let focusModeState = null;
let pomodoroIntervalId = null;


/* ----------------------------------------------------------------
   HELPER: filter out browser-internal pages
   ---------------------------------------------------------------- */

/**
 * getRealTabs()
 *
 * Returns tabs that are real web pages — no chrome://, extension
 * pages, about:blank, etc.
 */
function getRealTabs() {
  return openTabs.filter(t => {
    const url = t.url || '';
    return (
      !url.startsWith('chrome://') &&
      !url.startsWith('chrome-extension://') &&
      !url.startsWith('about:') &&
      !url.startsWith('edge://') &&
      !url.startsWith('brave://')
    );
  });
}

/**
 * checkTabOutDupes()
 *
 * Counts how many Tab Out pages are open. If more than 1,
 * shows a banner offering to close the extras.
 */
function checkTabOutDupes() {
  const tabOutTabs = openTabs.filter(t => t.isTabOut);
  const banner  = document.getElementById('tabOutDupeBanner');
  const countEl = document.getElementById('tabOutDupeCount');
  if (!banner) return;

  if (tabOutTabs.length > 1) {
    if (countEl) countEl.textContent = tabOutTabs.length;
    banner.style.display = 'flex';
  } else {
    banner.style.display = 'none';
  }
}


/* ----------------------------------------------------------------
   OVERFLOW CHIPS ("+N more" expand button in domain cards)
   ---------------------------------------------------------------- */

function buildOverflowChips(hiddenTabs, urlCounts = {}) {
  const hiddenChips = hiddenTabs.map(tab => {
    const label    = cleanTitle(smartTitle(stripTitleNoise(tab.title || ''), tab.url), '');
    const count    = urlCounts[tab.url] || 1;
    const dupeTag  = count > 1 ? ` <span class="chip-dupe-badge">(${count}x)</span>` : '';
    const chipClass = count > 1 ? ' chip-has-dupes' : '';
    const safeUrl   = (tab.url || '').replace(/"/g, '&quot;');
    const safeTitle = label.replace(/"/g, '&quot;');
    let domain = '';
    try { domain = new URL(tab.url).hostname; } catch {}
    const faviconUrl = domain ? `https://www.google.com/s2/favicons?domain=${domain}&sz=16` : '';
    return `<div class="page-chip clickable${chipClass}" data-action="focus-tab" data-tab-url="${safeUrl}" title="${safeTitle}">
      ${faviconUrl ? `<img class="chip-favicon" src="${faviconUrl}" alt="">` : ''}
      <span class="chip-text">${label}</span>${dupeTag}
      <div class="chip-actions">
        <button class="chip-action chip-star" data-action="add-to-shortcuts" data-tab-url="${safeUrl}" data-tab-title="${safeTitle}" title="收藏到常用网站">
          <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2" stroke="currentColor"><path stroke-linecap="round" stroke-linejoin="round" d="M11.48 3.499a.562.562 0 0 1 1.04 0l2.125 5.111a.563.563 0 0 0 .475.345l5.518.442c.499.04.701.663.321.988l-4.204 3.602a.563.563 0 0 0-.182.557l1.285 5.385a.562.562 0 0 1-.84.61l-4.725-2.885a.562.562 0 0 0-.586 0L6.982 20.54a.562.562 0 0 1-.84-.61l1.285-5.386a.562.562 0 0 0-.182-.557l-4.204-3.602a.562.562 0 0 1 .321-.988l5.518-.442a.563.563 0 0 0 .475-.345L11.48 3.5Z" /></svg>
        </button>
        <button class="chip-action chip-save" data-action="defer-single-tab" data-tab-url="${safeUrl}" data-tab-title="${safeTitle}" title="Save for later">
          <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2" stroke="currentColor"><path stroke-linecap="round" stroke-linejoin="round" d="M17.593 3.322c1.1.128 1.907 1.077 1.907 2.185V21L12 17.25 4.5 21V5.507c0-1.108.806-2.057 1.907-2.185a48.507 48.507 0 0 1 11.186 0Z" /></svg>
        </button>
        <button class="chip-action chip-close" data-action="close-single-tab" data-tab-url="${safeUrl}" title="Close this tab">
          <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2.5" stroke="currentColor"><path stroke-linecap="round" stroke-linejoin="round" d="M6 18 18 6M6 6l12 12" /></svg>
        </button>
      </div>
    </div>`;
  }).join('');

  return `
    <div class="page-chips-overflow" style="display:none">${hiddenChips}</div>
    <div class="page-chip page-chip-overflow clickable" data-action="expand-chips">
      <span class="chip-text">+${hiddenTabs.length} more</span>
    </div>`;
}


/* ----------------------------------------------------------------
   DOMAIN CARD RENDERER
   ---------------------------------------------------------------- */

/**
 * renderDomainCard(group, groupIndex)
 *
 * Builds the HTML for one domain group card.
 * group = { domain: string, tabs: [{ url, title, id, windowId, active }] }
 */
function renderDomainCard(group) {
  const tabs      = group.tabs || [];
  const tabCount  = tabs.length;
  const isLanding = group.domain === '__landing-pages__';
  const stableId  = 'domain-' + group.domain.replace(/[^a-z0-9]/g, '-');

  // Count duplicates (exact URL match)
  const urlCounts = {};
  for (const tab of tabs) urlCounts[tab.url] = (urlCounts[tab.url] || 0) + 1;
  const dupeUrls   = Object.entries(urlCounts).filter(([, c]) => c > 1);
  const hasDupes   = dupeUrls.length > 0;
  const totalExtras = dupeUrls.reduce((s, [, c]) => s + c - 1, 0);

  const tabBadge = `<span class="open-tabs-badge">
    ${ICONS.tabs}
    ${tabCount} 个标签
  </span>`;

  const dupeBadge = hasDupes
    ? `<span class="open-tabs-badge" style="color:var(--accent-amber);background:rgba(200,113,58,0.08);">
        ${totalExtras} 个重复
      </span>`
    : '';

  // Visit count badge
  const visitCount = todayVisits[group.domain] || 0;
  const visitBadge = (!isLanding && visitCount > 0)
    ? `<span class="visit-count-badge">今日 ${visitCount} 次</span>`
    : '';

  // Zombie badge: tab registered > 3 days ago, not activated in 3 days
  const ZOMBIE_DAYS = 3;
  let isZombie = false;
  if (!isLanding && group.tabs.length > 0) {
    const nowMs = Date.now();
    const thresholdMs = ZOMBIE_DAYS * 86400000;
    isZombie = group.tabs.every(tab => {
      const reg = tabRegistryData[tab.url];
      if (!reg) return false;
      const ageSinceFirst = nowMs - new Date(reg.firstSeen).getTime();
      const ageSinceActive = nowMs - new Date(reg.lastActivated).getTime();
      return ageSinceFirst > thresholdMs && ageSinceActive > thresholdMs;
    });
  }
  const zombieBadge = isZombie
    ? `<span class="zombie-badge">僵尸标签</span>`
    : '';

  // Deduplicate for display: show each URL once, with (Nx) badge if duped
  const seen = new Set();
  const uniqueTabs = [];
  for (const tab of tabs) {
    if (!seen.has(tab.url)) { seen.add(tab.url); uniqueTabs.push(tab); }
  }

  const visibleTabs = uniqueTabs.slice(0, 8);
  const extraCount  = uniqueTabs.length - visibleTabs.length;

  const pageChips = visibleTabs.map(tab => {
    let label = cleanTitle(smartTitle(stripTitleNoise(tab.title || ''), tab.url), group.domain);
    // For localhost tabs, prepend port number so you can tell projects apart
    try {
      const parsed = new URL(tab.url);
      if (parsed.hostname === 'localhost' && parsed.port) label = `${parsed.port} ${label}`;
    } catch {}
    const count    = urlCounts[tab.url];
    const dupeTag  = count > 1 ? ` <span class="chip-dupe-badge">(${count}x)</span>` : '';
    const chipClass = count > 1 ? ' chip-has-dupes' : '';
    const safeUrl   = (tab.url || '').replace(/"/g, '&quot;');
    const safeTitle = label.replace(/"/g, '&quot;');
    let domain = '';
    try { domain = new URL(tab.url).hostname; } catch {}
    const faviconUrl = domain ? `https://www.google.com/s2/favicons?domain=${domain}&sz=16` : '';
    return `<div class="page-chip clickable${chipClass}" data-action="focus-tab" data-tab-url="${safeUrl}" title="${safeTitle}">
      ${faviconUrl ? `<img class="chip-favicon" src="${faviconUrl}" alt="">` : ''}
      <span class="chip-text">${label}</span>${dupeTag}
      <div class="chip-actions">
        <button class="chip-action chip-star" data-action="add-to-shortcuts" data-tab-url="${safeUrl}" data-tab-title="${safeTitle}" title="收藏到常用网站">
          <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2" stroke="currentColor"><path stroke-linecap="round" stroke-linejoin="round" d="M11.48 3.499a.562.562 0 0 1 1.04 0l2.125 5.111a.563.563 0 0 0 .475.345l5.518.442c.499.04.701.663.321.988l-4.204 3.602a.563.563 0 0 0-.182.557l1.285 5.385a.562.562 0 0 1-.84.61l-4.725-2.885a.562.562 0 0 0-.586 0L6.982 20.54a.562.562 0 0 1-.84-.61l1.285-5.386a.562.562 0 0 0-.182-.557l-4.204-3.602a.562.562 0 0 1 .321-.988l5.518-.442a.563.563 0 0 0 .475-.345L11.48 3.5Z" /></svg>
        </button>
        <button class="chip-action chip-save" data-action="defer-single-tab" data-tab-url="${safeUrl}" data-tab-title="${safeTitle}" title="Save for later">
          <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2" stroke="currentColor"><path stroke-linecap="round" stroke-linejoin="round" d="M17.593 3.322c1.1.128 1.907 1.077 1.907 2.185V21L12 17.25 4.5 21V5.507c0-1.108.806-2.057 1.907-2.185a48.507 48.507 0 0 1 11.186 0Z" /></svg>
        </button>
        <button class="chip-action chip-close" data-action="close-single-tab" data-tab-url="${safeUrl}" title="Close this tab">
          <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2.5" stroke="currentColor"><path stroke-linecap="round" stroke-linejoin="round" d="M6 18 18 6M6 6l12 12" /></svg>
        </button>
      </div>
    </div>`;
  }).join('') + (extraCount > 0 ? buildOverflowChips(uniqueTabs.slice(8), urlCounts) : '');

  let actionsHtml = `
    <button class="action-btn close-tabs" data-action="close-domain-tabs" data-domain-id="${stableId}">
      ${ICONS.close}
      关闭全部 ${tabCount} 个标签
    </button>`;

  if (hasDupes) {
    const dupeUrlsEncoded = dupeUrls.map(([url]) => encodeURIComponent(url)).join(',');
    actionsHtml += `
      <button class="action-btn" data-action="dedup-keep-one" data-dupe-urls="${dupeUrlsEncoded}">
        关闭 ${totalExtras} 个重复标签
      </button>`;
  }

  return `
    <div class="mission-card domain-card ${hasDupes ? 'has-amber-bar' : 'has-neutral-bar'}" data-domain-id="${stableId}">
      <div class="status-bar"></div>
      <div class="mission-content">
        <div class="mission-top">
          <span class="mission-name">${isLanding ? '首页' : (group.label || friendlyDomain(group.domain))}</span>
          ${tabBadge}
          ${dupeBadge}
          ${visitBadge}
          ${zombieBadge}
        </div>
        <div class="mission-pages">${pageChips}</div>
        <div class="actions">${actionsHtml}</div>
      </div>
      <div class="mission-meta">
        <div class="mission-page-count">${tabCount}</div>
        <div class="mission-page-label">tabs</div>
      </div>
    </div>`;
}


/* ----------------------------------------------------------------
   SAVED FOR LATER — Render Checklist Column
   ---------------------------------------------------------------- */

/**
 * renderDeferredColumn()
 *
 * Reads saved tabs from chrome.storage.local and renders the right-side
 * "Saved for Later" checklist column. Shows active items as a checklist
 * and completed items in a collapsible archive.
 */
async function renderDeferredColumn() {
  const column         = document.getElementById('deferredColumn');
  const list           = document.getElementById('deferredList');
  const empty          = document.getElementById('deferredEmpty');
  const countEl        = document.getElementById('deferredCount');
  const archiveEl      = document.getElementById('deferredArchive');
  const archiveCountEl = document.getElementById('archiveCount');
  const archiveList    = document.getElementById('archiveList');

  if (!column) return;

  try {
    const { active, archived } = await getSavedTabs();

    // Hide the entire column if there's nothing to show
    if (active.length === 0 && archived.length === 0) {
      column.style.display = 'none';
      return;
    }

    column.style.display = 'block';

    // Render active checklist items
    if (active.length > 0) {
      countEl.textContent = `${active.length} 条`;
      list.innerHTML = active.map(item => renderDeferredItem(item)).join('');
      list.style.display = 'block';
      empty.style.display = 'none';
    } else {
      list.style.display = 'none';
      countEl.textContent = '';
      empty.style.display = 'block';
    }

    // Render archive section
    if (archived.length > 0) {
      archiveCountEl.textContent = `(${archived.length})`;
      archiveList.innerHTML = archived.map(item => renderArchiveItem(item)).join('');
      archiveEl.style.display = 'block';
    } else {
      archiveEl.style.display = 'none';
    }

  } catch (err) {
    console.warn('[tab-out] Could not load saved tabs:', err);
    column.style.display = 'none';
  }
}

/**
 * renderDeferredItem(item)
 *
 * Builds HTML for one active checklist item: checkbox, title link,
 * domain, time ago, dismiss button.
 */
function renderDeferredItem(item) {
  let domain = '';
  try { domain = new URL(item.url).hostname.replace(/^www\./, ''); } catch {}
  const faviconUrl = `https://www.google.com/s2/favicons?domain=${domain}&sz=16`;
  const ago = timeAgo(item.savedAt);

  return `
    <div class="deferred-item" data-deferred-id="${item.id}">
      <input type="checkbox" class="deferred-checkbox" data-action="check-deferred" data-deferred-id="${item.id}">
      <div class="deferred-info">
        <a href="${item.url}" target="_blank" rel="noopener" class="deferred-title" title="${(item.title || '').replace(/"/g, '&quot;')}">
          <img src="${faviconUrl}" alt="" class="deferred-favicon" style="width:14px;height:14px;vertical-align:-2px;margin-right:4px">${item.title || item.url}
        </a>
        <div class="deferred-meta">
          <span>${domain}</span>
          <span>${ago}</span>
        </div>
      </div>
      <button class="deferred-dismiss" data-action="dismiss-deferred" data-deferred-id="${item.id}" title="Dismiss">
        <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2" stroke="currentColor"><path stroke-linecap="round" stroke-linejoin="round" d="M6 18 18 6M6 6l12 12" /></svg>
      </button>
    </div>`;
}

/**
 * renderArchiveItem(item)
 *
 * Builds HTML for one completed/archived item (simpler: just title + date).
 */
function renderArchiveItem(item) {
  const ago = item.completedAt ? timeAgo(item.completedAt) : timeAgo(item.savedAt);
  return `
    <div class="archive-item">
      <a href="${item.url}" target="_blank" rel="noopener" class="archive-item-title" title="${(item.title || '').replace(/"/g, '&quot;')}">
        ${item.title || item.url}
      </a>
      <span class="archive-item-date">${ago}</span>
    </div>`;
}


/* ----------------------------------------------------------------
   MAIN DASHBOARD RENDERER
   ---------------------------------------------------------------- */

/**
 * renderStaticDashboard()
 *
 * The main render function:
 * 1. Paints greeting + date
 * 2. Fetches open tabs via chrome.tabs.query()
 * 3. Groups tabs by domain (with landing pages pulled out to their own group)
 * 4. Renders domain cards
 * 5. Updates footer stats
 * 6. Renders the "Saved for Later" checklist
 */
async function renderStaticDashboard() {
  // --- Header ---
  const greetingEl = document.getElementById('greeting');
  const dateEl     = document.getElementById('dateDisplay');
  if (greetingEl) greetingEl.textContent = getGreeting();
  if (dateEl)     dateEl.textContent     = getDateDisplay();

  // --- Load visit + registry data for badges ---
  await loadVisitData();

  // --- Fetch tabs ---
  await fetchOpenTabs();
  const realTabs = getRealTabs();

  // --- Tab overload check ---
  checkTabOverload(realTabs.length);

  // --- Group tabs by domain ---
  // Landing pages (Gmail inbox, Twitter home, etc.) get their own special group
  // so they can be closed together without affecting content tabs on the same domain.
  const LANDING_PAGE_PATTERNS = [
    { hostname: 'mail.google.com', test: (p, h) =>
        !h.includes('#inbox/') && !h.includes('#sent/') && !h.includes('#search/') },
    { hostname: 'x.com',               pathExact: ['/home'] },
    { hostname: 'www.linkedin.com',    pathExact: ['/'] },
    { hostname: 'github.com',          pathExact: ['/'] },
    { hostname: 'www.youtube.com',     pathExact: ['/'] },
    { hostname: 'weibo.com',           pathExact: ['/'] },
    { hostname: 'www.weibo.com',       pathExact: ['/'] },
    { hostname: 'bilibili.com',        pathExact: ['/'] },
    { hostname: 'www.bilibili.com',    pathExact: ['/'] },
    { hostname: 'www.zhihu.com',       pathExact: ['/'] },
    { hostname: 'xiaohongshu.com',     pathExact: ['/'] },
    { hostname: 'www.xiaohongshu.com', pathExact: ['/'] },
    { hostname: 'www.douyin.com',      pathExact: ['/'] },
    // Merge personal patterns from config.local.js (if it exists)
    ...(typeof LOCAL_LANDING_PAGE_PATTERNS !== 'undefined' ? LOCAL_LANDING_PAGE_PATTERNS : []),
  ];

  function isLandingPage(url) {
    try {
      const parsed = new URL(url);
      return LANDING_PAGE_PATTERNS.some(p => {
        // Support both exact hostname and suffix matching (for wildcard subdomains)
        const hostnameMatch = p.hostname
          ? parsed.hostname === p.hostname
          : p.hostnameEndsWith
            ? parsed.hostname.endsWith(p.hostnameEndsWith)
            : false;
        if (!hostnameMatch) return false;
        if (p.test)       return p.test(parsed.pathname, url);
        if (p.pathPrefix) return parsed.pathname.startsWith(p.pathPrefix);
        if (p.pathExact)  return p.pathExact.includes(parsed.pathname);
        return parsed.pathname === '/';
      });
    } catch { return false; }
  }

  domainGroups = [];
  const groupMap    = {};
  const landingTabs = [];

  // Custom group rules from config.local.js (if any)
  const customGroups = typeof LOCAL_CUSTOM_GROUPS !== 'undefined' ? LOCAL_CUSTOM_GROUPS : [];

  // Check if a URL matches a custom group rule; returns the rule or null
  function matchCustomGroup(url) {
    try {
      const parsed = new URL(url);
      return customGroups.find(r => {
        const hostMatch = r.hostname
          ? parsed.hostname === r.hostname
          : r.hostnameEndsWith
            ? parsed.hostname.endsWith(r.hostnameEndsWith)
            : false;
        if (!hostMatch) return false;
        if (r.pathPrefix) return parsed.pathname.startsWith(r.pathPrefix);
        return true; // hostname matched, no path filter
      }) || null;
    } catch { return null; }
  }

  for (const tab of realTabs) {
    try {
      if (isLandingPage(tab.url)) {
        landingTabs.push(tab);
        continue;
      }

      // Check custom group rules first (e.g. merge subdomains, split by path)
      const customRule = matchCustomGroup(tab.url);
      if (customRule) {
        const key = customRule.groupKey;
        if (!groupMap[key]) groupMap[key] = { domain: key, label: customRule.groupLabel, tabs: [] };
        groupMap[key].tabs.push(tab);
        continue;
      }

      let hostname;
      if (tab.url && tab.url.startsWith('file://')) {
        hostname = 'local-files';
      } else {
        hostname = new URL(tab.url).hostname;
      }
      if (!hostname) continue;

      if (!groupMap[hostname]) groupMap[hostname] = { domain: hostname, tabs: [] };
      groupMap[hostname].tabs.push(tab);
    } catch {
      // Skip malformed URLs
    }
  }

  if (landingTabs.length > 0) {
    groupMap['__landing-pages__'] = { domain: '__landing-pages__', tabs: landingTabs };
  }

  // Sort: landing pages first, then domains from landing page sites, then by tab count
  // Collect exact hostnames and suffix patterns for priority sorting
  const landingHostnames = new Set(LANDING_PAGE_PATTERNS.map(p => p.hostname).filter(Boolean));
  const landingSuffixes = LANDING_PAGE_PATTERNS.map(p => p.hostnameEndsWith).filter(Boolean);
  function isLandingDomain(domain) {
    if (landingHostnames.has(domain)) return true;
    return landingSuffixes.some(s => domain.endsWith(s));
  }
  domainGroups = Object.values(groupMap).sort((a, b) => {
    const aIsLanding = a.domain === '__landing-pages__';
    const bIsLanding = b.domain === '__landing-pages__';
    if (aIsLanding !== bIsLanding) return aIsLanding ? -1 : 1;

    const aIsPriority = isLandingDomain(a.domain);
    const bIsPriority = isLandingDomain(b.domain);
    if (aIsPriority !== bIsPriority) return aIsPriority ? -1 : 1;

    return b.tabs.length - a.tabs.length;
  });

  // --- Render domain cards ---
  const openTabsSection      = document.getElementById('openTabsSection');
  const openTabsMissionsEl   = document.getElementById('openTabsMissions');
  const openTabsSectionCount = document.getElementById('openTabsSectionCount');
  const openTabsSectionTitle = document.getElementById('openTabsSectionTitle');

  if (domainGroups.length > 0 && openTabsSection) {
    if (openTabsSectionTitle) openTabsSectionTitle.textContent = '当前标签';
    openTabsSectionCount.innerHTML = `${domainGroups.length} 个域名 &nbsp;&middot;&nbsp; <button class="action-btn close-tabs" data-action="close-all-open-tabs" style="font-size:11px;padding:3px 10px;">${ICONS.close} 关闭全部 ${realTabs.length} 个</button>`;
    openTabsMissionsEl.innerHTML = domainGroups.map(g => renderDomainCard(g)).join('');
    openTabsSection.style.display = 'block';
  } else if (openTabsSection) {
    openTabsSection.style.display = 'none';
  }

  // --- Footer stats ---
  const statTabs = document.getElementById('statTabs');
  if (statTabs) statTabs.textContent = openTabs.length;

  // --- Check for duplicate Tab Out tabs ---
  checkTabOutDupes();

  // --- Render "Saved for Later" column ---
  await renderDeferredColumn();
}

async function renderDashboard() {
  await renderStaticDashboard();
}


/* ----------------------------------------------------------------
   VISIT DATA LOADER
   ---------------------------------------------------------------- */

async function loadVisitData() {
  try {
    const { visitLog = {}, tabRegistry = {} } = await chrome.storage.local.get(['visitLog', 'tabRegistry']);
    const today = new Date().toISOString().slice(0, 10);
    todayVisits = visitLog[today] || {};
    tabRegistryData = tabRegistry;
  } catch {
    todayVisits = {};
    tabRegistryData = {};
  }
}


/* ----------------------------------------------------------------
   TAB OVERLOAD CHECK
   ---------------------------------------------------------------- */

function checkTabOverload(count) {
  const banner  = document.getElementById('tabOverloadBanner');
  const countEl = document.getElementById('tabOverloadCount');
  if (!banner) return;
  if (count > 15) {
    if (countEl) countEl.textContent = count;
    banner.style.display = 'flex';
  } else {
    banner.style.display = 'none';
  }
}


/* ----------------------------------------------------------------
   WORKSPACE PANEL
   ---------------------------------------------------------------- */

function openWorkspacePanel() {
  const panel    = document.getElementById('workspacePanel');
  const backdrop = document.getElementById('panelBackdrop');
  if (panel)    panel.classList.add('open');
  if (backdrop) backdrop.classList.add('visible');
  renderWorkspacePanel();
}

function closeWorkspacePanel() {
  const panel    = document.getElementById('workspacePanel');
  const backdrop = document.getElementById('panelBackdrop');
  if (panel)    panel.classList.remove('open');
  if (backdrop) backdrop.classList.remove('visible');
}

async function renderWorkspacePanel() {
  const { workspaces = [] } = await chrome.storage.local.get('workspaces');
  const listEl = document.getElementById('workspaceList');
  if (!listEl) return;

  if (workspaces.length === 0) {
    listEl.innerHTML = '<div class="workspace-list-empty">还没有保存任何场景。</div>';
    return;
  }

  listEl.innerHTML = workspaces.map(ws => `
    <div class="workspace-card" data-workspace-id="${ws.id}">
      <div class="workspace-card-info">
        <div class="workspace-card-name">${ws.name}</div>
        <div class="workspace-card-meta">${ws.tabs.length} 个标签 · ${timeAgo(ws.savedAt)}</div>
      </div>
      <div class="workspace-card-actions">
        <button class="workspace-btn-restore" data-action="restore-workspace" data-workspace-id="${ws.id}">恢复</button>
        <button class="workspace-btn-new-window" data-action="open-workspace-new-window" data-workspace-id="${ws.id}">新窗口</button>
        <button class="workspace-btn-delete" data-action="delete-workspace" data-workspace-id="${ws.id}">删除</button>
      </div>
    </div>
  `).join('');
}

async function saveWorkspace(name) {
  if (!name || !name.trim()) { showToast('请输入场景名称'); return; }
  const realTabs = getRealTabs();
  const tabsToSave = realTabs.map(t => ({ url: t.url, title: t.title }));
  const { workspaces = [] } = await chrome.storage.local.get('workspaces');
  workspaces.push({
    id: Date.now().toString(),
    name: name.trim(),
    tabs: tabsToSave,
    savedAt: new Date().toISOString(),
  });
  await chrome.storage.local.set({ workspaces });
  await renderWorkspacePanel();
  showToast(`场景"${name.trim()}"已保存（${tabsToSave.length} 个标签）`);
}

async function restoreWorkspace(id) {
  const { workspaces = [] } = await chrome.storage.local.get('workspaces');
  const ws = workspaces.find(w => w.id === id);
  if (!ws) return;
  for (const tab of ws.tabs) {
    await chrome.tabs.create({ url: tab.url, active: false });
  }
  showToast(`已恢复场景"${ws.name}"，打开了 ${ws.tabs.length} 个标签`);
}

async function openWorkspaceInNewWindow(id) {
  const { workspaces = [] } = await chrome.storage.local.get('workspaces');
  const ws = workspaces.find(w => w.id === id);
  if (!ws || !ws.tabs.length) return;
  const urls = ws.tabs.map(t => t.url);
  await chrome.windows.create({ url: urls, focused: true });
  showToast(`已在新窗口打开场景"${ws.name}"（${urls.length} 个标签）`);
}

async function deleteWorkspace(id) {
  const { workspaces = [] } = await chrome.storage.local.get('workspaces');
  const ws = workspaces.find(w => w.id === id);
  const filtered = workspaces.filter(w => w.id !== id);
  await chrome.storage.local.set({ workspaces: filtered });
  await renderWorkspacePanel();
  if (ws) showToast(`场景"${ws.name}"已删除`);
}


/* ----------------------------------------------------------------
   FOCUS MODE
   ---------------------------------------------------------------- */

function openFocusModal() {
  const overlay = document.getElementById('focusModalOverlay');
  if (overlay) overlay.style.display = 'flex';
}

function closeFocusModal() {
  const overlay = document.getElementById('focusModalOverlay');
  if (overlay) overlay.style.display = 'none';
}

async function startFocusMode() {
  const durationBtn = document.querySelector('.focus-duration-btn.selected');
  const minutes = durationBtn ? parseInt(durationBtn.dataset.minutes, 10) : 25;

  const selectedChips = document.querySelectorAll('.focus-blocked-chip.selected');
  const blockedDomains = Array.from(selectedChips).map(c => c.dataset.domain);

  const endAt = new Date(Date.now() + minutes * 60 * 1000).toISOString();

  focusModeState = {
    active: true,
    blockedDomains,
    pomodoroEndAt: endAt,
    startedAt: new Date().toISOString(),
    durationMinutes: minutes,
  };

  await chrome.storage.local.set({ focusMode: focusModeState });
  closeFocusModal();
  initFocusBanner();
  showToast(`专注模式已开启，${minutes} 分钟`);
}

async function endFocusMode() {
  focusModeState = null;
  if (pomodoroIntervalId) {
    clearInterval(pomodoroIntervalId);
    pomodoroIntervalId = null;
  }
  await chrome.storage.local.set({ focusMode: { active: false } });
  const banner = document.getElementById('focusBanner');
  if (banner) banner.style.display = 'none';
  const focusBtn = document.getElementById('focusBtn');
  if (focusBtn) focusBtn.classList.remove('focus-active');
  showToast('专注模式已结束');
}

function updateFocusTimer() {
  if (!focusModeState || !focusModeState.pomodoroEndAt) return;
  const remaining = Math.max(0, new Date(focusModeState.pomodoroEndAt) - new Date());
  const mins = Math.floor(remaining / 60000);
  const secs = Math.floor((remaining % 60000) / 1000);
  const timerEl = document.getElementById('focusTimer');
  if (timerEl) timerEl.textContent = `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  if (remaining <= 0) endFocusMode();
}

async function initFocusBanner() {
  const { focusMode } = await chrome.storage.local.get('focusMode');
  if (!focusMode || !focusMode.active) return;
  if (focusMode.pomodoroEndAt && new Date() >= new Date(focusMode.pomodoroEndAt)) {
    await endFocusMode();
    return;
  }
  focusModeState = focusMode;
  const banner   = document.getElementById('focusBanner');
  const domainsEl = document.getElementById('focusBannerDomains');
  if (banner) banner.style.display = 'flex';
  if (domainsEl) domainsEl.textContent = (focusMode.blockedDomains || []).join(', ');
  const focusBtn = document.getElementById('focusBtn');
  if (focusBtn) focusBtn.classList.add('focus-active');
  updateFocusTimer();
  if (pomodoroIntervalId) clearInterval(pomodoroIntervalId);
  pomodoroIntervalId = setInterval(updateFocusTimer, 1000);
}

function initBlockedPageCheck() {
  const params = new URLSearchParams(window.location.search);
  if (params.get('blocked') !== '1') return;
  const domain = params.get('domain') || '该网站';
  document.body.innerHTML = `
    <div class="blocked-overlay">
      <div class="blocked-icon">
        <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="1.5" stroke="currentColor">
          <path stroke-linecap="round" stroke-linejoin="round" d="M3.75 3.75v4.5m0-4.5h4.5m-4.5 0L9 9M3.75 20.25v-4.5m0 4.5h4.5m-4.5 0L9 15M20.25 3.75h-4.5m4.5 0v4.5m0-4.5L15 9m5.25 11.25h-4.5m4.5 0v-4.5m0 4.5L15 15" />
        </svg>
      </div>
      <div class="blocked-title">专注模式进行中</div>
      <div class="blocked-domain">${domain} 已被屏蔽</div>
      <div class="blocked-sub">完成当前专注任务后再去看吧</div>
      <button class="blocked-back-btn" data-action="blocked-go-back">← 返回</button>
    </div>
  `;
}


/* ----------------------------------------------------------------
   EVENT HANDLERS — using event delegation

   One listener on document handles ALL button clicks.
   Think of it as one security guard watching the whole building
   instead of one per door.
   ---------------------------------------------------------------- */

// Favicon images — error doesn't bubble, use capture phase to hide broken images
document.addEventListener('error', (e) => {
  if (e.target.tagName === 'IMG' &&
      (e.target.classList.contains('chip-favicon') ||
       e.target.classList.contains('deferred-favicon') ||
       e.target.dataset.scFavicon !== undefined ||
       e.target.classList.contains('shortcut-picker-favicon') ||
       e.target.dataset.rcFavicon !== undefined)) {
    e.target.style.display = 'none';
  }
}, true);

document.addEventListener('click', async (e) => {
  // ---- Focus modal: duration button selection (no data-action, class-based) ----
  const durationEl = e.target.closest('.focus-duration-btn');
  if (durationEl) {
    document.querySelectorAll('.focus-duration-btn').forEach(b => b.classList.remove('selected'));
    durationEl.classList.add('selected');
    return;
  }

  // ---- Focus modal: domain chip toggle (no data-action, class-based) ----
  const chipEl = e.target.closest('.focus-blocked-chip');
  if (chipEl) {
    chipEl.classList.toggle('selected');
    return;
  }

  // Walk up the DOM to find the nearest element with data-action
  const actionEl = e.target.closest('[data-action]');
  if (!actionEl) return;

  const action = actionEl.dataset.action;

  // ---- PromptBox actions ----
  if (action.startsWith('pb-')) {
    pbHandleAction(action, actionEl, e);
    return;
  }

  // ---- Close duplicate Tab Out tabs ----
  if (action === 'close-tabout-dupes') {
    await closeTabOutDupes();
    playCloseSound();
    const banner = document.getElementById('tabOutDupeBanner');
    if (banner) {
      banner.style.transition = 'opacity 0.4s';
      banner.style.opacity = '0';
      setTimeout(() => { banner.style.display = 'none'; banner.style.opacity = '1'; }, 400);
    }
    showToast('Closed extra Tab Out tabs');
    return;
  }

  const card = actionEl.closest('.mission-card');

  // ---- Expand overflow chips ("+N more") ----
  if (action === 'expand-chips') {
    const overflowContainer = actionEl.parentElement.querySelector('.page-chips-overflow');
    if (overflowContainer) {
      overflowContainer.style.display = 'contents';
      actionEl.remove();
    }
    return;
  }

  // ---- Focus a specific tab ----
  if (action === 'focus-tab') {
    const tabUrl = actionEl.dataset.tabUrl;
    if (tabUrl) await focusTab(tabUrl);
    return;
  }

  // ---- Close a single tab ----
  if (action === 'close-single-tab') {
    e.stopPropagation(); // don't trigger parent chip's focus-tab
    const tabUrl = actionEl.dataset.tabUrl;
    if (!tabUrl) return;

    // Close the tab in Chrome directly
    const allTabs = await chrome.tabs.query({});
    const match   = allTabs.find(t => t.url === tabUrl);
    if (match) await chrome.tabs.remove(match.id);
    await fetchOpenTabs();

    playCloseSound();

    // Animate the chip row out
    const chip = actionEl.closest('.page-chip');
    if (chip) {
      const rect = chip.getBoundingClientRect();
      shootConfetti(rect.left + rect.width / 2, rect.top + rect.height / 2);
      chip.style.transition = 'opacity 0.2s, transform 0.2s';
      chip.style.opacity    = '0';
      chip.style.transform  = 'scale(0.8)';
      setTimeout(() => {
        chip.remove();
        // If the card now has no tabs, remove it too
        const parentCard = document.querySelector('.mission-card:has(.mission-pages:empty)');
        if (parentCard) animateCardOut(parentCard);
        document.querySelectorAll('.mission-card').forEach(c => {
          if (c.querySelectorAll('.page-chip[data-action="focus-tab"]').length === 0) {
            animateCardOut(c);
          }
        });
      }, 200);
    }

    // Update footer
    const statTabs = document.getElementById('statTabs');
    if (statTabs) statTabs.textContent = openTabs.length;

    showToast('Tab closed');
    return;
  }

  // ---- Save a single tab for later (then close it) ----
  if (action === 'defer-single-tab') {
    e.stopPropagation();
    const tabUrl   = actionEl.dataset.tabUrl;
    const tabTitle = actionEl.dataset.tabTitle || tabUrl;
    if (!tabUrl) return;

    // Save to chrome.storage.local
    try {
      await saveTabForLater({ url: tabUrl, title: tabTitle });
    } catch (err) {
      console.error('[tab-out] Failed to save tab:', err);
      showToast('Failed to save tab');
      return;
    }

    // Close the tab in Chrome
    const allTabs = await chrome.tabs.query({});
    const match   = allTabs.find(t => t.url === tabUrl);
    if (match) await chrome.tabs.remove(match.id);
    await fetchOpenTabs();

    // Animate chip out
    const chip = actionEl.closest('.page-chip');
    if (chip) {
      chip.style.transition = 'opacity 0.2s, transform 0.2s';
      chip.style.opacity    = '0';
      chip.style.transform  = 'scale(0.8)';
      setTimeout(() => chip.remove(), 200);
    }

    showToast('Saved for later');
    await renderDeferredColumn();
    return;
  }

  // ---- Add tab to shortcuts (常用网站) ----
  if (action === 'add-to-shortcuts') {
    e.stopPropagation();
    const tabUrl   = actionEl.dataset.tabUrl;
    const tabTitle = actionEl.dataset.tabTitle || '';
    if (!tabUrl) return;

    const shortcuts = await loadShortcuts();
    let domain = '';
    try { domain = new URL(tabUrl).hostname; } catch {}
    const already = domain && shortcuts.some(s => { try { return new URL(s.url).hostname === domain; } catch { return false; } });
    if (already) {
      showToast('已在常用网站中');
    } else {
      await addShortcutFromUrl(tabUrl, tabTitle);
      // Flash the button to indicate success
      actionEl.classList.add('chip-star--added');
      setTimeout(() => actionEl.classList.remove('chip-star--added'), 1500);
      showToast('已添加到常用网站');
    }
    return;
  }

  // ---- Check off a saved tab (moves it to archive) ----
  if (action === 'check-deferred') {
    const id = actionEl.dataset.deferredId;
    if (!id) return;

    await checkOffSavedTab(id);

    // Animate: strikethrough first, then slide out
    const item = actionEl.closest('.deferred-item');
    if (item) {
      item.classList.add('checked');
      setTimeout(() => {
        item.classList.add('removing');
        setTimeout(() => {
          item.remove();
          renderDeferredColumn(); // refresh counts and archive
        }, 300);
      }, 800);
    }
    return;
  }

  // ---- Dismiss a saved tab (removes it entirely) ----
  if (action === 'dismiss-deferred') {
    const id = actionEl.dataset.deferredId;
    if (!id) return;

    await dismissSavedTab(id);

    const item = actionEl.closest('.deferred-item');
    if (item) {
      item.classList.add('removing');
      setTimeout(() => {
        item.remove();
        renderDeferredColumn();
      }, 300);
    }
    return;
  }

  // ---- Close all tabs in a domain group ----
  if (action === 'close-domain-tabs') {
    const domainId = actionEl.dataset.domainId;
    const group    = domainGroups.find(g => {
      return 'domain-' + g.domain.replace(/[^a-z0-9]/g, '-') === domainId;
    });
    if (!group) return;

    const urls      = group.tabs.map(t => t.url);
    // Landing pages and custom groups (whose domain key isn't a real hostname)
    // must use exact URL matching to avoid closing unrelated tabs
    const useExact  = group.domain === '__landing-pages__' || !!group.label;

    if (useExact) {
      await closeTabsExact(urls);
    } else {
      await closeTabsByUrls(urls);
    }

    if (card) {
      playCloseSound();
      animateCardOut(card);
    }

    // Remove from in-memory groups
    const idx = domainGroups.indexOf(group);
    if (idx !== -1) domainGroups.splice(idx, 1);

    const groupLabel = group.domain === '__landing-pages__' ? 'Homepages' : (group.label || friendlyDomain(group.domain));
    showToast(`Closed ${urls.length} tab${urls.length !== 1 ? 's' : ''} from ${groupLabel}`);

    const statTabs = document.getElementById('statTabs');
    if (statTabs) statTabs.textContent = openTabs.length;
    return;
  }

  // ---- Close duplicates, keep one copy ----
  if (action === 'dedup-keep-one') {
    const urlsEncoded = actionEl.dataset.dupeUrls || '';
    const urls = urlsEncoded.split(',').map(u => decodeURIComponent(u)).filter(Boolean);
    if (urls.length === 0) return;

    await closeDuplicateTabs(urls, true);
    playCloseSound();

    // Hide the dedup button
    actionEl.style.transition = 'opacity 0.2s';
    actionEl.style.opacity    = '0';
    setTimeout(() => actionEl.remove(), 200);

    // Remove dupe badges from the card
    if (card) {
      card.querySelectorAll('.chip-dupe-badge').forEach(b => {
        b.style.transition = 'opacity 0.2s';
        b.style.opacity    = '0';
        setTimeout(() => b.remove(), 200);
      });
      card.querySelectorAll('.open-tabs-badge').forEach(badge => {
        if (badge.textContent.includes('duplicate')) {
          badge.style.transition = 'opacity 0.2s';
          badge.style.opacity    = '0';
          setTimeout(() => badge.remove(), 200);
        }
      });
      card.classList.remove('has-amber-bar');
      card.classList.add('has-neutral-bar');
    }

    showToast('Closed duplicates, kept one copy each');
    return;
  }

  // ---- Close ALL open tabs ----
  if (action === 'close-all-open-tabs') {
    const allUrls = openTabs
      .filter(t => t.url && !t.url.startsWith('chrome') && !t.url.startsWith('about:'))
      .map(t => t.url);
    await closeTabsByUrls(allUrls);
    playCloseSound();

    document.querySelectorAll('#openTabsMissions .mission-card').forEach(c => {
      shootConfetti(
        c.getBoundingClientRect().left + c.offsetWidth / 2,
        c.getBoundingClientRect().top  + c.offsetHeight / 2
      );
      animateCardOut(c);
    });

    showToast('所有标签已关闭。清净了。');
    return;
  }

  // ---- Open workspace panel ----
  if (action === 'open-workspace-panel') {
    openWorkspacePanel();
    return;
  }

  // ---- Close workspace panel ----
  if (action === 'close-workspace-panel') {
    closeWorkspacePanel();
    return;
  }

  // ---- Save current tabs as workspace ----
  if (action === 'save-workspace') {
    const input = document.getElementById('workspaceNameInput');
    const name = input ? input.value : '';
    await saveWorkspace(name);
    if (input) input.value = '';
    return;
  }

  // ---- Restore a saved workspace ----
  if (action === 'restore-workspace') {
    const id = actionEl.dataset.workspaceId;
    if (id) await restoreWorkspace(id);
    return;
  }

  // ---- Open workspace in new window ----
  if (action === 'open-workspace-new-window') {
    const id = actionEl.dataset.workspaceId;
    if (id) await openWorkspaceInNewWindow(id);
    return;
  }

  // ---- Delete a saved workspace ----
  if (action === 'delete-workspace') {
    const id = actionEl.dataset.workspaceId;
    if (id) await deleteWorkspace(id);
    return;
  }

  // ---- Open focus modal ----
  if (action === 'open-focus-modal') {
    openFocusModal();
    return;
  }

  // ---- Close focus modal ----
  if (action === 'close-focus-modal') {
    closeFocusModal();
    return;
  }

  // ---- Start focus mode ----
  if (action === 'start-focus-mode') {
    await startFocusMode();
    return;
  }

  // ---- End focus mode ----
  if (action === 'end-focus-mode') {
    await endFocusMode();
    return;
  }

  // ---- Blocked page: go back ----
  if (action === 'blocked-go-back') {
    history.back();
    return;
  }

  // ---- Recently closed: restore tab ----
  if (action === 'restore-recent-tab') {
    const sid = actionEl.dataset.sessionId;
    await restoreRecentTab(sid);
    return;
  }

  // ---- Recently closed: show group flyout ----
  if (action === 'show-recent-window') {
    const sid    = actionEl.dataset.sessionId;
    const flyout = document.getElementById('recentFlyout');
    // Toggle: close if already open for same session
    if (flyout && flyout.style.display !== 'none' && flyout.dataset.forSession === sid) {
      hideRecentFlyout();
    } else {
      showRecentFlyout(sid, actionEl);
    }
    return;
  }

  // ---- Recently closed: restore whole window ----
  if (action === 'restore-recent-window') {
    const sid = actionEl.dataset.sessionId;
    await restoreRecentWindow(sid);
    return;
  }

  // ---- Shortcut: navigate ----
  if (action === 'shortcut-navigate') {
    e.preventDefault();
    const url = decodeURIComponent(actionEl.dataset.url || '');
    if (url) window.location.href = url;
    return;
  }

  // ---- Shortcut: remove ----
  if (action === 'shortcut-remove') {
    e.preventDefault();
    e.stopPropagation();
    const idx = parseInt(actionEl.dataset.index, 10);
    if (!isNaN(idx)) await removeShortcut(idx);
    return;
  }

  // ---- Shortcut: open picker ----
  if (action === 'open-shortcut-picker') {
    await openShortcutPicker(actionEl);
    return;
  }

  // ---- Shortcut: pick from open tab ----
  if (action === 'shortcut-pick') {
    const url   = decodeURIComponent(actionEl.dataset.pickUrl || '');
    const title = decodeURIComponent(actionEl.dataset.pickTitle || '');
    await addShortcutFromUrl(url, title);
    closeShortcutPicker();
    return;
  }

});

// ---- Shortcut custom-url input: add on Enter ----
document.addEventListener('keydown', async (e) => {
  if (e.key !== 'Enter') return;
  if (e.target.id === 'shortcutCustomUrl') {
    const val = e.target.value.trim();
    if (val) {
      await addShortcutFromUrl(val, '');
      closeShortcutPicker();
    }
    return;
  }
  // ---- Workspace name input: save on Enter ----
  if (e.target.id !== 'workspaceNameInput') return;
  const name = e.target.value.trim();
  if (!name) return;
  await saveWorkspace(name);
  e.target.value = '';
});

// ---- Close recently-closed flyout when clicking outside ----
document.addEventListener('click', (e) => {
  const flyout = document.getElementById('recentFlyout');
  if (!flyout || flyout.style.display === 'none') return;
  const grpChips = document.getElementById('recentClosedGroupChips');
  if (!flyout.contains(e.target) && !grpChips?.contains(e.target)) {
    hideRecentFlyout();
  }
}, true);

// ---- Close shortcut picker when clicking outside ----
document.addEventListener('click', (e) => {
  if (!pickerOpen) return;
  const picker = document.getElementById('shortcutPicker');
  const row    = document.getElementById('shortcutsRow');
  if (!picker) return;
  if (!picker.contains(e.target) && !row?.contains(e.target)) {
    closeShortcutPicker();
  }
}, true);

// ---- Archive toggle — expand/collapse the archive section ----
document.addEventListener('click', (e) => {
  const toggle = e.target.closest('#archiveToggle');
  if (!toggle) return;

  toggle.classList.toggle('open');
  const body = document.getElementById('archiveBody');
  if (body) {
    body.style.display = body.style.display === 'none' ? 'block' : 'none';
  }
});

// ---- Archive search — filter archived items as user types ----
document.addEventListener('input', async (e) => {
  if (e.target.id !== 'archiveSearch') return;

  const q = e.target.value.trim().toLowerCase();
  const archiveList = document.getElementById('archiveList');
  if (!archiveList) return;

  try {
    const { archived } = await getSavedTabs();

    if (q.length < 2) {
      // Show all archived items
      archiveList.innerHTML = archived.map(item => renderArchiveItem(item)).join('');
      return;
    }

    // Filter by title or URL containing the query string
    const results = archived.filter(item =>
      (item.title || '').toLowerCase().includes(q) ||
      (item.url  || '').toLowerCase().includes(q)
    );

    archiveList.innerHTML = results.map(item => renderArchiveItem(item)).join('')
      || '<div style="font-size:12px;color:var(--muted);padding:8px 0">No results</div>';
  } catch (err) {
    console.warn('[tab-out] Archive search failed:', err);
  }
});


/* ----------------------------------------------------------------
   SHORTCUTS — quick-access icon tiles
   ---------------------------------------------------------------- */

const SHORTCUT_DEFAULTS = [
  { title: 'Gmail', url: 'https://mail.google.com' },
];

async function loadShortcuts() {
  const { shortcuts } = await chrome.storage.local.get('shortcuts');
  if (Array.isArray(shortcuts)) return shortcuts;
  await chrome.storage.local.set({ shortcuts: SHORTCUT_DEFAULTS });
  return SHORTCUT_DEFAULTS;
}

async function persistShortcuts(list) {
  await chrome.storage.local.set({ shortcuts: list });
}

function shortcutDomain(url) {
  try { return new URL(url).hostname; } catch { return url; }
}

function shortcutFavicon(url) {
  const domain = shortcutDomain(url);
  return `https://www.google.com/s2/favicons?sz=64&domain=${encodeURIComponent(domain)}`;
}

function renderShortcutsRow(shortcuts) {
  const row = document.getElementById('shortcutsRow');
  if (!row) return;

  const tiles = shortcuts.map((sc, i) => {
    const favicon = shortcutFavicon(sc.url);
    const label = sc.title.length > 8 ? sc.title.slice(0, 8) + '…' : sc.title;
    return `
      <a class="shortcut-tile" href="${encodeURI(sc.url)}" data-action="shortcut-navigate" data-url="${encodeURIComponent(sc.url)}" title="${sc.title}">
        <div class="shortcut-icon">
          <img class="shortcut-favicon" data-sc-favicon src="${favicon}" alt="${sc.title}">
        </div>
        <span class="shortcut-label">${label}</span>
        <button class="shortcut-remove-btn" data-action="shortcut-remove" data-index="${i}" title="移除">
          <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2.5" stroke="currentColor">
            <path stroke-linecap="round" stroke-linejoin="round" d="M6 18 18 6M6 6l12 12"/>
          </svg>
        </button>
      </a>`;
  }).join('');

  const addTile = `
    <div class="shortcut-tile shortcut-add-tile" data-action="open-shortcut-picker" title="添加常用网站">
      <div class="shortcut-icon">
        <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="1.8" stroke="currentColor" width="20" height="20">
          <path stroke-linecap="round" stroke-linejoin="round" d="M12 4.5v15m7.5-7.5h-15"/>
        </svg>
      </div>
      <span class="shortcut-label">添加</span>
    </div>`;

  row.innerHTML = tiles + addTile;
}

async function removeShortcut(index) {
  const shortcuts = await loadShortcuts();
  shortcuts.splice(index, 1);
  await persistShortcuts(shortcuts);
  renderShortcutsRow(shortcuts);
}

async function addShortcutFromUrl(rawUrl, rawTitle) {
  let url = rawUrl.trim();
  if (!url) return;
  if (!/^https?:\/\//i.test(url)) url = 'https://' + url;
  const domain = shortcutDomain(url);
  const title = (rawTitle || '').trim() || domain.replace('www.', '');
  const shortcuts = await loadShortcuts();
  const already = shortcuts.some(s => shortcutDomain(s.url) === domain);
  if (already) return;
  shortcuts.push({ title, url });
  await persistShortcuts(shortcuts);
  renderShortcutsRow(shortcuts);
}

/* --- Picker --- */
let pickerOpen = false;

function closeShortcutPicker() {
  const picker = document.getElementById('shortcutPicker');
  if (picker) picker.style.display = 'none';
  pickerOpen = false;
}

async function openShortcutPicker(anchorEl) {
  if (pickerOpen) { closeShortcutPicker(); return; }

  const picker = document.getElementById('shortcutPicker');
  const listEl = document.getElementById('shortcutPickerList');
  if (!picker || !listEl) return;

  // Build list from open tabs (deduped by domain, exclude Tab Out)
  const shortcuts = await loadShortcuts();
  const addedDomains = new Set(shortcuts.map(s => shortcutDomain(s.url)));
  const seen = new Set();
  const items = [];
  for (const tab of openTabs) {
    if (tab.isTabOut) continue;
    const url = tab.url || '';
    if (!url.startsWith('http')) continue;
    const domain = shortcutDomain(url);
    if (seen.has(domain)) continue;
    seen.add(domain);
    items.push({ title: tab.title || domain, url, domain });
  }

  if (items.length === 0) {
    listEl.innerHTML = '<div style="padding:8px 16px;font-size:12px;color:var(--muted)">暂无打开的标签页</div>';
  } else {
    listEl.innerHTML = items.map(item => {
      const already = addedDomains.has(item.domain);
      const favicon = shortcutFavicon(item.url);
      const shortTitle = item.title.length > 28 ? item.title.slice(0, 28) + '…' : item.title;
      return `
        <div class="shortcut-picker-item${already ? ' already-added' : ''}"
             data-action="${already ? '' : 'shortcut-pick'}"
             data-pick-url="${encodeURIComponent(item.url)}"
             data-pick-title="${encodeURIComponent(item.title)}">
          <img class="shortcut-picker-favicon" src="${favicon}" alt="">
          <div class="shortcut-picker-info">
            <div class="shortcut-picker-title">${shortTitle}</div>
            <div class="shortcut-picker-domain">${item.domain}</div>
          </div>
          ${already ? `<svg class="shortcut-picker-check" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2" stroke="currentColor"><path stroke-linecap="round" stroke-linejoin="round" d="m4.5 12.75 6 6 9-13.5"/></svg>` : ''}
        </div>`;
    }).join('');
  }

  // Position below the anchor ("+" tile)
  const rect = anchorEl.getBoundingClientRect();
  picker.style.display = 'flex';
  picker.style.top = (rect.bottom + 8) + 'px';
  picker.style.left = Math.max(8, rect.left - 100) + 'px';
  pickerOpen = true;
}

/* ----------------------------------------------------------------
   RECENTLY CLOSED TABS
   ---------------------------------------------------------------- */

async function renderRecentlyClosed() {
  const tabRow      = document.getElementById('recentClosedRow');
  const tabChipsEl  = document.getElementById('recentClosedChips');
  const grpRow      = document.getElementById('recentClosedGroupRow');
  const grpChipsEl  = document.getElementById('recentClosedGroupChips');
  if (!tabRow || !tabChipsEl || !grpRow || !grpChipsEl) return;

  let sessions = [];
  try {
    sessions = await chrome.sessions.getRecentlyClosed({ maxResults: 10 });
  } catch {
    tabRow.style.display = 'none';
    grpRow.style.display = 'none';
    return;
  }

  closedWindowMap.clear();
  const tabChips = [];
  const grpChips = [];

  for (const s of sessions) {
    if (s.tab) {
      const tab = s.tab;
      if (!tab.url || !tab.url.startsWith('http')) continue;
      tabChips.push(buildSingleTabChip(tab));

    } else if (s.window) {
      const httpTabs = (s.window.tabs || []).filter(t => t.url && t.url.startsWith('http'));
      if (httpTabs.length === 0) continue;

      if (httpTabs.length === 1) {
        tabChips.push(buildSingleTabChip(httpTabs[0]));
      } else {
        const winSid = s.window.sessionId || '';
        closedWindowMap.set(winSid, { sessionId: winSid, tabs: httpTabs });
        grpChips.push(`
          <button class="recent-chip recent-chip-group" data-action="show-recent-window" data-session-id="${winSid}" title="${httpTabs.length}个标签页">
            <svg class="recent-chip-group-icon" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="1.8" stroke="currentColor">
              <path stroke-linecap="round" stroke-linejoin="round" d="M3 8.25V18a2.25 2.25 0 0 0 2.25 2.25h13.5A2.25 2.25 0 0 0 21 18V8.25m-18 0V6a2.25 2.25 0 0 1 2.25-2.25h13.5A2.25 2.25 0 0 1 21 6v2.25m-18 0h18" />
            </svg>
            <span class="recent-chip-title">${httpTabs.length}个标签页</span>
            <svg class="recent-chip-arrow" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2.5" stroke="currentColor">
              <path stroke-linecap="round" stroke-linejoin="round" d="m8.25 4.5 7.5 7.5-7.5 7.5" />
            </svg>
          </button>`);
      }
    }
  }

  tabChipsEl.innerHTML = tabChips.join('');
  tabRow.style.display = tabChips.length > 0 ? 'flex' : 'none';

  grpChipsEl.innerHTML = grpChips.join('');
  grpRow.style.display = grpChips.length > 0 ? 'flex' : 'none';
}

function buildSingleTabChip(tab) {
  const domain  = (() => { try { return new URL(tab.url).hostname; } catch { return ''; } })();
  const favicon = `https://www.google.com/s2/favicons?sz=32&domain=${encodeURIComponent(domain)}`;
  const title   = (tab.title || domain).replace(/\s*[-|–]\s*.+$/, '').trim() || domain;
  const label   = title.length > 22 ? title.slice(0, 22) + '…' : title;
  const sid     = tab.sessionId || '';
  return `
    <button class="recent-chip" data-action="restore-recent-tab" data-session-id="${sid}" title="${tab.title || domain}">
      <img class="recent-chip-favicon" data-rc-favicon src="${favicon}" alt="">
      <span class="recent-chip-title">${label}</span>
    </button>`;
}

async function restoreRecentTab(sessionId) {
  if (!sessionId) return;
  try {
    await chrome.sessions.restore(sessionId);
    hideRecentFlyout();
    setTimeout(renderRecentlyClosed, 300);
  } catch (err) {
    console.warn('[tab-out] restore failed:', err);
  }
}

async function restoreRecentWindow(sessionId) {
  if (!sessionId) return;
  try {
    await chrome.sessions.restore(sessionId);
    hideRecentFlyout();
    setTimeout(renderRecentlyClosed, 300);
  } catch (err) {
    console.warn('[tab-out] restore window failed:', err);
  }
}

function showRecentFlyout(sessionId, anchorEl) {
  const flyout = document.getElementById('recentFlyout');
  const inner  = document.getElementById('recentFlyoutInner');
  if (!flyout || !inner) return;

  const data = closedWindowMap.get(sessionId);
  if (!data) return;

  const tabsHtml = data.tabs.map(tab => {
    const domain  = (() => { try { return new URL(tab.url).hostname; } catch { return ''; } })();
    const favicon = `https://www.google.com/s2/favicons?sz=32&domain=${encodeURIComponent(domain)}`;
    const title   = (tab.title || domain).trim() || domain;
    const sid     = tab.sessionId || '';
    return `
      <button class="flyout-tab-item" data-action="restore-recent-tab" data-session-id="${sid}" title="${title}">
        <img class="flyout-tab-favicon" src="${favicon}" alt="">
        <span class="flyout-tab-title">${title}</span>
      </button>`;
  }).join('');

  inner.innerHTML = `
    <button class="flyout-restore-all" data-action="restore-recent-window" data-session-id="${sessionId}">还原所有标签页</button>
    <div class="flyout-tabs">${tabsHtml}</div>`;

  // Position below the anchor, align left edge
  const rect = anchorEl.getBoundingClientRect();
  const flyoutWidth = 300;
  let left = rect.left;
  if (left + flyoutWidth > window.innerWidth - 12) {
    left = window.innerWidth - flyoutWidth - 12;
  }
  flyout.style.top  = (rect.bottom + 6) + 'px';
  flyout.style.left = left + 'px';
  flyout.style.display = 'block';
  flyout.dataset.forSession = sessionId;
}

function hideRecentFlyout() {
  const flyout = document.getElementById('recentFlyout');
  if (flyout) flyout.style.display = 'none';
}

/* ----------------------------------------------------------------
   OMNIBOX — address bar / search
   ---------------------------------------------------------------- */

/**
 * looksLikeUrl(text)
 * Returns true if the input should be treated as a URL rather than a search query.
 */
function looksLikeUrl(text) {
  const s = text.trim();
  if (/^https?:\/\//i.test(s)) return true;
  if (/^localhost(:\d+)?(\/|$)/i.test(s)) return true;
  // domain.tld or domain.tld/path — must have a dot, no spaces
  if (!s.includes(' ') && /^[a-z0-9-]+(\.[a-z]{2,})(\/|:|$)/i.test(s)) return true;
  return false;
}

function omniboxNavigate(raw) {
  const text = raw.trim();
  if (!text) return;
  let url;
  if (looksLikeUrl(text)) {
    url = /^https?:\/\//i.test(text) ? text : 'https://' + text;
  } else {
    url = 'https://www.google.com/search?q=' + encodeURIComponent(text);
  }
  window.location.href = url;
}

function initOmnibox() {
  const input = document.getElementById('omniboxInput');
  const hint  = document.getElementById('omniboxHint');
  if (!input) return;

  // Auto-focus on page load (new tab behaviour)
  requestAnimationFrame(() => input.focus());

  input.addEventListener('input', () => {
    let val = input.value;
    let cursor = input.selectionStart;

    // 1. Convert Chinese period 。→ . immediately
    if (val.includes('。')) {
      const before = val.slice(0, cursor);
      const after  = val.slice(cursor);
      const cleanBefore = before.replaceAll('。', '.');
      const cleanAfter  = after.replaceAll('。', '.');
      const shift = before.length - cleanBefore.length;
      val = cleanBefore + cleanAfter;
      input.value = val;
      cursor = cursor - shift;
      input.setSelectionRange(cursor, cursor);
    }

    // 2. Auto-prepend https:// when text looks like a URL and has no protocol yet
    const trimmed = val.trim();
    if (
      trimmed &&
      !trimmed.startsWith('http://') &&
      !trimmed.startsWith('https://') &&
      looksLikeUrl(trimmed)
    ) {
      const prefix = 'https://';
      input.value = prefix + trimmed;
      const newCursor = cursor + prefix.length;
      input.setSelectionRange(newCursor, newCursor);
    }

    // 3. Update hint
    const finalText = input.value.trim();
    if (!finalText) {
      hint.textContent = '';
      hint.classList.remove('visible');
      return;
    }
    hint.textContent = looksLikeUrl(finalText) ? '↵ 前往' : '↵ 搜索';
    hint.classList.add('visible');
  });

  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      omniboxNavigate(input.value);
    }
    if (e.key === 'Escape') {
      input.value = '';
      hint.textContent = '';
      hint.classList.remove('visible');
      input.blur();
    }
  });
}

/* ================================================================
   PROMPTBOX — Prompt management panel (right column)
   ================================================================ */

const PB_KEYS = {
  ERIC: 'prompts_eric',
  ISABELLA: 'prompts_isabella',
  SETTINGS: 'settings',
};
const PB_AI_MODEL = 'claude-haiku-4-5-20251001';
const PB_AI_SYSTEM_GENERATE = `你是一个专业的 AI 提示词工程师。用户会用一两句话描述他们想要的提示词用途，你需要生成一个结构清晰、专业有效的完整提示词。

返回 JSON 格式：
{
  "title": "简短标题（10字以内）",
  "description": "用途说明（20字以内）",
  "body": "完整的提示词正文",
  "tags": ["标签1", "标签2"]
}`;
const PB_AI_SYSTEM_OPTIMIZE = `你是一个专业的 AI 提示词工程师。请优化用户提供的提示词，使其更清晰、更有效、更专业。

只返回优化后的提示词正文，不要加任何解释。`;

let pbActiveTab = 'isabella';
let pbPromptsEric = [];
let pbPromptsIsabella = [];
let pbSettings = { apiKey: '' };
let pbSearchQuery = '';
let pbSelectedTags = [];
let pbEditingId = null;
let pbAiGeneratedData = null;
let pbFormTags = [];
let pbExpandedCardId = null;

function pbCurrentPrompts() {
  return pbActiveTab === 'eric' ? pbPromptsEric : pbPromptsIsabella;
}

async function pbLoadData() {
  return new Promise(resolve => {
    chrome.storage.sync.get([PB_KEYS.ERIC, PB_KEYS.ISABELLA, PB_KEYS.SETTINGS], result => {
      pbPromptsEric = result[PB_KEYS.ERIC] || [];
      pbPromptsIsabella = result[PB_KEYS.ISABELLA] || [];
      pbSettings = result[PB_KEYS.SETTINGS] || { apiKey: '' };
      resolve();
    });
  });
}

async function pbSavePrompts() {
  const key = pbActiveTab === 'eric' ? PB_KEYS.ERIC : PB_KEYS.ISABELLA;
  const prompts = pbCurrentPrompts();
  return new Promise(resolve => {
    chrome.storage.sync.set({ [key]: prompts }, resolve);
  });
}

async function pbSaveSettings() {
  return new Promise(resolve => {
    chrome.storage.sync.set({ [PB_KEYS.SETTINGS]: pbSettings }, resolve);
  });
}

function pbFilterPrompts() {
  let result = pbCurrentPrompts();
  if (pbSelectedTags.length > 0) {
    result = result.filter(p => pbSelectedTags.every(tag => p.tags.includes(tag)));
  }
  if (!pbSearchQuery.trim()) return result;
  const q = pbSearchQuery.toLowerCase();
  return result.filter(p =>
    p.title.toLowerCase().includes(q) ||
    p.description.toLowerCase().includes(q) ||
    p.body.toLowerCase().includes(q) ||
    p.tags.some(t => t.toLowerCase().includes(q))
  );
}

function pbGetAllTags() {
  const tagSet = new Set();
  pbCurrentPrompts().forEach(p => (p.tags || []).forEach(t => tagSet.add(t)));
  return Array.from(tagSet).sort();
}

function escHtml(s) {
  return (s || '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
}

function pbRenderTags() {
  const row = document.getElementById('pbTagsRow');
  if (!row) return;
  const tags = pbGetAllTags();
  if (tags.length === 0) { row.innerHTML = ''; return; }
  row.innerHTML = tags.map(t => {
    const sel = pbSelectedTags.includes(t) ? ' selected' : '';
    return `<button class="pb-tag-chip${sel}" data-action="pb-toggle-tag" data-tag="${escHtml(t)}">${escHtml(t)}</button>`;
  }).join('');
}

function pbRenderList() {
  const list = document.getElementById('pbList');
  if (!list) return;
  const filtered = pbFilterPrompts();
  if (filtered.length === 0) {
    list.innerHTML = `<div class="pb-empty">${pbSearchQuery || pbSelectedTags.length ? '没有匹配的提示词' : '还没有提示词，点击 + 创建'}</div>`;
    return;
  }
  list.innerHTML = filtered.map(p => pbRenderCard(p)).join('');
}

function pbRenderCard(p) {
  const isExpanded = pbExpandedCardId === p.id;
  const tagsHtml = (p.tags || []).map(t => `<span class="pb-card-tag">${escHtml(t)}</span>`).join('');
  const bodyPreview = (p.body || '').length > 80 ? p.body.substring(0, 80) + '...' : (p.body || '');

  return `<div class="pb-card${isExpanded ? ' expanded' : ''}" data-action="pb-toggle-card" data-prompt-id="${p.id}">
  <div class="pb-card-header">
    <div class="pb-card-title">${escHtml(p.title)}</div>
    <div class="pb-card-desc">${escHtml(p.description)}</div>
  </div>
  ${isExpanded ? `<div class="pb-card-body">
    <pre class="pb-card-body-text">${escHtml(p.body)}</pre>
    <div class="pb-card-tags">${tagsHtml}</div>
    <div class="pb-card-actions">
      <button class="pb-card-btn" data-action="pb-copy" data-prompt-id="${p.id}" title="复制">
        <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="1.8" stroke="currentColor" width="14" height="14"><path stroke-linecap="round" stroke-linejoin="round" d="M15.75 17.25v3.375c0 .621-.504 1.125-1.125 1.125h-9.75a1.125 1.125 0 0 1-1.125-1.125V7.875c0-.621.504-1.125 1.125-1.125H6.75" /><path stroke-linecap="round" stroke-linejoin="round" d="M8.25 6.75h9.75c.621 0 1.125.504 1.125 1.125v9.75c0 .621-.504 1.125-1.125 1.125H8.25a1.125 1.125 0 0 1-1.125-1.125v-9.75c0-.621.504-1.125 1.125-1.125Z" /></svg>
        复制
      </button>
      <button class="pb-card-btn" data-action="pb-edit" data-prompt-id="${p.id}" title="编辑">
        <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="1.8" stroke="currentColor" width="14" height="14"><path stroke-linecap="round" stroke-linejoin="round" d="m16.862 4.487 1.687-1.688a1.875 1.875 0 1 1 2.652 2.652L10.582 16.07a4.5 4.5 0 0 1-1.897 1.13L6 18l.8-2.685a4.5 4.5 0 0 1 1.13-1.897l8.932-8.931Zm0 0L19.5 7.125" /></svg>
        编辑
      </button>
      <button class="pb-card-btn" data-action="pb-optimize" data-prompt-id="${p.id}" title="AI 优化">
        <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="1.8" stroke="currentColor" width="14" height="14"><path stroke-linecap="round" stroke-linejoin="round" d="M9.813 15.904 9 18.75l-.813-2.846a4.5 4.5 0 0 0-3.09-3.09L2.25 12l2.846-.813a4.5 4.5 0 0 0 3.09-3.09L9 5.25l.813 2.846a4.5 4.5 0 0 0 3.09 3.09L15.75 12l-2.846.813a4.5 4.5 0 0 0-3.09 3.09Z" /></svg>
        优化
      </button>
      <button class="pb-card-btn pb-card-btn-danger" data-action="pb-delete" data-prompt-id="${p.id}" title="删除">
        <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="1.8" stroke="currentColor" width="14" height="14"><path stroke-linecap="round" stroke-linejoin="round" d="m14.74 9-.346 9m-4.788 0L9.26 9m9.968-3.21c.342.052.682.107 1.022.166m-1.022-.165L18.16 19.673a2.25 2.25 0 0 1-2.244 2.077H8.084a2.25 2.25 0 0 1-2.244-2.077L4.772 5.79m14.456 0a48.108 48.108 0 0 0-3.478-.397m-12 .562c.34-.059.68-.114 1.022-.165m0 0a48.11 48.11 0 0 1 3.478-.397m7.5 0v-.916c0-1.18-.91-2.164-2.09-2.201a51.964 51.964 0 0 0-3.32 0c-1.18.037-2.09 1.022-2.09 2.201v.916m7.5 0a48.667 48.667 0 0 0-7.5 0" /></svg>
        删除
      </button>
    </div>
    <div class="pb-optimize-inline" id="pbOptimize_${p.id}" style="display:none">
      <div class="pb-label">AI 优化结果</div>
      <pre class="pb-optimize-result" id="pbOptResult_${p.id}"></pre>
      <div class="pb-card-actions">
        <button class="pb-card-btn" data-action="pb-apply-optimize" data-prompt-id="${p.id}">应用</button>
        <button class="pb-card-btn" data-action="pb-cancel-optimize" data-prompt-id="${p.id}">取消</button>
      </div>
    </div>
  </div>` : `<div class="pb-card-preview">${escHtml(bodyPreview)}</div>`}
</div>`;
}

function pbRender() {
  pbRenderTags();
  pbRenderList();
  // Update tab selection
  document.querySelectorAll('[data-pb-tab]').forEach(btn => {
    btn.classList.toggle('selected', btn.dataset.pbTab === pbActiveTab);
  });
}

// -- AI --

async function pbCallClaude(system, userMessage) {
  if (!pbSettings.apiKey) throw new Error('请先在设置中配置 API Key');
  const response = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': pbSettings.apiKey,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({
      model: PB_AI_MODEL,
      max_tokens: 1024,
      system,
      messages: [{ role: 'user', content: userMessage }],
    }),
  });
  if (!response.ok) {
    const err = await response.json().catch(() => ({}));
    throw new Error(err.error?.message || `API error ${response.status}`);
  }
  const data = await response.json();
  return data.content[0]?.text || '';
}

async function pbGeneratePrompt(description) {
  const text = await pbCallClaude(PB_AI_SYSTEM_GENERATE, description);
  const jsonMatch = text.match(/\{[\s\S]*\}/);
  if (!jsonMatch) throw new Error('AI 返回格式异常，请重试');
  const result = JSON.parse(jsonMatch[0]);
  return {
    title: result.title || '未命名提示词',
    description: result.description || '',
    body: result.body || '',
    tags: Array.isArray(result.tags) ? result.tags : [],
  };
}

async function pbOptimizePrompt(original) {
  return pbCallClaude(PB_AI_SYSTEM_OPTIMIZE, original);
}

// -- CRUD --

function pbNewId() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
}

function pbAddPrompt(data) {
  const prompts = pbCurrentPrompts();
  const now = new Date().toISOString();
  prompts.unshift({
    id: pbNewId(),
    title: data.title,
    description: data.description || '',
    body: data.body,
    tags: data.tags || [],
    createdAt: now,
    updatedAt: now,
    usageCount: 0,
  });
  if (pbActiveTab === 'eric') pbPromptsEric = prompts;
  else pbPromptsIsabella = prompts;
}

function pbUpdatePrompt(id, data) {
  const prompts = pbCurrentPrompts();
  const idx = prompts.findIndex(p => p.id === id);
  if (idx === -1) return;
  prompts[idx] = {
    ...prompts[idx],
    title: data.title,
    description: data.description || '',
    body: data.body,
    tags: data.tags || [],
    updatedAt: new Date().toISOString(),
  };
  if (pbActiveTab === 'eric') pbPromptsEric = prompts;
  else pbPromptsIsabella = prompts;
}

function pbDeletePrompt(id) {
  if (pbActiveTab === 'eric') {
    pbPromptsEric = pbPromptsEric.filter(p => p.id !== id);
  } else {
    pbPromptsIsabella = pbPromptsIsabella.filter(p => p.id !== id);
  }
}

// -- Modal helpers --

function pbOpenFormForAdd() {
  pbEditingId = null;
  pbFormTags = [];
  document.getElementById('pbFormTitle').textContent = '新建提示词';
  document.getElementById('pbFormTitleInput').value = '';
  document.getElementById('pbFormDescInput').value = '';
  document.getElementById('pbFormBodyInput').value = '';
  document.getElementById('pbFormTagInput').value = '';
  pbRenderFormTags();
  document.getElementById('pbFormOverlay').style.display = 'flex';
}

function pbOpenFormForEdit(id) {
  const p = pbCurrentPrompts().find(x => x.id === id);
  if (!p) return;
  pbEditingId = id;
  pbFormTags = [...(p.tags || [])];
  document.getElementById('pbFormTitle').textContent = '编辑提示词';
  document.getElementById('pbFormTitleInput').value = p.title;
  document.getElementById('pbFormDescInput').value = p.description || '';
  document.getElementById('pbFormBodyInput').value = p.body || '';
  document.getElementById('pbFormTagInput').value = '';
  pbRenderFormTags();
  document.getElementById('pbFormOverlay').style.display = 'flex';
}

function pbRenderFormTags() {
  const chips = document.getElementById('pbFormTagChips');
  if (!chips) return;
  chips.innerHTML = pbFormTags.map(t =>
    `<span class="pb-form-tag">${escHtml(t)} <button data-action="pb-remove-form-tag" data-tag="${escHtml(t)}">&times;</button></span>`
  ).join('');
}

function pbOpenSettings() {
  const input = document.getElementById('pbApiKeyInput');
  const mask = document.getElementById('pbKeyMask');
  input.value = '';
  if (pbSettings.apiKey) {
    mask.textContent = pbSettings.apiKey.slice(0, 8) + '•'.repeat(Math.max(0, pbSettings.apiKey.length - 8));
  } else {
    mask.textContent = '';
  }
  document.getElementById('pbSettingsOverlay').style.display = 'flex';
}

function pbOpenAiGenerate() {
  if (!pbSettings.apiKey) {
    showToast('请先在设置中配置 API Key');
    return;
  }
  document.getElementById('pbAiDescInput').value = '';
  document.getElementById('pbAiGenerateResult').style.display = 'none';
  document.getElementById('pbAiGenerateBtn').style.display = '';
  document.getElementById('pbAiSaveBtn').style.display = 'none';
  pbAiGeneratedData = null;
  document.getElementById('pbAiGenerateOverlay').style.display = 'flex';
}

// -- Event delegation additions --

function pbHandleAction(action, actionEl, e) {
  // Tab switch
  if (action === 'pb-toggle-tag') {
    const tag = actionEl.dataset.tag;
    const idx = pbSelectedTags.indexOf(tag);
    if (idx === -1) pbSelectedTags.push(tag);
    else pbSelectedTags.splice(idx, 1);
    pbRender();
    return true;
  }

  if (action === 'pb-toggle-card') {
    e.stopPropagation();
    const id = actionEl.dataset.promptId;
    if (!id) return true;
    pbExpandedCardId = pbExpandedCardId === id ? null : id;
    pbRenderList();
    return true;
  }

  if (action === 'pb-copy') {
    e.stopPropagation();
    const p = pbCurrentPrompts().find(x => x.id === actionEl.dataset.promptId);
    if (p) {
      navigator.clipboard.writeText(p.body).then(() => {
        p.usageCount = (p.usageCount || 0) + 1;
        pbSavePrompts();
        showToast('已复制到剪贴板');
      });
    }
    return true;
  }

  if (action === 'pb-edit') {
    e.stopPropagation();
    pbOpenFormForEdit(actionEl.dataset.promptId);
    return true;
  }

  if (action === 'pb-delete') {
    e.stopPropagation();
    pbDeletePrompt(actionEl.dataset.promptId);
    pbSavePrompts().then(() => pbRender());
    showToast('已删除');
    return true;
  }

  if (action === 'pb-optimize') {
    e.stopPropagation();
    const id = actionEl.dataset.promptId;
    const p = pbCurrentPrompts().find(x => x.id === id);
    if (!p) return true;
    if (!pbSettings.apiKey) { showToast('请先配置 API Key'); return true; }

    const panel = document.getElementById('pbOptimize_' + id);
    const resultEl = document.getElementById('pbOptResult_' + id);
    if (!panel || !resultEl) return true;
    panel.style.display = 'block';
    resultEl.textContent = '正在优化...';

    pbOptimizePrompt(p.body).then(text => {
      resultEl.textContent = text;
    }).catch(err => {
      resultEl.textContent = '优化失败: ' + err.message;
    });
    return true;
  }

  if (action === 'pb-apply-optimize') {
    e.stopPropagation();
    const id = actionEl.dataset.promptId;
    const resultEl = document.getElementById('pbOptResult_' + id);
    if (!resultEl) return true;
    const optimized = resultEl.textContent;
    if (optimized && !optimized.startsWith('正在') && !optimized.startsWith('优化失败')) {
      const p = pbCurrentPrompts().find(x => x.id === id);
      if (p) {
        p.body = optimized;
        p.updatedAt = new Date().toISOString();
        pbSavePrompts().then(() => pbRender());
        showToast('已应用优化');
      }
    }
    return true;
  }

  if (action === 'pb-cancel-optimize') {
    e.stopPropagation();
    const panel = document.getElementById('pbOptimize_' + actionEl.dataset.promptId);
    if (panel) panel.style.display = 'none';
    return true;
  }

  if (action === 'pb-open-settings') {
    pbOpenSettings();
    return true;
  }

  if (action === 'pb-close-settings') {
    document.getElementById('pbSettingsOverlay').style.display = 'none';
    return true;
  }

  if (action === 'pb-save-settings') {
    const val = document.getElementById('pbApiKeyInput').value.trim();
    if (val) pbSettings.apiKey = val;
    pbSaveSettings();
    document.getElementById('pbSettingsOverlay').style.display = 'none';
    showToast('API Key 已保存');
    return true;
  }

  if (action === 'pb-open-ai-generate') {
    pbOpenAiGenerate();
    return true;
  }

  if (action === 'pb-close-ai-generate') {
    document.getElementById('pbAiGenerateOverlay').style.display = 'none';
    return true;
  }

  if (action === 'pb-do-ai-generate') {
    const desc = document.getElementById('pbAiDescInput').value.trim();
    if (!desc) { showToast('请输入描述'); return true; }
    const btn = document.getElementById('pbAiGenerateBtn');
    btn.textContent = '生成中...';
    btn.disabled = true;

    pbGeneratePrompt(desc).then(data => {
      pbAiGeneratedData = data;
      const preview = document.getElementById('pbAiPreview');
      preview.innerHTML = `<strong>${escHtml(data.title)}</strong><br><em>${escHtml(data.description)}</em><br><pre>${escHtml(data.body)}</pre><div>${(data.tags || []).map(t => `<span class="pb-card-tag">${escHtml(t)}</span>`).join(' ')}</div>`;
      document.getElementById('pbAiGenerateResult').style.display = 'block';
      btn.style.display = 'none';
      document.getElementById('pbAiSaveBtn').style.display = '';
    }).catch(err => {
      showToast('生成失败: ' + err.message);
    }).finally(() => {
      btn.textContent = '生成';
      btn.disabled = false;
    });
    return true;
  }

  if (action === 'pb-save-ai-generated') {
    if (!pbAiGeneratedData) return true;
    pbAddPrompt(pbAiGeneratedData);
    pbSavePrompts().then(() => pbRender());
    document.getElementById('pbAiGenerateOverlay').style.display = 'none';
    showToast('AI 生成的提示词已保存');
    return true;
  }

  if (action === 'pb-open-add') {
    pbOpenFormForAdd();
    return true;
  }

  if (action === 'pb-close-form') {
    document.getElementById('pbFormOverlay').style.display = 'none';
    return true;
  }

  if (action === 'pb-save-prompt') {
    const title = document.getElementById('pbFormTitleInput').value.trim();
    const body = document.getElementById('pbFormBodyInput').value.trim();
    if (!title || !body) { showToast('标题和正文不能为空'); return true; }
    const data = {
      title,
      description: document.getElementById('pbFormDescInput').value.trim(),
      body,
      tags: [...pbFormTags],
    };
    if (pbEditingId) {
      pbUpdatePrompt(pbEditingId, data);
    } else {
      pbAddPrompt(data);
    }
    pbSavePrompts().then(() => pbRender());
    document.getElementById('pbFormOverlay').style.display = 'none';
    showToast(pbEditingId ? '已更新' : '已创建');
    return true;
  }

  if (action === 'pb-export-data') {
    const exportData = {
      prompts_eric: pbPromptsEric,
      prompts_isabella: pbPromptsIsabella,
      settings: pbSettings,
      exportedAt: new Date().toISOString(),
    };
    const area = document.getElementById('pbImportExportArea');
    area.value = JSON.stringify(exportData, null, 2);
    area.select();
    showToast('数据已导出，可复制');
    return true;
  }

  if (action === 'pb-import-data') {
    const area = document.getElementById('pbImportExportArea');
    const raw = area.value.trim();
    if (!raw) { showToast('请先粘贴 JSON 数据'); return true; }
    try {
      const data = JSON.parse(raw);
      if (data.prompts_eric && Array.isArray(data.prompts_eric)) {
        pbPromptsEric = data.prompts_eric;
      }
      if (data.prompts_isabella && Array.isArray(data.prompts_isabella)) {
        pbPromptsIsabella = data.prompts_isabella;
      }
      if (data.settings && data.settings.apiKey) {
        pbSettings = data.settings;
      }
      chrome.storage.sync.set({
        [PB_KEYS.ERIC]: pbPromptsEric,
        [PB_KEYS.ISABELLA]: pbPromptsIsabella,
        [PB_KEYS.SETTINGS]: pbSettings,
      }, () => {
        pbRender();
        document.getElementById('pbSettingsOverlay').style.display = 'none';
        showToast('数据导入成功');
      });
    } catch (err) {
      showToast('JSON 格式错误');
    }
    return true;
  }

  if (action === 'pb-remove-form-tag') {
    const tag = actionEl.dataset.tag;
    pbFormTags = pbFormTags.filter(t => t !== tag);
    pbRenderFormTags();
    return true;
  }

  return false;
}

// Init PromptBox: load data, wire events, render
async function initPromptBox() {
  await pbLoadData();

  // One-time migration: seed data from original PromptBox extension
  const MIGRATION_KEY = 'pb_migrated_v1';
  const { [MIGRATION_KEY]: alreadyMigrated } = await new Promise(r => chrome.storage.local.get(MIGRATION_KEY, r));
  if (!alreadyMigrated) {
    const seedIsabella = [
      {"body":"I'm a Grade 9 student in Ontario, Canada. I'm going to share some questions I got wrong or I'm not sure about on a test or homework. Please help me learn from them using the following format:\nFor each question:\n\nShow the original question and highlight the 1-2 most important keywords I should have noticed when reading it. Explain why those words are the key to answering correctly.\nExplain what I actually got wrong — not in a critical way, but help me understand the thinking mistake. For example: did I misread the question, mix up two concepts, or skip a step?\nExplain the core concept being tested, as it appears in the Ontario Grade 9 curriculum. Keep it simple and clear.\nGive me a logic flow — a simple step-by-step thinking process I can use every time I see this type of question, not just this specific question.\nConnect to related concepts I should also know at the Grade 9 level — things that might be tested in a similar way. Don't go beyond Grade 9 curriculum.\nCreate 3 practice questions on the same concept (or closely related concepts), with the answers at the bottom. Make the questions similar in style to how Ontario teachers write them — tricky but fair.\n\nTone: Please be encouraging and friendly, like a helpful older student explaining things — not like a teacher marking my work. Focus on helping me understand how to think, not just what the answer is. I want to be able to answer any question on this topic, not just memorize this one answer.\nFormat: Use simple English. I'm also building my English reading skills, so if there are important academic words in the question, please explain what they mean too.\nHere are my questions: [在这里粘贴你的错题，或者上传照片]","createdAt":1775707466705,"description":"拍照或复制错题，AI 分析","id":"iGZc8J38sa8WNsNkBk7hJ","tags":[],"title":"错题分析","updatedAt":1775707466705,"usageCount":2},
      {"body":"上面是我自己总结的课程重点，我希望你能帮我再完善一下，更有条理，更清晰的结构，更容易记忆的方法。最好符合 安省 9 年级科学学习大纲，以及老师考试出题的范围，最好能够预测老师出题例题，我在概念方面是 ok 的，但是在 application 方面得分有点低，请用英文来回答我","createdAt":1777138161454,"description":"","id":"SHjlu5c2yDjpfsCUW67wy","tags":[],"title":"复习笔记总结","updatedAt":1777138161454,"usageCount":6},
      {"body":"请根据我们总结的内容，模仿老师出题，难度要符合安省 9 年级的水平，题目主要集中在application 题和多选题，题目考察的是我的 thinking，和对知识点的理解和应用。请出 10 道英文题，先不要给我答案，可以采取 artifact 的互动模式。","createdAt":1777815103925,"description":"","id":"1FMBoHrZrppjn7FXhdDI-","tags":[],"title":"出题","updatedAt":1777815103925,"usageCount":2},
      {"body":"这是我总结的学习笔记，我需要指定一个 4 天的复习计划，要能够覆盖到全部重点，难点，并且总结出 logic flow 来帮我记忆，题型上面集中在 short answer和 multiple choice，我概念方面能理解，主要是 application 方面得分低。这个复习计划都要用英文来讲。","createdAt":1777850783864,"description":"把复习笔记导出 PDF，然后引入到 claude","id":"MNIDn88K_Bay5tnNSyjK_","tags":[],"title":"复习计划","updatedAt":1777850783864,"usageCount":0}
    ];
    // Only seed if storage is empty for that tab
    if (pbPromptsIsabella.length === 0 && seedIsabella.length > 0) {
      pbPromptsIsabella = seedIsabella;
      await new Promise(r => chrome.storage.sync.set({ [PB_KEYS.ISABELLA]: pbPromptsIsabella }, r));
    }
    await new Promise(r => chrome.storage.local.set({ [MIGRATION_KEY]: true }, r));
  }

  pbRender();

  // Tab switching
  document.querySelectorAll('[data-pb-tab]').forEach(btn => {
    btn.addEventListener('click', () => {
      pbActiveTab = btn.dataset.pbTab;
      pbSearchQuery = '';
      pbSelectedTags = [];
      pbExpandedCardId = null;
      const searchInput = document.getElementById('pbSearchInput');
      if (searchInput) searchInput.value = '';
      pbRender();
    });
  });

  // Search input
  const searchInput = document.getElementById('pbSearchInput');
  const searchClear = document.getElementById('pbSearchClear');
  if (searchInput) {
    searchInput.addEventListener('input', () => {
      pbSearchQuery = searchInput.value;
      searchClear.style.display = pbSearchQuery ? '' : 'none';
      pbRenderList();
    });
  }
  if (searchClear) {
    searchClear.addEventListener('click', () => {
      pbSearchQuery = '';
      searchInput.value = '';
      searchClear.style.display = 'none';
      pbRenderList();
    });
  }

  // Tag input in form: add on Enter
  const tagInput = document.getElementById('pbFormTagInput');
  if (tagInput) {
    tagInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        const val = tagInput.value.trim();
        if (val && !pbFormTags.includes(val)) {
          pbFormTags.push(val);
          pbRenderFormTags();
        }
        tagInput.value = '';
      }
    });
  }

  // Close modals on backdrop click
  ['pbSettingsOverlay', 'pbAiGenerateOverlay', 'pbFormOverlay'].forEach(id => {
    const overlay = document.getElementById(id);
    if (overlay) {
      overlay.addEventListener('click', (e) => {
        if (e.target === overlay) overlay.style.display = 'none';
      });
    }
  });
}


/* ----------------------------------------------------------------
   INITIALIZE
   ---------------------------------------------------------------- */
initBlockedPageCheck();
initFocusBanner();
initOmnibox();
loadShortcuts().then(renderShortcutsRow);
renderRecentlyClosed();
renderDashboard();
initPromptBox();
