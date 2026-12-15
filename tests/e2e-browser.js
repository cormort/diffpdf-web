// End-to-end browser verification script for DiffPDF Web.
// Usage:
//   1. python3 -m http.server 8899 --bind 127.0.0.1
//   2. ego-browser nodejs < tests/e2e-browser.js

const assert = (cond, msg) => {
  if (!cond) throw new Error("E2E ASSERTION FAILED: " + msg);
};

const task = await taskSpace("diffpdf-e2e-" + Date.now());
const page = task.page("p1");

await page.goto("http://127.0.0.1:8899/index.html");
await page.waitForLoadState("load");
await page.waitForTimeout(2000);

await page.evaluate(() => {
  window.__e2eErrors = [];
  window.addEventListener("error", (e) => window.__e2eErrors.push("ERR: " + e.message));
  window.addEventListener("unhandledrejection", (e) => window.__e2eErrors.push("REJ: " + String(e.reason)));
});

// T1: CDN libraries & SRI/CSP bootstrap
const libs = await page.evaluate(() => ({
  title: document.title,
  hasJsPDF: Boolean(window.jspdf?.jsPDF),
  hasXLSX: Boolean(window.XLSX),
  hasMammoth: Boolean(window.mammoth),
}));
assert(libs.hasJsPDF && libs.hasXLSX && libs.hasMammoth, "All CDN libraries must load cleanly under SRI/CSP");
console.log("PASS T1: Libraries loaded under SRI/CSP");

// T2: PDF Sample 1 (營運計畫) + lazy rendering + smart page alignment + filter chips + search
await page.click("loc=css:button.sample[data-files='original.pdf revised.pdf']");
await page.waitForTimeout(3000);
await page.click("loc=css:#go");
await page.waitForTimeout(4000);

const pdf1 = await page.evaluate(() => ({
  status: document.getElementById("status").textContent,
  sections: document.querySelectorAll("#out section.pair").length,
  chips: [...document.querySelectorAll("#filterBar .fchip")].map(b => b.textContent),
}));
assert(pdf1.status === "比對完成。", "PDF 1 status should complete");
assert(pdf1.sections === 2, "PDF 1 should detect 2 differing pages");
assert(pdf1.chips.length === 4, "Filter bar should have 4 chips (all/mod/ins/del)");

// Test filter chip & keyword search
await page.evaluate(() => {
  const insBtn = [...document.querySelectorAll("#filterBar .fchip")].find(b => b.textContent.startsWith("新增"));
  insBtn.click();
});
await page.waitForTimeout(200);
const filteredVisible = await page.evaluate(() =>
  [...document.querySelectorAll("#out .notes li[data-kind]")].filter(li => !li.hidden).length
);
assert(filteredVisible >= 1, "Filter chip should isolate matching notes");

// Reset filter to all & test keyword search
await page.evaluate(() => {
  document.querySelector("#filterBar .fchip").click();
  const s = document.getElementById("searchInput");
  s.value = "2,967,792";
  s.dispatchEvent(new Event("input"));
});
await page.waitForTimeout(200);
const searchVisible = await page.evaluate(() =>
  [...document.querySelectorAll("#out .notes li[data-kind]")].filter(li => !li.hidden).length
);
assert(searchVisible >= 1, "Keyword search should match 2,967,792");
await page.evaluate(() => {
  const s = document.getElementById("searchInput");
  s.value = "";
  s.dispatchEvent(new Event("input"));
});
console.log("PASS T2: PDF chars diff, filter chips, and keyword search");

// T3: Viewer (Side, Wipe, Overlay, Zoom, Next/Prev page, Sidebar, Close)
await page.click("loc=css:#out section.pair:first-of-type .sides figure:first-of-type canvas");
await page.waitForTimeout(800);
const v1 = await page.evaluate(() => ({
  open: document.getElementById("viewer").open,
  title: document.getElementById("vtitle").textContent,
  notes: document.querySelectorAll("#vsidebar .vnote-btn").length,
}));
assert(v1.open && v1.notes > 0, "Viewer must open with sidebar notes");

