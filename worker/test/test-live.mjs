// 即時通知的本機測試：用假的 Google / FCM 伺服器跑完整流程（不需要任何真實金鑰）
// 執行：node worker/test/test-live.mjs
import { generateKeyPairSync } from 'node:crypto';
import assert from 'node:assert/strict';
import { runLive, groupRows, buildMessage, isNight } from '../src/live.js';
import { runJob } from '../src/lib.js';

const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
let saN = 0;
// 每個測試用不同的 client_email，避免授權碼快取影響請求數統計
const newSA = () => ({ project_id: 'fake-proj', client_email: `sa${++saN}@fake-proj.iam.gserviceaccount.com`, private_key: privateKey });

const S = v => ({ stringValue: v });
const T = v => ({ timestampValue: v });
const docName = (col, id) => `projects/fake-proj/databases/(default)/documents/${col}/${encodeURIComponent(id)}`;
const tok = (id, email, extra = {}) => ({ name: docName('pushTokens', id), fields: { token: S(id), email: S(email), ...Object.fromEntries(Object.entries(extra).map(([k, v]) => [k, { booleanValue: v }])) } });
const MEMBERS = [['mom@x.com', '媽媽'], ['me@x.com', '妹妹'], ['dad@x.com', '爸爸']];
const row = (actor, action, name, at) => ({ document: { name: 'x', fields: { actor: S(actor), action: S(action), name: S(name), serverAt: T(at) } } });

function makeFetch({ since = '2026-12-23T01:00:00Z', rows = [], tokens } = {}) {
  const log = { sent: [], since: null, deleted: [], historyQueries: 0, total: 0 };
  const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json' } });
  const f = async (url, init = {}) => {
    log.total++; url = String(url);
    if (url === 'https://oauth2.googleapis.com/token') return json({ access_token: 'tok', expires_in: 3600 });
    if (url.endsWith('/meta/pushLive')) return since ? json({ fields: { since: T(since) } }) : json({ error: {} }, 404);
    if (url.includes('/meta/pushLive?')) { log.since = JSON.parse(init.body).fields.since.timestampValue; return json({}); }
    if (url.endsWith(':runQuery')) {
      log.historyQueries++;
      const q = JSON.parse(init.body).structuredQuery;
      assert.equal(q.from[0].collectionId, 'history');
      assert.equal(q.where.fieldFilter.field.fieldPath, 'serverAt');
      return json(rows.concat([{ readTime: 'x' }]));
    }
    if (url.includes('/pushTokens?')) return json({ documents: tokens || [tok('tMom', 'mom@x.com', { live: true }), tok('tMe', 'me@x.com', { live: true }), tok('tMe2', 'me@x.com', { live: true }), tok('tDad', 'dad@x.com', { live: false }), tok('tOld', 'dad@x.com')] });
    if (url.includes('/members?')) return json({ documents: MEMBERS.map(([e, r]) => ({ name: docName('members', e), fields: { role: S(r) } })) });
    if (url.includes('messages:send')) { log.sent.push(JSON.parse(init.body).message); return json({ name: 'ok' }); }
    if (init.method === 'DELETE') { log.deleted.push(url); return json({}); }
    throw new Error('未預期的請求：' + url);
  };
  return { f, log };
}

let pass = 0;
const t = async (name, fn) => { try { await fn(); pass++; console.log('PASS', name); } catch (e) { console.log('FAIL', name, '\n ', e.message); process.exitCode = 1; } };
const run = (fx, now, force) => runLive({}, { force }, { fetch: fx.f, now: new Date(now), sa: newSA() });

// 台灣時間 = UTC + 8
await t('夜間判斷：台灣 22:59 不算、23:00～07:59 算、08:00 不算', () => {
  assert.equal(isNight(new Date('2026-12-23T14:59:00Z')), false);
  assert.equal(isNight(new Date('2026-12-23T15:00:00Z')), true);
  assert.equal(isNight(new Date('2026-12-23T23:59:00Z')), true);
  assert.equal(isNight(new Date('2026-12-24T00:00:00Z')), false);
});

await t('夜間直接略過，不發任何請求', async () => {
  const fx = makeFetch();
  const r = await run(fx, '2026-12-23T16:00:00Z');
  assert.equal(r.skipped, true); assert.equal(fx.log.total, 0);
});

