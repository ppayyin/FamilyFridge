/*
 * 我家冰箱｜每日提醒（Cloudflare Worker 版）核心邏輯
 * ------------------------------------------------------------
 * 不使用任何套件：用 Google 的 REST API 讀取 Firestore、透過 FCM 發送推播。
 * 與 push/daily-push.mjs（GitHub Actions 版）的判斷規則相同。
 *
 * 免費方案的限制（Workers Free）：
 *   - 每次執行最多 50 次對外請求 → 下面的 MAX_* 上限加起來要小於 50
 *   - 每次執行的 CPU 時間約 10 毫秒（等待網路的時間不算）
 *
 * 隱私：這裡的回傳值與 console.log 只含「數量」，不含食材名稱與 Email。
 */

const TZ = 'Asia/Taipei';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const SCOPE = 'https://www.googleapis.com/auth/cloud-platform';
const MAX_NAMES = 3;          // 每一類最多列幾樣，其餘用「等 N 樣」
const SHOP_NEW_HOURS = 24;    // 多久內加入的待買算「新的」
const MAX_SEND = 30;          // 每次最多發給幾台裝置
const MAX_DELETE = 5;         // 每次最多清除幾筆失效或非成員的代碼（其餘下次再清）
// 與 index.html 的 UNIT_KINDS 保持一致（判斷「快沒了」用）
const WEIGHT_UNITS = ['g', '公克', '克', 'ml', '毫升', 'cc', 'kg', '公斤', 'l', '公升'];

/* ---------- 日期工具（一律以台灣時間計算） ---------- */
export const ymd = d => new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
const parseD = s => { const [y, m, d] = s.split('-').map(Number); return Date.UTC(y, m - 1, d); };
export const diffDays = (a, b) => Math.round((parseD(a) - parseD(b)) / 864e5);
const isDate = s => /^\d{4}-\d{2}-\d{2}$/.test(s || '');

/* ---------- Firestore REST 回傳值轉成一般物件 ---------- */
export function decodeValue(v) {
  if (!v) return null;
  if ('stringValue' in v) return v.stringValue;
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return Number(v.doubleValue);
  if ('booleanValue' in v) return v.booleanValue;
  if ('timestampValue' in v) return v.timestampValue;
  if ('arrayValue' in v) return (v.arrayValue.values || []).map(decodeValue);
  if ('mapValue' in v) return decodeFields(v.mapValue.fields);
  return null;
}
export function decodeFields(f) {
  const o = {};
  for (const k of Object.keys(f || {})) o[k] = decodeValue(f[k]);
  return o;
}

/* ---------- 提醒內容（與 App 相同的判斷規則） ---------- */
export function isLow(it) {
  const unit = String(it.unit || '').trim().toLowerCase();
  const qty = Number(it.qty) || 0, init = Number(it.initQty) || qty;
  if (WEIGHT_UNITS.includes(unit)) return init > 0 && qty <= init * 0.2;
  return qty < 1 || (qty <= 1 && init > 1);
}
function listNames(arr) {
  const names = arr.slice(0, MAX_NAMES).join('、');
  return arr.length > MAX_NAMES ? `${names} 等 ${arr.length} 樣` : names;
}
export function buildDigest(rawItems, rawShop, today, nowMs) {
  const items = rawItems.filter(i => i && i.name && isDate(i.expDate))
    .map(i => ({ ...i, d: diffDays(i.expDate, today) }))
    .sort((a, b) => a.d - b.d);
  const expired = items.filter(i => i.d <= 0).reverse();   // 最近到期的排前面，名字才不會每天都是同樣幾樣舊東西
  const soon = items.filter(i => i.d >= 1 && i.d <= 3);
  const low = items.filter(i => i.d > 3 && isLow(i));   // 已列在過期／快過期的不重複列

  const since = nowMs - SHOP_NEW_HOURS * 3600e3;
  const newShop = rawShop.filter(s => {
    if (!s || !s.name || s.done) return false;
    const times = (Array.isArray(s.addedBy) ? s.addedBy.map(a => a && a.at) : []).concat(s.createdAt)
      .map(t => Date.parse(t)).filter(t => !isNaN(t));
    return times.length && Math.max(...times) >= since;
  });

  const lines = [];
  if (expired.length) lines.push(`⚠️ 過期／今天到期：${listNames(expired.map(i => i.d === 0 ? `${i.name}(今天)` : `${i.name}(過${-i.d}天)`))}`);
  if (soon.length) lines.push(`⏰ 快過期：${listNames(soon.map(i => `${i.name}(剩${i.d}天)`))}`);
  if (low.length) lines.push(`📉 快沒了：${listNames(low.map(i => i.name))}`);
  if (newShop.length) lines.push(`🛒 新加入待買：${listNames(newShop.map(s => s.name))}`);

  const [, m, d] = today.split('-');
  return {
    counts: { expired: expired.length, soon: soon.length, low: low.length, newShop: newShop.length },
    title: `🧊 冰箱提醒｜${+m}/${+d}`,
    body: lines.join('\n')
  };
}

