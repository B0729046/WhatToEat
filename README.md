# WhatToEat

共享餐廳清單、抽籤、投票與最近投票紀錄。前端使用 React + Vite，後端使用 Vercel Function，資料儲存在 Upstash Redis。

## 本機開發

1. 複製 `.env.example` 為 `.env.local`，填入 Upstash Redis REST 憑證。
2. 安裝 Vercel CLI：`npm install -g vercel`。
3. 執行 `vercel dev`，讓前端與 `/api/state` Function 一起啟動。

只執行 `npm run dev` 會啟動 Vite 前端，但不會模擬 Vercel Function。

## 部署到 Vercel

將專案匯入 Vercel，並在 Project Settings > Environment Variables 設定：

- `UPSTASH_REDIS_REST_URL`
- `UPSTASH_REDIS_REST_TOKEN`

也相容 Vercel KV 的 `KV_REST_API_URL` 與 `KV_REST_API_TOKEN`。部署後所有訪客會共用餐廳、當日票數及用餐歷史；投票操作紀錄不會由公開狀態 API 回傳。

## 指令

- `npm run build`：建立正式版前端
- `npm run lint`：檢查程式碼
- `npm run preview`：預覽已建置的前端（不包含 API）

# LINE 投票速報

Vercel Cron 會執行下列排程：

- 週一至週五 UTC 07:00（台北時間 15:00）呼叫 `/api/remind`，提醒訂閱者記得投票。
- 每天 UTC 09:10（台北時間 17:10）呼叫 `/api/notify`，透過 LINE Messaging API 推播目前最高票。
- Vercel Hobby 排程可能在 17 點這一小時內執行；API 只接受平日 17:05～17:59，週末與其他時段會略過。
- 用餐紀錄不會由排程自動建立，請在網站的「用餐歷史」手動新增。

請在 Vercel 設定以下環境變數：

- `LINE_CHANNEL_ACCESS_TOKEN`：LINE Messaging API channel access token。
- `LINE_CHANNEL_SECRET`：用來驗證 LINE Webhook 簽章。
- `LINE_TARGET_ID`：舊版單一接收者，首次執行時會自動搬入訂閱者清單，之後可移除。
- `CRON_SECRET`：保護 LINE 推播排程端點的隨機密鑰。

LINE Notify 已停止服務，本專案改用 LINE Official Account 的 Messaging API。

在 LINE Developers 將 Webhook URL 設為：

`https://what-to-eat-chi-pink.vercel.app/api/line-webhook`

啟用 Webhook 後，加入官方帳號或傳送「訂閱」會加入推播清單；傳送「取消訂閱」會移除；傳送「狀態」可查詢目前狀態。

兩位使用者各自傳送「我是威威」或「我是小蘇蘇」完成身分綁定。傳送「催票」會提醒尚未投票的另一位，傳送「戰況」會即時回覆目前領先、各自票數與共同選擇。

也可在一對一聊天直接傳「請小蘇蘇投票」，或「請提醒威威，今天想吃甲麵店」（換成實際店名及對方稱呼）。有附店名時，小葉葉會把它放在催票通知裡，不會代為投票。須先完成自己的投票，且對方已綁定、仍訂閱、今天尚未投票，才會送出。問「今天吃什麼？」則只會依今日票況回覆，不會推播。

投票提醒與速報只會在週一至週五的台北時間 15:00、17:10 推播。週末仍可手動投票與使用 LINE 指令。Vercel 會自動使用專案環境變數 `CRON_SECRET` 驗證排程請求。

## Gemini 閒聊

在 Vercel 設定 `GEMINI_API_KEY` 後，LINE 固定指令以外的文字會交給 Gemini 回覆。預設模型為 `gemini-2.5-flash-lite`，可用選填的 `GEMINI_MODEL` 覆寫。請求只包含經遮蔽的當次文字、綁定暱稱及今日投票摘要（票數、領先餐廳、共同選擇）；不傳 LINE ID、回覆憑證、完整 Redis 資料或用餐紀錄。模型欠缺設定、逾時或回應異常時，小葉葉仍會用繁體中文回覆。AI 不執行投票、催票、訂閱或其他管理操作。
