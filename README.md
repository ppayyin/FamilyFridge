# FamilyFridge

家用冰箱效期管理：日立 R-SF62NJ（615L 六門）虛擬冰箱，全家用手機共用，即時同步。

## 檔案說明

| 檔案 | 用途 |
|---|---|
| `index.html` | 主程式（畫面、邏輯、儲存層 `StorageAdapter`） |
| `firebase-config.js` | Firebase 專案設定與 Web Push 公開金鑰（公開資訊，可放 GitHub） |
| `firestore.rules` | Firestore 安全規則（貼到 Firebase Console 發布） |
| `manifest.json`、`sw.js`、`icons/` | PWA：加入主畫面、離線開啟 |
| `push/daily-push.mjs`、`.github/workflows/daily-push.yml` | 每日提醒（GitHub Actions 每天早上發送推播） |
| `dev-server.py` | 本機測試伺服器（`python dev-server.py` → http://localhost:8000） |

## 執行模式

- **雲端模式**（預設）：用 Google 帳號登入，只有「家庭成員」名單內的帳號可以使用，資料存在 Firestore，全家即時同步。
- **單機模式**：直接雙擊 `index.html`，或在網址加上 `?local=1`。資料只存在這台裝置的瀏覽器。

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
| `history/{id}` | 更動紀錄（只能新增） |
| `meta/settings` | 共用設定（紀錄保留上限） |
| `pushTokens/{token}` | 每日提醒的推播代碼（每支手機一筆：`email`、`role`、`updatedAt`） |

每筆資料都包含 `actor`（更動角色）與 `updatedAt`（ISO 時間）。所有時間都存成 UTC，結尾有 `Z`，比台灣時間少 8 小時；App 顯示時會自動換成手機的當地時間。安全規則會檢查一般成員寫入的 `actor` 必須等於自己的角色。

## 每日提醒（推播）設定

每天台灣時間約 8:00，由 GitHub Actions（`.github/workflows/daily-push.yml`）執行 `push/daily-push.mjs`。程式會讀取 Firestore，透過 FCM 通知「過期、快過期、快沒了、24 小時內新加入的待買」。沒有要提醒的事項時，當天不會發送。

1. **Web Push 金鑰**：Firebase Console → 專案設定 → Cloud Messaging → 網路設定 → Web Push 憑證 → 產生金鑰組，把公開金鑰填入 `firebase-config.js` 的 `VAPID_KEYS`。這個金鑰可以公開。
2. **服務帳號金鑰**：Firebase Console → 專案設定 → 服務帳戶 → 產生新的私密金鑰。
   - 把整份 JSON 內容貼到 GitHub → Settings → Secrets and variables → Actions，存成 `FIREBASE_SA_PROD` 或 `FIREBASE_SA_TEST`。
   - 貼完後**刪除電腦裡的 JSON 檔**。這把金鑰**絕對不能**放進 repo。
3. **安全規則**：把最新的 `firestore.rules` 發布到兩個專案。這版加了 `pushTokens` 的權限。
4. **手動測試**：GitHub → Actions → 每日提醒 → Run workflow（分支選 `main`），選擇專案與模式。
   - `dry`：只計算，不發送。
   - `test`：發一則測試通知。
   - `daily`：發正式提醒。
5. **在手機上開啟**：App →「更動紀錄」頁 →「每日提醒」→ 開啟。iPhone 必須先「加入主畫面」，並從主畫面的圖示打開。

注意：repo 是公開的，Actions 執行紀錄任何人都看得到，所以程式只印出數量，不印食材名稱與 Email。公開 repo 超過 60 天沒有任何更新時，GitHub 會自動停用排程，需要到 Actions 頁面重新啟用。

## 更新版本

修改網頁檔案後，把 `sw.js` 裡的 `VERSION` 加 1，讓家人手機上的離線快取更新。
