/*
 * 我家冰箱｜每日提醒發送程式
 * ------------------------------------------------------------
 * ⚠️ 每天的自動排程已改由 Cloudflare Worker（worker/）負責，這支程式保留為「手動備援」。
 * 由 GitHub Actions（.github/workflows/daily-push.yml）手動執行：
 *   讀取 Firestore 的食材與補貨清單 → 整理出要提醒的內容 → 用 FCM 推播到每支開啟提醒的手機
 *
 * 環境變數：
 *   FIREBASE_SA       服務帳號金鑰（整份 JSON 內容；放在 GitHub Secrets，絕對不要寫進程式碼）
 *   FIREBASE_SA_FILE  或改用金鑰檔案路徑（本機測試用，用完請刪除檔案）
 *   MODE              daily＝正式提醒（預設）｜test＝發一則測試通知給所有裝置｜dry＝只計算不發送
 *
 * 注意：這個 repo 是公開的，Actions 的執行紀錄任何人都看得到，
 *      所以在 GitHub 上執行時只印出「數量」，不印食材名稱與 Email。
 */
import { readFileSync } from 'node:fs';
import { initializeApp, cert } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { getMessaging } from 'firebase-admin/messaging';

const MODE = String(process.env.MODE || 'daily').toLowerCase();
const IN_CI = !!process.env.GITHUB_ACTIONS;
const TZ = 'Asia/Taipei';
const APP_URL = './';           // 點通知後打開的頁面（相對於 App 網址）
const MAX_NAMES = 3;            // 每一類最多列幾樣，其餘用「等 N 樣」
const SHOP_NEW_HOURS = 24;      // 多久內加入的待買算「新的」

// 與 index.html 的 UNIT_KINDS 保持一致（判斷「快沒了」用）
const WEIGHT_UNITS = ['g','公克','克','ml','毫升','cc','kg','公斤','l','公升'];

if(!['daily','test','dry'].includes(MODE)){ console.error(`未知的 MODE：${MODE}`); process.exit(1); }
const raw = process.env.FIREBASE_SA || (process.env.FIREBASE_SA_FILE ? readFileSync(process.env.FIREBASE_SA_FILE, 'utf8') : '');
if(!raw.trim()){ console.error('缺少服務帳號金鑰：請設定 GitHub Secret（FIREBASE_SA_PROD / FIREBASE_SA_TEST）'); process.exit(1); }
let sa;
try { sa = JSON.parse(raw); } catch(_){ console.error('服務帳號金鑰不是有效的 JSON（請貼上整份檔案內容）'); process.exit(1); }

initializeApp({ credential: cert(sa) });
const db = getFirestore();
const fcm = getMessaging();

/* ---------- 日期工具（一律以台灣時間計算） ---------- */
const ymd = d => new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
const parseD = s => { const [y, m, d] = s.split('-').map(Number); return Date.UTC(y, m - 1, d); };
const diffDays = (a, b) => Math.round((parseD(a) - parseD(b)) / 864e5);
const isDate = s => /^\d{4}-\d{2}-\d{2}$/.test(s || '');
const TODAY = ymd(new Date());

/* ---------- 與 App 相同的判斷規則 ---------- */
function isLow(it){
  const unit = String(it.unit || '').trim().toLowerCase();
  const qty = Number(it.qty) || 0, init = Number(it.initQty) || qty;
  if(WEIGHT_UNITS.includes(unit)) return init > 0 && qty <= init * 0.2;
  return qty < 1 || (qty <= 1 && init > 1);
}
function listNames(arr){
  const names = arr.slice(0, MAX_NAMES).join('、');
  return arr.length > MAX_NAMES ? `${names} 等 ${arr.length} 樣` : names;
}

