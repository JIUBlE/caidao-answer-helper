const DEFAULTS = {
  apiBase: "https://api.deepseek.com/v1",
  apiKey: "",
  model: "deepseek-chat",
  temperature: 0.2,
  autoFill: false
};

const $ = (id) => document.getElementById(id);
const statusEl = $("status");

function setStatus(msg, type) { statusEl.textContent = msg || ""; statusEl.className = "status " + (type || ""); }

function load() {
  chrome.storage.sync.get(DEFAULTS, (c) => {
    $("apiBase").value = c.apiBase;
    $("apiKey").value = c.apiKey;
    $("model").value = c.model;
    $("temperature").value = c.temperature;
    $("autoFill").checked = !!c.autoFill;
  });
}

function read() {
  return {
    apiBase: $("apiBase").value.trim() || DEFAULTS.apiBase,
    apiKey: $("apiKey").value.trim(),
    model: $("model").value.trim() || DEFAULTS.model,
    temperature: parseFloat($("temperature").value) || 0.2,
    autoFill: $("autoFill").checked
  };
}

$("save").addEventListener("click", () => {
  const cfg = read();
  try {
    chrome.storage.sync.set(cfg, () => {
      if (chrome.runtime && chrome.runtime.lastError) { setStatus("保存失败：" + chrome.runtime.lastError.message, "err"); return; }
      setStatus("已保存 ✅", "ok");
    });
  } catch (e) {
    setStatus(/invalidated/i.test(String(e)) ? "扩展已重载：请重新打开本页后保存" : ("保存失败：" + e), "err");
  }
});

$("test").addEventListener("click", () => {
  const cfg = read();
  setStatus("测试中…");
  try {
    chrome.runtime.sendMessage({ type: "testLLM", payload: cfg }, (r) => {
      if (chrome.runtime && chrome.runtime.lastError) { setStatus("错误：" + chrome.runtime.lastError.message, "err"); return; }
      if (!r || !r.ok) { setStatus("失败：" + ((r && r.error) || "无响应"), "err"); return; }
      setStatus("连接成功 ✅ " + (r.model || "") + " → " + (r.content || "").slice(0, 40), "ok");
    });
  } catch (e) {
    setStatus(/invalidated/i.test(String(e)) ? "扩展已重载：请重新打开本页" : ("错误：" + e), "err");
  }
});

document.querySelectorAll(".preset button").forEach((b) => {
  b.addEventListener("click", () => {
    $("apiBase").value = b.dataset.base;
    $("model").value = b.dataset.model;
  });
});

load();
