/*
 * 我家冰箱｜每日提醒 Cloudflare Worker
 * - 排程：每天 UTC 00:00（台灣 08:00）自動執行（時間設定在 wrangler.jsonc）
 * - 手動測試：https://<worker 網址>/run/dry|test|daily?key=<ADMIN_KEY>
 *     dry＝只計算不發送｜test＝發測試通知｜daily＝發正式提醒
 *   沒有設定 ADMIN_KEY，或 key 不對時，一律回 404（等於沒有這個網址）
 *
 * 需要的 Secrets（Cloudflare 後台 → Workers → 設定 → 變數和密碼，類型選「密碼」）：
 *   FIREBASE_SA：服務帳號金鑰（整份 JSON）
 *   ADMIN_KEY：手動測試用的通關密語（自己想一串夠長的亂數）
 */
import { runJob } from './lib.js';

function safeEq(a, b) {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

export default {
  async scheduled(event, env) {
    try {
      console.log(JSON.stringify(await runJob(env, 'daily')));
    } catch (e) {
      console.error('每日提醒執行失敗：', e.message);
      throw e;   // 讓 Cloudflare 把這次執行標記為失敗
    }
  },

  async fetch(request, env) {
    const url = new URL(request.url);
    const m = url.pathname.match(/^\/run\/(dry|test|daily)$/);
    if (!m || !env.ADMIN_KEY || !safeEq(url.searchParams.get('key') || '', env.ADMIN_KEY)) {
      return new Response('Not found', { status: 404 });
    }
    try {
      return Response.json(await runJob(env, m[1]));
    } catch (e) {
      return Response.json({ error: e.message }, { status: 500 });
    }
  }
};
