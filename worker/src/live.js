/*
 * 我家冰箱｜即時通知（每 5 分鐘巡查一次「更動紀錄」）
 * ------------------------------------------------------------
 * 規則：
 *   - 只看 App 寫入時附上的伺服器時間 serverAt（手機時間不準、離線晚同步都不會漏）
 *   - 最新一筆已安靜 2 分鐘，或第一筆已等了 10 分鐘，才把這一批發出去（連續操作合成一則）
 *   - 台灣時間 23:00～08:00 不發，早上 8 點後把整晚的合成一則
 *   - 操作的人自己的裝置不會收到；只發給有開「即時通知」的手機
 * 進度存在 Firestore 的 meta/pushLive（since = 已處理到的 serverAt）
 */
import { createGoogle, fsBase, decodeFields, loadDevices, sendOne, delDoc } from './lib.js';

const QUIET_MS = 2 * 60e3;     // 最新一筆要安靜多久才發
const MAX_WAIT_MS = 10 * 60e3; // 第一筆最多等多久
const NIGHT_FROM = 23, NIGHT_TO = 8;   // 台灣時間，這段期間不發
const MAX_ROWS = 300;
const MAX_SEND = 30, MAX_DELETE = 5;
const MAX_NAMES = 3;

// 要通知的操作 → 分類
const KIND = {
  '入庫': 'add', '吃完': 'eat', '丟棄': 'toss',
  '加入補貨': 'shop', '合併補貨': 'shop', '已購買': 'bought',
  '匯入備份': 'admin', '載入示範': 'admin', '清空資料': 'admin'
};
// 同一批裡被「取消」的操作要拿掉，避免通知錯誤的內容
const UNDO = { '復原': ['eat', 'toss'], '取消已購買': ['bought'], '刪除補貨': ['shop'] };
const LABEL = [['add', '➕ 放進'], ['eat', '✅ 吃完'], ['toss', '🗑️ 丟掉'], ['shop', '🛒 加入待買'], ['bought', '🛍️ 買到了']];

export const taipeiHour = d => Number(new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Taipei', hour: '2-digit', hourCycle: 'h23' }).format(d));
export const isNight = d => { const h = taipeiHour(d); return h >= NIGHT_FROM || h < NIGHT_TO; };

function listNames(arr) {
  const names = arr.slice(0, MAX_NAMES).join('、');
  return arr.length > MAX_NAMES ? `${names} 等 ${arr.length} 樣` : names;
}

/** 把一批紀錄整理成「每個人做了什麼」：Map(actor → {add:Set, eat:Set, …, admin:[]}) */
export function groupRows(rows) {
  const by = new Map();
  for (const r of rows) {
    const g = by.get(r.actor) || { add: new Set(), eat: new Set(), toss: new Set(), shop: new Set(), bought: new Set(), admin: [] };
    by.set(r.actor, g);
    if (UNDO[r.action]) { UNDO[r.action].forEach(k => g[k].delete(r.name)); continue; }
    const k = KIND[r.action];
    if (k === 'admin') g.admin.push(r.action);
    else if (k) g[k].add(r.name);
  }
  return by;
}

/** 給某個收件人的通知內容（排除他自己的操作）；沒有內容就回傳 null */
export function buildMessage(groups, recipientRole, night) {
  const parts = [];
  for (const [actor, g] of groups) {
    if (actor === recipientRole) continue;
    const lines = [];
    g.admin.forEach(a => lines.push(`⚠️ ${a}（全家的資料都有變動）`));
    LABEL.forEach(([k, label]) => { if (g[k].size) lines.push(`${label}：${listNames([...g[k]])}`); });
    if (lines.length) parts.push({ actor, lines });
  }
  if (!parts.length) return null;
  const head = night ? '🌙 昨晚' : '🧊 ';
  if (parts.length === 1) {
    return { title: `${head}${parts[0].actor}更新了冰箱`, body: parts[0].lines.join('\n') };
  }
  return {
    title: `${head}${night ? '冰箱有更新' : '冰箱有新動態'}`,
    body: parts.map(p => `【${p.actor}】\n${p.lines.join('\n')}`).join('\n')
  };
}

/* ---------- Firestore：進度與紀錄 ---------- */
async function getSince(g) {
  const r = await g.call(`${fsBase(g.pid)}/meta/pushLive`);
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`讀取 meta/pushLive 失敗（HTTP ${r.status}）`);
  const f = (await r.json()).fields || {};
  return f.since && f.since.timestampValue || null;
}
async function setSince(g, ts) {
  const r = await g.call(`${fsBase(g.pid)}/meta/pushLive?updateMask.fieldPaths=since`, {
    method: 'PATCH', body: JSON.stringify({ fields: { since: { timestampValue: ts } } })
  });
  if (!r.ok) throw new Error(`寫入 meta/pushLive 失敗（HTTP ${r.status}）`);
}
async function queryHistory(g, since) {
  const r = await g.call(`${fsBase(g.pid)}:runQuery`, {
    method: 'POST',
    body: JSON.stringify({
      structuredQuery: {
        from: [{ collectionId: 'history' }],
        where: { fieldFilter: { field: { fieldPath: 'serverAt' }, op: 'GREATER_THAN', value: { timestampValue: since } } },
        orderBy: [{ field: { fieldPath: 'serverAt' }, direction: 'ASCENDING' }],
        select: { fields: ['actor', 'action', 'name', 'serverAt'].map(f => ({ fieldPath: f })) },
        limit: MAX_ROWS
      }
    })
  });
  if (!r.ok) throw new Error(`讀取 history 失敗（HTTP ${r.status}）`);
  return (await r.json()).filter(x => x.document).map(x => decodeFields(x.document.fields)).filter(x => x.serverAt);
}

