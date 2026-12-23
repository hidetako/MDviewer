// 画面 (Assets/) の操作テスト。ホスト (C#) は差し替え、実物の Chromium で動かす。
//   準備: npm install --no-save playwright-core@1.56.1
//   実行: node --test tests/ui.test.mjs
//     UI_BROWSER_CHANNEL=chrome … 入っている Chrome を使う / PLAYWRIGHT_MODULE=… playwright の場所を指定する
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const assets = process.env.UI_ASSETS || path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "MdViewer", "Assets");
const mime = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css" };
let server, browser, origin;

before(async () => {
  const mod = await import(process.env.PLAYWRIGHT_MODULE || "playwright-core");
  const { chromium } = mod.default || mod;
  server = http.createServer((req, res) => {
    const p = path.join(assets, decodeURIComponent(new URL(req.url, "http://x").pathname));
    if (!p.startsWith(assets) || !fs.existsSync(p) || fs.statSync(p).isDirectory()) return res.writeHead(404).end();
    res.writeHead(200, { "content-type": mime[path.extname(p)] || "application/octet-stream" });
    fs.createReadStream(p).pipe(res);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  origin = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch({ channel: process.env.UI_BROWSER_CHANNEL || undefined });
});
after(async () => {
  await browser?.close();
  server?.close();
});

async function open(text, { edit = false, theme = "light", recent = [], width = 1280, height = 700, base = "docs/", load = true } = {}) {
  const page = await browser.newPage({ viewport: { width, height } });
  page.errors = [];
  page.on("pageerror", (e) => page.errors.push(e.message));
  await page.addInitScript(() => {
    const listeners = [];
    window.sent = [];
    window.chrome = window.chrome || {};
    window.chrome.webview = {
      postMessage: (s) => window.sent.push(JSON.parse(s)),
      postMessageWithAdditionalObjects: (s, files) => window.sent.push({ ...JSON.parse(s), files: [...files].map((f) => f.name) }),
      addEventListener: (t, fn) => listeners.push(fn),
    };
    window.emit = (m) => listeners.forEach((fn) => fn({ data: m }));
  });
  await page.goto(`${origin}/index.html`);
  await page.evaluate((s) => window.emit({ type: "init", version: "t", settings: s }), { theme, zoom: 1, tocVisible: true, updateCheck: true, recent });
  if (load) {
    await page.evaluate((m) => window.emit(m), { type: "load", path: "C:\\work\\docs\\a.md", name: "a.md", dir: "C:\\work\\docs", base, text, encoding: "UTF-8", edit });
  }
  return page;
}
const sent = (page, type) => page.evaluate((t) => window.sent.filter((m) => m.type === t), type);
const editor = (page) => page.$eval("#editor-text", (t) => t.value);
const settle = (page, ms = 350) => page.waitForTimeout(ms);
const hits = (page) => page.evaluate(() => [...(CSS.highlights.get("find") || [])].map((r) => r.toString()));

test("CRLF の文書: 編集して元に戻せば未保存の印が消える", async () => {
  const page = await open("a\r\nb\r\n", { edit: true });
  await page.focus("#editor-text");
  await page.keyboard.press("Control+End");
  await page.keyboard.type("x");
  await page.keyboard.press("Backspace");
  assert.deepEqual((await sent(page, "dirty")).map((m) => m.dirty), [true, false]);
  await page.close();
});

test("未保存の印は、描画を待たず入力と同時に付く", async () => {
  const page = await open("a", { edit: true });
  await page.focus("#editor-text");
  await page.keyboard.type("x");
  assert.equal((await sent(page, "dirty")).length, 1);
  await page.close();
});

test("複数行を選んで Tab / Shift+Tab: 字下げして、Ctrl+Z で戻せる", async () => {
  const page = await open("one\ntwo\n\nthree", { edit: true });
  await page.focus("#editor-text");
  await page.keyboard.press("Control+a");
  await page.keyboard.press("Tab");
  assert.equal(await editor(page), "  one\n  two\n\n  three");
  await page.keyboard.press("Shift+Tab");
  assert.equal(await editor(page), "one\ntwo\n\nthree");
  await page.keyboard.press("Control+z");
  await page.keyboard.press("Control+z");
  assert.equal(await editor(page), "one\ntwo\n\nthree");
  await page.close();
});

test("箇条書きで Enter: 続きが出て、空の項目で終わる", async () => {
  const cases = [
    ["- a", "- a\n- b\n"],
    ["  9. a", "  9. a\n  10. b\n"],
    ["- [x] a", "- [x] a\n- [ ] b\n"],
    ["```\n- a", "```\n- a\nb\n\n"],
  ];
  for (const [input, expected] of cases) {
    const page = await open(input, { edit: true });
    await page.focus("#editor-text");
    await page.keyboard.press("Control+End");
    await page.keyboard.press("Enter");
    await page.keyboard.type("b");
    await page.keyboard.press("Enter");
    await page.keyboard.press("Enter");
    assert.equal(await editor(page), expected);
    await page.close();
  }
});

test("日本語変換の確定 Enter では箇条書きを足さない", async () => {
  const page = await open("- あ", { edit: true });
  await page.focus("#editor-text");
  await page.keyboard.press("Control+End");
  const prevented = await page.$eval("#editor-text", (t) => {
    const ev = new KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true, cancelable: true });
    t.dispatchEvent(ev);
    return ev.defaultPrevented;
  });
  assert.equal(prevented, false);
  assert.equal(await editor(page), "- あ");
  await page.close();
});

