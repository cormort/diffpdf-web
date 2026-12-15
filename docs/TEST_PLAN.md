# DiffPDF Web 測試文件與功能驗證矩陣（Test Plan）

本文件整理 DiffPDF Web **所有功能模組**的自動化測試對應、驗證範圍與執行方式，確保每次修改皆可快速回歸驗證。

---

## 一、測試套件總覽

| 測試檔案 | 測試層級 | 涵蓋模組 | 案例數 | 執行指令 |
|---|---|---|---:|---|
| [tests/core.test.mjs](../tests/core.test.mjs) | 單元測試 | [js/diff-core.js](../js/diff-core.js) | 25 | `node --test tests/core.test.mjs` |
| [tests/parsers.test.mjs](../tests/parsers.test.mjs) | 單元／整合測試 | [js/parsers.js](../js/parsers.js) + `samples/*` | 12 | `node --test tests/parsers.test.mjs` |
| [tests/exporters.test.mjs](../tests/exporters.test.mjs) | 單元／整合測試 | [js/exporters.js](../js/exporters.js) | 6 | `node --test tests/exporters.test.mjs` |
| [tests/viewer.test.mjs](../tests/viewer.test.mjs) | 互動邏輯測試 | [js/viewer.js](../js/viewer.js) | 1（多步驟情境） | `node --test tests/viewer.test.mjs` |
| [tests/pwa-security.test.mjs](../tests/pwa-security.test.mjs) | 靜態／安全／SW 契約測試 | `index.html`、`sw.js`、`vendor/pdfjs/*`、`manifest.webmanifest`、`README.md` | 8 | `node --test tests/pwa-security.test.mjs` |
| [tests/e2e-browser.js](../tests/e2e-browser.js) | 真實瀏覽器 E2E 測試 | 全站 UI、Web Worker、綜合模式、SRI/CSP、四種匯出 | 9 大情境 | 見下方 E2E 執行方式 |

---

## 二、快速執行指令

### 1. 執行全部 Node.js 自動化測試（52 項案例，免安裝任何套件）

```bash
node --test tests/*.test.mjs
```

### 2. 執行真實瀏覽器端對端測試（`ego-browser`）

```bash
# 終端機 1：啟動本地靜態伺服器
python3 -m http.server 8899 --bind 127.0.0.1

# 終端機 2：執行完整 9 大情境 E2E 測試
ego-browser nodejs < tests/e2e-browser.js
```

---

## 三、全功能測試覆蓋矩陣

### 1. 比對核心演算法（[tests/core.test.mjs](../tests/core.test.mjs)）

| 功能項目 | 測試案例與驗證重點 |
|---|---|
| NFKC 正規化與破折號統一 | `normText` 驗證全半形轉換、各式破折號歸一化與選項開關 |
| 進階文字比對規則 | `ignoreWhitespace`（忽略空白換行）、`ignoreCase`（忽略大小寫）、`ignorePunct`（忽略標點）於 `normText`、`tokenizeStr`、`buildInlineDiffSegments`、`compareBlocks` 皆驗證 |
| 逐字（Characters）與逐詞（Words）斷詞 | `tokenizeStr` 驗證中文字逐字、數字/英文整串不拆與 `words` 模式 |
| 中英混排空白保留 | `buildInlineDiffSegments` 驗證預設 `chars` 模式下 `Total cost is 100 USD 合計` 空白完整保留不黏字 |
| Myers $O((N+M)D)$ 差異演算法與上限防護 | `myersDiff`、`diffTokens` 驗證空陣列、完全相同、增刪改、5,000 tokens 效能 < 500ms、整頁重寫 4,000 tokens 上限防護與 `maxD` 降級 |
| PDF Token 差異群組與座標 | `lcsHunks`、`diffTokens` 驗證刪除／新增群組與 bounding box 保留 |
| CJK 自動起始頁位移與長文件帶狀配頁（Page-level LCS） | `findBestPageOffset` 驗證真正封面才位移、中段插頁不誤移第 1 頁；`alignPages` 與 `compareBlocks` 驗證 60 頁插頁／60 段插段沿對角線帶狀精準配對，以及純掃描檔 1-to-1 降級 |
| **「綜合」比對模式頁面分類與總結** | `classifyCombinedPage`、`formatCombinedSummary` 驗證「文字有改／只有版面改／無文字頁版面不同／相同」四類判定與總結文字格式 |
| Word / 文件區塊相似度配對 | `compareBlocks` 驗證同一 hunk 內「文字與表格交錯」不中斷配對、插入段落不導致錯位 |
| Excel 公式變動偵測 | `diffRows` 驗證「數值相同但公式改變」於 `compareFormulas: true` 可偵測、於 `false` 時略過 |
| Excel 非 A1 座標、欄偏移與超大工作表防溢位 | `colName`（`A`–`ZZ`）、`alignSheetColumns`、`diffRows` 驗證 `B3` 真實座標與 120,000 列大表不觸發 `Math.max` stack overflow |
| Excel 純數字格式忽略（含幣別／括號負數／長數字） | `normNumberStr` 與 `diffRows`（`ignoreNumFormat: true`）驗證 `NT$`/`US$`、會計括號負數 `(1,200)`、小數尾零，以及 16 位以上長號碼不因浮點精度誤判相等 |
| Excel 相似度列配對與長文字儲存格 inline diff | `diffRows` 驗證在修改列上方插入新列不引發連鎖誤判，且長文字儲存格產生 inline diff 片段 |
| Excel 工作表配對 | `matchSheets` 驗證單表改名配對、多表同名配對與新增／刪除工作表 |
| 版面模式像素比對與容差 | `pixelDiffBuffers` 驗證 `tolerance = 0` 嚴格比對、`tolerance = 10` 忽略反鋸齒雜訊、紅點標記與扣除邊距後之 `comparedPixels` |
| 安全編碼與 CSV 編碼偵測 | `csvEscape`（OWASP 公式注入防護並保留負數）、`escapeHtml`、`decodeCsvBytes`（UTF-8 BOM / 無 BOM UTF-8 / Big5） |

