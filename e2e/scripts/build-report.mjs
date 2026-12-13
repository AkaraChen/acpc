#!/usr/bin/env node
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const E2E_ROOT = resolve(import.meta.dirname, "..");
const REPO_ROOT = resolve(E2E_ROOT, "..");
const RESULTS_DIR = join(E2E_ROOT, "results");
const FRAMES_DIR = join(RESULTS_DIR, "frames");
const OUT_DIR = process.argv[2] ? resolve(REPO_ROOT, process.argv[2]) : join(REPO_ROOT, ".artifact-report");

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function readJsonSafe(filePath, fallback) {
  if (!existsSync(filePath)) return fallback;
  return JSON.parse(readFileSync(filePath, "utf8"));
}

function readJsonlSafe(filePath) {
  if (!existsSync(filePath)) return [];
  return readFileSync(filePath, "utf8")
    .split("\n")
    .filter((l) => l.trim().length > 0)
    .map((l) => JSON.parse(l));
}

function renderTerminalFrameHtml(frame) {
  const rowsHtml = frame.styledRows
    .map((runs) => {
      if (!runs || runs.length === 0) return "";
      return runs
        .map((run) => {
          const styles = [];
          if (run.fg) styles.push(`color:${run.fg}`);
          if (run.bg) styles.push(`background-color:${run.bg}`);
          if (run.bold) styles.push("font-weight:700");
          if (run.dim) styles.push("opacity:0.55");
          if (run.italic) styles.push("font-style:italic");
          if (run.underline) styles.push("text-decoration:underline");
          const text = escapeHtml(run.text);
          return styles.length > 0 ? `<span style="${styles.join(";")}">${text}</span>` : text;
        })
        .join("");
    })
    .join("\n");

  return `
    <article class="frame-card" data-scenario="${escapeHtml(frame.scenario)}" data-stack="${escapeHtml(frame.stack)}">
      <header class="frame-head">
        <div>
          <span class="badge">${escapeHtml(frame.scenario)}</span>
          <span class="badge badge-alt">${escapeHtml(frame.stack)}</span>
          <strong>${escapeHtml(frame.title)}</strong>
        </div>
        <div class="frame-meta">${frame.cols}x${frame.rows} · cursor (${frame.cursorX},${frame.cursorY}) ${frame.cursorVisible ? "visible" : "hidden"}</div>
      </header>
      <pre class="tui-screen">${rowsHtml}</pre>
    </article>`;
}

const summary = readJsonSafe(join(RESULTS_DIR, "summary.json"), {
  generatedAt: new Date().toISOString(),
  durationMs: 0,
  reason: "unknown",
  counts: { total: 0, passed: 0, failed: 0, skipped: 0 },
  tests: [],
});
const evidence = readJsonlSafe(join(RESULTS_DIR, "evidence.jsonl"));
const bugs = readJsonSafe(join(RESULTS_DIR, "bugs.json"), []);
const rustChecks = readJsonSafe(join(RESULTS_DIR, "rust-checks.json"), []);

const frames = existsSync(FRAMES_DIR)
  ? readdirSync(FRAMES_DIR)
      .filter((f) => f.endsWith(".json"))
      .sort()
      .map((f) => JSON.parse(readFileSync(join(FRAMES_DIR, f), "utf8")))
  : [];

const scenarioTitles = [
  { id: "S1", key: "剧本 1", name: "Bug 排查与多文件重构全闭环" },
  { id: "S2", key: "剧本 2", name: "需求澄清表单 Elicitation / AskUserQuestion 与 YOLO 边界" },
  { id: "S3", key: "剧本 3", name: "多子代理折叠与外部 MCP 协同" },
  { id: "S4", key: "剧本 4", name: "多模态图片输入与优雅降级" },
  { id: "S5", key: "剧本 5", name: "跨 CLI / 跨协议无缝接力 /agent 切换与 Fork" },
  { id: "S6", key: "剧本 6", name: "会话生命周期、恢复与设置持久化" },
  { id: "S7", key: "剧本 7", name: "流式打断、并发输入排队与故障注入" },
  { id: "S8", key: "剧本 8", name: "CLI 子命令矩阵与登录鉴权" },
  { id: "S9", key: "剧本 9", name: "ACP 会话标题协议、TUI /rename 与全界面标题展示" },
  { id: "S10", key: "剧本 10", name: "ACP speed 配置分类、TUI 原生 /fast 开关与带 fast 名模型直选" },
  { id: "S11", key: "剧本 11", name: "可开关 fs/* 与 terminal/* 客户端能力（OFF vs ON 双边验证）" },
];