test("保存中に書き足した分は未保存のまま残る", async () => {
  const page = await open("a", { edit: true });
  await page.focus("#editor-text");
  await page.keyboard.press("Control+End");
  await page.keyboard.type("b");
  await page.keyboard.press("Control+s");
  assert.equal((await sent(page, "save"))[0].text, "ab");
  await page.keyboard.type("c");
  await page.evaluate(() => window.emit({ type: "saved", path: "C:\\work\\docs\\a.md", name: "a.md", base: "docs/", encoding: "UTF-8" }));
  assert.equal((await sent(page, "dirty")).at(-1).dirty, true);
  assert.match(await page.textContent("#file-label"), /\* /);
  await page.close();
});

test("変更がなければ上書き保存しない / 文書がなければ保存ダイアログを出さない", async () => {
  const page = await open("a");
  await page.keyboard.press("Control+s");
  assert.equal((await sent(page, "save")).length, 0);
  await page.close();
  const empty = await open("", { load: false });
  await empty.keyboard.press("Control+s");
  assert.equal((await sent(empty, "save")).length, 0);
  await empty.close();
});

test("アプリの部品と同じ名前の見出しがあっても混ざらない", async () => {
  const page = await open("# Toast\n\n# Content\n\n[移動](#toc)\n\n" + "x\n\n".repeat(60) + "# TOC\n\n" + "y\n\n".repeat(60));
  await page.evaluate(() => window.emit({ type: "toast", message: "お知らせ" }));
  assert.equal(await page.textContent("#doc h1"), "Toast");
  await page.click("#doc a");
  assert.ok((await page.$eval("#content", (c) => c.scrollTop)) > 500);
  await page.close();
});

test("HTML で書かれた画像とリンクも、Markdown 記法と同じに扱う", async () => {
  const page = await open('<p><img src="img/a.png"> <a href="b.md">b</a> <a href="https://example.com/">外</a></p>\n\n![c](../img/c.png)');
  assert.deepEqual(await page.$$eval("#doc img", (i) => i.map((x) => x.src)), ["https://doc.mdviewer/docs/img/a.png?v=1", "https://doc.mdviewer/img/c.png?v=1"]);
  await page.click("#doc a >> nth=0");
  await page.click("#doc a >> nth=1");
  assert.equal((await sent(page, "openRelative"))[0].href, "b.md");
  assert.equal((await sent(page, "openExternal"))[0].url, "https://example.com/");
  assert.equal(page.url(), `${origin}/index.html`);
  await page.close();
});

test("スクリプトは実行されない", async () => {
  const page = await open('<script>window.bad=1</script><img src="x" onerror="window.bad=1"><a href="javascript:window.bad=1">x</a><form action="/x"><button>送信</button></form>');
  await settle(page);
  assert.equal(await page.evaluate(() => window.bad), undefined);
  assert.equal(await page.$("#doc form"), null);
  await page.close();
});

test("検索: 太字をまたぐ語も見つけ、図の文字を壊さない", async () => {
  const page = await open("高**ストレス**者\n\n```mermaid\nsequenceDiagram\n 従業員->>産業医: 高ストレス面接\n```\n");
  await page.waitForSelector("#doc svg");
  const before = await page.$eval("#doc svg", (s) => s.outerHTML);
  await page.keyboard.press("Control+f");
  await page.fill("#find-input", "高ストレス");
  await settle(page);
  assert.deepEqual(await hits(page), ["高ストレス", "高ストレス"]);
  assert.equal(await page.$eval("#doc svg", (s) => s.outerHTML), before);
  await page.keyboard.press("Escape");
  assert.deepEqual(await hits(page), []);
  await page.close();
});