### 2. 多格式檔案解析（[tests/parsers.test.mjs](../tests/parsers.test.mjs)）

| 功能項目 | 測試案例與驗證重點 |
|---|---|
| 檔案格式辨識與 MIME 對應 | `fileKind`、`mimeOf` 覆蓋 `.pdf`、`.docx`、舊版 `.doc` 提示、`.xlsx`/`.xls`/`.ods`/`.csv`、`.txt`/`.md` 與不支援副檔名 |
| 加密 PDF 密碼輸入與取消 | `openPdfDocument` 驗證 `onPassword` 回呼輸入正確密碼開啟，以及取消密碼時正確 `destroy()` |
| PDF Token 擷取（邊距＋旋轉座標） | `extractPdfTokens` 驗證 `vp.transform` 座標轉換、忽略邊距過濾與 `ignoreCase`/`ignorePunct` |
| PDF 段落區塊擷取（跨格式） | `extractPdfBlocks`、`extractPdfPageBigrams` 驗證 `vp.transform` 視覺排序、起始頁 `startPage`、邊距排除、空頁跳過與 `page.cleanup()` |
| Word `.docx` 遞迴結構解析 | `parseHtmlToBlocks` 驗證標題、`<li>` 內巢狀子清單與巢狀表格不被壓扁 |
| Excel 稀疏掃描與超大 `!ref` 防護 | `extractSheetData` 驗證空工作表、`B3` 偏移座標保留，以及 `!ref = A1:XFD1048576` 不鎖死瀏覽器 |
| 純文字／Markdown 解析 | `parsePlainText`、`parseTextFile` 驗證 CRLF/LF、Markdown 標題、段落與 Big5 文字檔 |
| 內建範例檔完整性 | 驗證 `samples/` 下全部 12 個範例檔存在且具備正確 `%PDF-` 或 OOXML ZIP（`PK`）檔頭；以 pdf.js 驗證「版面調整」範例第 1 頁相同、第 2 頁文字相同但字型位置不同、第 3 頁文字有改，以及「掃描文件」範例各頁只有影像、沒有文字層 |

### 3. 四種報告匯出（[tests/exporters.test.mjs](../tests/exporters.test.mjs)）

| 功能項目 | 測試案例與驗證重點 |
|---|---|
| 差異文字與類型格式化 | `noteText`、`noteKind`、`computeStats` 驗證修改／新增／刪除／說明統計 |
| 完整未截斷資料輸出 | `buildExportTable` 驗證 PDF 超過 100 筆差異時仍輸出完整 `allNotes`，並支援 Excel／Word／跨格式表頭 |
| CSV 匯出 | `exportCsv` 驗證 UTF-8 BOM 位元組（`EF BB BF`）與公式注入中和 |
| 真 `.xlsx` 活頁簿匯出 | `exportXlsx` 驗證「摘要」與「差異明細」雙工作表、將 `=` 開頭字串強制轉純文字 `t='s'`、自動欄寬、首列凍結與未載入 SheetJS 錯誤提示 |
| 互動式單檔 HTML 報告 | `buildHtmlReport`、`exportHtml` 驗證檔名與內容 XSS 轉義、篩選搜尋腳本與 PDF 標記預覽圖內嵌 |
| 多頁安全 PDF 匯出 | `exportPdf` 驗證缺少 `jsPDF`／空資料防呆、長報表自動分頁、頁碼浮水印（`第 X / Y 頁`）與進度回呼 |

### 4. 升級版 PDF 檢視器（[tests/viewer.test.mjs](../tests/viewer.test.mjs)）