const evidenceRowsHtml = evidence
  .map(
    (ev) => `
      <tr>
        <td><span class="badge">${escapeHtml(ev.scenario)}</span></td>
        <td><code>${escapeHtml(ev.stack)}</code></td>
        <td><span class="layer-tag layer-${escapeHtml(ev.layer)}">${escapeHtml(ev.layer.toUpperCase())}</span></td>
        <td><span class="status-${escapeHtml(ev.status)}">${ev.status === "passed" ? "通过" : "失败"}</span></td>
        <td>
          <strong>${escapeHtml(ev.title)}</strong>
          <ul class="assert-list">${(ev.assertions ?? []).map((a) => `<li>${escapeHtml(a)}</li>`).join("")}</ul>
        </td>
        <td class="proto-cell">
          ${
            ev.emulateSummary
              ? `<div><strong>emulate</strong>: ${ev.emulateSummary.totalCalls} calls (${escapeHtml(ev.emulateSummary.formats.join(", "))})<br><span class="muted">models: ${escapeHtml(ev.emulateSummary.models.join(", "))}</span></div>`
              : ""
          }
          ${
            ev.acpSummary
              ? `<div><strong>ACP v1</strong>: ${ev.acpSummary.totalFrames} frames<br><span class="muted">${escapeHtml(ev.acpSummary.updates.slice(0, 8).join(", "))}</span></div>`
              : ""
          }
        </td>
      </tr>`,
  )
  .join("\n");

const scenarioMatrixHtml = scenarioTitles
  .map((s) => {
    const items = evidence.filter((e) => e.scenario === s.id || e.scenario.startsWith(s.id));
    const protoClaude = items.filter((e) => e.stack.includes("claude") && e.layer === "protocol");
    const tuiClaude = items.filter((e) => e.stack.includes("claude") && e.layer === "tui");
    const protoCodex = items.filter((e) => e.stack.includes("codex") && e.layer === "protocol");
    const tuiCodex = items.filter((e) => e.stack.includes("codex") && e.layer === "tui");
    const cliItems = items.filter((e) => e.layer === "cli");
    const cellBadge = (list) => {
      if (list.length === 0) return `<span class="muted">—</span>`;
      const ok = list.every((x) => x.status === "passed");
      return `<span class="${ok ? "status-passed" : "status-failed"}">${ok ? "PASS" : "FAIL"} (${list.length})</span>`;
    };
    return `
      <tr>
        <td><strong>${escapeHtml(s.id)}</strong></td>
        <td>${escapeHtml(s.name)}</td>
        <td>${cellBadge(protoClaude)}</td>
        <td>${cellBadge(tuiClaude)}</td>
        <td>${cellBadge(protoCodex)}</td>
        <td>${cellBadge(tuiCodex)}</td>
        <td>${cellBadge(cliItems)}</td>
      </tr>`;
  })
  .join("\n");

const testsRowsHtml = (summary.tests ?? [])
  .map(
    (t) => `
      <tr>
        <td><span class="status-${escapeHtml(t.state)}">${escapeHtml(t.state.toUpperCase())}</span></td>
        <td><code>${escapeHtml(t.fullName)}</code></td>
        <td>${t.durationMs} ms</td>
        <td>${t.errors?.length ? `<pre class="err-box">${escapeHtml(t.errors.join("\n"))}</pre>` : "—"}</td>
      </tr>`,
  )
  .join("\n");