await page.click("loc=css:#vwipe");
await page.waitForTimeout(400);
assert(await page.evaluate(() => Boolean(document.querySelector(".wipe-stage"))), "Wipe slider stage must render");

await page.click("loc=css:#vover");
await page.waitForTimeout(1000);
assert(await page.evaluate(() => !document.getElementById("vlegend").hidden), "Overlay legend must show");

await page.click("loc=css:#zin");
assert(await page.evaluate(() => document.getElementById("zlabel").textContent === "150%"), "Zoom in to 150%");

await page.click("loc=css:#vnext");
await page.waitForTimeout(500);
assert(await page.evaluate(() => document.getElementById("vtitle").textContent.includes("2 / 2")), "Next page navigation");

await page.click("loc=css:#vclose");
await page.waitForTimeout(200);
assert(await page.evaluate(() => !document.getElementById("viewer").open), "Viewer must close");
console.log("PASS T3: Viewer side/wipe/overlay/zoom/pagination/sidebar");

// T4: PDF Appearance Mode + Pixel Tolerance Slider + Margins
await page.evaluate(() => {
  document.querySelector("input[name=mode][value=appearance]").click();
  const tol = document.getElementById("optTolerance");
  tol.value = "10";
  tol.dispatchEvent(new Event("input"));
});
await page.click("loc=css:#go");
await page.waitForTimeout(4500);
const appRes = await page.evaluate(() => ({
  status: document.getElementById("status").textContent,
  sections: document.querySelectorAll("#out section.pair").length,
  tolText: document.getElementById("tolVal").textContent,
}));
assert(appRes.status === "比對完成。" && appRes.sections > 0 && appRes.tolText === "10", "Appearance diff with tolerance should succeed");
await page.evaluate(() => {
  const s = document.getElementById("searchInput");
  s.value = "像素";
  s.dispatchEvent(new Event("input"));
});
const appSearchVisible = await page.evaluate(() =>
  [...document.querySelectorAll("#out section.pair")].filter(sec => !sec.hidden).length
);
assert(appSearchVisible > 0, "Searching '像素' in appearance mode must keep matching pages visible");
console.log("PASS T4: PDF appearance mode + tolerance slider + search");

// T5: PDF Combined Mode (綜合模式：文字有改 / 只有版面改 / 相同 + 分類篩選)
await page.evaluate(() => {
  document.querySelector("input[name=mode][value=combined]").click();
});
assert(await page.evaluate(() => !document.getElementById("tolRow").hidden), "Combined mode must keep pixel tolerance slider visible");
await page.click("loc=css:#go");
await page.waitForTimeout(4500);

const combRes = await page.evaluate(() => ({
  status: document.getElementById("status").textContent,
  total: document.getElementById("total").textContent,
  catBadges: [...document.querySelectorAll("#out .cat")].map(e => e.textContent),
  chips: [...document.querySelectorAll("#filterBar .fchip")].map(b => b.textContent),
}));
assert(combRes.status === "比對完成。", "Combined mode should complete");
assert(combRes.total.includes("文字有改") && combRes.total.includes("只有版面改") && combRes.total.includes("相同"), "Combined summary should list categories: " + combRes.total);
assert(combRes.catBadges.length >= 2, "Combined mode should render category badges");
assert(combRes.chips.some(c => c.startsWith("文字有改")) && combRes.chips.some(c => c.startsWith("只有版面改")), "Filter bar should include category chips");

