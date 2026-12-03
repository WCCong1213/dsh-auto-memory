// dsh-auto-memory — 自动化记忆管理插件
//
// 设计哲学：纯"触发壳"，不碰用户的技能文件。
//
// 技能（记忆库管理，位于用户 ZCode 技能目录）是唯一的知识来源：
//   - SKILL.md  = 提炼规则说明书（模型按它执行提炼）
//   - scripts/  = 扫描/搜索/标记脚本（插件直接运行）
// 本插件只是"自动按铃的司机"：
//   - 订阅 agent/turn-stopping（每轮对话停止时触发，serial 事件）
//   - 后台运行技能目录里的 scan_ai_memories.py（增量扫描，无新增零开销）
//   - 有新会话待提炼 → 通过 systemPrompt.variable + section 把"待提炼清单"
//     注入下一轮系统提示，模型看到后按技能 SKILL.md 规则自动提炼
//
// 关键约束（照抄 dsh-session-hook 的成熟做法）：
//   - spawn + unref 异步执行，绝不在 turn-stopping 事件里阻塞
//     （serial 事件阻塞会卡住回合结束）
//   - 机器特定路径（技能目录/python 可执行）必须由 profile 配置提供，
//     不写死在代码里，保证跨机器可移植
//   - 本插件不含任何提炼规则/模板逻辑——那都是技能的事

import { spawn } from "node:child_process";
import { existsSync, appendFileSync } from "node:fs";
import { join } from "node:path";

export const name = "dsh-auto-memory";

// 注入 systemPrompt 服务：注册动态变量 + 提示片段
export const inject = ["systemPrompt"];

export function apply(ctx, config = {}) {
  const skillDir = config.skillDir;
  const pythonBin = config.pythonBin || "python";
  const scanScript = join(skillDir, "scripts", "scan_ai_memories.py");
  const debounceMs = config.debounceMs || 3_000;
  const maxPendingItems = config.maxPendingItems || 10;
  const logFile = config.logFile || "";

  // 运行日志（可配置 logFile 路径；未配置则只走 ctx.logger）
  function runLog(msg) {
    if (logFile) {
      try {
        appendFileSync(logFile, `[${new Date().toISOString()}] ${msg}\n`);
      } catch { /* 日志失败不影响插件 */ }
    }
    ctx.logger.info(`[dsh-auto-memory] ${msg}`);
  }

  if (!skillDir) {
    ctx.logger.warn("[dsh-auto-memory] 未配置 skillDir（请在 profile 的 cordis.patch.yml 中配置，指向 记忆库管理 技能目录），插件不生效");
    return;
  }
  if (!existsSync(scanScript)) {
    ctx.logger.warn(`[dsh-auto-memory] 技能扫描脚本不存在，插件已注册但不生效: ${scanScript}`);
  }
  runLog("插件已加载（apply 执行）");

  // 当前待提炼清单（注入系统提示的动态值）
  let pendingText = "";

  // 动态注入：每次组装系统提示时求值，空字符串 → 渲染为空 → 被过滤
  ctx.systemPrompt.variable("auto_memory_pending", () => pendingText);
  ctx.systemPrompt.section({
    name: "memory:auto-pending",
    order: 500,
    text: "{{auto_memory_pending}}"
  });

  // 防抖：同一瞬间多个 turn-stopping（并发步骤）只触发一次扫描
  let lastFired = 0;

  ctx.on("agent/turn-stopping", () => {
    const now = Date.now();
    if (now - lastFired < debounceMs) return;
    lastFired = now;
    runLog("turn-stopping 触发 → 开始扫描");

    if (!existsSync(scanScript)) return;

    // 后台异步跑扫描脚本，收集输出
    // 关键：python 加 -X utf8 强制 UTF-8 输出，否则 Windows 下中文走 GBK，
    //       Node 按 UTF-8 解码会乱码，导致"新增 N 个"匹配失败
    const child = spawn(pythonBin, ["-X", "utf8", scanScript], {
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"]
    });

    let stdout = "";
    child.stdout.on("data", (d) => { stdout += d.toString(); });
    child.stderr.on("data", () => { /* 静默 */ });

    child.on("error", (err) => {
      ctx.logger.warn(`[dsh-auto-memory] 扫描脚本启动失败: ${err.message}`);
    });

    child.on("close", (code) => {
      const parsed = parseScanOutput(stdout);
      if (!parsed) {
        // 无法解析（脚本报错或未安装）→ 保持静默，不打扰模型
        runLog("扫描脚本输出无法解析");
        return;
      }
      if (parsed.count > 0) {
        pendingText = renderPendingPrompt(parsed, maxPendingItems);
        runLog(`发现 ${parsed.count} 条新会话待提炼 → 已注入下一轮系统提示`);
      } else {
        pendingText = "";
        runLog("扫描完成，无新增");
      }
    });
  });
}

/**
 * 解析 scan_ai_memories.py 的标准输出。
 * 脚本输出形如：
 *   [ZCode] (自动发现) C:\...\tasks-index.sqlite
 *   扫描完成：新增 3 个未处理项目（已处理 91 个）
 *     [ZCode] C:\...\xxx.jsonl
 *     [ClaudeCode] C:\...\yyy.jsonl
 *     ...等共 3 项
 *   [提示] 提炼完成后运行 scripts/scan_ai_memories.py --mark <文件路径...> 标记已处理
 * @returns {{count:number, items:Array<{ai:string,path:string}>, hasMore:boolean}|null}
 */
function parseScanOutput(stdout) {
  if (!stdout) return null;
  const m = stdout.match(/新增\s+(\d+)\s+个未处理项目/);
  if (!m) return null;
  const count = Number(m[1]);
  const items = [];
  for (const line of stdout.split(/\r?\n/)) {
    const im = line.match(/^\s*\[([^\]]+)\]\s+(.+)$/);
    if (!im) continue;
    const ai = im[1];
    const path = im[2].trim();
    // 跳过"发现AI数据源"的配置行（形如 [ZCode] (自动发现) C:\...），
    // 只保留形如 [ZCode] C:\...\xxx.jsonl 的待提炼文件行
    if (path.startsWith("(")) continue;
    if (!path.includes("\\") && !path.includes("/")) continue;
    items.push({ ai, path });
  }
  return { count, items, hasMore: items.length < count };
}

/** 渲染注入系统提示的待提炼清单（中文，简短，指引模型执行技能） */
function renderPendingPrompt(parsed, maxItems) {
  const lines = parsed.items.slice(0, maxItems).map((it) => `- [${it.ai}] ${it.path}`);
  const more = parsed.hasMore ? `\n  ...等共 ${parsed.count} 条` : "";
  return [
    "【自动记忆管理】发现新会话待提炼：",
    ...lines,
    more,
    "",
    "请按「记忆库管理」技能的规则提炼这些会话（价值分类→提炼→导入→聚合→更新状态），",
    "提炼完成后运行 `scripts/scan_ai_memories.py --mark <文件路径...>` 标记已处理。"
  ].join("\n");
}