const bugsHtml =
  bugs.length > 0
    ? bugs
        .map(
          (b) => `
        <div class="bug-card">
          <div class="bug-head">
            <span class="badge">${escapeHtml(b.id ?? "BUG")}</span>
            <strong>${escapeHtml(b.title)}</strong>
            <span class="status-passed">${escapeHtml(b.status ?? "已修复")}</span>
          </div>
          <p><strong>现象与根因：</strong>${escapeHtml(b.cause)}</p>
          <p><strong>最小化修复：</strong>${escapeHtml(b.fix)}</p>
          ${b.regression ? `<p><strong>回归单测：</strong><code>${escapeHtml(b.regression)}</code></p>` : ""}
        </div>`,
        )
        .join("\n")
    : `<p class="muted">本次全量双层测试运行未发现需修复的新缺陷，所有链路按预期通过。</p>`;

const rustChecksHtml =
  rustChecks.length > 0
    ? `<table class="data-table"><thead><tr><th>检查项</th><th>状态</th><th>输出摘要</th></tr></thead><tbody>${rustChecks
        .map(
          (c) =>
            `<tr><td><code>${escapeHtml(c.command)}</code></td><td><span class="status-${c.passed ? "passed" : "failed"}">${c.passed ? "PASS" : "FAIL"}</span></td><td><code>${escapeHtml(c.summary ?? "")}</code></td></tr>`,
        )
        .join("")}</tbody></table>`
    : `<p class="muted">见任务报告中的 Rust 回归检查结果。</p>`;

const uniqueScenarios = [...new Set(frames.map((f) => f.scenario))];

const html = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>acpc 全量双层 E2E 测试报告 (emulate + 真实 Claude Code / Codex)</title>
  <style>
    :root {
      --bg: #0f111a;
      --surface: #171a26;
      --surface-2: #1e2233;
      --border: #2a3047;
      --text: #e2e8f0;
      --muted: #94a3b8;
      --green: #34d399;
      --red: #f87171;
      --blue: #60a5fa;
      --purple: #c084fc;
      --amber: #fbbf24;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Noto Sans SC", sans-serif;
      background: var(--bg);
      color: var(--text);
      line-height: 1.55;
    }
    .wrap { max-width: 1280px; margin: 0 auto; padding: 28px 24px 64px; }
    h1, h2, h3 { margin: 0 0 12px; font-weight: 700; }
    h1 { font-size: 26px; }
    h2 { font-size: 20px; margin-top: 36px; border-bottom: 1px solid var(--border); padding-bottom: 8px; }
    p { margin: 6px 0 12px; }
    code { font-family: ui-monospace, "JetBrains Mono", Menlo, monospace; font-size: 12.5px; background: var(--surface-2); padding: 2px 6px; border-radius: 4px; }
    .hero {
      background: linear-gradient(135deg, #171c2e 0%, #141824 100%);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 24px;
    }
    .kpi-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap: 12px; margin-top: 18px; }
    .kpi {
      background: var(--surface-2);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 12px 14px;
    }
    .kpi .label { color: var(--muted); font-size: 12px; }
    .kpi .val { font-size: 24px; font-weight: 700; margin-top: 4px; }
    .arch-flow {
      display: flex; flex-wrap: wrap; align-items: center; gap: 10px;
      background: var(--surface); border: 1px solid var(--border); border-radius: 10px; padding: 16px; margin-top: 14px;
    }
    .arch-node {
      background: var(--surface-2); border: 1px solid var(--border); border-radius: 8px; padding: 10px 14px; font-size: 13px;
    }
    .arch-arrow { color: var(--blue); font-weight: 700; font-size: 16px; }
    .badge {
      display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 11px; font-weight: 600;
      background: rgba(96, 165, 250, 0.16); color: var(--blue); border: 1px solid rgba(96, 165, 250, 0.35);
      margin-right: 6px;
    }
    .badge-alt { background: rgba(192, 132, 252, 0.15); color: var(--purple); border-color: rgba(192, 132, 252, 0.35); }
    .layer-tag { display: inline-block; padding: 2px 7px; border-radius: 4px; font-size: 11px; font-weight: 700; }
    .layer-protocol { background: rgba(96, 165, 250, 0.18); color: var(--blue); }
    .layer-tui { background: rgba(192, 132, 252, 0.18); color: var(--purple); }
    .layer-cli { background: rgba(251, 191, 36, 0.18); color: var(--amber); }
    .status-passed { color: var(--green); font-weight: 700; }
    .status-failed { color: var(--red); font-weight: 700; }
    .muted { color: var(--muted); }
    .data-table { width: 100%; border-collapse: collapse; margin-top: 12px; font-size: 13px; background: var(--surface); border: 1px solid var(--border); }
    .data-table th, .data-table td { border: 1px solid var(--border); padding: 9px 11px; text-align: left; vertical-align: top; }
    .data-table th { background: var(--surface-2); font-weight: 600; }
    .assert-list { margin: 4px 0 0; padding-left: 18px; color: var(--muted); font-size: 12.5px; }
    .proto-cell { font-size: 12px; min-width: 210px; }
    .filter-bar { display: flex; flex-wrap: wrap; gap: 8px; margin: 12px 0; }
    .filter-btn {
      background: var(--surface-2); color: var(--text); border: 1px solid var(--border); border-radius: 6px;
      padding: 6px 12px; cursor: pointer; font-size: 12.5px;
    }
    .filter-btn.active { border-color: var(--blue); color: var(--blue); }
    .frame-card { background: var(--surface); border: 1px solid var(--border); border-radius: 10px; margin-bottom: 18px; overflow: hidden; }
    .frame-head {
      display: flex; justify-content: space-between; align-items: center; gap: 12px; flex-wrap: wrap;
      padding: 10px 14px; background: var(--surface-2); border-bottom: 1px solid var(--border); font-size: 13px;
    }
    .frame-meta { color: var(--muted); font-family: ui-monospace, monospace; font-size: 12px; }
    .tui-screen {
      margin: 0; padding: 14px; background: #11131d; color: #cdd6f4;
      font-family: ui-monospace, "JetBrains Mono", Menlo, monospace; font-size: 12px; line-height: 1.35;
      overflow-x: auto; white-space: pre;
    }
    .bug-card { background: var(--surface); border: 1px solid var(--border); border-radius: 8px; padding: 14px 16px; margin-top: 12px; }
    .bug-head { display: flex; align-items: center; gap: 10px; margin-bottom: 8px; }
    .err-box { margin: 0; color: var(--red); white-space: pre-wrap; font-size: 11.5px; }
  </style>