// Click "只有版面改" chip -> text-only differing pages should be hidden, then click "文字有改" -> reappear
await page.evaluate(() => {
  const layoutChip = [...document.querySelectorAll("#filterBar .fchip")].find(b => b.textContent.startsWith("只有版面改"));
  layoutChip.click();
});
const layoutCount = await page.evaluate(() => [...document.querySelectorAll("#out section.pair")].filter(s => !s.hidden).length);
await page.evaluate(() => {
  const textChip = [...document.querySelectorAll("#filterBar .fchip")].find(b => b.textContent.startsWith("文字有改"));
  textChip.click();
});
const textCount = await page.evaluate(() => [...document.querySelectorAll("#out section.pair")].filter(s => !s.hidden).length);
assert(layoutCount === 0 && textCount === 2, `Category chip filter mismatch: layout=${layoutCount}, text=${textCount}`);

// Layout sample (版面調整): page 1 same, page 2 layout only, page 3 text changed
await page.click("loc=css:button.sample[data-files='layout-original.pdf layout-revised.pdf']");
await page.waitForTimeout(1500);
assert(await page.evaluate(() => document.querySelector("input[name=mode]:checked").value === "combined"), "Loading another PDF sample must keep combined mode");
await page.click("loc=css:#go");
await page.waitForTimeout(3000);
const layoutRes = await page.evaluate(() => {
  const visible = () => [...document.querySelectorAll("#out section.pair")].filter(s => !s.hidden).map(s => s.querySelector(".cat").textContent);
  const pick = (t) => [...document.querySelectorAll("#filterBar .fchip")].find(b => b.textContent.startsWith(t)).click();
  const all = visible();
  pick("只有版面改");
  const layout = visible();
  const note = [...document.querySelectorAll("#out section.pair")].find(s => !s.hidden)?.querySelector(".notes").textContent;
  pick("文字有改");
  return { status: document.getElementById("status").textContent, total: document.getElementById("total").textContent, all, layout, note, text: visible() };
});
assert(layoutRes.status === "比對完成。" && layoutRes.total === "3 組頁面：文字有改 1、只有版面改 1、相同 1", "Layout sample summary mismatch: " + layoutRes.total);
assert(layoutRes.all.length === 2 && layoutRes.layout.join() === "只有版面改" && layoutRes.text.join() === "文字有改", "Layout sample categories mismatch: " + JSON.stringify(layoutRes));
assert(/文字相同，只有版面不同：[\d,]+ 個像素不同/.test(layoutRes.note), "Layout-only page should report pixel difference: " + layoutRes.note);

// Scan sample (掃描文件): no text layer. Text mode must say so; combined mode: page 1 same, page 2 scan diff
await page.click("loc=css:button.sample[data-files='scan-original.pdf scan-revised.pdf']");
await page.waitForTimeout(1500);
await page.evaluate(() => document.querySelector("input[name=mode][value=chars]").click());
await page.click("loc=css:#go");
await page.waitForTimeout(2000);
const scanText = await page.evaluate(() => document.getElementById("out").textContent);
assert(scanText.includes("無法比對文字"), "Text mode on scans must explain there is no text: " + scanText);
await page.evaluate(() => document.querySelector("input[name=mode][value=combined]").click());
await page.click("loc=css:#go");
await page.waitForTimeout(3000);
const scanRes = await page.evaluate(() => {
  const chip = [...document.querySelectorAll("#filterBar .fchip")].find(b => b.textContent.startsWith("無文字頁版面不同"));
  chip?.click();
  const visible = [...document.querySelectorAll("#out section.pair")].filter(s => !s.hidden);
  return { total: document.getElementById("total").textContent, chip: chip?.textContent, cats: visible.map(s => s.querySelector(".cat").textContent), note: visible[0]?.querySelector(".notes").textContent };
});
assert(scanRes.total === "2 組頁面：文字有改 0、只有版面改 0、無文字頁版面不同 1、相同 1", "Scan sample summary mismatch: " + scanRes.total);
assert(scanRes.chip && scanRes.cats.join() === "無文字頁版面不同", "Scan sample category mismatch: " + JSON.stringify(scanRes));
assert(/抽不到文字（可能是掃描頁），版面[\d,]+ 個像素不同/.test(scanRes.note), "Scan page should report pixel difference: " + scanRes.note);
console.log("PASS T5: PDF combined mode + category badges & filter chips + layout-only page + scanned page");

