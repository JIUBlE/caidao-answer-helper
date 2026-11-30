// 财答助手 · background service worker
// 负责调用大模型 API（放在后台可绕开页面 CORS，并集中保管配置读取）

const DEFAULTS = {
  apiBase: "https://api.deepseek.com/v1",
  apiKey: "",
  model: "deepseek-chat",
  temperature: 0.2,
  autoFill: false
};

async function getCfg() {
  try {
    return await chrome.storage.sync.get(DEFAULTS);
  } catch (e) {
    return { ...DEFAULTS };
  }
}

function endpoint(base) {
  base = (base || "").trim().replace(/\/+$/, "");
  if (/\/chat\/completions$/.test(base)) return base;
  return base + "/chat/completions";
}

const SYSTEM_PROMPT =
  "你是严谨的中文考试答题助手，尤其精通会计、财务、税务（财刀网题库）方向的选择题、判断题与填空题。" +
  "你不编造，只依据题干与选项作答。你必须只输出一个 JSON 对象，不要输出任何额外说明文字。reason 字段控制在40字以内。"

function buildMessages(p) {
  const kind = p.kind === "fill" ? "填空题" : p.subType === "multiple" ? "多选题" : p.subType === "judge" ? "判断题" : "单选题";
  const lines = [`题目类型：${kind}`, `题干：${p.stem || ""}`];
  if (p.options && p.options.length) {
    lines.push("选项：");
    for (const o of p.options) lines.push(`${o.key}. ${o.label}`);
  }
  lines.push("");
  if (p.kind === "fill") {
    lines.push('请给出要填入的内容，按空的顺序排列。严格输出JSON：{"answer":["第一空","第二空"],"type":"fill","reason":"简要解析"}');
  } else if (p.subType === "multiple") {
    lines.push('本题是多选题：通常有 2 个及以上正确选项，必须把所有正确项都列全（漏选、多选都算错）。严格输出JSON：{"answer":["A","B"],"type":"multiple","reason":"简要解析"}');
  } else {
    lines.push('请作答。answer 填所选选项字母数组（单选/判断只有一个）。严格输出JSON：{"answer":["A"],"type":"single","reason":"简要解析"}');
  }
  return [
    { role: "system", content: SYSTEM_PROMPT },
    { role: "user", content: lines.join("\n") }
  ];
}

function stripFence(s) {
  s = (s || "").trim();
  s = s.replace(/^```(?:json)?/i, "").replace(/```$/, "").trim();
  return s;
}

function parseAnswer(txt) {
  let t = stripFence(txt);
  let obj = null;
  try { obj = JSON.parse(t); } catch (e) {}
  if (!obj) {
    const m = t.match(/\{[\s\S]*\}/);
    if (m) { try { obj = JSON.parse(m[0]); } catch (e) {} }
  }
  if (!obj) return { answer: [], type: "", reason: t.slice(0, 400) };
  let answer = obj.answer;
  if (answer == null) answer = [];
  if (typeof answer === "string") answer = [answer];
  if (!Array.isArray(answer)) answer = [String(answer)];
  answer = answer.map((x) => String(x).trim()).filter(Boolean);
  return { answer, type: obj.type || "", reason: obj.reason || obj.explain || "" };
}

async function callLLM(cfg, messages, maxTokens) {
  const body = { model: cfg.model, temperature: cfg.temperature, messages, stream: false };
  if (maxTokens) body.max_tokens = maxTokens;
  const ctrl = new AbortController();
  const timer = setTimeout(() => { try { ctrl.abort(); } catch (e) {} }, 25000);
  let r;
  try {
    r = await fetch(endpoint(cfg.apiBase), {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": "Bearer " + cfg.apiKey
      },
      body: JSON.stringify(body),
      signal: ctrl.signal
    });
  } catch (e) {
    clearTimeout(timer);
    return { ok: false, error: "请求超时/失败：" + String((e && e.message) || e) };
  }
  clearTimeout(timer);
  const text = await r.text();
  if (!r.ok) return { ok: false, error: "HTTP " + r.status + " · " + text.slice(0, 300) };
  let data;
  try { data = JSON.parse(text); } catch (e) { return { ok: false, error: "返回非 JSON：" + text.slice(0, 200) }; }
  const content = (data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content) || "";
  return { ok: true, content };
}

async function askLLM(p) {
  const cfg = await getCfg();
  if (!cfg.apiKey) return { ok: false, error: "未配置 API Key，请点面板右上角 ⚙ 设置" };
  if (!p || !p.stem) return { ok: false, error: "题干为空" };
  const resp = await callLLM(cfg, buildMessages(p), 400);
  if (!resp.ok) return resp;
  return { ok: true, raw: resp.content, parsed: parseAnswer(resp.content) };
}

async function testLLM(override) {
  const cfg = Object.assign(await getCfg(), override || {});
  if (!cfg.apiKey) return { ok: false, error: "缺少 API Key" };
  const resp = await callLLM(cfg, [{ role: "user", content: '只回复两个字：可用' }], 16);
  if (!resp.ok) return resp;
  return { ok: true, content: resp.content, model: cfg.model, endpoint: endpoint(cfg.apiBase) };
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg && msg.type === "askLLM") {
    askLLM(msg.payload).then(sendResponse).catch((e) => sendResponse({ ok: false, error: String((e && e.message) || e) }));
    return true;
  }
  if (msg && msg.type === "testLLM") {
    testLLM(msg.payload).then(sendResponse).catch((e) => sendResponse({ ok: false, error: String((e && e.message) || e) }));
    return true;
  }
});