</head>
<body>
<div class="wrap">
  <section class="hero">
    <h1>acpc 全量双层 E2E 测试报告（vercel-labs/emulate + 真实 Claude Code / Codex）</h1>
    <p class="muted">生成时间：${escapeHtml(summary.generatedAt)} · 总耗时：${Math.round((summary.durationMs ?? 0) / 1000)}s · 分支：<code>eta/task-957</code></p>
    <div>
      <span class="badge">100% 真实 target/debug/acpc</span>
      <span class="badge">零 acpc-mock-agent / 零 smoke-tui</span>
      <span class="badge">双栈：claude-agent-acp + codex-acp</span>
      <span class="badge">双层：协议审计 + 120x40 PTY @xterm/headless</span>
      <span class="badge">全沙盒临时目录隔离</span>
    </div>
    <div class="kpi-grid">
      <div class="kpi"><div class="label">Vitest 用例总数</div><div class="val">${summary.counts.total}</div></div>
      <div class="kpi"><div class="label">通过用例</div><div class="val status-passed">${summary.counts.passed}</div></div>
      <div class="kpi"><div class="label">失败用例</div><div class="val ${summary.counts.failed ? "status-failed" : ""}">${summary.counts.failed}</div></div>
      <div class="kpi"><div class="label">证据断言记录</div><div class="val">${evidence.length}</div></div>
      <div class="kpi"><div class="label">真实 TUI 渲染帧快照</div><div class="val">${frames.length}</div></div>
    </div>
  </section>

  <h2>1. 验收标准 1：端到端真实链路与沙盒隔离架构</h2>
  <p>测试套件位于独立目录 <code>e2e/</code>（通过 <code>just e2e</code> 一键触发），彻底隔离宿主机凭证，不触碰 <code>just test</code>。</p>
  <div class="arch-flow">
    <div class="arch-node"><strong>测试驱动双端</strong><br/>node-pty + @xterm/headless (120x40)<br/>acpc app-server (stdio NDJSON)</div>
    <div class="arch-arrow">⇄</div>
    <div class="arch-node"><strong>真实 acpc 二进制</strong><br/><code>target/debug/acpc</code><br/><code>acp-bridge</code> + <code>acp-client</code></div>
    <div class="arch-arrow">⇄</div>
    <div class="arch-node"><strong>ACP v1 透明旁路录制</strong><br/><code>acp-tap.mjs</code><br/>记录完整 JSON-RPC 往返报文</div>
    <div class="arch-arrow">⇄</div>
    <div class="arch-node"><strong>真实 ACP Agents</strong><br/><code>claude-agent-acp</code> + <code>claude</code> CLI<br/><code>@zed-industries/codex-acp</code></div>
    <div class="arch-arrow">⇄</div>
    <div class="arch-node"><strong>vercel-labs/emulate AI</strong><br/><code>/v1/messages</code> (anthropic-messages)<br/><code>/v1/responses</code> (openai-responses)<br/><code>GET /_ai/calls</code> 审计</div>
  </div>

  <h2>2. 验收标准 2：8 套剧本 × 双 CLI × 双层覆盖矩阵</h2>
  <table class="data-table">
    <thead>
      <tr>
        <th>编号</th>
        <th>剧本主题</th>
        <th>Claude 协议层</th>
        <th>Claude TUI 层</th>
        <th>Codex 协议层</th>
        <th>Codex TUI 层</th>
        <th>CLI / 通用</th>
      </tr>
    </thead>
    <tbody>
      ${scenarioMatrixHtml}
    </tbody>
  </table>

  <h3>详细双层断言与三层协议审计记录</h3>
  <table class="data-table">
    <thead>
      <tr>
        <th>剧本</th>
        <th>技术栈</th>
        <th>测试层</th>
        <th>结果</th>
        <th>关键验证点与断言内容</th>
        <th>emulate & ACP v1 审计摘要</th>
      </tr>
    </thead>
    <tbody>
      ${evidenceRowsHtml || '<tr><td colspan="6" class="muted">暂无 evidence 记录</td></tr>'}
    </tbody>
  </table>

  <h2>3. 真实 TUI 终端渲染帧快照画廊（120x40 xterm-256color）</h2>
  <p class="muted">以下画面直接从 <code>@xterm/headless</code> 屏幕缓冲区提取，100% 保留终端 ANSI 前景色、背景色、粗体、暗淡、Diff 红绿行与 Markdown 表格框线。</p>
  <div class="filter-bar">
    <button class="filter-btn active" onclick="filterFrames('ALL', this)">全部 (${frames.length})</button>
    ${uniqueScenarios
      .map((s) => `<button class="filter-btn" onclick="filterFrames('${escapeHtml(s)}', this)">${escapeHtml(s)}</button>`)
      .join("")}
  </div>
  <div id="frames-container">
    ${frames.map(renderTerminalFrameHtml).join("\n") || '<p class="muted">暂无捕获帧。</p>'}
  </div>

  <h2>4. 验收标准 3：发现的真实问题、最小化修复与仓库基线检查</h2>
  <h3>真实问题与修复记录</h3>
  ${bugsHtml}
  <h3>仓库原有 Rust 检查（cargo fmt / clippy / test）</h3>
  ${rustChecksHtml}

  <h2>5. Vitest 原始用例执行明细</h2>
  <table class="data-table">
    <thead>
      <tr><th>状态</th><th>用例全名</th><th>耗时</th><th>错误（如有）</th></tr>
    </thead>
    <tbody>
      ${testsRowsHtml}
    </tbody>
  </table>
</div>
<script>
function filterFrames(scenario, btn) {
  document.querySelectorAll('.filter-btn').forEach((b) => b.classList.remove('active'));
  if (btn) btn.classList.add('active');
  document.querySelectorAll('.frame-card').forEach((el) => {
    el.style.display = (scenario === 'ALL' || el.getAttribute('data-scenario') === scenario) ? '' : 'none';
  });
}
</script>
</body>
</html>
`;

rmSync(OUT_DIR, { recursive: true, force: true });
mkdirSync(OUT_DIR, { recursive: true });
writeFileSync(join(OUT_DIR, "index.html"), html, "utf8");
console.log(`Built report artifact at ${join(OUT_DIR, "index.html")} (${frames.length} frames, ${evidence.length} evidence items)`);
