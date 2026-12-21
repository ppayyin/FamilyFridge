// 本機測試：用假的 Google / FCM 伺服器跑完整流程（不需要任何真實金鑰）
// 執行：node worker/test/test.mjs
import { generateKeyPairSync, createVerify } from 'node:crypto';
import assert from 'node:assert/strict';
import { runJob, buildDigest, decodeFields, ymd } from '../src/lib.js';

const { privateKey, publicKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' }
});
const SA = { project_id: 'fake-proj', client_email: 'sa@fake-proj.iam.gserviceaccount.com', private_key: privateKey };
const ENV = { FIREBASE_SA: JSON.stringify(SA) };
const NOW = new Date('2026-12-21T09:05:00Z');   // 台灣 12/21 17:05

const S = v => ({ stringValue: v });
const item = (name, exp, qty = 2, initQty = 2, unit = '個') => ({ document: { name: 'x', fields: { name: S(name), expDate: S(exp), qty: { integerValue: String(qty) }, initQty: { integerValue: String(initQty) }, unit: S(unit) } } });
const ITEMS = [item('豆腐', '2026-12-21'), item('牛奶', '2026-12-20'), item('雞蛋', '2026-12-23'), item('蔥', '2026-12-30', 0.5, 2, '條'), item('米', '2027-03-01')];
const SHOP = [
  { document: { name: 'x', fields: { name: S('香蕉'), done: { booleanValue: false }, createdAt: S('2026-12-20T20:00:00.000Z'), addedBy: { arrayValue: { values: [{ mapValue: { fields: { actor: S('妹妹'), at: S('2026-12-20T20:00:00.000Z') } } }] } } } } },
  { document: { name: 'x', fields: { name: S('舊的'), done: { booleanValue: false }, createdAt: S('2026-12-01T00:00:00.000Z') } } },
  { document: { name: 'x', fields: { name: S('已買'), done: { booleanValue: true }, createdAt: S('2026-12-20T23:00:00.000Z') } } }
];
const docName = (col, id) => `projects/fake-proj/databases/(default)/documents/${col}/${encodeURIComponent(id)}`;
const tokDoc = (id, email) => ({ name: docName('pushTokens', id), fields: { token: S(id), email: S(email) } });