// T6: Word Sample (合約條款) disables combined/appearance mode & toggles full text
await page.click("loc=css:button.sample[data-files='contract-original.docx contract-revised.docx']");
await page.waitForTimeout(1500);
const wordModeState = await page.evaluate(() => ({
  combinedDisabled: document.querySelector("input[name=mode][value=combined]").disabled,
  checkedMode: document.querySelector("input[name=mode]:checked").value,
}));
assert(wordModeState.combinedDisabled && wordModeState.checkedMode === "chars", "Word files must disable combined mode and revert to chars");
await page.click("loc=css:#go");
await page.waitForTimeout(1200);
const wordRes = await page.evaluate(() => ({
  status: document.getElementById("status").textContent,
  rows: document.querySelectorAll(".doc-row").length,
  total: document.getElementById("total").textContent,
}));
assert(wordRes.status === "比對完成。" && wordRes.rows > 0, "Word diff must render");
await page.evaluate(() => document.querySelector(".filter-btn")?.click());
await page.waitForTimeout(200);
const wordFullRows = await page.evaluate(() => document.querySelectorAll(".doc-row").length);
assert(wordFullRows >= wordRes.rows, "Toggle full text should show >= diff rows");
console.log("PASS T6: Word diff + PDF-only mode auto-disable + full-text toggle");

// T6: Excel Sample (部門預算) + Formula & NumFormat options + Swap & Clear slot
await page.click("loc=css:button.sample[data-files='budget-original.xlsx budget-revised.xlsx']");
await page.waitForTimeout(1500);
await page.click("loc=css:#go");
await page.waitForTimeout(1200);
const excelRes = await page.evaluate(() => ({
  sheets: document.querySelectorAll("#out section.pair").length,
  modCells: document.querySelectorAll(".sheet-diff td.cell-mod").length,
}));
assert(excelRes.sheets === 2 && excelRes.modCells > 0, "Excel diff must highlight modified cells across 2 sheets");

// Test all 4 exports (XLSX, CSV, HTML, PDF) without errors
const exportInfo = await page.evaluate(async () => {
  const origClick = HTMLAnchorElement.prototype.click;
  const origJsPDF = window.jspdf.jsPDF;
  const downloaded = [];
  HTMLAnchorElement.prototype.click = function () { downloaded.push(this.download); };
  window.jspdf.jsPDF = function (...args) {
    const inst = new origJsPDF(...args);
    inst.save = (name) => {
      if (inst.getNumberOfPages() >= 1) downloaded.push(name);
    };
    return inst;
  };
  try {
    document.getElementById("xlsx").click();
    document.getElementById("csv").click();
    document.getElementById("htmlExp").click();
    document.getElementById("save").click();
    for (let i = 0; i < 40 && document.getElementById("save").disabled; i++) {
      await new Promise(r => setTimeout(r, 100));
    }
    await new Promise(r => setTimeout(r, 100));
  } finally {
    HTMLAnchorElement.prototype.click = origClick;
    window.jspdf.jsPDF = origJsPDF;
  }
  return { downloaded, status: document.getElementById("status").textContent };
});
const exportNames = exportInfo.downloaded;
assert(exportNames.includes("diffpdf-差異報告.xlsx"), "XLSX export must succeed: " + JSON.stringify(exportInfo));
assert(exportNames.includes("diffpdf-差異清單.csv"), "CSV export must succeed: " + JSON.stringify(exportInfo));
assert(exportNames.includes("diffpdf-差異報告.html"), "HTML export must succeed: " + JSON.stringify(exportInfo));
assert(exportNames.includes("diff-result.pdf"), "PDF export must succeed: " + JSON.stringify(exportInfo));
console.log("PASS T7: Excel diff + all 4 exports (XLSX/CSV/HTML/PDF)");

