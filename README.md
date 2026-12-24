# FamilyFridge

家用冰箱效期管理：日立 R-SF62NJ（615L 六門）虛擬冰箱，全家用手機共用，即時同步。

## 檔案說明

| 檔案 | 用途 |
|---|---|
| `index.html` | 主程式（畫面、邏輯、儲存層 `StorageAdapter`） |
| `firebase-config.js` | Firebase 專案設定與 Web Push 公開金鑰（公開資訊，可放 GitHub） |
| `firestore.rules` | Firestore 安全規則（貼到 Firebase Console 發布） |
| `manifest.json`、`sw.js`、`icons/` | PWA：加入主畫面、離線開啟 |
| `worker/` | 通知：Cloudflare Worker。`src/lib.js` 每日提醒、`src/live.js` 即時通知、`src/index.js` 排程與手動測試網址、`wrangler.jsonc` 排程與部署設定、`test/` 本機測試 |
| `push/daily-push.mjs`、`.github/workflows/daily-push.yml` | 每日提醒的手動備援（GitHub Actions） |
| `dev-server.py` | 本機測試伺服器（`python dev-server.py` → http://localhost:8000） |

## 執行模式

- **雲端模式**（預設）：用 Google 帳號登入，只有「家庭成員」名單內的帳號可以使用，資料存在 Firestore，全家即時同步。
- **單機模式**：直接雙擊 `index.html`，或在網址加上 `?local=1`。資料只存在這台裝置的瀏覽器。

## 給長輩的防呆設計

- **成功提示**：入庫、儲存修改後，畫面中央跳出大卡片，列出存了什麼，要按「好」才會消失（連續新增時 3 秒自動消失）；減量後數量下方會留著「已減少 4 → 3」。
- **吃完／丟棄要先確認**：按「已吃完」或「已丟棄」都會再問一次（把數量減到 0 時不會重複問）；按錯了還可以按「復原」。
- **減量提示**：「按一下就自動存好」的黃色說明放在按鈕上方，按完顯示「已經自動存好了」，長輩不用找存檔鈕。
- **更動紀錄**：吃完／丟棄的紀錄會附上原本的到期日；上方有搜尋框（食材、家人、動作、日期，可多個關鍵字），切換頁籤或翻頁時直接回到最頂，不會捲動。
- **使用說明**：放在「更動紀錄」頁最上方的「📖 使用說明」按鈕，點了進到獨立說明頁（頁頂「← 回冰箱」）；每一項預設收合，點標題才展開那一項。
- **按 ✕、點外面、按 Esc**：「編輯詳細資料」改了但還沒存，會先問要不要存起來；沒改東西、或只有減量／開封／移位置（按下去就生效）時直接關閉。
- **改名防呆**：修改畫面裡改了名字再儲存，會提醒原本的會不見，可選「另外新增一樣」保留原本的。
- **到期日防呆**：親手選過的到期日（或修改時原本就有的），被「+N 天」、保存天數、常用食材蓋掉前會先問；新增表單一打開的預設日期不算。改購買日期只會重算保存天數，不會動到已確定的到期日。

## Firebase 設定步驟（每個專案做一次）

1. **Authentication**：Sign-in method 啟用 Google；在「設定 → 已授權網域」加入 `ppayyin.github.io`（`localhost` 預設已有）。
2. **Firestore Database**：位置 `asia-east1`，使用正式版模式（production mode）。
3. **安全規則**：Firestore Database → 規則 → 貼上 `firestore.rules` 的全部內容 → 發布。
4. **建立第一位管理員**（只需做一次，之後在 App 內管理成員）：
   - Firestore Database → 資料 → 開始集合，集合 ID 填 `members`。
   - 文件 ID 填管理員的 Gmail，**全部小寫**，例如 `someone@gmail.com`。
   - 新增 3 個欄位：
     - `email`（string）：同上的 Gmail
     - `role`（string）：`妹妹`
     - `admin`（boolean）：`true`
5. 把專案的 `firebaseConfig` 填進 `firebase-config.js`（`test` 或 `prod`）。

## 資料結構（Firestore）

| 集合 | 內容 |
|---|---|
| `members/{email}` | 家庭成員：`role`、`admin` |
| `items/{id}` | 食材（刪除時只標記 `deleted`，60 天後由管理員端自動永久清除） |
| `shopping/{id}` | 補貨清單 |
| `history/{id}` | 更動紀錄（只能新增）；`serverAt` 是寫入當下的伺服器時間，即時通知用它判斷新舊 |
| `meta/settings` | 共用設定（紀錄保留上限） |
| `meta/pushLive` | 即時通知的進度（`since`＝已處理到的 `serverAt`），由 Worker 寫入 |
| `pushTokens/{token}` | 推播代碼（每支手機一筆：`email`、`role`、`daily`、`live`、`updatedAt`）。沒有 `daily` 欄位的舊資料視為開啟每日提醒 |

每筆資料都包含 `actor`（更動角色）與 `updatedAt`（ISO 時間）。所有時間都存成 UTC，結尾有 `Z`，比台灣時間少 8 小時；App 顯示時會自動換成手機的當地時間。安全規則會檢查一般成員寫入的 `actor` 必須等於自己的角色。

## 通知（推播）設定

每天台灣時間 17:00（下午 5 點），由 **Cloudflare Worker**（`worker/`）讀取 Firestore，再透過 FCM 通知「過期、快過期、快沒了、24 小時內新加入的待買」。沒有要提醒的事項時，當天不會發送。Cloudflare 免費方案不需要信用卡。

GitHub Actions 的排程實測會晚 2～3 小時，所以改成由 Worker 負責。原本的 `push/daily-push.mjs` 保留下來，當作「手動備援」。

