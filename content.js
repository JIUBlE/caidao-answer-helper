// 财答助手 · content script（DOM 版）
// 识别题目 → 调大模型 → 高亮 / 分层次可靠点选回填 → 逐个回读校验（不自动提交）
(function () {
  if (window.__caidaoHelperLoaded) return;
  window.__caidaoHelperLoaded = true;

  /* ---------------- 工具 ---------------- */
  const clean = (s) => (s || "").replace(/\s+/g, " ").trim();
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const stripNum = (s) => clean(s).replace(/^[\(（]?\d+[\).、．]\s*/, "").replace(/^第\s*\d+\s*题[\s:：]*/, "");

  function isVisible(el) {
    if (!el || !el.getBoundingClientRect) return false;
    const r = el.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) return false;
    const st = getComputedStyle(el);
    if (st.display === "none" || st.visibility === "hidden" || st.opacity === "0") return false;
    return true;
  }

  function send(msg) {
    return new Promise((res) => {
      try {
        chrome.runtime.sendMessage(msg, (r) => {
          if (chrome.runtime.lastError) { res({ ok: false, error: chrome.runtime.lastError.message }); return; }
          res(r || { ok: false, error: "无响应" });
        });
      } catch (e) { res({ ok: false, error: String(e) }); }
    });
  }

  /* ---------------- 题干 / 选项提取 ---------------- */
  function pseudoText(el) {
    let t = "";
    try {
      const b = getComputedStyle(el, "::before").content;
      const a = getComputedStyle(el, "::after").content;
      if (b && b !== "none") t += b.replace(/^"|"$/g, "");
      if (a && a !== "none") t += a.replace(/^"|"$/g, "");
    } catch (e) {}
    return t;
  }

  function getOptionLabel(input) {
    // 1) label[for]
    if (input.id) {
      try {
        const l = document.querySelector('label[for="' + CSS.escape(input.id) + '"]');
        if (l) return clean(l.innerText) || pseudoText(l);
      } catch (e) {}
    }
    // 2) 包裹 label
    const cl = input.closest("label");
    if (cl) return clean(cl.innerText) || pseudoText(cl);
    // 3) 从 input 往上找文本长度合适的最近容器（<60 字，避免把整段题干吞进来）
    let p = input.parentElement, d = 0, best = "";
    while (p && d < 4) {
      const t = clean(p.innerText) || pseudoText(p);
      if (t && t.length <= 60) { best = t; break; }
      if (t && !best) best = t;
      p = p.parentElement; d++;
    }
    return best || clean(input.value) || "";
  }

  function lca(nodes) {
    if (!nodes.length) return null;
    let a = nodes[0];
    for (let i = 1; i < nodes.length; i++) {
      while (a && !a.contains(nodes[i])) a = a.parentElement;
      if (!a) return null;
    }
    return a;
  }

  function getStem(container, optionLabels) {
    if (!container) return "";
    // 取题目块的整段文本，在"第一个选项文字"处截断 → 前面就是题干
    const full = clean(container.innerText) || pseudoText(container);
    let cut = -1;
    for (const l of optionLabels) {
      const lb = clean(l);
      if (!lb) continue;
      const i = full.indexOf(lb);
      if (i > 0 && (cut < 0 || i < cut)) cut = i;
    }
    let stem = cut > 0 ? full.slice(0, cut) : full;
    if (cut <= 0) {
      // 选项文字找不到（空白差异等）：退化为从整段里剔除选项文字
      let t = full;
      for (const l of optionLabels) { const lb = clean(l); if (lb) t = t.split(lb).join(" "); }
      stem = t;
    }
    return stripNum(stem).slice(0, 400);
  }

  function getProgress() {
    const m = clean(document.body ? document.body.innerText : "").match(/(\d+)\s*\/\s*(\d+)/);
    return m ? m[1] + "/" + m[2] : "";
  }

  // 从整页文本里识别本题题型（单选/多选/判断）
  function typeFromBody() {
    const t = clean(document.body ? document.body.innerText : "");
    const m = t.match(/[（(]\s*(多选|单选|判断)[^)）]{0,12}[)）]/);
    if (m) return m[1] === "多选" ? "multiple" : (m[1] === "判断" ? "judge" : "single");
    return "";
  }

  // 判断题语义归一：√/对/正确/是 → 正确；×/错/错误/否 → 错误
  function judgeSemantic(t) {
    const s = String(t || "").replace(/\s+/g, "");
    if (!s) return "";
    if (/^(√|✓|对|正确|是|t|true)$/i.test(s)) return "正确";
    if (/^(×|✗|x|错|错误|否|f|false)$/i.test(s)) return "错误";
    if (/(正确|√|✓|对|是)/.test(s) && !/(错误|×|✗|不对|错)/.test(s)) return "正确";
    if (/(错误|×|✗|不对|错)/.test(s)) return "错误";
    return "";
  }

  // 从整页文本里按“(单选1分) 题干 … A ”结构抽题干（自定义选项页面用）
  function stemFromBody() {
    const txt = clean(document.body ? document.body.innerText : "");
    const m = txt.match(/[（(]\s*(?:单选|多选|判断)[^)）]{0,12}[)）]\s*([\s\S]{2,600}?)\s*(?:A[\s.、．:：]|√|✓|×|✗|快速选择|正确答案)/);
    if (m && m[1] && m[1].length > 3) return stripNum(m[1]).slice(0, 400);
    return "";
  }

  // 自定义选项（非原生 radio/checkbox：字母 “A …” 行 或 判断题 “√ 正确 / × 错误”）
  function customChoice() {
    const navSel = '.menu_item, .top_nav, .nav_item_text, header, nav, .error_correction_content_item';
    let options = null;
    let optEls = [];

    // ① 字母选项 A/B/C/D…
    const anchors = [...document.querySelectorAll('a, button, [role="button"], [onclick], li')].filter(isVisible);
    const cands = [];
    anchors.forEach((el) => {
      if (el.closest(navSel)) return;
      const t = clean(el.innerText || el.textContent || "");
      const m = t.match(/^([A-Ha-h])[\s.、．:：)）]\s*(\S[\s\S]{0,280})$/);
      if (!m) return;
      cands.push({ letter: m[1].toUpperCase(), label: t.slice(0, 220), el });
    });
    if (cands.length) {
      const groupBy = (getKey) => {
        const map = new Map();
        cands.forEach((c) => { const k = getKey(c.el); if (k) { if (!map.has(k)) map.set(k, []); map.get(k).push(c); } });
        return map;
      };
      const bestGroup = (map) => {
        let best = null;
        for (const arr of map.values()) {
          const byLetter = {};
          arr.forEach((c) => { if (!byLetter[c.letter]) byLetter[c.letter] = c; });
          const letters = Object.keys(byLetter).sort();
          if (letters.length >= 2 && letters[0] === "A") {
            if (!best || letters.length > best.letters.length) best = { letters, byLetter };
          }
        }
        return best;
      };
      let best = bestGroup(groupBy((el) => el.parentElement));
      if (!best || best.letters.length < 3) {
        const g2 = bestGroup(groupBy((el) => el.parentElement && el.parentElement.parentElement));
        if (g2 && g2.letters.length >= (best ? best.letters.length : 0)) best = g2;
      }
      if (best) {
        optEls = best.letters.map((L) => best.byLetter[L]);
        options = optEls.map((c) => ({ key: c.letter, label: c.label, el: c.el, custom: true }));
      }
    }

    // ② 判断题：√ 正确 / × 错误（或无 A/B 前缀的 对/错）
    if (!options) {
      const jt = [];
      [...document.querySelectorAll('li, a, button, label, td, span')].forEach((el) => {
        if (!isVisible(el)) return;
        if (el.closest(navSel)) return;
        const t = clean(el.innerText || el.textContent || "");
        if (!t || t.length > 8) return;
        if (/快速选择|答题|提交|下一|上一|加时|跳题|购买|退出|消息|教师|首页|衡信|习武|证书|CMAC|实训|电子教室/.test(t)) return;
        const sem = judgeSemantic(t);
        if (!sem) return;
        jt.push({ sem, label: t, el });
      });
      const byParent = new Map();
      jt.forEach((c) => { const p = c.el.parentElement; if (!p) return; if (!byParent.has(p)) byParent.set(p, []); byParent.get(p).push(c); });
      let bestG = null;
      for (const arr of byParent.values()) {
        const cor = arr.filter((c) => c.sem === "正确").sort((a, b) => b.label.length - a.label.length)[0];
        const wro = arr.filter((c) => c.sem === "错误").sort((a, b) => b.label.length - a.label.length)[0];
        if (cor && wro && cor.el !== wro.el) {
          const score = cor.label.length + wro.label.length;
          if (!bestG || score > bestG.score) bestG = { cor, wro, score };
        }
      }
      if (bestG) {
        optEls = [bestG.cor, bestG.wro];
        options = [
          { key: "A", label: bestG.cor.label, el: bestG.cor.el, custom: true },
          { key: "B", label: bestG.wro.label, el: bestG.wro.el, custom: true }
        ];
      }
    }

    if (!options || !options.length) return null;

    let stem = stemFromBody();
    if (!stem && optEls[0]) {
      const container = optEls[0].el.parentElement;
      const full = clean(container ? container.innerText : "");
      const idx = full.indexOf(optEls[0].label);
      stem = stripNum(idx > 0 ? full.slice(0, idx) : (container && container.previousElementSibling ? clean(container.previousElementSibling.innerText) : "")).slice(0, 400);
    }

    let sub = typeFromBody();
    if (!sub) {
      const head = clean((document.body ? document.body.innerText : "").slice(0, 400));
      sub = /多选/.test(head) ? "multiple" : (/判断/.test(head) ? "judge" : "single");
    }
    if (options.length === 2) {
      const s0 = judgeSemantic(options[0].label), s1 = judgeSemantic(options[1].label);
      if (s0 && s1 && s0 !== s1) sub = "judge";
    }

    return { kind: "choice", subType: sub, stem, options, custom: true };
  }

  function extract() {
    const qs = [];
    // 0) 自定义选项（<a>/<div> “A …” 行）优先：命中则直接作为本题，避免隐藏 checkbox 干扰
    const cc = customChoice();
    if (cc) return [cc];
    const map = {};
    const inputs = document.querySelectorAll('input[type="radio"],input[type="checkbox"]');
    let anon = 0;
    inputs.forEach((inp) => {
      // 真 input 可能被美化控件藏起来（opacity:0 / pointer-events:none），只要其可见替身存在也纳入
      if (!isVisible(inp) && !findVisibleProxy(inp)) return;
      const name = inp.name || ("__anon_" + (inp.form ? [...inp.form.elements].indexOf(inp) : anon++));
      (map[name] = map[name] || []).push(inp);
    });

    Object.keys(map).forEach((name) => {
      const arr = map[name];
      const sub = arr[0].type === "radio" ? "single" : "multiple";
      const options = arr.map((inp, i) => ({ key: String.fromCharCode(65 + i), label: getOptionLabel(inp), el: inp }));
      const container = lca(arr);
      const stem = getStem(container, options.map((o) => o.label));
      qs.push({ kind: "choice", subType: sub, stem, options });
    });

    // 填空题：仅当没有选择题时尝试（避免把登录框等文本框误判）
    if (qs.length === 0) {
      const fills = [];
      document.querySelectorAll('input[type="text"], textarea').forEach((t) => {
        if (!isVisible(t)) return;
        if (t.type === "password") return;
        const ctx = (t.parentElement ? t.parentElement.innerText : "") + " " +
          (t.previousElementSibling ? t.previousElementSibling.innerText : "") + " " + (t.placeholder || "");
        if (/(_{2,}|（\s*）|\(\s*\)|填空|____)/.test(ctx)) fills.push(t);
      });
      if (fills.length) {
        const c = lca(fills);
        const stem = getStem(c, []) || clean(fills[0].closest("div") ? fills[0].closest("div").previousElementSibling && fills[0].closest("div").previousElementSibling.innerText : "");
        qs.push({ kind: "fill", subType: "fill", stem, options: [], fillInputs: fills });
      }
    }
    return qs;
  }

  /* ---------------- 可靠点选 ---------------- */
  function setNativeValue(el, val) {
    const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, "value").set;
    setter.call(el, val);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  }

  function setChecked(input, val) {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "checked").set;
    setter.call(input, val === undefined ? true : val);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
  }

  function findVisibleProxy(input) {
    if (input.id) {
      try {
        const l = document.querySelector('label[for="' + CSS.escape(input.id) + '"]');
        if (l && isVisible(l)) return l;
      } catch (e) {}
    }
    const l2 = input.closest("label");
    if (l2 && isVisible(l2)) return l2;
    let p = input.parentElement, d = 0;
    while (p && d < 3) {
      if (!isVisible(p)) return null; // 祖先被 display:none 隐藏 → 整个控件本就不可见，不纳入
      p = p.parentElement; d++;
    }
    return input.parentElement && isVisible(input.parentElement) ? input.parentElement : null;
  }

  function hitTest(target) {
    const r = target.getBoundingClientRect();
    if (r.top < 0 || r.left < 0 || r.bottom > innerHeight || r.right > innerWidth) return "offscreen";
    const x = r.left + r.width / 2, y = r.top + r.height / 2;
    const top = document.elementFromPoint(x, y);
    if (!top) return "none";
    if (top === target || target.contains(top) || top.contains(target)) return "ok";
    if (top.closest && top.closest("#caidao-helper-host")) return "panel";
    return "other:" + top.tagName;
  }

  function dispatchMouse(el) {
    const r = el.getBoundingClientRect();
    const x = r.left + r.width / 2, y = r.top + r.height / 2;
    const opts = { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0, view: window };
    el.dispatchEvent(new MouseEvent("mousedown", opts));
    el.dispatchEvent(new MouseEvent("mouseup", opts));
    el.dispatchEvent(new MouseEvent("click", opts));
  }

  function classSig(el) {
    return (el.className || "") + "|" + (el.parentElement ? el.parentElement.className : "") + "|" + (el.getAttribute("aria-checked") || "") + "|" + (el.getAttribute("checked") || "");
  }
  async function selectOptionCustom(opt) {
    const el = opt.el;
    const child = el.querySelector && el.querySelector("span,i,em,b,label,input");
    const sigOf = () => classSig(el) + "#" + (child ? classSig(child) : "");
    const baseSig = sigOf();
    try { el.click(); } catch (e) {}
    await sleep(120);
    if (sigOf() !== baseSig) return { ok: true, how: "click", baseSig, selSig: sigOf() };
    if (child) { try { child.click(); } catch (e) {} await sleep(120); if (sigOf() !== baseSig) return { ok: true, how: "childclick", baseSig, selSig: sigOf() }; }
    try { dispatchMouse(el); } catch (e) {}
    await sleep(120);
    if (sigOf() !== baseSig) return { ok: true, how: "mouse", baseSig, selSig: sigOf() };
    return { ok: true, how: "assume", baseSig, selSig: sigOf() };
  }
  function customSelected(opt) {
    const el = opt.el;
    const child = el.querySelector && el.querySelector("span,i,em,b,label,input");
    return classSig(el) + "#" + (child ? classSig(child) : "");
  }

  async function selectOption(opt) {
    if (opt.custom) return selectOptionCustom(opt);
    const input = opt.el;
    try {
      // ① 原生 click
      if (isVisible(input)) {
        try { input.click(); } catch (e) {}
        if (input.checked) return { ok: true, how: "click" };
      }
      // ② 置状态 + 事件
      try { setChecked(input); if (input.checked) return { ok: true, how: "set" }; } catch (e) {}
      // ③ 可见替身
      const proxy = findVisibleProxy(input);
      if (proxy) {
        try { proxy.click(); } catch (e) {}
        if (input.checked) return { ok: true, how: "proxy" };
      }
      // ④ 坐标点击（处理遮挡 / isTrusted）
      input.scrollIntoView({ block: "center", inline: "center" });
      await sleep(60);
      const host = document.getElementById("caidao-helper-host");
      let hit = hitTest(input);
      let prevDisp = null;
      if (hit === "panel" && host) { prevDisp = host.style.display; host.style.display = "none"; await sleep(30); hit = hitTest(input); }
      if (hit === "ok") dispatchMouse(input);
      else if (proxy && hitTest(proxy) === "ok") dispatchMouse(proxy);
      if (prevDisp !== null && host) host.style.display = prevDisp;
      if (input.checked) return { ok: true, how: "mouse" };
      // ⑤ 强制置位兜底
      try { setChecked(input); } catch (e) {}
      return { ok: input.checked, how: "force" };
    } catch (e) {
      return { ok: false, how: "error", err: String(e) };
    }
  }

  /* ---------------- UI ---------------- */
  const host = document.createElement("div");
  host.id = "caidao-helper-host";
  document.documentElement.appendChild(host);
  const root = host.attachShadow({ mode: "open" });
  root.innerHTML = `
  <style>
    *{box-sizing:border-box;font-family:-apple-system,"Microsoft YaHei",sans-serif}
    .panel{position:fixed;right:16px;top:80px;width:340px;background:#fff;border:1px solid #d0d7de;border-radius:12px;box-shadow:0 8px 30px rgba(0,0,0,.18);z-index:2147483647;color:#1f2328;font-size:13px}
    .hd{display:flex;align-items:center;gap:8px;padding:8px 10px;background:linear-gradient(90deg,#0ea5e9,#2563eb);color:#fff;border-radius:12px 12px 0 0;cursor:move;user-select:none;font-weight:600}
    .hd .grow{flex:1}
    .hd button{background:rgba(255,255,255,.2);border:0;color:#fff;border-radius:6px;cursor:pointer;padding:2px 7px;font-size:13px}
    .hd button:hover{background:rgba(255,255,255,.35)}
    .bd{padding:10px}
    .row{display:flex;gap:6px;align-items:center;margin-bottom:8px}
    .row.wrap{flex-wrap:wrap}
    textarea,select{width:100%;border:1px solid #d0d7de;border-radius:8px;padding:6px;font-size:13px;resize:vertical}
    button.btn{border:1px solid #d0d7de;background:#f6f8fa;border-radius:8px;padding:6px 10px;cursor:pointer;font-size:13px}
    button.btn:hover{background:#eef1f4}
    button.primary{background:#2563eb;border-color:#2563eb;color:#fff}
    button.primary:hover{background:#1d4ed8}
    .lbl{color:#57606a;margin:6px 0 3px;font-size:12px}
    .opts{max-height:150px;overflow:auto;border:1px dashed #e1e4e8;border-radius:8px;padding:6px;margin-bottom:8px}
    .opt{display:flex;gap:6px;padding:3px 4px;border-radius:6px}
    .opt .k{font-weight:700;color:#2563eb;min-width:16px}
    .opt.sel{background:#e7f5ea}
    .ans{white-space:pre-wrap;background:#f6f8fa;border-radius:8px;padding:8px;min-height:34px;margin-bottom:8px;line-height:1.5}
    .hint{font-size:12px;color:#8b949e;min-height:16px}
    .hint.err{color:#cf222e}
    .hint.ok{color:#1a7f37}
    .min .bd{display:none}
    .chip{display:inline-block;background:#eef2ff;border-radius:6px;padding:1px 6px;margin:1px}
    .settings{padding:10px;border-top:1px solid #e1e4e8}
    .settings input{width:100%;border:1px solid #d0d7de;border-radius:8px;padding:6px;font-size:13px}
    .settings .row{margin-top:6px}
  </style>
  <div class="panel" id="panel">
    <div class="hd" id="hd">
      <span>财答助手</span><span class="grow"></span>
      <button id="btnSettings" title="设置 API">⚙</button>
      <button id="btnMin" title="最小化">—</button>
    </div>
    <div class="bd">
      <div class="row">
        <button class="btn" id="btnScan">🔍 识别题目</button>
        <select id="selQ" style="flex:1"></select>
      </div>
      <div class="lbl">题干（可手动修正）</div>
      <textarea id="stem" rows="3" placeholder="识别后这里会显示题干；若为空可手动粘贴"></textarea>
      <div class="lbl">选项（自动识别）</div>
      <div class="opts" id="opts"><span style="color:#8b949e">—</span></div>
      <div class="row wrap">
        <button class="btn primary" id="btnAsk">🤖 AI 答题</button>
        <label style="display:flex;gap:4px;align-items:center;font-size:12px;color:#57606a">
          <input type="checkbox" id="chkAuto"> 答完自动回填
        </label>
      </div>
      <div class="ans" id="ans">未作答</div>
      <div class="row wrap">
        <button class="btn" id="btnFill">✍ 按答案点选/回填</button>
        <button class="btn" id="btnClear">清空高亮</button>
        <button class="btn" id="btnDiag" title="复制页面诊断信息（调试适配用）">🩺 诊断</button>
      </div>
      <div class="row wrap" style="border-top:1px dashed #e1e4e8;padding-top:8px">
        <button class="btn primary" id="btnAuto">▶ 自动连答</button>
        <button class="btn" id="btnStop" disabled>■ 停止</button>
        <label style="display:flex;gap:4px;align-items:center;font-size:12px;color:#cf222e">
          <input type="checkbox" id="chkSubmit"> 自动交卷(不可逆)
        </label>
      </div>
      <div class="hint" id="hint"></div>
    </div>
    <div class="settings" id="settings" style="display:none">
      <div class="lbl">API Base（不含 /chat/completions）</div>
      <input id="cfgBase" placeholder="https://api.deepseek.com/v1" />
      <div class="row wrap">
        <button class="btn" data-base="https://api.deepseek.com/v1" data-model="deepseek-chat">DeepSeek</button>
        <button class="btn" data-base="https://api.openai.com/v1" data-model="gpt-4o-mini">OpenAI</button>
        <button class="btn" data-base="https://dashscope.aliyuncs.com/compatible-mode/v1" data-model="qwen-plus">通义</button>
      </div>
      <div class="lbl">API Key</div>
      <input id="cfgKey" type="password" placeholder="sk-..." autocomplete="off" />
      <div class="lbl">模型名</div>
      <input id="cfgModel" placeholder="deepseek-chat" />
      <div class="lbl">温度</div>
      <input id="cfgTemp" type="number" step="0.1" min="0" max="1" placeholder="0.2" />
      <label style="display:flex;gap:6px;align-items:center;font-size:12px;color:#57606a;margin-top:8px"><input type="checkbox" id="cfgAuto"> 答完自动回填</label>
      <div class="row wrap">
        <button class="btn primary" id="cfgSave">保存</button>
        <button class="btn" id="cfgTest">测试连接</button>
        <button class="btn" id="cfgClose">收起</button>
      </div>
      <div class="hint" id="cfgHint"></div>
    </div>
  </div>`;

  const $ = (id) => root.getElementById(id);
  const panel = $("panel"), hd = $("hd"), stemEl = $("stem"), optsEl = $("opts"),
    ansEl = $("ans"), hintEl = $("hint"), selQ = $("selQ"), chkAuto = $("chkAuto");

  let questions = [], currentIndex = 0, currentAnswer = null, highlighted = [], lastQ = null;

  function setHint(msg, type) { hintEl.textContent = msg || ""; hintEl.className = "hint" + (type ? " " + type : ""); }

  function cur() { return questions[currentIndex] || null; }

  function renderOpts() {
    const q = cur();
    optsEl.innerHTML = "";
    if (!q || !q.options.length) { optsEl.innerHTML = '<span style="color:#8b949e">—</span>'; return; }
    q.options.forEach((o) => {
      const d = document.createElement("div");
      d.className = "opt";
      d.innerHTML = '<span class="k">' + o.key + "</span><span>" + (o.label || "(无文字)") + "</span>";
      optsEl.appendChild(d);
    });
  }

  function renderCurrent() {
    const q = cur();
    if (!q) { stemEl.value = ""; renderOpts(); return; }
    stemEl.value = q.stem || "";
    renderOpts();
    ansEl.textContent = "未作答";
    currentAnswer = null;
  }

  function scan() {
    questions = extract();
    selQ.innerHTML = "";
    if (!questions.length) {
      const ri = resultInfo();
      if (ri) setHint("本题结果页：我的答案 " + (ri.mine || "?") + " / 正确答案 " + (ri.correct || "?") + "，点『继续答题』进入下一题（自动连答会自动点）", "ok");
      else setHint("未识别到题目（可能是图片题或结构特殊，可手动粘贴题干）", "err");
      renderCurrent(); return;
    }
    questions.forEach((q, i) => {
      const opt = document.createElement("option");
      const t = (q.kind === "fill" ? "填空" : q.subType === "multiple" ? "多选" : q.subType === "judge" ? "判断" : "单选");
      const preview = clean(q.stem || (q.options[0] && q.options[0].label) || "").slice(0, 14);
      opt.value = i; opt.textContent = "第" + (i + 1) + "题(" + t + ") " + preview;
      selQ.appendChild(opt);
    });
    currentIndex = 0; selQ.value = "0";
    renderCurrent();
    setHint("识别到 " + questions.length + " 个题组，共 " + questions.reduce((a, q) => a + (q.kind === "fill" ? q.fillInputs.length : q.options.length), 0) + " 个选项", "ok");
  }

  function clearHighlight() {
    highlighted.forEach((el) => { try { el.style.outline = ""; el.style.outlineOffset = ""; } catch (e) {} });
    highlighted = [];
  }

  function mark(el, ok) {
    const box = el.closest && el.closest("label") ? el.closest("label") : el.parentElement || el;
    try {
      box.style.outline = "3px solid " + (ok ? "#22c55e" : "#ef4444");
      box.style.outlineOffset = "2px";
      highlighted.push(box);
    } catch (e) {}
  }

  function judgeSyn(t) {
    const m = { "对": "正确", "错": "错误", "是": "正确", "否": "错误", "√": "正确", "×": "错误", "T": "正确", "F": "错误" };
    return m[t] || t;
  }

  function matchOption(q, token) {
    const t = String(token).trim();
    let o = q.options.find((x) => x.key.toUpperCase() === t.toUpperCase());
    if (o) return o;
    o = q.options.find((x) => clean(x.label) === clean(t));
    if (o) return o;
    const jt = judgeSyn(t);
    o = q.options.find((x) => x.label && (x.label.includes(t) || x.label.includes(jt) || jt.includes(clean(x.label))));
    return o || null;
  }

  async function doFill() {
    const q = cur();
    if (!q) { setHint("先识别题目", "err"); return { okCount: 0, total: 0 }; }
    if (!currentAnswer || !currentAnswer.answer || !currentAnswer.answer.length) { setHint("还没有答案，先点 AI 答题", "err"); return { okCount: 0, total: 0 }; }
    clearHighlight();

    if (q.kind === "fill") {
      const vals = currentAnswer.answer;
      q.fillInputs.forEach((inp, i) => { if (vals[i] != null) setNativeValue(inp, vals[i]); });
      setHint("已填入 " + Math.min(vals.length, q.fillInputs.length) + " 个空，请核对", "ok");
      return { okCount: Math.min(vals.length, q.fillInputs.length), total: q.fillInputs.length };
    }

    // 选择题：展开可能的连写字母串
    let tokens = [];
    currentAnswer.answer.forEach((a) => {
      if (/^[A-Za-z]{2,}$/.test(a) && q.subType === "multiple") tokens.push(...a.split(""));
      else tokens.push(a);
    });

    const results = [];
    const picked = [];
    for (const tk of tokens) {
      const o = matchOption(q, tk);
      if (!o) { results.push({ tk, ok: false, msg: "未匹配到选项" }); continue; }
      const r = await selectOption(o);
      mark(o.el, r.ok);
      if (q.custom && o.custom) picked.push({ o, selSig: r.selSig });
      results.push({ tk, ok: r.ok, msg: r.how || "" });
    }
    // 多选题（自定义选项）：复核每个目标选项仍处“已选中”，防止后点把前点取消
    if (q.custom && q.subType === "multiple" && picked.length > 1) {
      for (let pass = 0; pass < 3; pass++) {
        let fixed = false;
        for (const p of picked) {
          if (p.selSig && customSelected(p.o) !== p.selSig) { await selectOptionCustom(p.o); fixed = true; }
        }
        if (!fixed) break;
      }
    }
    const okCount = results.filter((r) => r.ok).length;
    const detail = results.map((r) => (r.ok ? "✅" : "❌") + r.tk + (r.ok ? "" : "(" + r.msg + ")")).join(" ");
    const extra = (q && q.custom) ? "（已选中选项，点『答题』提交本题）" : "";
    setHint("回填完成 " + okCount + "/" + results.length + "：" + detail + extra, okCount === results.length ? "ok" : "err");
    return { okCount, total: results.length };
  }

  /* ---------------- 自动连答循环 ---------------- */
  function getAuto() {
    return new Promise((res) => { try { chrome.storage.local.get({ autoRun: { running: false, autoSubmit: false, count: 0 } }, (c) => res(c.autoRun || { running: false })); } catch (e) { res({ running: false }); } });
  }
  function setAuto(obj) {
    return new Promise((res) => { try { chrome.storage.local.set({ autoRun: Object.assign({ running: false, autoSubmit: false, count: 0 }, obj) }, res); } catch (e) { res(); } });
  }

  function visibleButtons() {
    return [...document.querySelectorAll('button, a, input[type="button"], input[type="submit"], [role="button"]')].filter(isVisible);
  }
  function findByText(re) {
    for (const b of visibleButtons()) {
      if (b.disabled) continue;
      const t = clean(b.innerText || b.value || b.getAttribute("aria-label") || "");
      if (t && re.test(t)) return b;
    }
    return null;
  }
  function deepFindByText(re) {
    const all = [...document.querySelectorAll('a,button,input[type="button"],input[type="submit"],[role="button"],div,span,li,label,td')];
    let best = null, bestLen = 1e9;
    for (const el of all) {
      if (!isVisible(el)) continue;
      const t = clean(el.innerText || el.value || el.textContent || "");
      if (!t || t.length > 30) continue;
      if (re.test(t) && t.length < bestLen) { best = el; bestLen = t.length; }
    }
    return best;
  }
  const NEXT_RE = /下一题|下一頁|下一页|下一題|继续答题|继续|繼續/;
  const SUBMIT_RE = /提交试卷|交卷并提交|交卷|提交答案|提交|完成考试|submit/i;

  function currentSig() {
    let qq = [];
    try { qq = extract(); } catch (e) {}
    return clean((qq[0] && qq[0].stem) || "") + "|" + getProgress() + "|" + location.href + "|" + qq.length;
  }

  async function waitChange(sig, ms) {
    const t0 = Date.now();
    while (Date.now() - t0 < (ms || 8000)) {
      await sleep(350);
      if (currentSig() !== sig) return true;
    }
    return false;
  }

  // 等待“内容变化 或 出现结果页”任一发生
  async function waitResultOrChange(sig, ms) {
    const t0 = Date.now();
    while (Date.now() - t0 < (ms || 9000)) {
      await sleep(350);
      if (resultInfo()) return true;
      if (currentSig() !== sig) return true;
    }
    return false;
  }

  // 结果页（答完单题后：我的答案/正确答案/官方解析/继续答题）
  function resultInfo() {
    const t = clean(document.body ? document.body.innerText : "");
    if (!/正确答案/.test(t)) return null;
    const pick = (re) => { const m = t.match(re); return m ? m[1] : ""; };
    const correct = pick(/正确答案[\s:：]*([A-Ha-h]{1,6}|正确|错误|对|错|√|×)/);
    const mine = pick(/我的答案[\s:：]*([A-Ha-h]{1,6}|正确|错误|对|错|√|×)/);
    const nextBtn = findByText(/继续答题|继续|下一题|下一頁|下一页/) || deepFindByText(/继续答题|继续|下一题|下一頁|下一页/);
    return { isResult: true, correct, mine, nextBtn };
  }

  function bankKey(s) { return String(s || "").replace(/\s+/g, "").slice(0, 100); }
  function getBank() { return new Promise((res) => { try { chrome.storage.local.get({ qbank: {} }, (c) => res(c.qbank || {})); } catch (e) { res({}); } }); }
  function putBank(b) { return new Promise((res) => { try { chrome.storage.local.set({ qbank: b }, res); } catch (e) { res(); } }); }

  async function handleResult(ri) {
    try {
      if (ri && ri.correct && lastQ && lastQ.stem) {
        const bank = await getBank();
        bank[bankKey(lastQ.stem)] = { stem: String(lastQ.stem).slice(0, 120), correct: ri.correct, label: ((lastQ.options || []).find((o) => o.key === ri.correct) || {}).label || "", ts: Date.now() };
        await putBank(bank);
      }
    } catch (e) {}
    const before = currentSig();
    setHint("结果页：我的 " + (ri.mine || "?") + " / 正确答案 " + (ri.correct || "?") + " → 点『继续答题』进入下一题", "ok");
    try { ri.nextBtn.click(); } catch (e) {}
    let changed = await waitChange(before);
    if (!changed) { const c = findByText(/^确定$|^是$|继续/); if (c) { try { c.click(); } catch (e) {} changed = await waitChange(before); } }
    return changed;
  }

  async function doSubmit(btn) {
    const oc = window.confirm;
    try { window.confirm = () => true; } catch (e) {}
    setHint("🚀 自动交卷中…");
    try { btn.click(); } catch (e) {}
    await sleep(1200);
    try { window.confirm = oc; } catch (e) {}
    setHint("✅ 已尝试提交，请核对结果页", "ok");
  }

  let looping = false;
  async function loopStep() {
    if (looping) return;
    looping = true;
    try {
      const st = await getAuto();
      if (!st.running) return;
      if ((st.count || 0) > 300) { await setAuto({ running: false }); setHint("⚠ 超过 300 题，自动停止"); return; }
      scan();
      const ri = resultInfo();
      if (ri) {
        const ok = await handleResult(ri);
        if (!ok) { setHint("结果页未推进，刷新页面继续…", "err"); safeReload(); return; }
        const stx = await getAuto();
        if (stx.running) setTimeout(loopStep, 250);
        return;
      }
      if (!questions.length) {
        const att = (window.__caidoEmpty || 0) + 1; window.__caidoEmpty = att;
        if (att <= 12) { looping = false; setTimeout(loopStep, 700); return; }
        window.__caidoEmpty = 0;
        await setAuto({ running: false }); setHint("自动连答结束：连续未识别到题目"); return;
      }
      window.__caidoEmpty = 0;

      setHint("自动连答中… 已处理 " + (st.count || 0) + " 题");
      const before = currentSig();
      let asked = await ask();
      if (!asked) { await sleep(900); asked = await ask(); }
      if (!asked) { await setAuto({ running: false }); setHint("AI 未返回答案，已停止（不提交空白）。请检查 Model=deepseek-chat / Key / 网络", "err"); return; }
      await sleep(200);
      const fr = await doFill();
      if (!fr || !fr.okCount) { await setAuto({ running: false }); setHint("未能选中任何选项，已停止（不提交空白）", "err"); return; }
      await sleep(500);

      const q = cur();
      const actionEl = (q && q.custom) ? (q.actionEl || findByText(/^答题$|^提交本题$/)) : null;
      const submit = findByText(SUBMIT_RE);
      const next = findByText(NEXT_RE);

      if (actionEl) {
        await setAuto({ count: (st.count || 0) + 1, running: true, autoSubmit: st.autoSubmit });
        try { actionEl.click(); } catch (e) {}
        let changed = await waitResultOrChange(before, 9000);
        if (!changed) {
          const conf = findByText(/^提交$|^确定$|^交卷$|^是$/);
          if (conf) { try { conf.click(); } catch (e) {} changed = await waitResultOrChange(before, 6000); }
        }
        if (!changed) { await setAuto({ running: false }); setHint("点『答题』后未推进，可能已到最后一题或需人工确认", "ok"); return; }
        const riNow = resultInfo();
        if (riNow) {
          const okR = await handleResult(riNow);
          if (!okR) { setHint("结果页未推进，刷新页面继续…", "err"); safeReload(); return; }
        }
        await sleep(300);
      } else if (submit && !next) {
        if (st.autoSubmit) { await setAuto({ running: false }); await doSubmit(submit); }
        else { await setAuto({ running: false }); setHint("🚦 已答到最后一题，请手动点「提交」（勾选『自动交卷』可自动提交）", "ok"); }
        return;
      } else if (next) {
        await setAuto({ count: (st.count || 0) + 1, running: true, autoSubmit: st.autoSubmit });
        try { next.click(); } catch (e) {}
        const changed = await waitChange(before);
        if (!changed) { await setAuto({ running: false }); setHint("⚠ 点「下一题」后题目未变化，已停止（可能按钮文字/结构不同）", "err"); return; }
        await sleep(300);
      } else {
        await setAuto({ running: false }); setHint("⚠ 未找到推进按钮（答题/下一题/提交），已停止"); return;
      }
    } catch (e) {
      await setAuto({ running: false });
      setHint("自动连答出错：" + String(e), "err");
    } finally {
      looping = false;
    }
    // SPA 情况继续；整页刷新会重启脚本，由 init 里的 resume 接着跑
    const st2 = await getAuto();
    if (st2.running) setTimeout(loopStep, 200);
  }

  async function startAuto() {
    const autoSubmit = $("chkSubmit").checked;
    await setAuto({ running: true, autoSubmit, count: 0 });
    $("btnAuto").disabled = true; $("btnStop").disabled = false;
    setHint("自动连答已启动…" + (autoSubmit ? "（将自动交卷）" : "（最后一题停下等你提交）"));
    loopStep();
  }
  async function stopAuto() {
    await setAuto({ running: false });
    $("btnAuto").disabled = false; $("btnStop").disabled = true;
    setHint("已停止自动连答");
  }

  async function ask() {
    const q = cur();
    const stem = clean(stemEl.value);
    currentAnswer = null;
    if (!stem) { setHint("题干为空", "err"); return false; }
    const payload = {
      stem,
      kind: q && q.kind === "fill" ? "fill" : "choice",
      subType: q ? q.subType : "single",
      options: q && q.options ? q.options.map((o) => ({ key: o.key, label: o.label })) : []
    };
    lastQ = { stem: payload.stem, options: payload.options, kind: payload.kind, subType: payload.subType };

    // 题库优先：结果页曾记录过正确答案的话直接用，省一次模型调用
    let bankHit = null;
    if (payload.kind !== "fill") {
      try { const b = await getBank(); bankHit = b[bankKey(payload.stem)] || null; } catch (e) {}
    }
    if (bankHit && bankHit.correct) {
      currentAnswer = { answer: [bankHit.correct], reason: "题库命中：" + (bankHit.label || bankHit.correct) };
    } else {
      ansEl.textContent = "思考中…";
      setHint("请求大模型…");
      const resp = await send({ type: "askLLM", payload });
      if (!resp || !resp.ok) { ansEl.textContent = "❌ 失败"; setHint(resp && resp.error ? resp.error : "请求失败", "err"); return false; }
      currentAnswer = resp.parsed || { answer: [] };
    }
    if (!currentAnswer || !(currentAnswer.answer || []).length) {
      ansEl.textContent = "❌ 无有效答案";
      setHint("AI 未返回有效答案（可能超时）。已停止、不提交空白。请确认 Model=deepseek-chat、Key 有效、网络通畅", "err");
      return false;
    }

    const ans = (currentAnswer.answer || []).join(" / ") || "(空)";
    ansEl.innerHTML = '<b>答案：</b>' + ans + (currentAnswer.reason ? '\n<span style="color:#57606a">' + currentAnswer.reason + "</span>" : "");
    setHint("已得到答案" + (chkAuto.checked ? "，自动回填中…" : "，点『按答案点选/回填』应用"), "ok");
    if (chkAuto.checked) await doFill();
    return true;
  }

  // 事件绑定
  $("btnScan").addEventListener("click", scan);
  $("btnAsk").addEventListener("click", ask);
  $("btnFill").addEventListener("click", doFill);
  $("btnClear").addEventListener("click", () => { clearHighlight(); setHint("已清空高亮"); });
  $("btnDiag").addEventListener("click", async () => {
    try {
      const nb = findByText(NEXT_RE), sb = findByText(SUBMIT_RE);
      const cnt = (sel, r) => { try { return document.querySelectorAll(sel).length; } catch (e) { return -1; } };
      const frames = [];
      document.querySelectorAll("iframe, frame").forEach((f) => {
        const info = { src: f.src || f.getAttribute("src") || "" };
        try {
          const d = f.contentDocument;
          if (d) {
            info.accessible = true;
            info.radios = d.querySelectorAll('input[type="radio"]').length;
            info.checkboxes = d.querySelectorAll('input[type="checkbox"]').length;
            info.textLen = d.body ? d.body.innerText.length : 0;
            info.text = d.body ? clean(d.body.innerText).slice(0, 300) : "";
          } else { info.accessible = false; }
        } catch (e) { info.accessible = false; info.err = String(e); }
        frames.push(info);
      });
      const cand = [...document.querySelectorAll('[class*="option"],[class*="answer"],[class*="choice"],[class*="radio"],[class*="item"],[class*="timu"],[class*="question"],[class*="title"],[role="radio"],[role="checkbox"]')]
        .slice(0, 18).map((e) => ({ tag: e.tagName, cls: String(e.className).slice(0, 50), text: clean(e.innerText).slice(0, 40) }));
      const btnTexts = [...document.querySelectorAll('button, a, input[type="button"], input[type="submit"], [role="button"]')]
        .filter(isVisible).map((b) => clean(b.innerText || b.value || "")).filter(Boolean).slice(0, 40);

      const data = {
        url: location.href, title: document.title, isTop: window.top === window,
        counts: {
          radio: cnt('input[type="radio"]'), checkbox: cnt('input[type="checkbox"]'),
          input: cnt("input"), textarea: cnt("textarea"), select: cnt("select"),
          button: cnt("button"), a: cnt("a"), iframe: cnt("iframe"), shadowHost: cnt("*")
        },
        questions: extract().map((q) => ({ kind: q.kind, subType: q.subType, stem: q.stem, options: (q.options || []).map((o) => ({ key: o.key, label: o.label })) })),
        nextBtn: nb ? clean(nb.innerText || nb.value) : null,
        submitBtn: sb ? clean(sb.innerText || sb.value) : null,
        iframes: frames,
        customPick: (function () {
          try {
            const c = customChoice();
            if (!c) return null;
            return { stem: c.stem, subType: c.subType, options: c.options.map((o) => ({ key: o.key, label: o.label })), sampleOuter: (c.options[0] && c.options[0].el.outerHTML || "").slice(0, 320) };
          } catch (e) { return { err: String(e) }; }
        })(),
        actionBtn: (function () {
          const b = findByText(/^答题$|^提交本题$|^确定$/);
          return b ? { tag: b.tagName, cls: String(b.className).slice(0, 40), outer: (b.outerHTML || "").slice(0, 220) } : null;
        })(),
        progress: getProgress(),
        optionLikeCandidates: cand,
        visibleButtonTexts: btnTexts,
        bodySnippet: (document.body ? clean(document.body.innerText) : "").slice(0, 800)
      };
      const txt = JSON.stringify(data, null, 2);
      try { await navigator.clipboard.writeText(txt); setHint("深度诊断已复制到剪贴板，粘贴给我即可", "ok"); }
      catch (e) { try { window.prompt("复制以下诊断信息（Ctrl+A 全选复制）：", txt); } catch (e2) { ansEl.textContent = txt.slice(0, 500); } setHint("已弹出诊断文本，请手动复制", "ok"); }
    } catch (e) { setHint("诊断失败：" + e, "err"); }
  });
  $("btnSettings").addEventListener("click", () => {
    const s = $("settings");
    showSettings(s.style.display === "none" || !s.style.display);
  });
  $("btnMin").addEventListener("click", () => panel.classList.toggle("min"));
  $("btnAuto").addEventListener("click", startAuto);
  $("btnStop").addEventListener("click", stopAuto);
  selQ.addEventListener("change", () => { currentIndex = parseInt(selQ.value, 10) || 0; renderCurrent(); });

  /* ---------------- 面板内嵌设置 ---------------- */
  const CDEF = { apiBase: "https://api.deepseek.com/v1", apiKey: "", model: "deepseek-chat", temperature: 0.2, autoFill: false };
  function isCtxAlive() { try { return !!(typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.id); } catch (e) { return false; } }
  function loadCfg() {
    try {
      chrome.storage.sync.get(CDEF, (c) => {
        $("cfgBase").value = c.apiBase; $("cfgKey").value = c.apiKey; $("cfgModel").value = c.model;
        $("cfgTemp").value = c.temperature; $("cfgAuto").checked = !!c.autoFill;
      });
    } catch (e) {}
  }
  function readCfg() {
    return {
      apiBase: $("cfgBase").value.trim() || CDEF.apiBase,
      apiKey: $("cfgKey").value.trim(),
      model: $("cfgModel").value.trim() || CDEF.model,
      temperature: parseFloat($("cfgTemp").value) || 0.2,
      autoFill: $("cfgAuto").checked
    };
  }
  function showSettings(show) {
    $("settings").style.display = show ? "block" : "none";
    const bd = panel.querySelector(".bd");
    if (bd) bd.style.display = show ? "none" : "block";
    if (show) loadCfg();
  }
  $("cfgSave").addEventListener("click", () => {
    const cfg = readCfg();
    if (!isCtxAlive()) { $("cfgHint").textContent = "扩展已重载：请按 F5 刷新本页后再保存"; $("cfgHint").className = "hint err"; return; }
    try {
      chrome.storage.sync.set(cfg, () => {
        if (chrome.runtime && chrome.runtime.lastError) { $("cfgHint").textContent = "保存失败：" + chrome.runtime.lastError.message; $("cfgHint").className = "hint err"; return; }
        $("cfgHint").textContent = "已保存 ✅"; $("cfgHint").className = "hint ok"; chkAuto.checked = cfg.autoFill;
      });
    } catch (e) {
      const inv = /invalidated/i.test(String(e));
      $("cfgHint").textContent = inv ? "扩展已重载：请按 F5 刷新本页后再保存" : ("保存失败：" + e);
      $("cfgHint").className = "hint err";
    }
  });
  $("cfgTest").addEventListener("click", async () => {
    const cfg = readCfg();
    $("cfgHint").textContent = "测试中…"; $("cfgHint").className = "hint";
    const r = await send({ type: "testLLM", payload: cfg });
    if (r && r.ok) { $("cfgHint").textContent = "连接成功 ✅ " + (r.content || "").slice(0, 30); $("cfgHint").className = "hint ok"; }
    else {
      const msg = String((r && r.error) || "无响应");
      $("cfgHint").textContent = /invalidated/i.test(msg) ? "扩展已重载：请按 F5 刷新本页后重试" : ("失败：" + msg);
      $("cfgHint").className = "hint err";
    }
  });
  $("cfgClose").addEventListener("click", () => showSettings(false));
  root.querySelectorAll(".settings [data-base]").forEach((b) => {
    b.addEventListener("click", () => { $("cfgBase").value = b.dataset.base; $("cfgModel").value = b.dataset.model; });
  });

  // 拖动
  (function drag() {
    let sx, sy, ox, oy, on = false;
    hd.addEventListener("mousedown", (e) => {
      if (e.target.tagName === "BUTTON") return;
      on = true; const r = panel.getBoundingClientRect(); ox = r.left; oy = r.top;
      sx = e.clientX; sy = e.clientY; panel.style.right = "auto"; panel.style.left = ox + "px"; panel.style.top = oy + "px";
      e.preventDefault();
    });
    window.addEventListener("mousemove", (e) => { if (!on) return; panel.style.left = (ox + e.clientX - sx) + "px"; panel.style.top = (oy + e.clientY - sy) + "px"; });
    window.addEventListener("mouseup", () => { on = false; });
  })();

  // 初始化
  if (!isCtxAlive()) { setHint("检测到扩展已重载：请按 F5 刷新本页后再操作（否则保存/调用会报 Extension context invalidated）", "err"); }
  try { chrome.storage.sync.get({ autoFill: false }, (c) => { chkAuto.checked = !!c.autoFill; }); } catch (e) {}
  setTimeout(() => { try { scan(); } catch (e) {} }, 600);

  // 整页刷新型答题：若自动连答处于运行态，刷新后自动续跑
  try {
    chrome.storage.local.get({ autoRun: { running: false } }, (c) => {
      if (c.autoRun && c.autoRun.running) {
        $("btnAuto").disabled = true; $("btnStop").disabled = false;
        $("chkSubmit").checked = !!c.autoRun.autoSubmit;
        setTimeout(() => { try { loopStep(); } catch (e) {} }, 900);
      }
    });
  } catch (e) {}

  // 动态加载重扫
  const mo = new MutationObserver(() => {});
  try { mo.observe(document.body, { childList: true, subtree: true }); } catch (e) {}

  // —— 页面整块重写/扩展被重载会留下“画面还在、事件已死”的假面板：刷新页面让脚本全新绑定 ——
  function safeReload() {
    try {
      const now = Date.now(), k = "caido_reload_ts";
      const last = Number(sessionStorage.getItem(k) || 0);
      if (now - last < 4000) return false;      // 4 秒内只刷新一次，避免死循环
      sessionStorage.setItem(k, String(now));
      setHint("页面已刷新，正在恢复自动连答…");
      location.reload();
      return true;
    } catch (e) { return false; }
  }

  // 面板节点被移除 = 页面整块重写：刷新恢复（刷新后自动续跑）
  setInterval(() => {
    try {
      if (!host.isConnected) {
        if (safeReload()) return;
        const tgt = document.body || document.documentElement;   // 刷新被节流时退化为就地挂回
        try { tgt.appendChild(document.adoptNode(host)); }
        catch (e1) { try { document.documentElement.appendChild(host); } catch (e2) {} }
      }
    } catch (e) {}
  }, 800);

  // 扩展被重载后旧脚本成孤儿：chrome API 全部失效（按钮有动画、点了却没反应）→ 刷新恢复
  setInterval(() => {
    try { if (!isCtxAlive()) safeReload(); } catch (e) {}
  }, 1200);

  // —— 自动连答自愈：结果页已出现但主循环丢失（页面整块重写/定时器被清空）时补跑 ——
  setInterval(async () => {
    try {
      if (looping) return;
      const st = await getAuto();
      if (!st.running) return;
      if (resultInfo()) { try { loopStep(); } catch (e) {} }
    } catch (e) {}
  }, 1500);

  // —— 前进/后退/页面恢复时重扫（SPA 或 history 导航） ——
  window.addEventListener("pageshow", () => {
    try { if (!host.isConnected && !safeReload()) { const t = document.body || document.documentElement; t.appendChild(host); } } catch (e) {}
    try { scan(); } catch (e) {}
  });
  window.addEventListener("popstate", () => { try { scan(); } catch (e) {} });
})();