/**
 * 巡查一次。opts.force＝不管夜間與等待時間，有新紀錄就發（手動測試用）
 *          opts.self＝連操作者自己的手機也發（手動測試用：自己操作、自己收）
 * 回傳只含數量的結果物件（不含名稱與 Email）
 */
export async function runLive(env, opts = {}, deps = {}) {
  const fetchFn = deps.fetch || fetch;
  const now = deps.now || new Date();
  const out = { mode: 'live', now: now.toISOString() };
  if (!opts.force && isNight(now)) { out.note = '夜間不發送'; out.skipped = true; return out; }

  const g = createGoogle(deps.sa, fetchFn);
  const since = await getSince(g);
  if (!since) {   // 第一次啟用：從現在開始算，不把以前的紀錄一次發出去
    await setSince(g, now.toISOString());
    out.note = '第一次執行：從現在開始記錄'; out.calls = g.calls; return out;
  }
  const rows = await queryHistory(g, since);
  out.rows = rows.length;
  if (!rows.length) { out.calls = g.calls; return out; }

  const first = Date.parse(rows[0].serverAt), last = Date.parse(rows[rows.length - 1].serverAt);
  const ready = opts.force || now - last >= QUIET_MS || now - first >= MAX_WAIT_MS;
  if (!ready) { out.note = '還有人在操作，下次再發'; out.calls = g.calls; return out; }

  const groups = groupRows(rows);
  // 這一批是不是從夜間累積下來的（第一筆在夜間）
  const night = isNight(new Date(first));
  const { valid, orphans } = await loadDevices(g, d => d.live === true);
  out.devices = valid.length;
  if (orphans.length) await Promise.all(orphans.slice(0, MAX_DELETE).map(t => delDoc(g, t.name)));

  const tag = `fridge-live-${last}`;
  const jobs = [];
  for (const dev of valid.slice(0, MAX_SEND)) {
    const msg = buildMessage(groups, opts.self ? null : dev.role, night);
    if (msg) jobs.push(sendOne(g, dev.data.token, msg.title, msg.body, tag).then(r => ({ r, dev })));
  }
  const res = await Promise.all(jobs);
  out.sent = res.filter(x => x.r.ok).length;
  out.failed = res.filter(x => !x.r.ok && !x.r.dead).length;
  const dead = res.filter(x => x.r.dead).map(x => x.dev);
  out.removed = Math.min(dead.length, MAX_DELETE);
  await Promise.all(dead.slice(0, MAX_DELETE).map(d => delDoc(g, d.name)));
  const firstErr = res.find(x => !x.r.ok && !x.r.dead);
  if (firstErr) out.errorSample = `HTTP ${firstErr.r.status} ${firstErr.r.code}`.trim();

  // 處理完才往前推進度；就算全部失敗也推進，避免同一批一直重發
  await setSince(g, rows[rows.length - 1].serverAt);
  out.calls = g.calls;
  return out;
}