/* ---------- 服務帳號登入（JWT，用 WebCrypto 簽名） ---------- */
const b64u = buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const b64uStr = s => b64u(new TextEncoder().encode(s));
function pemToDer(pem) {
  const bin = atob(String(pem).replace(/-----[^-]+-----/g, '').replace(/\s+/g, ''));
  const u = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
  return u.buffer;
}
export async function signJwt(sa, nowSec) {
  const head = b64uStr(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claim = b64uStr(JSON.stringify({ iss: sa.client_email, scope: SCOPE, aud: TOKEN_URL, iat: nowSec, exp: nowSec + 3600 }));
  const key = await crypto.subtle.importKey('pkcs8', pemToDer(sa.private_key), { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(`${head}.${claim}`));
  return `${head}.${claim}.${b64u(sig)}`;
}

// 授權碼快取：同一個 Worker 執行個體連續被叫醒時可以沿用，省下簽名的運算時間（不保證每次都在）
const tokenCache = new Map();
export function createGoogle(sa, fetchFn) {
  let calls = 0;
  async function token() {
    const nowSec = Math.floor(Date.now() / 1000);
    const hit = tokenCache.get(sa.client_email);
    if (hit && nowSec < hit.exp - 120) return hit.tok;
    const r = await fetchFn(TOKEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: await signJwt(sa, nowSec) })
    });
    calls++;
    if (!r.ok) throw new Error(`取得 Google 授權失敗（HTTP ${r.status}），請確認服務帳號金鑰是否正確`);
    const j = await r.json();
    tokenCache.set(sa.client_email, { tok: j.access_token, exp: nowSec + (j.expires_in || 3600) });
    return j.access_token;
  }
  return {
    pid: sa.project_id,
    get calls() { return calls; },
    async call(url, opt = {}) {
      const t = await token();
      calls++;
      return fetchFn(url, { ...opt, headers: { ...(opt.headers || {}), authorization: `Bearer ${t}`, 'content-type': 'application/json' } });
    }
  };
}

/* ---------- Firestore / FCM ---------- */
export const fsBase = pid => `https://firestore.googleapis.com/v1/projects/${pid}/databases/(default)/documents`;

async function queryNotDeleted(g, collection, fields) {
  const r = await g.call(`${fsBase(g.pid)}:runQuery`, {
    method: 'POST',
    body: JSON.stringify({
      structuredQuery: {
        from: [{ collectionId: collection }],
        where: { fieldFilter: { field: { fieldPath: 'deleted' }, op: 'EQUAL', value: { booleanValue: false } } },
        select: { fields: fields.map(f => ({ fieldPath: f })) }
      }
    })
  });
  if (!r.ok) throw new Error(`讀取 ${collection} 失敗（HTTP ${r.status}）`);
  return (await r.json()).filter(x => x.document).map(x => decodeFields(x.document.fields));
}

export async function listDocs(g, collection, fields) {
  const out = [];
  let pageToken = '';
  do {
    const qs = new URLSearchParams({ pageSize: '300' });
    fields.forEach(f => qs.append('mask.fieldPaths', f));
    if (pageToken) qs.set('pageToken', pageToken);
    const r = await g.call(`${fsBase(g.pid)}/${collection}?${qs}`);
    if (!r.ok) throw new Error(`讀取 ${collection} 失敗（HTTP ${r.status}）`);
    const j = await r.json();
    (j.documents || []).forEach(d => out.push({ name: d.name, id: decodeURIComponent(d.name.split('/').pop()), data: decodeFields(d.fields) }));
    pageToken = j.nextPageToken || '';
  } while (pageToken);
  return out;
}

export const delDoc = (g, name) => g.call(`https://firestore.googleapis.com/v1/${name}`, { method: 'DELETE' }).catch(() => null);

