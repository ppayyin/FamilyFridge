# FamilyFridge

家用冰箱效期管理：日立 R-SF62NJ（615L 六門）虛擬冰箱，全家用手機共用，即時同步。

## 檔案說明

| 檔案 | 用途 |
|---|---|
| `index.html` | 主程式（畫面、邏輯、儲存層 `StorageAdapter`） |
| `firebase-config.js` | Firebase 專案設定（公開資訊，可放 GitHub） |
| `firestore.rules` | Firestore 安全規則（貼到 Firebase Console 發布） |
| `manifest.json`、`sw.js`、`icons/` | PWA：加入主畫面、離線開啟 |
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

每筆資料都包含 `actor`（更動角色）與 `updatedAt`（ISO 時間）。安全規則會檢查一般成員寫入的 `actor` 必須等於自己的角色。

## 更新版本

修改網頁檔案後，把 `sw.js` 裡的 `VERSION` 加 1，讓家人手機上的離線快取更新。