**即時通知**：Worker 每 5 分鐘巡查一次「更動紀錄」，家人放進、吃完／丟掉、加入待買、買到，以及管理員的匯入、清空、載入示範，都會通知其他家人。
- 連續操作會等最新一筆安靜 2 分鐘才發，最久等 10 分鐘，合成一則。
- 操作者自己的手機不會收到。
- 台灣時間 23:00～08:00 不發，早上把整晚的合成一則。
- 每支手機可以在 App 裡分別勾選「每日提醒」「即時通知」。即時通知預設關閉。

### 一、Firebase（每個專案做一次）

1. **Web Push 金鑰**：Firebase Console → 專案設定 → Cloud Messaging → 網路設定 → Web Push 憑證 → 產生金鑰組，把公開金鑰填入 `firebase-config.js` 的 `VAPID_KEYS`。這個金鑰可以公開。
2. **安全規則**：把最新的 `firestore.rules` 整份發布到**測試與正式兩個專案**。其中 `pushTokens` 是推播代碼的權限，`history` 的 `serverAt` 檢查是即時通知用的；沒更新的話，手機寫入更動紀錄會被擋下來。

### 二、Cloudflare Worker（正式專案）

1. 註冊 Cloudflare 免費帳號 → Workers & Pages → 建立 → 匯入 GitHub 存放庫 → 選這個 repo（授權時只勾這一個 repo）。
   - 專案名稱 `family-fridge-push`（要與 `wrangler.jsonc` 的 `name` 相同）。
   - 根目錄（Root directory）填 `worker`。
   - 正式分支選 `main`。
   - 部署指令維持預設的 `npx wrangler deploy`。
   - 設定 → 建置 → 建置監看路徑（Build watch paths）：包含填 `worker/*`，這樣只改網頁時 Cloudflare 不會重新建置。
2. Worker → 設定 → 變數和密碼 → 新增，環境選 **Production**，類型都選「**密碼**」：
   - `FIREBASE_SA`：正式專案的服務帳號金鑰（整份 JSON）。取得方式：Firebase Console → 專案設定 → 服務帳戶 → 產生新的私密金鑰。貼上後，**刪除電腦裡的 JSON 檔**。
   - `ADMIN_KEY`：手動測試用的通關密語，自己想一串夠長的亂數。
3. 手動測試：在瀏覽器打開 `https://<worker 網址>/run/<模式>?key=<ADMIN_KEY>`。
   - `dry`：每日提醒只計算，不發送。
   - `test`：發一則測試通知（給有開每日提醒的手機）。
   - `daily`：發每日提醒。
   - `live`：即時通知照正常規則巡查一次。
   - `live-force`：不管夜間與等待時間，有新紀錄就發。
   - `live-self`：同 `live-force`，而且連操作者自己的手機也發。自己操作、自己收，方便測試。

   網址或 key 不對時，一律回 404。
4. 排程時間在 `worker/wrangler.jsonc` 的 `crons` 設定，使用 UTC。`0 9 * * *` 是台灣 17:00 的每日提醒（這個字串在 `src/index.js` 也有用到，改時間要兩邊一起改）。`*/5 * * * *` 是即時通知的巡查。
5. 執行紀錄：Worker → 觀察（Observability／Logs）。紀錄只有數量，不含食材名稱和 Email。沒有新紀錄的即時巡查不會寫紀錄。
6. 這個 Worker 只連**正式專案**（`FIREBASE_SA` 放正式專案的金鑰）。本機 localhost 用的測試專案沒有自動通知，要測就用 GitHub 備援的 `test` 專案。
7. `wrangler.jsonc` 裡的 `"previews": {}` 不能拿掉：非正式分支（開 PR 時）的預覽建置需要它，沒有的話 Cloudflare 的建置檢查會失敗。

修改 `worker/` 之後，合併到 `main`，Cloudflare 就會自動重新部署。本機測試指令：`node worker/test/test.mjs` 與 `node worker/test/test-live.mjs`（使用假的伺服器，不需要金鑰）。

### 三、測試即時通知

即時通知預設關閉，所以上線後可以直接在正式專案測試，不會吵到其他家人。

1. 手機把 App 完全關掉再重開，載入新版，更動紀錄頁 →「通知」→ 勾「即時通知」。
2. 打開 `/run/live-self?key=…`，第一次通常只會回「第一次執行：從現在開始記錄」。
3. 在 App 裡放一樣東西，等約 10 秒，再打開同一個網址，手機會收到「🧊 （你的角色）更新了冰箱」。回傳內容只有數量。
4. 正常模式不會通知操作者自己。想確認這點：放一樣東西，等 2 分鐘以上，打開 `/run/live`，預期 `sent` 是 0。
5. 完整驗證：請另一位家人也勾「即時通知」並操作，你的手機會收到，她自己的不會響。

注意：回傳的 `mode` 不管是 `live`、`live-force` 還是 `live-self` 都寫 `live`，看不出用了哪個網址；`live-self` 會連自己的手機也發，所以測試時收到自己的通知是正常的。

### 四、GitHub Actions（手動備援）

Worker 出問題時：GitHub → Actions → 每日提醒（手動備援）→ Run workflow（分支選 `main`），選擇專案與模式。需要 GitHub Secrets `FIREBASE_SA_PROD`、`FIREBASE_SA_TEST`。

### 五、在手機上開啟

App →「更動紀錄」頁 →「通知」→ 開啟，再勾選要收「每日提醒」或「即時通知」。iPhone 必須先「加入主畫面」，並從主畫面的圖示打開。

## 更新版本

修改網頁檔案後，把 `sw.js` 裡的 `VERSION` 加 1，讓家人手機上的離線快取更新。