await t('第一次啟用：記下現在時間，不發送以前的紀錄', async () => {
  const fx = makeFetch({ since: null, rows: [row('媽媽', '入庫', '鮮奶', '2026-12-20T01:00:00Z')] });
  const r = await run(fx, '2026-12-23T02:00:00Z');
  assert.equal(fx.log.since, '2026-12-23T02:00:00.000Z'); assert.equal(fx.log.sent.length, 0); assert.match(r.note, /第一次/);
});

await t('沒有新紀錄：不讀裝置、不發送、不寫進度，請求很少', async () => {
  const fx = makeFetch();
  const r = await run(fx, '2026-12-23T02:00:00Z');
  assert.equal(r.rows, 0); assert.equal(fx.log.sent.length, 0); assert.equal(fx.log.since, null);
  assert.ok(fx.log.total <= 3, '請求數 ' + fx.log.total);
});

await t('還有人在操作（最新一筆不到 2 分鐘）：先不發', async () => {
  const fx = makeFetch({ rows: [row('媽媽', '入庫', '鮮奶', '2026-12-23T01:59:00Z')] });
  const r = await run(fx, '2026-12-23T02:00:00Z');
  assert.match(r.note, /還有人在操作/); assert.equal(fx.log.sent.length, 0); assert.equal(fx.log.since, null);
});

await t('一直有人操作：第一筆等滿 10 分鐘就一定發', async () => {
  const fx = makeFetch({ rows: [row('媽媽', '入庫', '鮮奶', '2026-12-23T01:50:00Z'), row('媽媽', '入庫', '雞蛋', '2026-12-23T01:59:30Z')] });
  await run(fx, '2026-12-23T02:00:00Z');
  assert.ok(fx.log.sent.length > 0);
});

await t('安靜 2 分鐘：合成一則，操作者自己的裝置不收、沒開即時的不收', async () => {
  const fx = makeFetch({ rows: [
    row('媽媽', '入庫', '鮮奶', '2026-12-23T01:50:00Z'),
    row('媽媽', '入庫', '雞蛋', '2026-12-23T01:51:00Z'),
    row('媽媽', '減量', '雞蛋', '2026-12-23T01:52:00Z'),
    row('媽媽', '吃完', '牛奶', '2026-12-23T01:53:00Z'),
    row('媽媽', '加入補貨', '香蕉', '2026-12-23T01:54:00.123456Z')
  ] });
  const r = await run(fx, '2026-12-23T02:00:00Z');
  const to = fx.log.sent.map(m => m.token).sort();
  assert.deepEqual(to, ['tMe', 'tMe2'], '只發給妹妹的兩台（媽媽是操作者、爸爸沒開即時）');
  const m = fx.log.sent[0].webpush.notification;
  assert.equal(m.title, '🧊 媽媽更新了冰箱');
  assert.equal(m.body, '➕ 放進：鮮奶、雞蛋\n✅ 吃完：牛奶\n🛒 加入待買：香蕉');
  assert.ok(!/減量/.test(m.body), '減量不通知');
  assert.equal(fx.log.since, '2026-12-23T01:54:00.123456Z', '進度推進到最後一筆（保留原本精度）');
  assert.equal(r.sent, 2);
  assert.ok(fx.log.sent[0].webpush.data.tag.startsWith('fridge-live-'));
});

await t('同一批「復原」「取消已購買」會把前面的拿掉', () => {
  const g = groupRows([
    { actor: '媽媽', action: '吃完', name: '牛奶' }, { actor: '媽媽', action: '復原', name: '牛奶' },
    { actor: '媽媽', action: '已購買', name: '香蕉' }, { actor: '媽媽', action: '取消已購買', name: '香蕉' },
    { actor: '媽媽', action: '丟棄', name: '豆腐' }
  ]);
  const m = buildMessage(g, '妹妹', false);
  assert.equal(m.body, '🗑️ 丟掉：豆腐');
});

await t('只有被取消的操作：不發', () => {
  const g = groupRows([{ actor: '媽媽', action: '吃完', name: '牛奶' }, { actor: '媽媽', action: '復原', name: '牛奶' }]);
  assert.equal(buildMessage(g, '妹妹', false), null);
});

