---
title: DiffPDF Web
emoji: 📄
colorFrom: blue
colorTo: red
sdk: static
pinned: false
---

# DiffPDF Web

在瀏覽器內本地比對兩份 **PDF**、**Word（`.docx`）**、**Excel（`.xlsx` / `.xls` / `.ods` / `.csv`）** 或 **純文字／Markdown（`.txt` / `.md` / 直接貼上）**，支援**逐字（Characters）**、**逐詞（Words）**、**版面（Appearance，僅 PDF）**三種比對模式，以及一次跑完文字與版面、把每頁分成「文字有改／只有版面改／相同」的**綜合**模式（僅 PDF），並可匯出 **Excel（`.xlsx`）**、**CSV**、**互動式 HTML** 與 **PDF** 差異報告。檔案完全於本地瀏覽器與 Web Worker 運算，絕不上傳。

## 主要特色

- **高速低記憶體引擎**：採用 Myers $O((N+M)D)$ 差異演算法、Web Worker 背景運算（支援隨時停止比對）與 PDF 延遲渲染（僅繪製有差異頁面）。
- **智慧對齊**：支援 CJK 友善頁碼自動對齊、PDF 中間增刪頁智慧配頁（Page-level LCS）、Word 段落與 Excel 列相似度配對，並保留精確 Excel 儲存格座標與公式變動偵測（支援 Big5 / UTF-8 CSV）。
- **進階比對規則**：忽略頁面邊緣、忽略空白／大小寫／標點、版面像素容差滑桿、Excel 公式與數字格式切換，並支援密碼保護 PDF 解鎖。
- **專業檢視器**：並排同步捲動、紅青重疊、捲簾滑桿對照（Wipe Slider）、上一頁／下一頁快捷鍵、`Ctrl+滾輪` 縮放、拖曳平移與本頁差異清單側欄。
- **篩選、搜尋與離線可用**：摘要分類統計與關鍵字即時搜尋、原地展開略過區段、SRI/CSP 安全防護與 PWA 離線快取。

## 執行測試

完整測試規格與功能覆蓋矩陣請見 [docs/TEST_PLAN.md](docs/TEST_PLAN.md)。

```bash
# 執行全部單元與安全／PWA 測試（51 項案例）
node --test tests/*.test.mjs

# 執行真實瀏覽器端對端測試（9 大情境，需先啟動本地靜態伺服器於 127.0.0.1:8899）
ego-browser nodejs < tests/e2e-browser.js
```
