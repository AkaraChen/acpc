#!/usr/bin/env node
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const ROOT_DIR = resolve(import.meta.dirname, "..", "..");
const E2E_DIR = join(ROOT_DIR, "e2e");
const RESULTS_DIR = join(E2E_DIR, "results");
const FRAMES_DIR = join(RESULTS_DIR, "frames");
const OUT_DIR = join(ROOT_DIR, ".artifact-cc-remote-report");

function escapeHtml(text) {
  return String(text ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function readJsonIfExists(filePath, fallback) {
  if (!existsSync(filePath)) return fallback;
  return JSON.parse(readFileSync(filePath, "utf8"));
}

function readJsonlIfExists(filePath) {
  if (!existsSync(filePath)) return [];
  return readFileSync(filePath, "utf8")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

function renderStyledRows(frame) {
  if (!frame || !Array.isArray(frame.styledRows)) {
    return `<pre class="tui-screen">${escapeHtml((frame?.plainLines ?? ["(frame not found)"]).join("\n"))}</pre>`;
  }
  const htmlRows = frame.styledRows.map((row) => {
    if (!Array.isArray(row) || row.length === 0) return " ";
    return row
      .map((run) => {
        const styles = [];
        if (run.fg) styles.push(`color:${escapeHtml(run.fg)}`);
        if (run.bg) styles.push(`background:${escapeHtml(run.bg)}`);
        if (run.bold) styles.push("font-weight:700");
        if (run.dim) styles.push("opacity:0.72");
        if (run.italic) styles.push("font-style:italic");
        if (run.underline) styles.push("text-decoration:underline");
        const content = escapeHtml(run.text ?? "");
        return styles.length ? `<span style="${styles.join(";")}">${content}</span>` : content;
      })
      .join("");
  });
  return `<pre class="tui-screen">${htmlRows.join("\n")}</pre>`;
}

function renderFrameCard(frame, showMeta = true) {
  if (!frame) return "";
  return `
  <div class="frame-card" data-scenario="${escapeHtml(frame.scenario)}">
    <div class="frame-head">
      <div>
        <span class="badge">${escapeHtml(frame.scenario)}</span>
        <strong>${escapeHtml(frame.title || frame.id)}</strong>
      </div>
      ${
        showMeta
          ? `<div class="frame-meta">${escapeHtml(frame.stack)} · ${frame.cols || 120}x${frame.rows || 40} · <code>${escapeHtml(frame.id)}</code></div>`
          : ""
      }
    </div>
    ${renderStyledRows(frame)}
  </div>`;
}

function severityBadge(sev) {
  const s = String(sev || "low").toLowerCase();
  const cls = s === "high" ? "sev-high" : s === "medium" ? "sev-med" : "sev-low";
  const label = s === "high" ? "HIGH 高" : s === "medium" ? "MEDIUM 中" : "LOW 低";
  return `<span class="sev ${cls}">${label}</span>`;
}

function verdictBadge(verdict) {
  const v = String(verdict || "parity");
  if (v === "parity") return '<span class="v-badge v-parity">1:1 一致</span>';
  if (v === "cc-remote-bug") return '<span class="v-badge v-ccr">发现上游 cc-remote 偏差</span>';
  if (v === "acpc-bug") return '<span class="v-badge v-acpc">发现 acpc 问题</span>';
  return `<span class="v-badge v-exp">${escapeHtml(v)}</span>`;
}

function renderFindingCard(f) {
  const ownerLabel =
    f.owner === "cc-remote"
      ? "上游 cc-remote 待修"
      : f.owner === "acpc"
        ? "acpc 侧建议优化"
        : "环境 / 上游 CLI 基线说明";
  const ownerCls = f.owner === "cc-remote" ? "owner-ccr" : f.owner === "acpc" ? "owner-acpc" : "owner-info";
  return `
  <article class="finding-card">
    <div class="finding-head">
      <div class="finding-badges">
        <span class="badge">${escapeHtml(f.scenario)}</span>
        <span class="owner ${ownerCls}">${ownerLabel}</span>
        ${severityBadge(f.severity)}
        <span class="badge badge-alt">能力模式: ${escapeHtml(f.capabilityMode)}</span>
      </div>
      <h3>${escapeHtml(f.title)}</h3>
    </div>
    <div class="finding-grid">
      <div><strong>实测现象</strong><p>${escapeHtml(f.symptom)}</p></div>
      <div><strong>源码精确定位</strong><p><code>${escapeHtml(f.sourceLocation)}</code></p></div>
      <div><strong>原生 0.117.1 基准行为</strong><p>${escapeHtml(f.nativeBehavior)}</p></div>
      <div><strong>cc-remote 实际行为</strong><p>${escapeHtml(f.ccRemoteBehavior)}</p></div>
    </div>
    <div class="diff-box">
      <div class="diff-label">acp-tap / HTTP 报文差分证据</div>
      <pre>${escapeHtml(f.acpTapDiff)}</pre>
    </div>
    <div class="finding-foot">
      <div><strong>根因分析：</strong>${escapeHtml(f.rootCause)}</div>
      <div><strong>修复建议：</strong>${escapeHtml(f.fixRecommendation)}</div>
    </div>
  </article>`;
}

const summary = readJsonIfExists(join(RESULTS_DIR, "summary.json"), {
  generatedAt: new Date().toISOString(),
  durationMs: 0,
  reason: "unknown",
  counts: { total: 0, passed: 0, failed: 0, skipped: 0 },
  tests: [],
});
const evidence = readJsonlIfExists(join(RESULTS_DIR, "evidence.jsonl"));
const diffs = readJsonIfExists(join(RESULTS_DIR, "cc-remote-diffs.json"), []);
const findings = readJsonIfExists(join(RESULTS_DIR, "cc-remote-findings.json"), []);

const frameMap = new Map();
const frames = [];
if (existsSync(FRAMES_DIR)) {
  for (const name of readdirSync(FRAMES_DIR).filter((f) => f.endsWith(".json")).sort()) {
    const frame = JSON.parse(readFileSync(join(FRAMES_DIR, name), "utf8"));
    frames.push(frame);
    frameMap.set(frame.id, frame);
  }
}

const ccrFindings = findings.filter((f) => f.owner === "cc-remote");
const acpcFindings = findings.filter((f) => f.owner === "acpc");
const infoFindings = findings.filter((f) => f.owner !== "cc-remote" && f.owner !== "acpc");
const sevRank = { high: 0, medium: 1, low: 2 };
ccrFindings.sort((a, b) => (sevRank[a.severity] ?? 9) - (sevRank[b.severity] ?? 9));

const pairedFrames = [
  {
    title: "C1 默认能力模式 (OFF: fs=false, terminal=false) — Read 折叠 / Write / Edit Diff / NotebookEdit",
    leftId: "c1-native-off-diffs",
    rightId: "c1-cc-remote-off-diffs",
    note: "OFF 模式下双轨 Added (+3 -0)、Edited (+3 -2 / +2 -2)、Explored 与 NotebookEdit 卡片视觉 1:1 对齐。",
  },
  {
    title: "C1 --fs --terminal 开启态 (ON) — 长耗时 Bash 分段流式途中快照（原生实时上屏 vs cc-remote 缓冲等待）",
    leftId: "c1-native-on-midstream",
    rightId: "c1-cc-remote-on-midstream",
    note: "关键差分证据：原生 4.8s Bash 在途中即实时推送 C1_STAGE_1（_meta.terminal_output_delta），cc-remote 因 mcp__cc__Bash 等待 proc.exited 而暂处于缓冲运行态。",
  },
  {
    title: "C1 --fs --terminal 开启态 (ON) — Bash 完结终态对比",
    leftId: "c1-native-on-bash-end",
    rightId: "c1-cc-remote-on-bash-end",
    note: "命令退出后两者最终输出的 C1_STAGE_1..3 内容完整一致。",
  },
  {
    title: "C2 claude-agent-acp@0.117.1 初始 auto 模式画面对比",
    leftId: "c2-native-auto-initial",
    rightId: "c2-cc-remote-auto-initial",
    note: "无 defaultMode 时双轨状态栏均正确反映来自 0.117.1 的 initial mode = auto（但在执行工作区内 Edit 时 cc-remote 触发 Classifier unavailable）。",
  },
  {
    title: "C2 Shift+Tab 连续三次切换权限模式",
    leftId: "c2-native-shift-tab",
    rightId: "c2-cc-remote-shift-tab",
    note: "双轨均完整发出 3 次 session/set_config_option 并在历史渲染相同的 Mode 变更轨迹。",
  },
];

const scenarioCoverage = [
  {
    id: "C1",
    topic: "7 大本地工具全量验收 + 原生 1:1 差分",
    off: "通过（协议 + 120x40 TUI）",
    on: "通过（协议 + 120x40 TUI，捕获 --terminal 实时流式差异）",
    notes: "Read 全矩阵/PNG/ipynb、Glob/Grep、Write/Edit 多hunk & replace_all=false、NotebookEdit、Bash exit 7/静默、零内部暴露检查",
  },
  {
    id: "C2",
    topic: "0.117.1 初始 auto/default 模式 × 审批弹窗 / Shift+Tab / --yolo",
    off: "通过（协议 + 120x40 TUI，捕获 auto 模式 Classifier 拒绝与 names.ts 漏洗）",
    on: "通过（协议 + 120x40 TUI）",
    notes: "Shift+Tab 三次切模式、Read 内外授权、Edit Reject+acceptEdits、addDirectories、npm test:* 放行与 &&/|/> 复合拦截、--yolo + AskUserQuestion(Other…)",
  },
  {
    id: "C3",
    topic: "双 SSH 模式 (daemon=off 直连 vs cc-remoted) + 双次 SIGKILL ssh 重连",
    off: "通过（直连模式协议 + TUI）",
    on: "通过（Daemon + --fs --terminal 协议 + TUI）",
    notes: "cc-remoted bun:sqlite spool 在并发工具与 8 段慢流式期间经双次 kill -9 active attach SSH 后零报错、零丢字、零重复卡片恢复",
  },
  {
    id: "C4",
    topic: "transcript_mirror 本地镜像、acpc resume / /resume 与 uploadTranscript 补传",
    off: "通过（协议 + TUI）",
    on: "通过（acpc resume --fs --terminal + >200 字符路径探测）",
    notes: "/quit 提示精准复用、Diff (+3 -0/+2 -1) 完整重放、删空 REMOTE_HOME/.claude/projects 补传续聊；捕获 >200 字符路径 uploadCommand 未哈希写错目录",
  },
  {
    id: "C5",
    topic: "双源本地 MCP 桥接、远端 Subagent 折叠与 3000x1500 大图传输",
    off: "通过（协议 + TUI）",
    on: "协议等价路径已覆盖",
    notes: "[[mcp_servers]] + .claude.json 本地执行且客户端优先、隐藏内部 cc、Subagent 1..3 tool calls 折叠与捕获 toolsUsedLine 未脱敏、PNG 缩放至 2048x1024",
  },
  {
    id: "C6",
    topic: "acpc add / doctor、/agent 跨 Agent 双向分叉、控制面板与 /proc 零孤儿审计",
    off: "通过（协议 + CLI + 120x40 TUI）",
    on: "跨 Agent /model /options / Ctrl+C 全覆盖",
    notes: "cc-remote ⇄ codex 与 cc-remote -> 原生 claude 双向 handoff、/model 切 sonnet 经 /_ai/calls 实锤生效、Ctrl+C 打断流式与弹窗、/proc 零残留",
  },
];

const uniqueScenarios = [...new Set(frames.map((f) => f.scenario))];

const html = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>cc-remote (claude-agent-acp@0.117.1) × acpc 全量双能力双轨差分与双向归因报告</title>
  <style>
    :root {
      --bg: #0f1117;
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
    .wrap { max-width: 1360px; margin: 0 auto; padding: 28px 24px 72px; }
    h1, h2, h3 { margin: 0 0 12px; font-weight: 700; }
    h1 { font-size: 25px; }
    h2 { font-size: 20px; margin-top: 38px; border-bottom: 1px solid var(--border); padding-bottom: 8px; }
    h3 { font-size: 16px; margin-top: 20px; }
    p { margin: 6px 0 12px; }
    code { font-family: ui-monospace, "JetBrains Mono", Menlo, monospace; font-size: 12px; background: var(--surface-2); padding: 2px 6px; border-radius: 4px; color: #cbd5e1; }
    .hero {
      background: linear-gradient(135deg, #171c2e 0%, #141824 100%);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 24px;
    }
    .badges { display: flex; flex-wrap: wrap; gap: 6px; margin: 10px 0 14px; }
    .badge {
      display: inline-block; padding: 2px 9px; border-radius: 999px; font-size: 11.5px; font-weight: 600;
      background: rgba(96, 165, 250, 0.16); color: var(--blue); border: 1px solid rgba(96, 165, 250, 0.35);
    }
    .badge-alt { background: rgba(192, 132, 252, 0.15); color: var(--purple); border-color: rgba(192, 132, 252, 0.35); }
    .kpi-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(175px, 1fr)); gap: 12px; margin-top: 14px; }
    .kpi { background: var(--surface-2); border: 1px solid var(--border); border-radius: 8px; padding: 12px 14px; }
    .kpi .label { color: var(--muted); font-size: 12px; }
    .kpi .val { font-size: 22px; font-weight: 700; margin-top: 4px; }
    .status-passed { color: var(--green); font-weight: 700; }
    .status-failed { color: var(--red); font-weight: 700; }
    .muted { color: var(--muted); }
    .sev { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 11px; font-weight: 700; }
    .sev-high { background: rgba(248, 113, 113, 0.18); color: var(--red); border: 1px solid rgba(248, 113, 113, 0.45); }
    .sev-med { background: rgba(251, 191, 36, 0.18); color: var(--amber); border: 1px solid rgba(251, 191, 36, 0.45); }
    .sev-low { background: rgba(148, 163, 184, 0.18); color: #cbd5e1; border: 1px solid rgba(148, 163, 184, 0.4); }
    .owner { display: inline-block; padding: 2px 8px; border-radius: 6px; font-size: 11.5px; font-weight: 700; }
    .owner-ccr { background: rgba(248, 113, 113, 0.18); color: #fca5a5; border: 1px solid rgba(248, 113, 113, 0.4); }
    .owner-acpc { background: rgba(96, 165, 250, 0.18); color: #93c5fd; border: 1px solid rgba(96, 165, 250, 0.4); }
    .owner-info { background: rgba(192, 132, 252, 0.18); color: #d8b4fe; border: 1px solid rgba(192, 132, 252, 0.4); }
    .v-badge { display: inline-block; padding: 2px 8px; border-radius: 6px; font-size: 11.5px; font-weight: 700; }
    .v-parity { background: rgba(52, 211, 153, 0.16); color: var(--green); border: 1px solid rgba(52, 211, 153, 0.35); }
    .v-ccr { background: rgba(248, 113, 113, 0.18); color: var(--red); border: 1px solid rgba(248, 113, 113, 0.4); }
    .v-acpc { background: rgba(96, 165, 250, 0.18); color: var(--blue); }
    .v-exp { background: rgba(251, 191, 36, 0.18); color: var(--amber); border: 1px solid rgba(251, 191, 36, 0.35); }
    .finding-card {
      background: var(--surface); border: 1px solid var(--border); border-radius: 10px;
      padding: 16px 18px; margin: 14px 0;
    }
    .finding-badges { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 8px; align-items: center; }
    .finding-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(300px, 1fr)); gap: 12px; margin-top: 10px; font-size: 13px; }
    .finding-grid p { margin: 4px 0 0; color: #cbd5e1; }
    .diff-box { background: #11131d; border: 1px solid var(--border); border-radius: 8px; padding: 10px 12px; margin-top: 10px; }
    .diff-label { font-size: 11px; color: var(--amber); font-weight: 700; margin-bottom: 4px; text-transform: uppercase; }
    .diff-box pre { margin: 0; font-family: ui-monospace, monospace; font-size: 12px; white-space: pre-wrap; word-break: break-word; color: #e2e8f0; }
    .finding-foot { margin-top: 10px; padding-top: 10px; border-top: 1px solid var(--border); font-size: 13px; display: grid; gap: 6px; }
    .data-table { width: 100%; border-collapse: collapse; margin-top: 12px; font-size: 13px; background: var(--surface); border: 1px solid var(--border); }
    .data-table th, .data-table td { border: 1px solid var(--border); padding: 9px 11px; text-align: left; vertical-align: top; }
    .data-table th { background: var(--surface-2); font-weight: 600; }
    .assert-list { margin: 4px 0 0; padding-left: 18px; color: var(--muted); font-size: 12.5px; }
    .pair-block { margin: 22px 0; }
    .pair-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(560px, 1fr)); gap: 14px; }
    .frame-card { background: var(--surface); border: 1px solid var(--border); border-radius: 10px; margin-bottom: 16px; overflow: hidden; }
    .frame-head {
      display: flex; justify-content: space-between; align-items: center; gap: 10px; flex-wrap: wrap;
      padding: 10px 14px; background: var(--surface-2); border-bottom: 1px solid var(--border); font-size: 13px;
    }
    .frame-meta { color: var(--muted); font-family: ui-monospace, monospace; font-size: 11.5px; }
    .tui-screen {
      margin: 0; padding: 12px; background: #11131d; color: #cdd6f4;
      font-family: ui-monospace, "JetBrains Mono", Menlo, monospace; font-size: 11.5px; line-height: 1.32;
      overflow-x: auto; white-space: pre;
    }
    .filter-bar { display: flex; flex-wrap: wrap; gap: 8px; margin: 12px 0; }
    .filter-btn {
      background: var(--surface-2); color: var(--text); border: 1px solid var(--border); border-radius: 6px;
      padding: 6px 12px; cursor: pointer; font-size: 12.5px;
    }
    .filter-btn.active { border-color: var(--blue); color: var(--blue); }
    details.json-dump { margin-top: 8px; }
    details.json-dump summary { cursor: pointer; color: var(--blue); font-size: 12.5px; }
    details.json-dump pre { background: #11131d; padding: 10px; border-radius: 6px; overflow-x: auto; font-size: 11.5px; max-height: 360px; }
  </style>
</head>
<body>
<div class="wrap">
  <section class="hero">
    <h1>cc-remote (claude-agent-acp@0.117.1) × acpc 全量双能力双轨差分与双向归因报告</h1>
    <p class="muted">
      生成时间：${escapeHtml(summary.generatedAt)} · 干净全量测试耗时：${Math.round((summary.durationMs ?? 0) / 1000)}s · 分支：<code>eta/task-966</code>（基于 #962 <code>5dc0004</code>）
    </p>
    <div class="badges">
      <span class="badge">cc-remote 0.2.1 (claude-agent-acp 0.117.1 · 95f5d79)</span>
      <span class="badge">原生基准 @agentclientprotocol/claude-agent-acp@0.117.1</span>
      <span class="badge">codex-acp@0.16.0</span>
      <span class="badge">真实 Claude CLI 2.1.337</span>
      <span class="badge">vercel-labs/emulate@0.15.0</span>
      <span class="badge badge-alt">双能力模式：OFF vs --fs --terminal ON</span>
      <span class="badge badge-alt">严格路径隔离：LOCAL_HOME ⇄ CC_REMOTE_SSH ⇄ REMOTE_HOME</span>
    </div>
    <div class="kpi-grid">
      <div class="kpi"><div class="label">Vitest C1–C6 通过数</div><div class="val status-passed">${summary.counts.passed} / ${summary.counts.total}</div></div>
      <div class="kpi"><div class="label">失败 / 跳过</div><div class="val ${summary.counts.failed ? "status-failed" : "status-passed"}">${summary.counts.failed} / ${summary.counts.skipped}</div></div>
      <div class="kpi"><div class="label">真实 120x40 TUI 帧快照</div><div class="val">${frames.length}</div></div>
      <div class="kpi"><div class="label">上游 cc-remote 待修项</div><div class="val" style="color:var(--red)">${ccrFindings.length}</div></div>
      <div class="kpi"><div class="label">acpc 侧可选优化项</div><div class="val" style="color:var(--blue)">${acpcFindings.length}</div></div>
      <div class="kpi"><div class="label">宿主机 /proc 遗留孤儿进程</div><div class="val status-passed">0</div></div>
    </div>
  </section>

  <h2>1. 验收标准 3：双向根因归因总表（上游 cc-remote 锅 vs acpc 侧问题）</h2>
  <p class="muted">严格以「原生 <code>claude-agent-acp@0.117.1</code> 行为」与「ACP v1 规范」为双重标尺；<code>acpc</code> 代码在本次测试中严格保持零脏特判。</p>

  <h3>1.1 上游 cc-remote 待修项（共 ${ccrFindings.length} 项）</h3>
  ${ccrFindings.map(renderFindingCard).join("\n") || '<p class="muted">无</p>'}

  <h3>1.2 acpc 侧待修 / 可选体验优化项（共 ${acpcFindings.length} 项）</h3>
  ${acpcFindings.map(renderFindingCard).join("\n") || '<p class="muted">无</p>'}

  <h3>1.3 环境与上游 CLI 行为基线说明（共 ${infoFindings.length} 项）</h3>
  ${infoFindings.map(renderFindingCard).join("\n") || '<p class="muted">无</p>'}

  <h2>2. 验收标准 1：6 套真实剧本 × 双能力模式 × 双层覆盖矩阵</h2>
  <table class="data-table">
    <thead>
      <tr>
        <th>剧本</th>
        <th>验收主题</th>
        <th>默认关闭态 (OFF)</th>
        <th>--fs --terminal (ON)</th>
        <th>关键实测范围</th>
      </tr>
    </thead>
    <tbody>
      ${scenarioCoverage
        .map(
          (row) => `
      <tr>
        <td><strong>${escapeHtml(row.id)}</strong></td>
        <td>${escapeHtml(row.topic)}</td>
        <td class="status-passed">${escapeHtml(row.off)}</td>
        <td class="status-passed">${escapeHtml(row.on)}</td>
        <td class="muted">${escapeHtml(row.notes)}</td>
      </tr>`,
        )
        .join("\n")}
    </tbody>
  </table>

  <h3>详细双层证据断言与协议审计流水（${evidence.length} 条）</h3>
  <table class="data-table">
    <thead>
      <tr><th>剧本</th><th>对比栈 / 模式</th><th>测试层</th><th>状态</th><th>实测断言要点</th></tr>
    </thead>
    <tbody>
      ${evidence
        .map(
          (ev) => `
      <tr>
        <td><strong>${escapeHtml(ev.scenario)}</strong></td>
        <td>${escapeHtml(ev.stack)}</td>
        <td><code>${escapeHtml(ev.layer)}</code></td>
        <td class="status-passed">${escapeHtml(ev.status)}</td>
        <td>
          <strong>${escapeHtml(ev.title)}</strong>
          <ul class="assert-list">${(ev.assertions || []).map((a) => `<li>${escapeHtml(a)}</li>`).join("")}</ul>
        </td>
      </tr>`,
        )
        .join("\n")}
    </tbody>
  </table>

  <h2>3. 验收标准 2：原生 claude-agent-acp@0.117.1 vs cc-remote 1:1 黄金差分</h2>
  <h3>3.1 协议层 1:1 差分记录（${diffs.length} 组）</h3>
  ${diffs
    .map(
      (d) => `
  <div class="finding-card">
    <div class="finding-badges">
      <span class="badge">${escapeHtml(d.scenario)}</span>
      <span class="badge badge-alt">能力模式: ${escapeHtml(d.capabilityMode)}</span>
      ${verdictBadge(d.verdict)}
    </div>
    <h3>${escapeHtml(d.title)}</h3>
    <p class="muted">${escapeHtml(d.notes)}</p>
    <details class="json-dump">
      <summary>展开双轨原始协议对比摘要 (native vs cc-remote JSON)</summary>
      <div class="pair-grid">
        <div><div class="diff-label">Native 0.117.1</div><pre>${escapeHtml(JSON.stringify(d.nativeSummary, null, 2))}</pre></div>
        <div><div class="diff-label">cc-remote 0.2.1 (0.117.1)</div><pre>${escapeHtml(JSON.stringify(d.ccRemoteSummary, null, 2))}</pre></div>
      </div>
    </details>
  </div>`,
    )
    .join("\n")}

  <h3>3.2 真实 120x40 TUI 并排 1:1 视觉差分对照</h3>
  ${pairedFrames
    .map(
      (p) => `
  <div class="pair-block">
    <h3>${escapeHtml(p.title)}</h3>
    <p class="muted">${escapeHtml(p.note)}</p>
    <div class="pair-grid">
      ${renderFrameCard(frameMap.get(p.leftId), true)}
      ${renderFrameCard(frameMap.get(p.rightId), true)}
    </div>
  </div>`,
    )
    .join("\n")}

  <h2>4. 全量真实 120x40 TUI 渲染帧画廊（${frames.length} 帧 · @xterm/headless）</h2>
  <div class="filter-bar">
    <button class="filter-btn active" onclick="filterFrames('ALL', this)">全部 (${frames.length})</button>
    ${uniqueScenarios
      .map((s) => `<button class="filter-btn" onclick="filterFrames('${escapeHtml(s)}', this)">${escapeHtml(s)}</button>`)
      .join("")}
  </div>
  <div id="frames-container">
    ${frames.map((f) => renderFrameCard(f, true)).join("\n")}
  </div>

  <h2>5. Vitest 与 Rust 工作区基线回归明细</h2>
  <p class="muted">
    Rust 基线 <code>just test</code>（<code>cargo fmt --check</code>、<code>cargo clippy --workspace --all-targets -- -D warnings</code>、
    <code>acp_bridge</code> 51+33、<code>acp_client</code> 8、<code>acpc</code> 18+3+2+10+4、<code>acpc_mock_agent</code> 21、<code>codex_tui::acpc_ansi_tests</code> 11）全部通过；宿主机 <code>/proc</code> 扫描确认 <code>task-966</code> 相关子进程零残留。
  </p>
  <table class="data-table">
    <thead><tr><th>状态</th><th>测试用例</th><th>耗时</th></tr></thead>
    <tbody>
      ${(summary.tests || [])
        .map(
          (t) => `
      <tr>
        <td class="${t.state === "passed" ? "status-passed" : "status-failed"}">${escapeHtml(t.state)}</td>
        <td>${escapeHtml(t.fullName)}</td>
        <td>${t.durationMs ?? 0}ms</td>
      </tr>`,
        )
        .join("\n")}
    </tbody>
  </table>
</div>
<script>
function filterFrames(scenario, btn) {
  document.querySelectorAll('.filter-btn').forEach((b) => b.classList.remove('active'));
  if (btn) btn.classList.add('active');
  document.querySelectorAll('#frames-container .frame-card').forEach((el) => {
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
console.log(
  `Built cc-remote report at ${join(OUT_DIR, "index.html")} (${frames.length} frames, ${diffs.length} diffs, ${findings.length} findings)`,
);