test("検索したまま編集しても先頭へ飛ばず、件数は追従する", async () => {
  const page = await open(Array.from({ length: 80 }, (_, i) => `段落${i} 検索語`).join("\n\n"), { edit: true });
  await page.keyboard.press("Control+f");
  await page.fill("#find-input", "検索語");
  await settle(page);
  await page.$eval("#editor-text", (t) => { t.focus(); const p = t.value.indexOf("段落60"); t.setSelectionRange(p, p); });
  await page.keyboard.type("検索語");
  await settle(page, 600);
  const visible = await page.evaluate(() => {
    const box = document.querySelector("#content").getBoundingClientRect();
    const p = [...document.querySelectorAll("#doc p")].find((x) => x.textContent.includes("段落60")).getBoundingClientRect();
    return p.top >= box.top && p.bottom <= box.bottom;
  });
  assert.ok(visible, "書き足した段落が見えている");
  assert.match(await page.textContent("#find-count"), /\/ 81 件/);
  await page.close();
});

test("図の途中まで書いた状態でも、前の図と誤りの知らせを出す", async () => {
  const src = "```mermaid\nflowchart LR\n A-->B\n```\n";
  const page = await open(src, { edit: true });
  await page.waitForSelector("#doc svg");
  await page.$eval("#editor-text", (t) => { t.focus(); const p = t.value.indexOf("B") + 1; t.setSelectionRange(p, p); });
  await page.keyboard.type("-->[[");
  await page.waitForSelector("#doc .diagram-error");
  assert.ok(await page.$("#doc pre.mermaid svg"));
  assert.equal(await page.$$eval("body > div[id^=dmermaid]", (n) => n.length), 0);
  await page.close();
});

test("編集欄をスクロールすると、プレビューが同じ場所を映す", async () => {
  const text = Array.from({ length: 60 }, (_, i) => `## 節${i}\n\n` + "長い文章。".repeat((i % 7) * 12 + 1)).join("\n\n");
  const page = await open(text, { edit: true });
  await settle(page);
  await page.$eval("#editor-text", (t) => { t.scrollTop = t.scrollHeight * 0.5; });
  await settle(page);
  const [inEditor, inPreview] = await page.evaluate(() => {
    const ta = document.querySelector("#editor-text"), mirror = document.querySelector("#editor-mirror");
    mirror.style.width = ta.clientWidth + "px";
    const lines = ta.value.split("\n");
    mirror.innerHTML = "";
    let shown = "";
    for (const l of lines) {
      const d = document.createElement("div");
      d.textContent = l || "\u200b";
      mirror.appendChild(d);
      if (d.offsetTop <= ta.scrollTop + 20 && l.startsWith("## ")) shown = l.slice(3);
    }
    mirror.innerHTML = "";
    const top = document.querySelector("#content").getBoundingClientRect().top;
    const hs = [...document.querySelectorAll("#doc h2")].filter((h) => h.getBoundingClientRect().top <= top + 24);
    return [shown, hs.at(-1).textContent];
  });
  assert.equal(inPreview, inEditor);
  await page.close();
});

test("編集モードの切り替えで、読んでいた場所を保つ", async () => {
  const page = await open(Array.from({ length: 80 }, (_, i) => `## 節${i}\n\n本文`).join("\n\n"));
  const topHeading = () => page.evaluate(() => {
    const top = document.querySelector("#content").getBoundingClientRect().top;
    return [...document.querySelectorAll("#doc h2")].filter((h) => h.getBoundingClientRect().top <= top + 24).at(-1).textContent;
  });
  await page.click("#toc a >> nth=50");
  assert.equal(await topHeading(), "節50");
  await page.keyboard.press("Control+e");
  await settle(page);
  assert.equal(await topHeading(), "節50");
  await page.keyboard.press("Control+e");
  await settle(page);
  assert.equal(await topHeading(), "節50");
  await page.close();
});

