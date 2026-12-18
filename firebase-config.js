/*
 * Firebase 設定
 * ------------------------------------------------------------
 * 這些值是公開資訊（任何人打開網頁都看得到），可以放在 GitHub。
 * 真正保護資料的是 Firestore 安全規則（firestore.rules）。
 *
 * - test：測試專案（開發、測試用）
 * - prod：正式專案（全家正式使用；尚未建立時填 null，會沿用 test）
 *
 * 網址加上 ?local=1 或直接雙擊檔案（file://）開啟時，會改用「單機模式」（資料存在本機瀏覽器）。
 */
(function(){
  var FIREBASE_ENVS = {
    test: {
      apiKey: "AIzaSyD26B_s9QSzhC2qodNVBw5cPUmWCy9LUyk",
      authDomain: "family-fridge-test.firebaseapp.com",
      projectId: "family-fridge-test",
      storageBucket: "family-fridge-test.firebasestorage.app",
      messagingSenderId: "944484644286",
      appId: "1:944484644286:web:340b58eaca829160dd35ef"
    },
    prod: {
      apiKey: "AIzaSyBsaV2yiNWWHHhCRERpFfyAQgg5sKvNXvM",
      authDomain: "family-fridge-1f406.firebaseapp.com",
      projectId: "family-fridge-1f406",
      storageBucket: "family-fridge-1f406.firebasestorage.app",
      messagingSenderId: "729160366866",
      appId: "1:729160366866:web:434baa733929e719f251cb"
    }
  };

  // 推播用的 Web Push 公開金鑰（VAPID，可以公開）
  // 取得方式：Firebase Console → 專案設定 → Cloud Messaging → 網路設定 → Web Push 憑證 → 產生金鑰組
  // 填 null 時，App 不會顯示「每日提醒」開關
  var VAPID_KEYS = {
    test: "BEMj3Gi8Jb4AURsGSHdH_VVqJaIQvesYuPv6YMzmmPbifQoDIuXxLmLtCDpGuM8Iosqf9jcVRg_x5iVVJI458Lg",
    prod: "BO0psudFiYz17-nmgKIPYgwDGOeoZ2ZeQdHLCQwo8qoG5IxPRrSF2a52KP8NIJmKzspO_kZyDKMaSeYLiBUtRpY"
  };

  // 正式網址使用 prod（若尚未設定則沿用 test）；其他網址（localhost 等）一律使用 test
  var isProdHost = location.hostname === 'ppayyin.github.io';
  var env = isProdHost && FIREBASE_ENVS.prod ? 'prod' : 'test';
  window.FIREBASE_ENV = env;
  window.FIREBASE_CONFIG = FIREBASE_ENVS[env];
  window.FIREBASE_VAPID = VAPID_KEYS[env];
})();