export async function sendOne(g, token, title, body, tag) {
  const r = await g.call(`https://fcm.googleapis.com/v1/projects/${g.pid}/messages:send`, {
    method: 'POST',
    body: JSON.stringify({
      message: {
        token,
        webpush: {
          headers: { Urgency: 'high', TTL: String(12 * 3600) },   // 手機關機時最多保留 12 小時
          notification: { title, body },
          data: { title, body, url: './', tag }
        }
      }
    })
  });
  if (r.ok) return { ok: true };
  let j = {};
  try { j = await r.json(); } catch (_) { /* ignore */ }
  const err = j.error || {};
  const codes = (err.details || []).map(d => d.errorCode).filter(Boolean);
  const dead = r.status === 404 || codes.includes('UNREGISTERED')
    || (r.status === 400 && /registration token/i.test(err.message || ''));
  return { ok: false, dead, status: r.status, code: codes[0] || err.status || '' };
}

/**
 * 執行一次提醒。mode：daily（正式）｜test（測試通知）｜dry（只計算不發送）
 * 回傳只含數量的結果物件。
 */
export function parseSA(env) {
  let sa;
  try { sa = JSON.parse(env.FIREBASE_SA); } catch (_) { throw new Error('FIREBASE_SA 不是有效的 JSON（請貼上整份服務帳號金鑰）'); }
  if (!sa.private_key || !sa.client_email || !sa.project_id) throw new Error('FIREBASE_SA 缺少必要欄位，請確認貼的是服務帳號金鑰');
  return sa;
}
/** 讀取開啟通知的裝置：只留還在家庭成員名單裡的；回傳 {valid, orphans, roleOf} */
export async function loadDevices(g, filter) {
  const [tokDocs, memDocs] = await Promise.all([listDocs(g, 'pushTokens', ['token', 'email', 'daily', 'live']), listDocs(g, 'members', ['role'])]);
  const roleOf = new Map(memDocs.map(m => [m.id, m.data.role]));
  const valid = [], orphans = [];
  tokDocs.forEach(t => {
    const email = String(t.data.email || '').toLowerCase();
    if (!t.data.token || !roleOf.has(email)) orphans.push(t);
    else if (filter(t.data)) valid.push({ ...t, role: roleOf.get(email) });
  });
  return { valid, orphans, roleOf };
}

export async function runJob(env, mode, deps = {}) {
  const fetchFn = deps.fetch || fetch;
  const now = deps.now || new Date();
  const sa = parseSA(env);

  const g = createGoogle(sa, fetchFn);
  const today = ymd(now);
  const out = { mode, project: sa.project_id, today };

  let title, body, tag = `fridge-daily-${today}`;   // 每天不同的標籤，iPhone 才不會把前一天的通知蓋掉
  if (mode === 'test') {
    title = '🧊 我家冰箱'; body = '🔔 測試通知：每日提醒設定成功！'; tag = 'fridge-test';
  } else {
    const [items, shop] = await Promise.all([
      queryNotDeleted(g, 'items', ['name', 'expDate', 'qty', 'initQty', 'unit']),
      queryNotDeleted(g, 'shopping', ['name', 'done', 'addedBy', 'createdAt'])
    ]);
    const dg = buildDigest(items, shop, today, now.getTime());
    out.counts = dg.counts; title = dg.title; body = dg.body;
  }

  // 每日提醒：沒有 daily 欄位的舊資料視為開啟
  const { valid, orphans } = await loadDevices(g, d => d.daily !== false);
  out.devices = valid.length; out.orphans = orphans.length;

  if (mode === 'dry') { out.note = 'dry 模式：不發送'; out.calls = g.calls; return out; }
  if (orphans.length) await Promise.all(orphans.slice(0, MAX_DELETE).map(t => delDoc(g, t.name)));
  if (mode !== 'test' && !body) { out.note = '今天沒有要提醒的，不發送'; out.calls = g.calls; return out; }
  if (!valid.length) { out.note = '沒有裝置開啟提醒，不發送'; out.calls = g.calls; return out; }

  const targets = valid.slice(0, MAX_SEND);
  if (valid.length > targets.length) out.skipped = valid.length - targets.length;
  const res = await Promise.all(targets.map(t => sendOne(g, t.data.token, title, body, tag)));
  out.ok = res.filter(r => r.ok).length;
  out.failed = res.filter(r => !r.ok && !r.dead).length;
  const dead = targets.filter((_, i) => res[i].dead);
  out.removed = Math.min(dead.length, MAX_DELETE);
  await Promise.all(dead.slice(0, MAX_DELETE).map(t => delDoc(g, t.name)));
  const firstErr = res.find(r => !r.ok && !r.dead);
  if (firstErr) out.errorSample = `HTTP ${firstErr.status} ${firstErr.code}`.trim();
  out.calls = g.calls;
  return out;
}