test("ダークテーマでも印刷・PDF は白地。終わればダークに戻る", async () => {
  const page = await open("本文\n\n```mermaid\nflowchart LR\n A-->B\n```\n", { theme: "dark" });
  await page.waitForSelector("#doc svg");
  await page.evaluate(() => window.emit({ type: "preparePdf" }));
  await page.waitForFunction(() => window.sent.some((m) => m.type === "pdfReady"));
  assert.equal(await page.getAttribute("body", "data-theme"), "light");
  await page.evaluate(() => window.emit({ type: "printDone" }));
  assert.equal(await page.getAttribute("body", "data-theme"), "dark");
  assert.equal((await sent(page, "settings")).length, 0);
  await page.close();
});

test("設定は変えた項目だけを送る", async () => {
  const page = await open("a");
  await page.click("#btn-theme");
  assert.deepEqual((await sent(page, "settings"))[0].settings, { theme: "dark" });
  await page.close();
});

test("ファイルのドロップはホストへ渡し、文字のドラッグは邪魔しない", async () => {
  const page = await open("a", { edit: true });
  const [textPrevented, overlay] = await page.evaluate(() => {
    const fire = (type, dt) => {
      const ev = new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: dt });
      document.querySelector("#editor-text").dispatchEvent(ev);
      return ev.defaultPrevented;
    };
    const t = new DataTransfer();
    t.setData("text/plain", "x");
    const prevented = fire("drop", t);
    const f = new DataTransfer();
    f.items.add(new File(["# b"], "b.md"));
    fire("dragenter", f);
    const shown = !document.querySelector("#drop-overlay").hidden;
    fire("drop", f);
    return [prevented, shown];
  });
  assert.equal(textPrevented, false);
  assert.equal(overlay, true);
  assert.deepEqual((await sent(page, "drop"))[0].files, ["b.md"]);
  await page.close();
});

test("開いている文書は、別のファイルを開けなくても消えない", async () => {
  const page = await open("本文");
  await page.evaluate(() => window.emit({ type: "error", message: "ファイルが見つかりません" }));
  assert.match(await page.textContent("#doc"), /本文/);
  assert.match(await page.textContent("#toast"), /見つかりません/);
  await page.close();
});

test("HTML のコピーには、画面用の属性や内部の URL を含めない", async () => {
  const page = await open("# 見出し\n\n![a](img/a.png) [b](b.md)");
  await page.evaluate(() => { navigator.clipboard.writeText = (t) => { window.copied = t; return Promise.resolve(); }; });
  await page.click("#btn-more");
  await page.click('button[data-action="copy-html"]');
  assert.equal((await page.evaluate(() => window.copied)).trim(), '<h1 id="見出し">見出し</h1>\n<p><img src="img/a.png" alt="a"> <a href="b.md">b</a></p>');
  await page.close();
});

test("起動画面に最近のファイルが並び、そこから開ける", async () => {
  const page = await open("", { load: false, recent: ["C:\\資料\\議事録.md"] });
  assert.equal(await page.textContent("#start-recent .recent-name"), "議事録.md");
  await page.click("#start-recent button");
  assert.equal((await sent(page, "openPath"))[0].path, "C:\\資料\\議事録.md");
  await page.close();
});

test("狭い窓でもツールバーのボタンがすべて画面内にある", async () => {
  for (const width of [480, 760, 1100]) {
    const page = await open("a", { width });
    const right = await page.$$eval("#toolbar button:not(.menu button)", (b) => Math.max(...b.map((x) => x.getBoundingClientRect().right)));
    assert.ok(right <= width, `幅 ${width}: 右端 ${right}`);
    if (width === 1100) assert.ok((await page.$eval("#toolbar", (t) => t.clientHeight)) < 50, "1 段に収まる");
    await page.close();
  }
});

test("更新に失敗しても、その場で再試行できる", async () => {
  const page = await open("a");
  await page.evaluate(() => window.emit({ type: "update", tag: "v9.0.0", version: "9.0.0", current: "t", size: 1 }));
  await page.click("#update-apply");
  await page.evaluate(() => window.emit({ type: "updateFailed", message: "通信エラー" }));
  assert.ok(await page.isVisible("#update-apply"));
  await page.close();
});

test("サンプル文書を開いてもスクリプトの誤りが出ない", async () => {
  const sample = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "samples", "sample.md"), "utf8");
  const page = await open(sample, { edit: true });
  await page.waitForFunction(() => document.querySelectorAll("#doc pre.mermaid svg").length === 2);
  await page.keyboard.press("Control+d");
  await page.keyboard.press("Control+e");
  await settle(page, 800);
  assert.deepEqual(page.errors, []);
  await page.close();
});
