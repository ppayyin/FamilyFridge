/*
 * 我家冰箱｜通知 Cloudflare Worker
 * - 每日提醒：每天 UTC 09:00（台灣 17:00）
 * - 即時通知：每 5 分鐘巡查一次更動紀錄（台灣 23:00～08:00 不發，早上合併成一則）
 *   兩個排程都設定在 wrangler.jsonc
 * - 手動測試：https://<worker 網址>/run/<模式>?key=<ADMIN_KEY>
 *     dry＝每日提醒只計算｜test＝發測試通知｜daily＝發每日提醒
 *     live＝即時通知巡查一次（照正常規則）｜live-force＝不管夜間與等待，有新紀錄就發
 *     live-self＝同 live-force，而且連操作者自己的手機也發（自己測試用）
 *   沒有設定 ADMIN_KEY，或 key 不對時，一律回 404（等於沒有這個網址）
 *
 * 需要的 Secrets（Cloudflare 後台 → Workers → 設定 → 變數和密碼，類型選「密碼」）：
 *   FIREBASE_SA：服務帳號金鑰（整份 JSON）
 *   ADMIN_KEY：手動測試用的通關密語（自己想一串夠長的亂數）
 */
import { runJob, parseSA } from './lib.js';
import { runLive } from './live.js';

const DAILY_CRON = '0 9 * * *';

function safeEq(a, b) {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

export default {
  async scheduled(event, env) {
    const daily = event.cron === DAILY_CRON;
    try {
      const r = daily ? await runJob(env, 'daily') : await runLive(env, {}, { sa: parseSA(env) });
      // 即時通知沒有新紀錄、或夜間略過時不寫紀錄，避免執行紀錄被「沒事」塞滿
      if (daily || r.rows || r.note) console.log(JSON.stringify(r));
    } catch (e) {
      console.error(`${daily ? '每日提醒' : '即時通知'}執行失敗：`, e.message);
      throw e;   // 讓 Cloudflare 把這次執行標記為失敗
    }
  },

  async fetch(request, env) {
    const url = new URL(request.url);
    const m = url.pathname.match(/^\/run\/(dry|test|daily|live|live-force|live-self)$/);
    if (!m || !env.ADMIN_KEY || !safeEq(url.searchParams.get('key') || '', env.ADMIN_KEY)) {
      return new Response('Not found', { status: 404 });
    }
    try {
      const mode = m[1];
      const r = mode.startsWith('live')
        ? await runLive(env, { force: mode !== 'live', self: mode === 'live-self' }, { sa: parseSA(env) })
        : await runJob(env, mode);
      return Response.json(r);
    } catch (e) {
      return Response.json({ error: e.message }, { status: 500 });
    }
  }
};
