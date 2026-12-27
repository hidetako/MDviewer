// 本物の MdViewer.exe を Windows で起動し、ファイルの読み書きとダイアログまで通しで確かめる (CI 用)。
//   準備: npm install --no-save playwright-core@1.56.1
//   実行: node tests/windows-smoke.mjs <MdViewer.exe> <結果を置くフォルダ>
//   WebView2 に --remote-debugging-port=9333 を渡しておくこと (build.yml の smoke-windows を参照)
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const exe = path.resolve(process.argv[2]);
const out = path.resolve(process.argv[3] || "smoke-out");
const here = path.dirname(fileURLToPath(import.meta.url));
fs.mkdirSync(out, { recursive: true });

const sjis = new TextDecoder("shift_jis", { fatal: true });
const utf8 = new TextDecoder("utf-8", { fatal: true });
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
const PNG2 = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAIAAAB7QOjdAAAADUlEQVR4nGPgzLwFRAAHeQKZUUilqwAAAABJRU5ErkJggg==", "base64"); // 幅 2
// 「表題」「本文」 (Shift_JIS)
const SJIS_DOC = Buffer.from([0x23, 0x20, 0x95, 0x5c, 0x91, 0xe8, 0x0d, 0x0a, 0x0d, 0x0a, 0x96, 0x7b, 0x95, 0xb6, 0x0d, 0x0a]);

const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "mdv-")));
const work = path.join(root, "作業 フォルダ #1", "docs");
fs.mkdirSync(work, { recursive: true });
fs.mkdirSync(path.join(work, "..", "img"));
fs.writeFileSync(path.join(work, "..", "img", "図 1.png"), PNG);
const file = (name, data) => { const p = path.join(work, name); fs.writeFileSync(p, data); return p; };
const settings = () => JSON.parse(fs.readFileSync(path.join(process.env.APPDATA, "MdViewer", "settings.json"), "utf8"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, what, ms = 20000) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    try { const v = await fn(); if (v) return v; } catch (e) { last = e; }
    await sleep(150);
  }
  throw new Error(`時間切れ: ${what}${last ? " / " + last.message : ""}`);
}

