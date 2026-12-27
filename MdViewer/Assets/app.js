/*
 * app.js — WebView2 側の UI ロジック。
 *
 * ホスト (C#) との通信:
 *   Web → Host : window.chrome.webview.postMessage(JSON 文字列)
 *   Host → Web : window.chrome.webview.addEventListener("message", e => e.data)
 *
 * ホストが居ない (普通のブラウザで index.html を開いた) 場合もドラッグ&ドロップで
 * 最低限動くようにしてある (開発時のプレビュー用途)。
 */
(function () {
  "use strict";

  var $ = function (sel) { return document.querySelector(sel); };
  var host = window.chrome && window.chrome.webview ? window.chrome.webview : null;

  var state = {
    path: null,
    dir: null,
    base: "",      // 仮想ホスト上での文書フォルダの位置 (ホストが渡す)
    loads: 0,      // 読み込んだ回数。画像の URL に付けて、差し替えた画像が読み直しで反映されるようにする
    text: "",      // 改行は常に \n
    open: false,   // 文書を開いている (新規を含む)
    theme: "light",
    zoom: 1,
    tocVisible: true,
    syncScroll: true,   // 編集欄とプレビューのスクロールを連動させる
    tocWidth: 260,      // 目次の幅 (px)
    editorRatio: 0.5,   // 目次を除いた幅のうち、編集欄が占める割合
    updateCheck: true,
    recent: [],
    version: "",
    toc: [],
    editing: false,
    dirty: false,
    savedText: "",
    name: "",
  };

  var ZOOM_MIN = 0.6, ZOOM_MAX = 2.2, ZOOM_STEP = 0.1;

  // ---------------------------------------------------------------- renderer
  var renderer = window.MdRender.createRenderer({
    markdownit: window.markdownit,
    hljs: window.hljs,
    plugins: [
      window.markdownitTaskLists ? [window.markdownitTaskLists, { enabled: false, label: true }] : null,
      window.markdownitFootnote || null,
    ],
  });

  function initMermaid(dark) {
    if (!window.mermaid) return;
    window.mermaid.initialize({
      startOnLoad: false,
      securityLevel: "strict",
      suppressErrorRendering: true,
      theme: dark ? "dark" : "default",
    });
  }
  initMermaid(false);

  // 本文の id はアプリ側の id (toc, content, toast …) と衝突しないよう接頭辞を付ける
  var ID_PREFIX = "user-content-";
  function docElement(id) {
    return $("#doc").querySelector('[id="' + window.CSS.escape(ID_PREFIX + id) + '"]');
  }

  function imageUrl(src) {
    var url = window.MdRender.resolveDocUrl(src, state.base);
    return url.indexOf(window.MdRender.DOC_HOST) === 0 ? url.replace(/[?#].*$/, "") + "?v=" + state.loads : url;
  }

  // Markdown に直接書かれた HTML (<img src="…"> など) も、Markdown 記法と同じ扱いに揃える
  window.DOMPurify.addHook("afterSanitizeAttributes", function (node) {
    if (node.namespaceURI !== "http://www.w3.org/1999/xhtml") return;
    var tag = node.nodeName;
    var id = node.getAttribute("id") || (tag === "A" && node.getAttribute("name"));
    if (id && id.indexOf(ID_PREFIX) !== 0) node.setAttribute("id", ID_PREFIX + id);
    if (/^(IMG|SOURCE|VIDEO|AUDIO)$/.test(tag)) {
      ["src", "srcset", "poster"].forEach(function (attr) {
        var v = node.getAttribute(attr);
        if (!v) return;
        node.setAttribute(attr, attr === "srcset"
          ? v.split(/\s*,\s+/).map(function (part) {
              var bits = part.trim().split(/\s+/);
              bits[0] = imageUrl(bits[0]);
              return bits.join(" ");
            }).join(", ")
          : imageUrl(v));
      });
    }
    var href = tag === "A" && node.getAttribute("href");
    if (href && !node.hasAttribute("data-anchor") && !node.hasAttribute("data-external") && !node.hasAttribute("data-relative")) {
      var kind = window.MdRender.linkAttr(href);
      node.setAttribute(kind[0], kind[1]);
    }
  });

  // ---------------------------------------------------------------- host I/O
  function send(msg) {
    if (host) host.postMessage(JSON.stringify(msg));
  }

  // 変えた項目だけを送る (別ウィンドウで変えた設定を巻き戻さないため)
  function saveSettings(changed) {
    send({ type: "settings", settings: changed });
  }

  if (host) {
    host.addEventListener("message", function (e) {
      var msg = typeof e.data === "string" ? safeParse(e.data) : e.data;
      if (!msg || !msg.type) return;
      switch (msg.type) {
        case "init":
          applySettings(msg.settings || {});
          state.version = msg.version || "";
          renderStart();
          break;
        case "load":
          loadDocument(msg);
          break;
        case "saved":
          onSaved(msg);
          break;
        case "requestSave":
          sendSave("save");
          break;
        case "recent":
          state.recent = msg.recent || [];
          renderStart();
          break;
        case "error":
          // 文書を開いているときは、その表示を残したまま知らせる
          if (state.open) toast(msg.message || "エラーが発生しました");
          else showError(msg.message || "エラーが発生しました");
          break;
        case "preparePdf":
          preparePrint().then(function () { send({ type: "pdfReady" }); });
          break;
        case "printDone":
          endPrint();
          break;
        case "toast":
          toast(msg.message || "");
          break;
        case "update":
          showUpdateBanner(msg);
          break;
        case "updateProgress":
          setUpdateProgress(msg.percent || 0);
          break;
        case "updateFailed":
          retryUpdateBanner();
          toast(msg.canceled ? "更新を中止しました" : "更新に失敗しました: " + (msg.message || ""));
          break;
      }
    });
  }

  function safeParse(s) {
    try { return JSON.parse(s); } catch (e) { return null; }
  }

  // ---------------------------------------------------------------- settings
  function applySettings(s) {
    if (s.theme === "dark" || s.theme === "light") setTheme(s.theme, true);
    if (typeof s.zoom === "number" && s.zoom >= ZOOM_MIN && s.zoom <= ZOOM_MAX) setZoom(s.zoom, true);
    if (typeof s.tocVisible === "boolean") setTocVisible(s.tocVisible, true);
    if (typeof s.syncScroll === "boolean") setSyncScroll(s.syncScroll, true);
    if (typeof s.tocWidth === "number") setTocWidth(s.tocWidth);
    if (typeof s.editorRatio === "number") setEditorRatio(s.editorRatio);
    if (typeof s.updateCheck === "boolean") { state.updateCheck = s.updateCheck; renderUpdateCheckMenu(); }
    if (Array.isArray(s.recent)) state.recent = s.recent;
  }

  function setTheme(theme, silent) {
    state.theme = theme;
    applyTheme(theme);
    if (!silent) saveSettings({ theme: theme });
  }

  // 見た目だけを切り替える (印刷中は設定を変えずにライトへ切り替える)
  function applyTheme(theme) {
    var dark = theme === "dark";
    document.body.setAttribute("data-theme", theme);
    $("#css-md-light").disabled = dark;
    $("#css-hljs-light").disabled = dark;
    $("#css-md-dark").disabled = !dark;
    $("#css-hljs-dark").disabled = !dark;
    initMermaid(dark);
    if (state.open) renderCurrent(true); // mermaid の色を更新
  }

  function setZoom(z, silent) {
    z = Math.round(Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, z)) * 100) / 100;
    state.zoom = z;
    document.documentElement.style.setProperty("--doc-scale", String(z));
    $("#zoom-label").textContent = Math.round(z * 100) + "%";
    if (!silent) saveSettings({ zoom: z });
  }

  function setTocVisible(v, silent) {
    state.tocVisible = v;
    document.body.classList.toggle("toc-hidden", !v);
    $("#btn-toc").classList.toggle("active", v);
    $("#btn-toc").setAttribute("aria-pressed", String(v));
    if (!silent) saveSettings({ tocVisible: v });
  }

  // ---------------------------------------------------------------- document
  function normalizeNewlines(t) {
    return String(t || "").replace(/\r\n?/g, "\n");
  }

  function loadDocument(msg) {
    clearTimeout(editTimer);
    state.open = true;
    state.loads++;
    state.path = msg.path || null;
    state.dir = msg.dir || null;
    state.base = msg.base || "";
    state.name = msg.name || "";
    state.text = normalizeNewlines(msg.text);
    state.savedText = state.text;
    state.encoding = msg.encoding || "";
    setDirty(false);
    updateFileLabel();
    if (state.editing) setEditorText(state.text, !!msg.keepScroll);
    renderCurrent(!!msg.keepScroll);
    if (msg.edit) setEditing(true);
    if (msg.keepScroll) toast("再読み込みしました");
    else if (msg.anchor) scrollToId(msg.anchor);
    else if (state.editing) $("#editor-text").focus();
    else $("#content").focus();
  }

  function updateFileLabel() {
    var label = $("#file-label");
    var full = state.path || state.name || "";
    // 先頭側を省略するため右書きにしているので、前後に LRM を置いて記号の位置が動かないようにする
    label.textContent = full ? "\u200E" + (state.dirty ? "* " : "") + full + "\u200E" : "";
    label.title = full + (state.encoding ? "  [" + state.encoding + "]" : "") + (state.dirty ? "  (未保存)" : "");
    label.classList.toggle("dirty", state.dirty);
    $("#btn-save").classList.toggle("dirty", state.dirty);
    document.title = (state.dirty ? "*" : "") + (state.name || "MD Viewer") + " — MD Viewer";
  }

  // ---------------------------------------------------------------- editor
  var editTimer = null;
  var editDelay = 150;

  function setDirty(v) {
    if (state.dirty === v) return;
    state.dirty = v;
    send({ type: "dirty", dirty: v });
  }

  function setEditorText(text, keepPosition) {
    var ta = $("#editor-text");
    if (ta.value === text) return;
    var top = ta.scrollTop, pos = ta.selectionStart;
    ta.value = text;
    ta.setSelectionRange(keepPosition ? pos : 0, keepPosition ? pos : 0);
    ta.scrollTop = keepPosition ? top : 0;
  }

  function setEditing(v) {
    if (v === state.editing) return;
    if (!v) flushEdit();
    var line = state.open ? previewTopLine() : 0;
    state.editing = v;
    state.open = state.open || v;
    document.body.classList.toggle("editing", v);
    $("#editor").hidden = !v;
    $("#btn-edit").classList.toggle("active", v);
    $("#btn-edit").setAttribute("aria-pressed", String(v));
    // 切り替えで幅が変わっても、読んでいた場所を保つ
    if (v) {
      setEditorText(state.text, false);
      moveEditorToLine(Math.floor(line));
      $("#editor-text").focus({ preventScroll: true });
    } else {
      $("#content").focus({ preventScroll: true });
    }
    scrollPreviewToLine(line);
  }

  $("#editor-text").addEventListener("input", function () {
    // 未保存の印はすぐ付ける (直後に閉じても確認が出るように)。描画だけ少し待つ
    setDirty($("#editor-text").value !== state.savedText);
    updateFileLabel();
    clearTimeout(editTimer);
    editTimer = setTimeout(flushEdit, editDelay);
  });

  // 編集欄の内容を state に取り込み、プレビューに反映する
  function flushEdit() {
    clearTimeout(editTimer);
    if (!state.editing) return;
    var ta = $("#editor-text");
    if (ta.value === state.text) return;
    state.text = ta.value;
    var t0 = performance.now();
    renderCurrent(true);
    // 長い文書では描画の間隔を空けて、入力が重くならないようにする
    editDelay = Math.min(1000, Math.max(150, (performance.now() - t0) * 3));
    if (state.syncScroll) showCaretInPreview();
  }

  function insertText(text) {
    // execCommand なら Ctrl+Z で元に戻せる (setRangeText は履歴を壊す)
    if (text) document.execCommand("insertText", false, text);
    else document.execCommand("delete");
  }

  // 選択範囲を含む行全体を fn で書き換える
  function editLines(ta, fn) {
    var v = ta.value, s = ta.selectionStart, e = ta.selectionEnd;
    var from = v.lastIndexOf("\n", s - 1) + 1;
    var last = e > s && v.charAt(e - 1) === "\n" ? e - 1 : e; // 行頭で終わる選択は、その行を含めない
    var to = v.indexOf("\n", last);
    if (to === -1) to = v.length;
    var before = v.slice(from, to).split("\n");
    var after = before.map(fn);
    if (after.join("\n") === before.join("\n")) return;
    ta.setSelectionRange(from, to);
    insertText(after.join("\n"));
    var head = after[0].length - before[0].length;
    if (s === e) {
      var pos = Math.max(from, s + head);
      ta.setSelectionRange(pos, pos);
    } else {
      ta.setSelectionRange(from, from + after.join("\n").length);
    }
  }

  var LIST_ITEM = /^(\s*)([-*+]|\d{1,9}[.)])(\s+)(\[[ xX]\]\s+)?(.*)$/;

  function insideCodeFence(textBefore) {
    return (textBefore.match(/^\s*(```|~~~)/gm) || []).length % 2 === 1;
  }

  $("#editor-text").addEventListener("keydown", function (ev) {
    // 日本語変換の確定キーには反応しない
    if (ev.isComposing || ev.keyCode === 229 || ev.ctrlKey || ev.altKey || ev.metaKey) return;
    var ta = ev.target, s = ta.selectionStart, e = ta.selectionEnd, v = ta.value;
    var lineStart = v.lastIndexOf("\n", s - 1) + 1;
    var lineEnd = v.indexOf("\n", s);
    var line = v.slice(lineStart, lineEnd === -1 ? v.length : lineEnd);

    if (ev.key === "Tab") {
      ev.preventDefault();
      if (ev.shiftKey) {
        editLines(ta, function (l) { return l.replace(/^( {1,2}|\t)/, ""); });
      } else if (v.slice(s, e).indexOf("\n") !== -1 || LIST_ITEM.test(line)) {
        editLines(ta, function (l) { return l ? "  " + l : l; });
      } else {
        insertText("  ");
      }
      return;
    }

    // 箇条書きの続きを自動で用意する。中身が空の項目で Enter を押すと箇条書きを終える
    if (ev.key === "Enter" && !ev.shiftKey && s === e) {
      var m = LIST_ITEM.exec(line);
      if (!m || s - lineStart < line.length - m[5].length || insideCodeFence(v.slice(0, lineStart))) return;
      ev.preventDefault();
      if (!m[5].trim()) {
        ta.setSelectionRange(lineStart, lineStart + line.length);
        insertText("");
        return;
      }
      var mark = /^\d/.test(m[2]) ? parseInt(m[2], 10) + 1 + m[2].slice(-1) : m[2];
      insertText("\n" + m[1] + mark + m[3] + (m[4] ? "[ ] " : ""));
    }
  });

  // --- 編集欄とプレビューの位置合わせ ---
  // どちらの欄も [元の行番号, 上端位置] の一覧 (目印) に直し、行番号を仲立ちにして位置を合わせる

  // 編集欄: 折り返しを含む「各行の上端」を、同じ幅・同じ書体の見えない写しで測る
  var editorCache = { key: null, list: [] };

  function editorAnchors() {
    var ta = $("#editor-text");
    var key = ta.clientWidth + "|" + state.zoom + "|" + ta.value;
    if (editorCache.key === key) return editorCache.list;
    var mirror = $("#editor-mirror");
    mirror.style.width = ta.clientWidth + "px";
    mirror.innerHTML = "";
    var frag = document.createDocumentFragment();
    ta.value.split("\n").forEach(function (l) {
      var d = document.createElement("div");
      d.textContent = l || "\u200B";
      frag.appendChild(d);
    });
    mirror.appendChild(frag);
    var list = Array.prototype.map.call(mirror.children, function (d, i) { return { line: i, top: d.offsetTop }; });
    list.push({ line: list.length, top: ta.scrollHeight });
    mirror.innerHTML = "";
    editorCache = { key: key, list: list };
    return list;
  }

  // プレビュー: 各ブロックに付けた data-line から作る
  var previewCache = { key: null, list: [] };

  function previewAnchors() {
    var content = $("#content");
    var key = renderSeq + "|" + content.clientWidth + "|" + content.scrollHeight;
    if (previewCache.key === key) return previewCache.list;
    var offset = content.scrollTop - content.getBoundingClientRect().top;
    var list = [{ line: 0, top: 0 }];
    document.querySelectorAll("#doc [data-line]").forEach(function (el) {
      var line = +el.getAttribute("data-line");
      var top = el.getBoundingClientRect().top + offset;
      var prev = list[list.length - 1];
      if (line > prev.line && top >= prev.top) list.push({ line: line, top: top });
    });
    list.push({ line: Math.max(state.text.split("\n").length, list[list.length - 1].line + 1), top: content.scrollHeight });
    previewCache = { key: key, list: list };
    return list;
  }

  function lastIndexAtOrBefore(values, x) {
    var lo = 0, hi = values.length - 1;
    while (lo < hi) {
      var mid = (lo + hi + 1) >> 1;
      if (values[mid] <= x) lo = mid; else hi = mid - 1;
    }
    return lo;
  }

  // 目印の間は比例で補う。from / to は "line" か "top"
  function convert(list, from, to, x) {
    var i = lastIndexAtOrBefore(list.map(function (a) { return a[from]; }), x);
    var a = list[i], b = list[i + 1];
    if (!b) return a[to];
    var t = Math.min(1, Math.max(0, (x - a[from]) / Math.max(1e-6, b[from] - a[from])));
    return a[to] + (b[to] - a[to]) * t;
  }

  var EDGE = 16; // 画面の上端から、基準にする位置までの余白

  function previewTopLine() {
    var content = $("#content");
    return content.scrollTop <= 0 ? 0 : convert(previewAnchors(), "top", "line", content.scrollTop + EDGE);
  }

  function scrollPreviewToLine(line) {
    $("#content").scrollTop = line <= 0 ? 0 : convert(previewAnchors(), "line", "top", line) - EDGE;
  }

  // --- 左右のスクロールの連動 ---
  // 利用者が最後に触った欄だけが、もう一方を動かす。
  // (動かされた側や、再描画で動いた側のスクロールには反応しない。互いに動かし合って揺れるのを防ぐ)
  var activePane = null; // "editor" | "preview" | null

  function pane(name) {
    return name === "editor"
      ? { el: $("#editor-text"), anchors: editorAnchors }
      : { el: $("#content"), anchors: previewAnchors };
  }

  function syncFrom(name) {
    if (!state.editing || !state.syncScroll) return;
    var src = pane(name), dst = pane(name === "editor" ? "preview" : "editor");
    var max = src.el.scrollHeight - src.el.clientHeight, y = src.el.scrollTop;
    if (y <= 0) { dst.el.scrollTop = 0; return; }
    // ふだんは画面の上端どうしを合わせる。末尾の 1 画面分では基準を下端へ滑らかに移し、両方が同時に末尾へ着くようにする
    var r = Math.min(1, Math.max(0, 1 - (max - y) / src.el.clientHeight));
    if (max - y < 1.5) { dst.el.scrollTop = dst.el.scrollHeight; return; }
    var line = convert(src.anchors(), "top", "line", y + EDGE + r * (src.el.clientHeight - EDGE));
    dst.el.scrollTop = convert(dst.anchors(), "line", "top", line) - EDGE - r * (dst.el.clientHeight - EDGE);
  }

  ["editor", "preview"].forEach(function (name) {
    var el = pane(name).el;
    ["wheel", "pointerdown", "touchstart", "keydown"].forEach(function (type) {
      el.addEventListener(type, function () { activePane = name; }, { capture: true, passive: true });
    });
    el.addEventListener("scroll", function () { if (activePane === name) syncFrom(name); });
  });

  function setSyncScroll(v, silent) {
    state.syncScroll = v;
    $("#btn-sync").classList.toggle("active", v);
    $("#btn-sync").setAttribute("aria-pressed", String(v));
    if (v) syncFrom(activePane || "editor");
    if (!silent) saveSettings({ syncScroll: v });
  }

  // 目次などから両方の欄をまとめて動かすときに使う
  function moveEditorToLine(line) {
    var ta = $("#editor-text"), list = editorAnchors();
    var n = Math.max(0, Math.min(line, list.length - 2));
    var pos = ta.value.split("\n").slice(0, n).join("\n").length + (n ? 1 : 0);
    activePane = null;
    ta.setSelectionRange(pos, pos);
    ta.scrollTop = n ? list[n].top - EDGE : 0;
  }

  // --- 幅の調節 ---
  var PANE_MIN = 120;
  var WIDTH_DEFAULT = { toc: 260, editor: 0.5 };

  function setTocWidth(px) {
    var room = $("#layout").clientWidth - PANE_MIN * (state.editing ? 2 : 1) - 12;
    state.tocWidth = Math.round(Math.max(PANE_MIN, Math.min(px, Math.max(PANE_MIN, room))));
    document.documentElement.style.setProperty("--toc-width", state.tocWidth + "px");
    $("#split-toc").setAttribute("aria-valuenow", String(state.tocWidth));
  }

  function setEditorRatio(ratio) {
    state.editorRatio = Math.round(Math.max(0.1, Math.min(0.9, ratio)) * 1000) / 1000;
    document.documentElement.style.setProperty("--editor-share", String(state.editorRatio * 100));
    document.documentElement.style.setProperty("--preview-share", String(100 - state.editorRatio * 100));
    $("#split-editor").setAttribute("aria-valuenow", String(Math.round(state.editorRatio * 100)));
  }

  // 境目を動かす。ドラッグ、左右キー、ダブルクリック (元の幅に戻す) に対応
  function setupSplitter(el, opts) {
    var startX = 0, start = 0, dragging = false;
    function finish() {
      if (!dragging) return;
      dragging = false;
      document.body.classList.remove("resizing");
      if (opts.get() !== start) opts.save();
      syncFrom(activePane || "editor"); // 折り返しが変わるので合わせ直す
    }
    el.addEventListener("pointerdown", function (ev) {
      if (ev.button !== 0) return;
      ev.preventDefault();
      el.setPointerCapture(ev.pointerId);
      dragging = true;
      startX = ev.clientX;
      start = opts.get();
      document.body.classList.add("resizing");
    });
    el.addEventListener("pointermove", function (ev) {
      if (dragging) opts.set(start + (ev.clientX - startX) / opts.unit());
    });
    el.addEventListener("pointerup", finish);
    el.addEventListener("pointercancel", finish);
    el.addEventListener("lostpointercapture", finish);
    function change(value) {
      opts.set(value);
      opts.save();
      syncFrom(activePane || "editor");
    }
    el.addEventListener("dblclick", function () { change(opts.initial); });
    el.addEventListener("keydown", function (ev) {
      var step = ev.key === "ArrowLeft" ? -20 : ev.key === "ArrowRight" ? 20 : 0;
      if (!step || ev.ctrlKey || ev.altKey) return;
      ev.preventDefault();
      change(opts.get() + step / opts.unit());
    });
  }

  setupSplitter($("#split-toc"), {
    get: function () { return state.tocWidth; },
    set: setTocWidth,
    unit: function () { return 1; },
    save: function () { saveSettings({ tocWidth: state.tocWidth }); },
    initial: WIDTH_DEFAULT.toc,
  });
  setupSplitter($("#split-editor"), {
    get: function () { return state.editorRatio; },
    set: setEditorRatio,
    unit: function () { return $("#editor").offsetWidth + $("#content").offsetWidth; },
    save: function () { saveSettings({ editorRatio: state.editorRatio }); },
    initial: WIDTH_DEFAULT.editor,
  });

  window.addEventListener("resize", function () { syncFrom(activePane || "editor"); });

  // 入力中の行がプレビューの画面外にあれば見える位置へ動かす
  function showCaretInPreview() {
    var ta = $("#editor-text"), content = $("#content");
    var line = ta.value.slice(0, ta.selectionStart).split("\n").length - 1;
    var list = previewAnchors().slice(0, -1);
    var a = list[lastIndexAtOrBefore(list.map(function (x) { return x.line; }), line)];
    if (a.top < content.scrollTop || a.top > content.scrollTop + content.clientHeight - 60) {
      content.scrollTop = Math.max(0, a.top - content.clientHeight / 3);
    }
  }

  // ---------------------------------------------------------------- save
  var sentText = "";

  function sendSave(type) {
    flushEdit();
    sentText = state.text;
    send({ type: type, text: state.text });
  }

  function saveDocument(saveAs) {
    if (!host) { toast("保存はアプリ内でのみ使えます"); return; }
    if (!state.open) { toast("保存する文書がありません。「新規」か「開く」から始めてください"); return; }
    flushEdit();
    if (!saveAs && state.path && !state.dirty) { toast("変更はありません"); return; }
    sendSave(saveAs ? "saveAs" : "save");
  }

  function onSaved(msg) {
    var moved = (msg.base || "") !== state.base;
    state.path = msg.path || state.path;
    state.dir = msg.dir || state.dir;
    state.base = msg.base || "";
    state.name = msg.name || state.name;
    state.encoding = msg.encoding || state.encoding;
    state.savedText = sentText;
    state.dirty = false; // ホスト側はすでに保存済みの扱い
    setDirty((state.editing ? $("#editor-text").value : state.text) !== state.savedText);
    updateFileLabel();
    if (moved) renderCurrent(true); // 保存先が変わると相対パスの画像の位置も変わる
  }

  function newDocument() {
    if (host) send({ type: "new" });
    else loadDocument({ name: "無題.md", text: "", edit: true });
  }

  // ---------------------------------------------------------------- render
  function renderCurrent(keepScroll) {
    var content = $("#content");
    var prevScroll = keepScroll ? content.scrollTop : 0;
    var result, fragment;
    try {
      result = renderer.render(state.text, { base: state.base, lines: true });
      fragment = window.DOMPurify.sanitize(result.html, {
        FORBID_TAGS: ["style", "script", "iframe", "object", "embed", "form"],
        RETURN_DOM_FRAGMENT: true,
      });
    } catch (e) {
      showError("Markdown の変換に失敗しました:\n" + (e && e.message ? e.message : e));
      return;
    }
    var doc = $("#doc");
    var oldDiagrams = keepScroll
      ? Array.prototype.map.call(doc.querySelectorAll("pre.mermaid"), function (n) { return n.querySelector("svg") ? n.innerHTML : ""; })
      : [];
    doc.replaceChildren(fragment);
    state.toc = result.toc;
    buildToc(result.toc);
    var restore = function () {
      content.scrollTop = prevScroll;
      updateTocCurrent();
      refreshFind();
    };
    state.diagrams = renderDiagrams(doc, oldDiagrams).then(function (changed) { if (changed) refreshFind(); });
    restore();
  }

  // --- mermaid: 描いた図を覚えておき、入力のたびに描き直さない (ちらつきと位置ずれを防ぐ) ---
  var diagramCache = new Map();
  var renderSeq = 0, diagramId = 0;

  function renderDiagrams(doc, oldDiagrams) {
    var seq = ++renderSeq;
    var theme = document.body.getAttribute("data-theme");
    var jobs = [];
    doc.querySelectorAll("pre.mermaid").forEach(function (node, i) {
      var code = node.textContent;
      var key = theme + "\n" + code;
      if (diagramCache.has(key)) { node.innerHTML = diagramCache.get(key); return; }
      if (oldDiagrams[i]) node.innerHTML = oldDiagrams[i]; // 描き終わるまで前の図を出しておく
      jobs.push({ node: node, code: code, key: key, old: oldDiagrams[i] });
    });
    if (!jobs.length || !window.mermaid) return Promise.resolve(false);
    return jobs.reduce(function (chain, job) {
      return chain.then(function () {
        if (seq !== renderSeq) return;
        var id = "mermaid-" + ++diagramId;
        return window.mermaid.render(id, job.code).then(
          function (r) {
            if (seq !== renderSeq) return;
            if (diagramCache.size > 100) diagramCache.clear();
            diagramCache.set(job.key, r.svg);
            job.node.innerHTML = r.svg;
          },
          function (e) {
            ["d" + id, id].forEach(function (x) { var n = document.getElementById(x); if (n) n.remove(); });
            if (seq !== renderSeq) return;
            if (!job.old) job.node.textContent = job.code;
            var note = document.createElement("div");
            note.className = "diagram-error";
            note.textContent = "図の記法に誤りがあります: " + String((e && e.message) || e).split("\n")[0];
            job.node.appendChild(note);
          }
        );
      });
    }, Promise.resolve()).then(function () { return seq === renderSeq; });
  }

  // 起動直後の画面に、最近開いたファイルを並べる
  function renderStart() {
    var box = $("#start-recent");
    if (!box || state.open) return;
    box.innerHTML = "";
    box.hidden = !state.recent.length;
    if (box.hidden) return;
    var h = document.createElement("h2");
    h.textContent = "最近開いたファイル";
    box.appendChild(h);
    state.recent.slice(0, 6).forEach(function (p) { box.appendChild(recentButton(p)); });
  }

  function showError(message) {
    $("#doc").innerHTML = '<div class="error-state"></div>';
    $("#doc .error-state").textContent = message;
    $("#toc").innerHTML = "";
    state.toc = [];
  }

  function buildToc(toc) {
    var nav = $("#toc");
    nav.innerHTML = "";
    if (!toc.length) {
      var p = document.createElement("div");
      p.className = "toc-empty";
      p.textContent = "見出しがありません";
      nav.appendChild(p);
      return;
    }
    var minLevel = Math.min.apply(null, toc.map(function (t) { return t.level; }));
    toc.forEach(function (t) {
      var a = document.createElement("a");
      a.href = "#" + t.id;
      a.textContent = t.text || "(無題)";
      a.title = t.text;
      a.className = "lv" + Math.min(6, t.level - minLevel + 1);
      a.setAttribute("data-target", t.id);
      a.addEventListener("click", function (ev) {
        ev.preventDefault();
        if (state.editing) moveEditorToLine(t.line);
        scrollToId(t.id);
      });
      nav.appendChild(a);
    });
  }

  function scrollToId(id) {
    var el = docElement(id);
    if (!el) return;
    for (var d = el.closest("details"); d; d = d.parentElement.closest("details")) d.open = true;
    el.scrollIntoView({ block: "start" });
  }

  function updateTocCurrent() {
    if (!state.toc.length) return;
    // offsetTop は body 基準 (ツールバー分ずれる) なので、#content 上端からの相対位置で判定する
    var contentTop = $("#content").getBoundingClientRect().top;
    var currentId = state.toc[0].id;
    for (var i = 0; i < state.toc.length; i++) {
      var el = docElement(state.toc[i].id);
      if (!el) continue;
      if (el.getBoundingClientRect().top - contentTop <= 24) currentId = state.toc[i].id;
      else break;
    }
    var links = document.querySelectorAll("#toc a");
    for (var j = 0; j < links.length; j++) {
      var isCur = links[j].getAttribute("data-target") === currentId;
      links[j].classList.toggle("current", isCur);
      if (isCur && links[j].scrollIntoViewIfNeeded) links[j].scrollIntoViewIfNeeded(false);
    }
  }

  // ---------------------------------------------------------------- links
  $("#doc").addEventListener("click", function (ev) {
    var a = ev.target.closest ? ev.target.closest("a") : null;
    if (!a) return;
    var href = a.getAttribute("href") || "";
    if (a.hasAttribute("data-anchor") || href.charAt(0) === "#") {
      ev.preventDefault();
      var id = href.slice(1);
      try { id = decodeURIComponent(id); } catch (e) { /* "%" を含むだけの見出し */ }
      if (id) scrollToId(id);
      else $("#content").scrollTop = 0;
      return;
    }
    if (a.hasAttribute("data-external")) {
      ev.preventDefault();
      if (host) send({ type: "openExternal", url: href });
      else window.open(href, "_blank", "noopener");
      return;
    }
    if (a.hasAttribute("data-relative")) {
      ev.preventDefault();
      if (host) send({ type: "openRelative", href: a.getAttribute("data-relative") });
      else toast("相対リンクはアプリ内でのみ開けます: " + href);
    }
  });

  // ---------------------------------------------------------------- toolbar
  $("#btn-new").addEventListener("click", newDocument);
  $("#btn-open").addEventListener("click", function () { send({ type: "open" }); });
  $("#btn-save").addEventListener("click", function () { saveDocument(false); });
  $("#btn-edit").addEventListener("click", function () { setEditing(!state.editing); });
  $("#btn-sync").addEventListener("click", function () {
    setSyncScroll(!state.syncScroll);
    toast(state.syncScroll ? "左右のスクロールを連動させます" : "左右を別々にスクロールできます");
  });
  $("#btn-reload").addEventListener("click", function () { send({ type: "reload" }); });
  $("#btn-toc").addEventListener("click", function () { setTocVisible(!state.tocVisible); });
  $("#btn-theme").addEventListener("click", function () { setTheme(state.theme === "dark" ? "light" : "dark"); });
  $("#btn-zoom-in").addEventListener("click", function () { setZoom(state.zoom + ZOOM_STEP); });
  $("#btn-zoom-out").addEventListener("click", function () { setZoom(state.zoom - ZOOM_STEP); });
  $("#zoom-label").addEventListener("click", function () { setZoom(1); });
  $("#btn-print").addEventListener("click", printDocument);
  $("#btn-pdf").addEventListener("click", function () { send({ type: "pdf" }); });
  $("#btn-find").addEventListener("click", function () { openFind(); });

  // 「最近」メニュー
  var recentBtn = $("#btn-recent"), recentMenu = $("#recent-menu");
  recentBtn.addEventListener("click", function (ev) {
    ev.stopPropagation();
    closeMenus(recentMenu);
    if (!recentMenu.hidden) { recentMenu.hidden = true; return; }
    recentMenu.innerHTML = "";
    if (!state.recent.length) {
      var li = document.createElement("li");
      li.className = "empty";
      li.textContent = "履歴はありません";
      recentMenu.appendChild(li);
    } else {
      state.recent.forEach(function (p) {
        var li = document.createElement("li");
        li.appendChild(recentButton(p));
        recentMenu.appendChild(li);
      });
      var div = document.createElement("li"); div.className = "divider"; recentMenu.appendChild(div);
      var clr = document.createElement("li");
      var cb = document.createElement("button");
      cb.textContent = "履歴を消去";
      cb.addEventListener("click", function () { recentMenu.hidden = true; send({ type: "clearRecent" }); });
      clr.appendChild(cb); recentMenu.appendChild(clr);
    }
    recentMenu.hidden = false;
  });

  // ファイル名を主に、フォルダを従に見せる (長いパスでもファイル名が隠れないように)
  function recentButton(p) {
    var cut = Math.max(p.lastIndexOf("\\"), p.lastIndexOf("/"));
    var b = document.createElement("button");
    b.className = "recent-item";
    b.title = p;
    var name = document.createElement("span");
    name.className = "recent-name";
    name.textContent = p.slice(cut + 1);
    var dir = document.createElement("span");
    dir.className = "recent-dir";
    dir.textContent = cut > 0 ? p.slice(0, cut) : "";
    b.appendChild(name);
    b.appendChild(dir);
    b.addEventListener("click", function () {
      recentMenu.hidden = true;
      send({ type: "openPath", path: p });
    });
    return b;
  }

  // 「⋯」メニュー
  var moreBtn = $("#btn-more"), moreMenu = $("#more-menu");
  moreBtn.addEventListener("click", function (ev) {
    ev.stopPropagation();
    closeMenus(moreMenu);
    moreMenu.hidden = !moreMenu.hidden;
  });
  moreMenu.addEventListener("click", function (ev) {
    var b = ev.target.closest("button[data-action]");
    if (!b) return;
    moreMenu.hidden = true;
    var action = b.getAttribute("data-action");
    switch (action) {
      case "save-as":
        saveDocument(true);
        break;
      case "copy-html":
        copyText(exportHtml(), "HTML をコピーしました");
        break;
      case "open-folder": send({ type: "openFolder" }); break;
      case "register": send({ type: "register" }); break;
      case "unregister": send({ type: "unregister" }); break;
      case "check-update":
        send({ type: "checkUpdate" });
        toast("更新を確認しています…");
        break;
      case "toggle-update-check":
        state.updateCheck = !state.updateCheck;
        renderUpdateCheckMenu();
        saveSettings({ updateCheck: state.updateCheck });
        toast(state.updateCheck ? "起動時に更新を確認します" : "起動時の更新確認をオフにしました");
        break;
      case "about":
        toast("MD Viewer " + (state.version || "") + " — Markdown を読みやすく表示するスタンドアロンビューア");
        break;
    }
  });

  function closeMenus(except) {
    [recentMenu, moreMenu].forEach(function (m) { if (m !== except) m.hidden = true; });
  }
  document.addEventListener("click", function () { closeMenus(null); });

  // 画面用に足した属性や仮想ホストの URL を取り除いた HTML
  function exportHtml() {
    var copy = $("#doc").cloneNode(true);
    copy.querySelectorAll("*").forEach(function (el) {
      ["data-line", "data-anchor", "data-external", "data-relative"].forEach(function (a) { el.removeAttribute(a); });
      if (el.id.indexOf(ID_PREFIX) === 0) el.id = el.id.slice(ID_PREFIX.length);
    });
    copy.querySelectorAll("[src]").forEach(function (el) {
      var src = el.getAttribute("src");
      if (src.indexOf(window.MdRender.DOC_HOST) === 0) {
        el.setAttribute("src", src.replace(window.MdRender.DOC_HOST + state.base, "").replace(/\?v=\d+$/, ""));
      }
    });
    return copy.innerHTML;
  }

  function copyText(text, okMsg) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(
        function () { toast(okMsg); },
        function () { send({ type: "clipboard", text: text }); }
      );
    } else {
      send({ type: "clipboard", text: text });
    }
  }

  // ---------------------------------------------------------------- update banner
  function renderUpdateCheckMenu() {
    var b = $("#menu-update-check");
    if (b) b.textContent = "起動時に更新を確認する: " + (state.updateCheck ? "オン" : "オフ");
  }

  var updateInfo = null;

  function showUpdateBanner(info) {
    updateInfo = info;
    var mb = info.size ? " (" + Math.round(info.size / 1048576) + " MB)" : "";
    $("#update-text").textContent =
      "新しいバージョン " + (info.tag || "v" + info.version) + " があります (現在 v" + (info.current || state.version) + ")" + mb;
    $("#update-actions").hidden = false;
    $("#update-progress").hidden = true;
    $("#update-banner").hidden = false;
    $("#update-notes").onclick = function () { send({ type: "openExternal", url: info.url }); };
  }

  function setUpdateProgress(percent) {
    $("#update-actions").hidden = true;
    $("#update-progress").hidden = false;
    $("#update-bar").value = percent;
    $("#update-percent").textContent = percent + "%";
    $("#update-text").textContent = percent >= 100 ? "更新を適用しています… アプリは自動的に再起動します" : "ダウンロード中…";
  }

  function resetUpdateBanner() {
    $("#update-banner").hidden = true;
    $("#update-actions").hidden = false;
    $("#update-progress").hidden = true;
  }

  // 失敗・中止のあとも、その場でもう一度試せるようにする
  function retryUpdateBanner() {
    if (updateInfo) showUpdateBanner(updateInfo);
    else resetUpdateBanner();
  }

  $("#update-apply").addEventListener("click", function () {
    setUpdateProgress(0);
    send({ type: "applyUpdate" });
  });
  $("#update-skip").addEventListener("click", function () { resetUpdateBanner(); send({ type: "skipUpdate" }); });
  $("#update-later").addEventListener("click", function () { resetUpdateBanner(); send({ type: "dismissUpdate" }); });

  // ---------------------------------------------------------------- find
  // 本文の DOM は書き換えず、CSS Custom Highlight で色だけ付ける (図の文字や編集中の表示を壊さない)
  var findState = { open: false, query: "", hits: [], index: -1, returnTo: null };

  function openFind() {
    if (!findState.open) findState.returnTo = document.activeElement;
    findState.open = true;
    $("#find-bar").hidden = false;
    var input = $("#find-input");
    input.focus();
    input.select();
    if (input.value) runFind(input.value);
  }

  function closeFind() {
    findState.open = false;
    $("#find-bar").hidden = true;
    findState.query = "";
    findState.hits = [];
    findState.index = -1;
    paintFind();
    var back = state.editing && findState.returnTo === $("#editor-text") ? findState.returnTo : $("#content");
    back.focus({ preventScroll: true });
  }

  function runFind(query) {
    findState.query = query.trim();
    collectHits();
    if (findState.hits.length) gotoHit(firstHitInView());
    else { findState.index = -1; paintFind(); }
  }

  // 再描画のあと、画面を動かさずに印だけ付け直す
  function refreshFind() {
    if (!findState.open || !findState.query) return;
    collectHits();
    findState.index = Math.min(Math.max(findState.index, 0), findState.hits.length - 1);
    paintFind();
  }

  function collectHits() {
    findState.hits = [];
    var q = findState.query.toLowerCase();
    if (!q) return;
    // 段落などのまとまりごとに文字をつなげ、太字などで区切られた語も見つける
    var walker = document.createTreeWalker($("#doc"), NodeFilter.SHOW_TEXT);
    var text = "", parts = [], block = null, node;
    while ((node = walker.nextNode())) {
      if (node.parentElement.closest("style, script")) continue;
      var b = node.parentElement.closest("p, li, td, th, h1, h2, h3, h4, h5, h6, pre, dt, dd, summary, figcaption, foreignObject, text, div");
      if (b !== block) { text += "\n"; block = b; }
      parts.push({ node: node, start: text.length });
      text += node.nodeValue;
    }
    var lower = text.toLowerCase();
    if (lower.length !== text.length) lower = text; // 小文字化で長さが変わる文字を含む場合
    var starts = parts.map(function (p) { return p.start; });
    for (var i = lower.indexOf(q); i !== -1; i = lower.indexOf(q, i + q.length)) {
      var a = parts[lastIndexAtOrBefore(starts, i)];
      var z = parts[lastIndexAtOrBefore(starts, i + q.length - 1)];
      var r = document.createRange();
      r.setStart(a.node, i - a.start);
      r.setEnd(z.node, i + q.length - z.start);
      findState.hits.push(r);
    }
  }

  function paintFind() {
    var n = findState.hits.length;
    $("#find-count").textContent = !findState.query ? "" : n ? findState.index + 1 + " / " + n + " 件" : "0 件";
    if (!window.Highlight || !window.CSS.highlights) return;
    window.CSS.highlights.delete("find");
    window.CSS.highlights.delete("find-current");
    if (!n) return;
    var all = new window.Highlight();
    findState.hits.forEach(function (r) { all.add(r); });
    var current = new window.Highlight(findState.hits[findState.index]);
    current.priority = 1;
    window.CSS.highlights.set("find", all);
    window.CSS.highlights.set("find-current", current);
  }

  function firstHitInView() {
    var top = $("#content").getBoundingClientRect().top;
    for (var i = 0; i < findState.hits.length; i++) {
      if (findState.hits[i].getBoundingClientRect().bottom > top) return i;
    }
    return 0;
  }

  function gotoHit(i) {
    var n = findState.hits.length;
    if (!n) return;
    findState.index = ((i % n) + n) % n;
    var r = findState.hits[findState.index];
    for (var d = r.startContainer.parentElement.closest("details"); d; d = d.parentElement.closest("details")) d.open = true;
    var content = $("#content"), box = content.getBoundingClientRect(), hit = r.getBoundingClientRect();
    if (hit.top < box.top + 20 || hit.bottom > box.bottom - 20) {
      content.scrollTop += hit.top - box.top - content.clientHeight / 2;
      syncFrom("preview");
    }
    paintFind();
  }

  var findTimer = null;
  $("#find-input").addEventListener("input", function (ev) {
    clearTimeout(findTimer);
    var v = ev.target.value;
    findTimer = setTimeout(function () { runFind(v); }, 120);
  });
  $("#find-input").addEventListener("keydown", function (ev) {
    if (ev.isComposing || ev.keyCode === 229) return; // 日本語変換の確定・取り消し
    if (ev.key === "Enter") { ev.preventDefault(); gotoHit(findState.index + (ev.shiftKey ? -1 : 1)); }
    else if (ev.key === "Escape") { ev.preventDefault(); ev.stopPropagation(); closeFind(); }
  });
  $("#find-next").addEventListener("click", function () { gotoHit(findState.index + 1); });
  $("#find-prev").addEventListener("click", function () { gotoHit(findState.index - 1); });
  $("#find-close").addEventListener("click", closeFind);

  // ---------------------------------------------------------------- print
  // 印刷と PDF は、画面がダークテーマでも必ず白地で出す
  var printing = false;

  function preparePrint() {
    flushEdit();
    printing = true;
    if (state.theme === "dark") applyTheme("light");
    return Promise.resolve(state.diagrams);
  }

  function endPrint() {
    if (!printing) return;
    printing = false;
    if (state.theme === "dark") applyTheme("dark");
  }

  function printDocument() {
    if (!state.open) { toast("先にファイルを開いてください"); return; }
    preparePrint().then(function () {
      if (host) send({ type: "print" });
      else window.print();
    });
  }

  window.addEventListener("afterprint", endPrint);
  // afterprint が届かない場合の保険: 画面の操作を再開したら元のテーマに戻す
  document.addEventListener("pointerdown", endPrint, true);

  // ---------------------------------------------------------------- keyboard
  document.addEventListener("keydown", function (ev) {
    if (ev.isComposing || ev.keyCode === 229 || ev.altKey) return;
    var ctrl = ev.ctrlKey || ev.metaKey;
    if (ev.key === "F5") { ev.preventDefault(); send({ type: "reload" }); return; }
    if (ev.key === "Escape") { closeMenus(null); if (findState.open) closeFind(); return; }
    if (!ctrl) return;
    // 押しっぱなしで保存や切り替えを繰り返さない (文字サイズだけは連続で変えられる)
    if (ev.repeat && /^[nsoerbdfp]$/i.test(ev.key)) { ev.preventDefault(); return; }
    switch (ev.key) {
      case "n": case "N": ev.preventDefault(); newDocument(); break;
      case "s": case "S": ev.preventDefault(); saveDocument(ev.shiftKey); break;
      case "e": case "E": ev.preventDefault(); setEditing(!state.editing); break;
      case "o": case "O": ev.preventDefault(); send({ type: "open" }); break;
      case "r": case "R": ev.preventDefault(); send({ type: "reload" }); break;
      case "b": case "B": ev.preventDefault(); setTocVisible(!state.tocVisible); break;
      case "d": case "D": ev.preventDefault(); setTheme(state.theme === "dark" ? "light" : "dark"); break;
      case "f": case "F": ev.preventDefault(); openFind(); break;
      case "p": case "P": ev.preventDefault(); printDocument(); break;
      case "+": case "=": case ";": ev.preventDefault(); setZoom(state.zoom + ZOOM_STEP); break;
      case "-": ev.preventDefault(); setZoom(state.zoom - ZOOM_STEP); break;
      case "0": ev.preventDefault(); setZoom(1); break;
    }
  });

  // Ctrl + ホイールで文字サイズ
  $("#layout").addEventListener("wheel", function (ev) {
    if (!ev.ctrlKey) return;
    ev.preventDefault();
    setZoom(state.zoom + (ev.deltaY < 0 ? ZOOM_STEP : -ZOOM_STEP));
  }, { passive: false });

  var scrollTimer = null;
  $("#content").addEventListener("scroll", function () {
    if (scrollTimer) return;
    scrollTimer = setTimeout(function () { scrollTimer = null; updateTocCurrent(); }, 80);
  });

  // ---------------------------------------------------------------- drag & drop
  // ファイルのドロップだけを受け持つ (編集欄での文字のドラッグ移動は邪魔しない)
  var dragDepth = 0;
  function isFileDrag(ev) {
    return !!ev.dataTransfer && Array.prototype.indexOf.call(ev.dataTransfer.types, "Files") !== -1;
  }
  document.addEventListener("dragenter", function (ev) {
    if (!isFileDrag(ev)) return;
    ev.preventDefault();
    dragDepth++;
    $("#drop-overlay").hidden = false;
  });
  document.addEventListener("dragover", function (ev) {
    if (!isFileDrag(ev)) return;
    ev.preventDefault();
    ev.dataTransfer.dropEffect = "copy";
  });
  document.addEventListener("dragleave", function (ev) {
    if (isFileDrag(ev) && --dragDepth <= 0) { dragDepth = 0; $("#drop-overlay").hidden = true; }
  });
  document.addEventListener("drop", function (ev) {
    if (!isFileDrag(ev)) return;
    ev.preventDefault();
    dragDepth = 0;
    $("#drop-overlay").hidden = true;
    var files = ev.dataTransfer.files;
    if (!files.length) return;
    if (host) {
      // ファイルの場所 (フルパス) はホストだけが取り出せる
      if (host.postMessageWithAdditionalObjects) host.postMessageWithAdditionalObjects(JSON.stringify({ type: "drop" }), files);
      else toast("この環境ではドロップで開けません。「開く」から選んでください");
      return;
    }
    var reader = new FileReader();
    reader.onload = function () {
      loadDocument({ name: files[0].name, text: String(reader.result || "") });
    };
    reader.readAsText(files[0], "utf-8");
  });

  // ---------------------------------------------------------------- toast
  var toastTimer = null;
  function toast(msg) {
    var el = $("#toast");
    el.textContent = msg;
    el.hidden = false;
    clearTimeout(toastTimer);
    // 長い知らせほど長く出す
    toastTimer = setTimeout(function () { el.hidden = true; }, Math.max(2200, Math.min(8000, String(msg).length * 110)));
  }

  // ---------------------------------------------------------------- boot
  setTocVisible(true, true);
  setZoom(1, true);
  setSyncScroll(true, true);
  send({ type: "ready" });
})();