function makeFetch(opts = {}) {
  const log = { sent: [], deleted: [], queries: 0, jwtOk: false, total: 0 };
  const f = async (url, init = {}) => {
    log.total++;
    url = String(url);
    const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json' } });
    if (url === 'https://oauth2.googleapis.com/token') {
      const jwt = new URLSearchParams(init.body).get('assertion');
      const [h, c, s] = jwt.split('.');
      const v = createVerify('RSA-SHA256'); v.update(`${h}.${c}`);
      log.jwtOk = v.verify(publicKey, Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64'));
      return json({ access_token: 'tok', expires_in: 3600 });
    }
    assert.equal(init.headers.authorization, 'Bearer tok');
    if (url.endsWith(':runQuery')) {
      log.queries++;
      const col = JSON.parse(init.body).structuredQuery.from[0].collectionId;
      return json((col === 'items' ? (opts.items || ITEMS) : (opts.shop || SHOP)).concat([{ readTime: 'x' }]));
    }
    if (url.includes('/pushTokens?')) return json({ documents: opts.tokens || [tokDoc('tokA', 'a@x.com'), tokDoc('tokB', 'b@x.com'), tokDoc('tokDead', 'a@x.com'), tokDoc('tokStranger', 'zzz@x.com')] });
    if (url.includes('/members?')) return json({ documents: [{ name: docName('members', 'a@x.com'), fields: { role: S('媽媽') } }, { name: docName('members', 'b@x.com'), fields: { role: S('妹妹') } }] });
    if (url.includes('messages:send')) {
      const m = JSON.parse(init.body).message; log.sent.push(m);
      if (m.token === 'tokDead') return json({ error: { code: 404, status: 'NOT_FOUND', details: [{ errorCode: 'UNREGISTERED' }] } }, 404);
      return json({ name: 'ok' });
    }
    if (init.method === 'DELETE') { log.deleted.push(decodeURIComponent(url.split('/').pop())); return json({}); }
    throw new Error('未預期的請求：' + url);
  };
  return { f, log };
}

let pass = 0;
const t = async (name, fn) => { try { await fn(); pass++; console.log('PASS', name); } catch (e) { console.log('FAIL', name, '\n', e.message); process.exitCode = 1; } };

await t('台灣日期', () => assert.equal(ymd(NOW), '2026-12-21'));
await t('Firestore 欄位轉換', () => assert.deepEqual(decodeFields({ a: S('x'), b: { integerValue: '3' }, c: { arrayValue: {} }, d: { mapValue: { fields: { e: { booleanValue: true } } } } }), { a: 'x', b: 3, c: [], d: { e: true } }));

await t('提醒內容與分類', async () => {
  const d = buildDigest(ITEMS.map(x => ({ name: x.document.fields.name.stringValue, expDate: x.document.fields.expDate.stringValue, ...Object.fromEntries(Object.entries(x.document.fields).map(([k, v]) => [k, v.stringValue ?? Number(v.integerValue)])) })), [], '2026-12-21', NOW.getTime());
  assert.deepEqual(d.counts, { expired: 2, soon: 1, low: 1, newShop: 0 });
  assert.equal(d.title, '🧊 冰箱提醒｜12/21');
  assert.equal(d.body, '⚠️ 過期／今天到期：牛奶(過1天)、豆腐(今天)\n⏰ 快過期：雞蛋(剩2天)\n📉 快沒了：蔥');
});

await t('daily：發送、標籤、清除失效與非成員代碼', async () => {
  const { f, log } = makeFetch();
  const r = await runJob(ENV, 'daily', { fetch: f, now: NOW });
  assert.ok(log.jwtOk, 'JWT 簽名可被公鑰驗證');
  assert.deepEqual(r.counts, { expired: 2, soon: 1, low: 1, newShop: 1 });
  assert.equal(r.devices, 3); assert.equal(r.orphans, 1);
  assert.equal(r.ok, 2); assert.equal(r.failed, 0); assert.equal(r.removed, 1);
  assert.deepEqual(log.deleted.sort(), ['tokDead', 'tokStranger']);
  assert.equal(log.sent.length, 3);
  const m = log.sent[0];
  assert.equal(m.webpush.data.tag, 'fridge-daily-2026-12-21');
  assert.match(m.webpush.notification.body, /香蕉/);
  assert.ok(r.calls < 50, '對外請求數 ' + r.calls);
  assert.ok(!JSON.stringify(r).match(/豆腐|a@x\.com/), '回傳不含名稱與 Email');
});

await t('dry：不發送、不刪除', async () => {
  const { f, log } = makeFetch();
  const r = await runJob(ENV, 'dry', { fetch: f, now: NOW });
  assert.equal(log.sent.length, 0); assert.equal(log.deleted.length, 0); assert.equal(r.devices, 3);
});

await t('test：發測試通知，不查食材', async () => {
  const { f, log } = makeFetch();
  const r = await runJob(ENV, 'test', { fetch: f, now: NOW });
  assert.equal(log.queries, 0); assert.equal(r.ok, 2);
  assert.match(log.sent[0].webpush.notification.body, /測試通知/);
});

await t('沒有要提醒的就不發', async () => {
  const { f, log } = makeFetch({ items: [item('米', '2027-03-01')], shop: [] });
  const r = await runJob(ENV, 'daily', { fetch: f, now: NOW });
  assert.equal(log.sent.length, 0); assert.match(r.note, /沒有要提醒/);
});

await t('裝置太多時只發前 30 台，請求數不超過 50', async () => {
  const many = Array.from({ length: 45 }, (_, i) => tokDoc('tok' + i, 'a@x.com'));
  const { f } = makeFetch({ tokens: many });
  const r = await runJob(ENV, 'daily', { fetch: f, now: NOW });
  assert.equal(r.ok, 30); assert.equal(r.skipped, 15); assert.ok(r.calls <= 50, '請求數 ' + r.calls);
});

await t('金鑰格式錯誤時給清楚的訊息', async () => {
  await assert.rejects(() => runJob({ FIREBASE_SA: 'abc' }, 'dry', { now: NOW }), /不是有效的 JSON/);
  await assert.rejects(() => runJob({ FIREBASE_SA: '{}' }, 'dry', { now: NOW }), /缺少必要欄位/);
});

console.log(`\n${pass} 項通過`);