// T7: Swap & Clear slot buttons
const beforeSwap = await page.evaluate(() => [
  document.querySelector("#slot1 .name").textContent,
  document.querySelector("#slot2 .name").textContent,
]);
await page.click("loc=css:#swap");
await page.waitForTimeout(600);
const afterSwap = await page.evaluate(() => [
  document.querySelector("#slot1 .name").textContent,
  document.querySelector("#slot2 .name").textContent,
]);
assert(beforeSwap[0] === afterSwap[1] && beforeSwap[1] === afterSwap[0], "Swap button must swap slot 1 and slot 2 files");

await page.click("loc=css:#clear1");
await page.waitForTimeout(200);
assert(await page.evaluate(() => !document.getElementById("slot1").classList.contains("filled")), "Clear button must empty slot 1");
console.log("PASS T8: Swap and Clear slot controls");

// T8: Paste Text Mode + English/CJK spacing + ignoreCase/ignorePunct + Expandable skip + Clear paste
await page.click("loc=css:#tabPaste");
await page.waitForTimeout(200);
const longIdentical = Array.from({ length: 8 }, (_, i) => `相同段落 ${i + 1}`).join("\n");
await page.fill("loc=css:#paste1", `Total cost is 100 USD 合計\n${longIdentical}\nHello, World!`);
await page.fill("loc=css:#paste2", `Total cost is 200 USD 合計\n${longIdentical}\nhello world`);
await page.click("loc=css:#go");
await page.waitForTimeout(800);

const pasteRes = await page.evaluate(() => {
  const cells = [...document.querySelectorAll(".doc-row.is-mod .doc-cell")];
  return {
    leftText: cells[0]?.querySelector("p")?.textContent,
    rightText: cells[1]?.querySelector("p")?.textContent,
    skipBtns: document.querySelectorAll(".doc-skip-btn").length,
    rowsBefore: document.querySelectorAll(".doc-row").length,
  };
});
assert(pasteRes.leftText === "Total cost is 100 USD 合計", "English+CJK spacing must be preserved");
assert(pasteRes.rightText === "Total cost is 200 USD 合計", "English+CJK spacing must be preserved");
assert(pasteRes.skipBtns >= 1, "Skipped identical paragraphs button must appear");

// Click skipped section to expand in place
await page.evaluate(() => document.querySelector(".doc-skip-btn").click());
await page.waitForTimeout(200);
const rowsAfterExpand = await page.evaluate(() => document.querySelectorAll(".doc-row").length);
assert(rowsAfterExpand > pasteRes.rowsBefore, "Clicking skip button must expand skipped rows in place");

// Enable ignoreCase + ignorePunct -> "Hello, World!" vs "hello world" becomes identical
await page.evaluate(() => {
  document.getElementById("optIgnoreCase").checked = true;
  document.getElementById("optIgnorePunct").checked = true;
});
await page.click("loc=css:#go");
await page.waitForTimeout(600);
const optRes = await page.evaluate(() => document.getElementById("total").textContent);
assert(optRes === "共發現 1 處差異", `Expected 1 diff with ignoreCase+ignorePunct, got: ${optRes}`);

await page.click("loc=css:#pasteClear");
assert(await page.evaluate(() => document.getElementById("paste1").value === ""), "Paste clear must empty textareas");
console.log("PASS T9: Paste text mode, spacing, in-place skip expand, ignoreCase/ignorePunct");

const errors = await page.evaluate(() => window.__e2eErrors);
assert(errors.length === 0, "Zero runtime/console errors expected, got: " + JSON.stringify(errors));
console.log("ALL 9 E2E SCENARIOS PASSED WITH 0 ERRORS!");

await task.finish({ keep: "all" });