await t('多人操作：分人列出；收件人自己的部分不列', () => {
  const g = groupRows([
    { actor: '媽媽', action: '入庫', name: '鮮奶' }, { actor: '爸爸', action: '已購買', name: '豆漿' }, { actor: '妹妹', action: '入庫', name: '蛋糕' }
  ]);
  const m = buildMessage(g, '妹妹', false);
  assert.equal(m.title, '🧊 冰箱有新動態');
  assert.equal(m.body, '【媽媽】\n➕ 放進：鮮奶\n【爸爸】\n🛍️ 買到了：豆漿');
  const m2 = buildMessage(g, '媽媽', false);
  assert.ok(!/鮮奶/.test(m2.body) && /蛋糕/.test(m2.body));
});

await t('管理員大動作：通知全家（除了自己）', () => {
  const g = groupRows([{ actor: '妹妹', action: '清空資料', name: '全部資料' }, { actor: '妹妹', action: '匯出備份', name: '全部資料' }]);
  assert.match(buildMessage(g, '媽媽', false).body, /⚠️ 清空資料/);
  assert.equal(buildMessage(g, '妹妹', false), null);
});

await t('名字超過 3 樣：其餘寫「等 N 樣」', () => {
  const g = groupRows(['A', 'B', 'C', 'D', 'E'].map(n => ({ actor: '媽媽', action: '入庫', name: n })));
  assert.equal(buildMessage(g, '妹妹', false).body, '➕ 放進：A、B、C 等 5 樣');
});

await t('早上 8 點後：把整晚的合成一則，標題寫「昨晚」', async () => {
  const fx = makeFetch({ rows: [row('爸爸', '入庫', '啤酒', '2026-12-23T15:30:00Z'), row('爸爸', '吃完', '滷味', '2026-12-23T16:10:00Z')] });
  await run(fx, '2026-12-24T00:05:00Z');
  const m = fx.log.sent.find(x => x.token === 'tMom').webpush.notification;
  assert.equal(m.title, '🌙 昨晚爸爸更新了冰箱');
});

await t('手動 live-force：夜間也照發、不等安靜', async () => {
  const fx = makeFetch({ rows: [row('媽媽', '入庫', '鮮奶', '2026-12-23T15:59:50Z')] });
  const r = await run(fx, '2026-12-23T16:00:00Z', true);
  assert.equal(r.sent, 2);
});

await t('手動 live-self：操作者自己的手機也會收到', async () => {
  const fx = makeFetch({ rows: [row('妹妹', '入庫', '鮮奶', '2026-12-23T02:00:00Z')] });
  const r = await runLive({}, { force: true, self: true }, { fetch: fx.f, now: new Date('2026-12-23T02:00:10Z'), sa: newSA() });
  assert.deepEqual(fx.log.sent.map(m => m.token).sort(), ['tMe', 'tMe2', 'tMom']);
  assert.equal(r.sent, 3);
});

await t('每日提醒只發給沒關掉每日提醒的手機（舊資料沒有欄位視為開啟）', async () => {
  const sent = [];
  const json = o => new Response(JSON.stringify(o), { headers: { 'content-type': 'application/json' } });
  const f = async (url, init = {}) => {
    url = String(url);
    if (url.includes('oauth2')) return json({ access_token: 'tok', expires_in: 3600 });
    if (url.includes('/pushTokens?')) return json({ documents: [tok('a', 'mom@x.com'), tok('b', 'me@x.com', { daily: true, live: true }), tok('c', 'dad@x.com', { daily: false, live: true })] });
    if (url.includes('/members?')) return json({ documents: MEMBERS.map(([e, r]) => ({ name: docName('members', e), fields: { role: S(r) } })) });
    if (url.includes('messages:send')) { sent.push(JSON.parse(init.body).message.token); return json({}); }
    throw new Error('未預期：' + url);
  };
  const r = await runJob({ FIREBASE_SA: JSON.stringify(newSA()) }, 'test', { fetch: f, now: new Date('2026-12-23T09:00:00Z') });
  assert.deepEqual(sent.sort(), ['a', 'b']); assert.equal(r.devices, 2);
});

await t('連續被叫醒時沿用授權碼（省下簽名運算）', async () => {
  const sa = newSA();
  const fx = makeFetch();
  await runLive({}, {}, { fetch: fx.f, now: new Date('2026-12-23T02:00:00Z'), sa });
  const before = fx.log.total;
  await runLive({}, {}, { fetch: fx.f, now: new Date('2026-12-23T02:05:00Z'), sa });
  assert.equal(fx.log.total - before, 2, '第二次只需要讀進度＋查紀錄');
});

console.log(`\n${pass} 項通過`);