const PORT = 9333;
async function attach() {
  const browser = await until(() => chromium.connectOverCDP(`http://127.0.0.1:${PORT}`), "WebView2 への接続", 60000);
  const page = await until(() => browser.contexts()[0].pages().find((p) => p.url().includes("app.mdviewer")), "画面の読み込み");
  await page.waitForFunction(() => document.querySelector("#btn-toc").classList.contains("active"));
  return page;
}
async function launch(...args) {
  const proc = spawn(exe, ["--no-update-check", ...args]);
  proc.exited = new Promise((r) => proc.on("exit", (code) => { console.log(`(終了 code=${code})`); r(); }));
  return { proc, page: await attach() };
}
function pressDialog(proc, button) {
  const r = spawnSync("powershell", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", path.join(here, "windows-dialog.ps1"), "-ProcessId", proc.pid, "-Button", button], { encoding: "utf8" });
  if (r.status !== 0) throw new Error("ダイアログ: " + r.stdout + r.stderr);
  return r.stdout.trim();
}
const closeWindow = (proc) => spawnSync("powershell", ["-NoProfile", "-Command", `(Get-Process -Id ${proc.pid}).CloseMainWindow()`]);
const windowTitle = (proc) => spawnSync("powershell", ["-NoProfile", "-Command", `[Console]::OutputEncoding=[Text.Encoding]::UTF8; (Get-Process -Id ${proc.pid}).MainWindowTitle`], { encoding: "utf8" }).stdout.trim();
async function typeAtEnd(page, text) {
  await page.focus("#editor-text");
  await page.keyboard.press("Control+End");
  await page.keyboard.insertText(text);
}
const saved = (page) => page.waitForFunction(() => !document.querySelector("#file-label").classList.contains("dirty"));

let step = "";
const ok = (s) => { console.log("ok  " + s); };
let current;
try {
  const doc = file("記録.md", SJIS_DOC);
  current = await launch(doc);
  let { proc, page } = current;

  step = "Shift_JIS の文書を開く";
  await page.waitForFunction(() => document.querySelector("#doc h1")?.textContent === "表題");
  assert.equal(windowTitle(proc), "記録.md — MD Viewer");
  ok(step);

  step = "編集して保存しても、文字コードと改行を保つ";
  await page.keyboard.press("Control+e");
  await typeAtEnd(page, "追記\n");
  await page.keyboard.press("Control+s");
  await saved(page);
  assert.equal(sjis.decode(fs.readFileSync(doc)), "# 表題\r\n\r\n本文\r\n追記\r\n");
  assert.deepEqual(fs.readdirSync(work).filter((n) => n.includes("tmp")), []);
  ok(step);

  step = "自分の保存では再読み込みしない";
  await sleep(1500);
  assert.doesNotMatch(await page.textContent("#toast"), /再読み込み/);
  ok(step);

  step = "Shift_JIS に無い文字は、確認のうえ UTF-8 で保存する";
  await typeAtEnd(page, "𠮷野家😀\n");
  await page.keyboard.press("Control+s");
  assert.match(pressDialog(proc, 1), /UTF-8/);
  await saved(page);
  assert.equal(utf8.decode(fs.readFileSync(doc)), "# 表題\r\n\r\n本文\r\n追記\r\n𠮷野家😀\r\n");
  ok(step);

  step = "他のアプリの変更を自動で読み直す";
  fs.writeFileSync(doc, "# 外部で変更\n\n![図](../img/図%201.png)\n\n<img src=\"../img/図 1.png\">\n");
  await page.waitForFunction(() => document.querySelector("#doc h1")?.textContent === "外部で変更");
  ok(step);

  step = "上の階層の画像が出る (日本語・空白・# を含むパス)";
  await page.waitForFunction(() => { const i = [...document.querySelectorAll("#doc img")]; return i.length === 2 && i.every((x) => x.complete && x.naturalWidth === 1); });
  ok(step);

  step = "画像を差し替えて読み直すと、新しい画像が出る。画像以外は渡さない";
  fs.writeFileSync(path.join(work, "..", "img", "図 1.png"), PNG2);
  await page.keyboard.press("F5");
  await page.waitForFunction(() => document.querySelector("#doc img")?.naturalWidth === 2);
  const probe = await page.evaluate(() => new Promise((r) => { const i = new Image(); i.onload = () => r("load"); i.onerror = () => r("error"); i.src = document.querySelector("#doc img").src.replace(/img\/.*/, "docs/%E8%A8%98%E9%8C%B2.md"); }));
  assert.equal(probe, "error");
  ok(step);

  step = "編集中に外部で変更されたら、上書き前に確かめる";
  await typeAtEnd(page, "手元の変更\n");
  fs.writeFileSync(doc, "# 別の人の変更\n");
  await sleep(800);
  await page.keyboard.press("Control+s");
  assert.match(pressDialog(proc, 2), /変更されています/);
  assert.equal(fs.readFileSync(doc, "utf8"), "# 別の人の変更\n");
  assert.match(await page.$eval("#editor-text", (t) => t.value), /手元の変更/);
  ok(step);

  step = "未保存のままドロップすると確認し、「いいえ」で開く";
  const other = file("二つ目.md", "# 二つ目\n");
  const cdp = await page.context().newCDPSession(page);
  const data = { items: [], files: [other], dragOperationsMask: 1 };
  for (const type of ["dragEnter", "dragOver", "drop"]) await cdp.send("Input.dispatchDragEvent", { type, x: 500, y: 300, data });
  assert.match(pressDialog(proc, 7), /保存しますか/);
  await page.waitForFunction(() => document.querySelector("#doc h1")?.textContent === "二つ目");
  ok(step);

  step = "PDF に書き出す (画面はダークのまま、紙は白地)";
  fs.copyFileSync(path.join(here, "..", "samples", "sample.md"), other);
  await page.waitForFunction(() => document.querySelectorAll("#doc pre.mermaid svg").length === 2);
  await page.click("#btn-theme");
  await page.click("#btn-pdf");
  pressDialog(proc, 1);
  const pdf = path.join(work, "二つ目.pdf");
  await until(() => fs.existsSync(pdf) && fs.statSync(pdf).size > 5000, "PDF の作成");
  await page.waitForFunction(() => document.body.getAttribute("data-theme") === "dark");
  fs.copyFileSync(pdf, path.join(out, "export.pdf"));
  await page.screenshot({ path: path.join(out, "dark-edit.png") });
  await page.click("#btn-theme");
  await page.keyboard.press("Control+e");
  await page.screenshot({ path: path.join(out, "light-view.png") });
  ok(step);

  step = "プレビューのスクロールに編集欄が追従し、連動の入切と幅を覚える";
  await page.keyboard.press("Control+e");
  const area = await page.locator("#content").boundingBox();
  await page.mouse.move(area.x + area.width / 2, area.y + area.height / 2);
  await page.mouse.wheel(0, 900);
  await page.waitForFunction(() => document.querySelector("#editor-text").scrollTop > 200);
  await page.click("#btn-sync");
  await until(() => settings().syncScroll === false, "連動の設定の保存");
  const grip = await page.locator("#split-toc").boundingBox();
  await page.mouse.move(grip.x + 3, grip.y + 200);
  await page.mouse.down();
  await page.mouse.move(grip.x - 57, grip.y + 200, { steps: 4 });
  await page.mouse.up();
  await until(() => settings().tocWidth === 200, "目次の幅の保存");
  await page.keyboard.press("Control+e");
  ok(step);

  step = "設定と履歴は、別のウィンドウの分を消さない";
  const third = file("三つ目.md", "# 三つ目\n");
  const second = spawn(exe, ["--no-update-check", third]);
  await until(() => settings().recent[0] === third, "2 つ目のウィンドウの履歴");
  await page.click("#btn-zoom-in");
  await until(() => settings().zoom === 1.1, "文字サイズの保存");
  assert.deepEqual(settings().recent.slice(0, 3), [third, other, doc]);
  second.kill();
  ok(step);

  step = "未保存で閉じると確認し、「はい」で保存して終わる";
  await page.keyboard.press("Control+e");
  await typeAtEnd(page, "\n最後の一行");
  closeWindow(proc);
  assert.match(pressDialog(proc, 6), /保存しますか/);
  await Promise.race([proc.exited, sleep(15000).then(() => { throw new Error("終了しません"); })]);
  assert.match(fs.readFileSync(other, "utf8"), /最後の一行$/);
  assert.deepEqual(settings().recent.slice(0, 3), [other, third, doc]); // 保存した文書が先頭。別の窓の分も残る
  ok(step);

  step = "次に起動したとき、前回の幅と連動の設定で始まる";
  assert.equal(settings().tocWidth, 200);
  current = await launch(other);
  await current.page.waitForFunction(() => document.querySelector("#toc").getBoundingClientRect().width === 200 && !document.querySelector("#btn-sync").classList.contains("active"));
  closeWindow(current.proc);
  await Promise.race([current.proc.exited, sleep(15000).then(() => { throw new Error("終了しません"); })]);
  ok(step);

  step = "テキストでないファイルは開かずに知らせる";
  current = await launch(file("画像.md", Buffer.concat([PNG, Buffer.alloc(8)])));
  await current.page.waitForFunction(() => /テキストファイルではない/.test(document.querySelector("#doc").textContent));
  ok(step);
  current.proc.kill();
} catch (e) {
  console.error(`NG  ${step}\n`, e);
  try { await current?.page.screenshot({ path: path.join(out, "failure.png") }); } catch { /* 画面が無い */ }
  // 原因を追えるように、画面全体と関係するプロセスを残す
  console.error(spawnSync("powershell", ["-NoProfile", "-Command", `
    [Console]::OutputEncoding = [Text.Encoding]::UTF8
    Get-CimInstance Win32_Process | Where-Object { $_.Name -match 'MdViewer|msedgewebview2' } | ForEach-Object { "$($_.ProcessId) $($_.CommandLine)" }
    Get-Process MdViewer -ErrorAction SilentlyContinue | ForEach-Object { "window: '$($_.MainWindowTitle)' responding=$($_.Responding)" }
    Add-Type -AssemblyName System.Windows.Forms, System.Drawing
    $b = [System.Windows.Forms.SystemInformation]::VirtualScreen
    $i = New-Object System.Drawing.Bitmap $b.Width, $b.Height
    [System.Drawing.Graphics]::FromImage($i).CopyFromScreen($b.Location, [System.Drawing.Point]::Empty, $b.Size)
    $i.Save('${path.join(out, "failure-desktop.png")}')`], { encoding: "utf8" }).output.join("\n"));
  spawnSync("taskkill", ["/F", "/T", "/IM", path.basename(exe)]);
  process.exit(1);
}
process.exit(0);
