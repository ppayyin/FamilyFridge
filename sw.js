/*
 * 我家冰箱｜Service Worker
 * - 網頁檔案：網路優先（確保拿到最新版），離線時改用快取
 * - Firebase SDK（gstatic，網址含版本號）：快取優先
 * - Firestore / Google 登入等 API 請求一律不攔截（由 Firebase 自己處理離線）
 * - 推播：收到每日提醒時顯示通知，點通知打開 App
 * 更新網頁檔案後，請把 VERSION 加 1，讓舊快取被清除。
 */
const VERSION = 'v2.1.11';

// 每日提醒：GitHub Actions 透過 FCM 送來，內容在 notification / data 裡
self.addEventListener('push', e => {
  let p = {};
  try { p = e.data ? e.data.json() : {}; } catch(_){ p = {data:{body: e.data ? e.data.text() : ''}}; }
  const d = Object.assign({}, p.notification || {}, p.data || {});
  e.waitUntil(self.registration.showNotification(d.title || '🧊 我家冰箱', {
    body: d.body || '打開看看冰箱裡的東西吧',
    icon: 'icons/icon-192.png',
    badge: 'icons/icon-192.png',
    tag: d.tag || 'fridge-daily',
    renotify: true,
    data: {url: d.url || './'}
  }));
});

self.addEventListener('notificationclick', e => {
  e.notification.close();
  const url = new URL((e.notification.data && e.notification.data.url) || './', self.registration.scope).href;
  e.waitUntil(self.clients.matchAll({type:'window', includeUncontrolled:true}).then(list => {
    const open = list.find(c => c.url.startsWith(self.registration.scope) && 'focus' in c);
    return open ? open.focus() : self.clients.openWindow(url);
  }));
});
const SHELL = 'fridge-shell-' + VERSION;
const CDN = 'fridge-cdn-v1';
const SHELL_FILES = [
  './', './index.html', './firebase-config.js', './manifest.json',
  './icons/icon-192.png', './icons/icon-512.png', './icons/apple-touch-icon.png'
];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(SHELL).then(c => c.addAll(SHELL_FILES)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k.startsWith('fridge-shell-') && k !== SHELL).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);

  // Firebase SDK：快取優先
  if (url.origin === 'https://www.gstatic.com' && url.pathname.startsWith('/firebasejs/')) {
    e.respondWith(caches.open(CDN).then(async c => {
      const hit = await c.match(req);
      if (hit) return hit;
      const res = await fetch(req);
      if (res.ok) c.put(req, res.clone());
      return res;
    }));
    return;
  }

  // 只處理同網域的網頁檔案
  if (url.origin !== self.location.origin) return;
  e.respondWith(
    fetch(req.url, { cache: 'no-cache', credentials: 'same-origin' })
      .then(res => {
        if (res.ok) { const copy = res.clone(); caches.open(SHELL).then(c => c.put(req, copy)); }
        return res;
      })
      .catch(() => caches.match(req, { ignoreSearch: true }).then(r => r || caches.match('./index.html')))
  );
});