| 功能項目 | 測試案例與驗證重點 |
|---|---|
| 開啟、關閉與上下差異頁導覽 | 驗證標題頁數（`1 / 2`）、邊界按鈕禁用、`ArrowLeft`/`ArrowRight` 換頁與關閉 |
| 三種檢視模式切換 | 驗證並排（`1`）、紅青重疊（`2`）、捲簾滑桿（`3`）與 `.wipe-stage` 渲染 |
| 縮放與快捷鍵 | 驗證 `+` 放大至 `150%`、`0` 重設回 `100%` |
| 本頁差異清單側欄 | 驗證差異側欄顯示與 `vlistbtn` 切換隱藏／展開 |
| 單側頁面防呆 | 驗證刪除／新增頁（缺一側頁面）自動停用「重疊」與「捲簾」按鈕 |
| 非同步競態防護 | 驗證觸發慢速重疊渲染後立刻切回「並排」，舊重疊結果不會覆蓋現行畫面 |

### 5. 安全、自託管、PWA 與 DOM 契約（[tests/pwa-security.test.mjs](../tests/pwa-security.test.mjs)）

| 功能項目 | 測試案例與驗證重點 |
|---|---|
| CSP 安全標頭 | 檢查 `Content-Security-Policy` 含 `default-src 'self'`、`object-src 'none'`、`worker-src 'self' blob:`、`base-uri 'self'` |
| CDN SRI 完整性驗證 | 檢查全部 3 支外部套件 `<script>` 與 `pdf.js` `modulepreload` 皆具 SHA-384 `integrity` 與 `crossorigin="anonymous"` |
| `pdf.js` 自行託管驗證 | 驗證 `pdf.min.mjs` 與 `pdf.worker.min.mjs` 由本地 `vendor/pdfjs/` 提供、實算雜湊與 `index.html` SRI 完全相符並納入離線快取 |
| DOM ID 一致性 | 靜態掃描 `js/app.js` 與 `js/viewer.js` 中每一個 `$('id')` 皆存在於 `index.html` |
| PWA Manifest 與 Service Worker 網路優先策略 | 驗證 `manifest.webmanifest` 欄位合法、`sw.js` 快取所有 `js/*.js` 並排除 GA；模擬執行 `sw.js` 驗證同源檔案上線優先取最新版、離線才回退快取 |
| README 正確性 | 驗證「逐字（Characters）／逐詞（Words）」對照正確且包含測試指令 |

### 6. 真實瀏覽器端對端情境（[tests/e2e-browser.js](../tests/e2e-browser.js)）

| 編號 | 端對端情境 | 驗證內容 |
|---|---|---|
| **T1** | 初始化與資源載入 | 檢查 `jsPDF`、`XLSX`、`Mammoth`、`pdf.js` 於 SRI + CSP 下全數載入，無錯誤 |
| **T2** | PDF 逐字比對＋篩選搜尋 | 載入營運計畫 PDF、Web Worker＋延遲渲染比對、點擊類型篩選藥丸、關鍵字搜尋 `2,967,792` |
| **T3** | 放大檢視器全流程 | 開啟檢視器、切換捲簾滑桿／紅青重疊、放大至 150%、切換下一組差異頁、差異側欄、關閉 |
| **T4** | PDF 版面模式＋容差滑桿＋搜尋 | 切換「版面」模式、調整像素容差滑桿至 10、完成像素差異比對，並驗證關鍵字搜尋「像素」不會誤藏版面頁 |
| **T5** | **PDF 綜合模式＋分類標籤與篩選** | 切換「綜合」模式、確認像素容差滑桿顯示、驗證總結列出「文字有改／只有版面改／相同」、每頁分類標籤 `.cat` 與點擊分類篩選藥丸正常過濾；再載入「版面調整」範例，驗證「文字有改 1、只有版面改 1、相同 1」；載入「掃描文件」範例，驗證逐字模式提示「無法比對文字」、綜合模式列出「無文字頁版面不同 1、相同 1」 |
| **T6** | Word 文件比對＋模式防呆＋全文切換 | 載入合約條款 `.docx`、驗證自動停用「綜合」模式並切回「逐字」、比對段落與表格、切換「顯示全文」 |
| **T7** | Excel 比對＋四種匯出 | 載入部門預算 `.xlsx`、驗證 2 張工作表修改標記，並實測觸發 `.xlsx`、`.csv`、`.html`、`.pdf` 四種匯出 |
| **T8** | 對調與清除操作 | 驗證「對調原版／修正版」交換槽位內容，以及「×」清除單一槽位 |
| **T9** | 貼上文字＋原地展開＋規則 | 切換「直接貼上文字」、驗證中英空白保留、點擊「略過相同內容」原地展開、啟用 `ignoreCase` + `ignorePunct` 重新比對、清空文字，最後斷言全流程 **0 個執行期錯誤** |
