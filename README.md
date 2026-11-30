# 财答助手 · Caidao Answer Helper

> **AI-powered answering assistant for 财刀网 (caidao8.com) — Microsoft Edge / Chrome extension (Manifest V3).**
> 财刀网自动答题浏览器扩展：识别题干与选项 → 调用大模型（OpenAI 兼容接口）给出答案 → 可靠点选 / 回填 → 自动推进到下一题，全程可手动启停。

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Manifest](https://img.shields.io/badge/Manifest-V3-blue.svg)](manifest.json)
[![Version](https://img.shields.io/badge/version-1.0.0-brightgreen.svg)](CHANGELOG.md)

---

## 功能特性

- **三种题型**：单选（`<a>` 字母选项）、多选、判断题（`√ 正确 / × 错误`），另支持原生 `radio/checkbox` 与填空。
- **可靠点选**：5 层点击策略（原生 click → setter → 可见替身 → 坐标点击 + `elementFromPoint` 命中校验 → 强制置位），每层回读校验，多选 3 轮复核防止互相取消。
- **AI 答题**：OpenAI 兼容 `/chat/completions`，默认 DeepSeek，兼容 OpenAI / 通义 / Kimi / 智谱及第三方中转。
- **自动连答**：识别 → 答题 → 点选 → 点「答题」→ 结果页读「正确答案」→ 点「继续答题」→ 下一题；最后一题可选手动提交或自动交卷（默认关闭）。
- **本地题库**：结果页的正确答案自动入库，同题干再次出现时免模型调用。
- **自愈**：页面整块重写或扩展重载导致事件失效时自动刷新恢复，刷新后自动续跑。
- **不提交空白**：AI 无有效答案 / 未选中任何选项时停止，绝不点提交。
- **零依赖**：纯原生 JS，无需构建、无需 npm。

## 安装

1. 下载本仓库（`Code → Download ZIP`）或 `git clone`。
2. 打开 `edge://extensions`（Chrome 为 `chrome://extensions`），开启 **开发人员模式**。
3. 点 **加载解压缩的扩展**，选择仓库目录（含 `manifest.json` 的那一层）。
4. 建议固定到工具栏。

## 配置

点面板右上角 **⚙ 设置**（或扩展图标 → 打开设置）：

| 项 | 说明 |
|---|---|
| API Base | 不含 `/chat/completions`。如 `https://api.deepseek.com/v1`，可点预设一键填 |
| API Key | 仅保存在本机 `chrome.storage.sync`，不会上传 |
| 模型名 | 推荐 `deepseek-chat`（推理类模型太慢会超时） |
| 温度 | 答题建议 0.1–0.3 |

填好点 **测试连接**，出现「连接成功」即可。

## 使用

1. 浏览器登录财刀网，打开答题页（如 `https://www.caidao8.com/c/doquestion`），**F5 刷新**。
2. 右侧出现「财答助手」面板（可拖动 / 最小化）。
3. 单题：**🔍 识别题目** → **🤖 AI 答题** → **✍ 按答案点选/回填** → 人工核对 → 点网页「答题」。
4. 全自动：点 **▶ 自动连答**，循环执行至最后一题；**■ 停止** 随时中断。
5. 勾选 **自动交卷** 才会自动提交最后一题（不可逆，默认关闭）。

> 每次在扩展管理页重载扩展后，请 **F5 刷新答题页**（扩展也会自动刷新兜底）。

## 工作原理

```
页面 DOM ──extract()──▶ 题干/选项 ──ask()──▶ 大模型或本地题库 ──doFill()──▶ 5 层点选
                                                                    │
        结果页 resultInfo() ◀── 点「答题」 ◀──────────────────────────┘
                │
        正确答案入库 qbank → 点「继续答题」 → loopStep() 下一题
```

关键设计：**不依赖 class/id 命名**（财刀网 class 会变），全部用「文本语义 + 结构位置」识别；**不伪造请求**，只操作页面真实 DOM；**不使用 `event.isTrusted` 伪造**。

详细实现见 [技术实现.md](技术实现.md)。

## 目录结构

```
caidao-answer-helper/
├── manifest.json        # MV3 清单
├── background.js        # LLM 网关：OpenAI 兼容请求 / 提示词 / 超时 / 解析
├── content.js           # 识别 + 点选 + 主循环 + 结果页 + 题库 + 面板 UI + 自愈
├── content.css
├── options.html/js      # 独立设置页
├── popup.html           # 工具栏弹窗
├── test/
│   ├── mock.html        # 原生控件模拟页
│   └── mock-custom.html # 财刀网 `<a>` 选项模拟页（35 题）
├── 技术实现.md           # 架构与实现细节
├── CHANGELOG.md
└── LICENSE
```

## 本地测试（不登录财刀网）

1. `edge://extensions` → 本扩展「详细信息」→ 打开 **允许访问文件 URL**。
2. 用浏览器打开 `test/mock-custom.html`。
3. 按「使用」流程走一遍，观察识别结果与点选校验。

## 已知限制

- 财刀网登录需图形验证码，扩展不处理登录，需人工登录后使用。
- 服务端按日限题 / 计时 / 判分，本工具只提效，不绕过限额与判分。
- 图片题 / 特殊结构题干抽不到时，可在「题干」框手动粘贴后继续。
- 结果页若为独立 URL，自愈刷新会跳过该结果页直接进入下一题（仅少记一次题库）。

## 免责声明

本项目仅供个人学习与自动化技术研究使用。使用者需自行遵守目标网站的服务条款与所在机构的考试纪律，因使用产生的任何后果由使用者自行承担。

## License

[MIT](LICENSE) © 2026 YG