async function buildDigest(){
  const [itemsSnap, shopSnap] = await Promise.all([
    db.collection('items').where('deleted', '==', false).get(),
    db.collection('shopping').where('deleted', '==', false).get()
  ]);
  const items = itemsSnap.docs.map(d => d.data()).filter(i => i && i.name && isDate(i.expDate))
    .map(i => ({ ...i, d: diffDays(i.expDate, TODAY) }))
    .sort((a, b) => a.d - b.d);

  const expired = items.filter(i => i.d <= 0).reverse();   // 最近到期的排前面，名字才不會每天都是同樣幾樣舊東西
  const soon = items.filter(i => i.d >= 1 && i.d <= 3);
  const low = items.filter(i => i.d > 3 && isLow(i));    // 已列在過期／快過期的不重複列

  const since = Date.now() - SHOP_NEW_HOURS * 3600e3;
  const newShop = shopSnap.docs.map(d => d.data()).filter(s => {
    if(!s || !s.name || s.done) return false;
    const times = (Array.isArray(s.addedBy) ? s.addedBy.map(a => a && a.at) : []).concat(s.createdAt)
      .map(t => Date.parse(t)).filter(t => !isNaN(t));
    return times.length && Math.max(...times) >= since;
  });

  const lines = [];
  if(expired.length) lines.push(`⚠️ 過期／今天到期：${listNames(expired.map(i => i.d === 0 ? `${i.name}(今天)` : `${i.name}(過${-i.d}天)`))}`);
  if(soon.length) lines.push(`⏰ 快過期：${listNames(soon.map(i => `${i.name}(剩${i.d}天)`))}`);
  if(low.length) lines.push(`📉 快沒了：${listNames(low.map(i => i.name))}`);
  if(newShop.length) lines.push(`🛒 新加入待買：${listNames(newShop.map(s => s.name))}`);

  const [, m, d] = TODAY.split('-');
  return {
    counts: { expired: expired.length, soon: soon.length, low: low.length, newShop: newShop.length },
    title: `🧊 冰箱提醒｜${+m}/${+d}`,
    body: lines.join('\n')
  };
}

/** 讀取所有推播代碼；已不在家庭成員名單內的帳號，順便清掉 */
async function loadTokens(){
  const [tokSnap, memSnap] = await Promise.all([db.collection('pushTokens').get(), db.collection('members').get()]);
  const members = new Set(memSnap.docs.map(d => d.id));
  const valid = [], orphans = [];
  tokSnap.docs.forEach(doc => {
    const t = doc.data();
    if(!t || !t.token || !members.has(String(t.email || '').toLowerCase())) orphans.push(doc);
    else if(t.daily !== false) valid.push(doc);   // 關掉每日提醒（只開即時通知）的手機不發
  });
  if(MODE !== 'dry') await Promise.all(orphans.map(d => d.ref.delete()));
  return { valid, orphans: orphans.length };
}

const DEAD_TOKEN = new Set(['messaging/registration-token-not-registered', 'messaging/invalid-registration-token']);

async function send(docs, title, body, tag){
  let ok = 0, failed = 0, removed = 0;
  for(let i = 0; i < docs.length; i += 500){
    const batch = docs.slice(i, i + 500);
    const res = await fcm.sendEach(batch.map(doc => ({
      token: doc.data().token,
      webpush: {
        headers: { Urgency: 'high', TTL: String(12 * 3600) },   // 手機關機時最多保留 12 小時
        notification: { title, body },
        data: { title, body, url: APP_URL, tag }
      }
    })));
    for(const [k, r] of res.responses.entries()){
      if(r.success){ ok++; continue; }
      const code = r.error && r.error.code;
      if(DEAD_TOKEN.has(code)){ removed++; await batch[k].ref.delete(); }
      else { failed++; console.warn(`發送失敗：${code || (r.error && r.error.message)}`); }
    }
  }
  return { ok, failed, removed };
}

async function main(){
  console.log(`模式：${MODE}｜專案：${sa.project_id}｜台灣日期：${TODAY}`);
  const { valid, orphans } = await loadTokens();
  console.log(`開啟提醒的裝置：${valid.length} 台${orphans ? `（另有 ${orphans} 筆非成員代碼${MODE === 'dry' ? '' : '已清除'}）` : ''}`);

  let title, body, tag = `fridge-daily-${TODAY}`;   // 每天不同的標籤，iPhone 才不會把前一天的通知蓋掉
  if(MODE === 'test'){
    title = '🧊 我家冰箱'; body = '🔔 測試通知：每日提醒設定成功！'; tag = 'fridge-test';
  } else {
    const dg = await buildDigest();
    const c = dg.counts;
    console.log(`提醒內容：過期 ${c.expired}、快過期 ${c.soon}、快沒了 ${c.low}、新待買 ${c.newShop}`);
    if(!IN_CI) console.log(`---\n${dg.title}\n${dg.body || '（沒有要提醒的）'}\n---`);
    if(!dg.body){ console.log('今天沒有要提醒的，不發送。'); return; }
    ({ title, body } = dg);
  }

  if(MODE === 'dry'){ console.log('dry 模式：不發送。'); return; }
  if(!valid.length){ console.log('沒有裝置開啟提醒，不發送。'); return; }
  const r = await send(valid, title, body, tag);
  console.log(`結果：成功 ${r.ok}、失敗 ${r.failed}、清除失效代碼 ${r.removed}`);
  if(r.failed && !r.ok) process.exitCode = 1;   // 全部失敗時讓 Actions 顯示紅色並寄信通知
}

main().catch(e => { console.error('執行失敗：', e.code || '', e.message); process.exit(1); });
