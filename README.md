# dsh-auto-memory

DSH 插件：**自动化记忆管理**。每轮对话停止时自动扫描「记忆库管理」技能的数据源，发现新会话就把它注入下一轮系统提示，让模型按技能规则自动提炼。

## 设计哲学：纯触发壳，不碰你的技能

```
你：  记忆库管理技能（SKILL.md 规则 + scripts/*.py）—— 唯一知识来源，规则你定，不改
插件：dsh-auto-memory —— 自动按铃的司机，不含任何提炼规则，只是调用你的技能
```

| 动作 | 谁执行 | 你的规则会变吗 |
|---|---|---|
| 扫描新会话（scan_ai_memories.py） | **插件直接运行你的脚本** | ❌ 不变 |
| 提炼→写问题链卡（AI 判断） | 插件把清单注入提示，**模型按你 SKILL.md 规则做** | ❌ 不变 |
| 标记已处理（--mark） | 模型按你技能流程执行 | ❌ 不变 |

你随时修改技能（模板/脚本/config.json），插件调用的就是最新版——因为插件只**指向**技能目录，不复制。

## 安装

1. 把本插件装进 profile：
   ```bash
   dsh plugin --profile web add dsh-auto-memory
   ```
   （或改 package.json + pnpm install + cordis.patch.yml insert）

2. 在 profile 的 `cordis.patch.yml` 中配置 `skillDir` 指向你的技能目录（**必填，机器特定路径**）：
   ```yaml
   - insert:
       - id: auto-memory
         name: 'dsh-auto-memory'
         config:
           # 替换为你的「记忆库管理」技能目录
           skillDir: '<你的技能目录>\记忆库管理'
           pythonBin: 'python'
           debounceMs: 3000
           maxPendingItems: 10
   ```
   示例（本机）：
   ```yaml
   skillDir: 'C:\Users\<用户名>\.zcode\skills\记忆库管理'
   ```

3. 重启 dsh web，验证插件路由/日志。

## 配置项

| 字段 | 默认 | 说明 |
|---|---|---|
| `skillDir` | —（必填） | 记忆库管理技能目录（机器特定路径，必须配置） |
| `pythonBin` | `python` | Python 可执行文件 |
| `debounceMs` | `3000` | 同一瞬间多个 turn-stopping 只扫描一次的防抖窗口 |
| `maxPendingItems` | `10` | 注入提示的待提炼清单条数上限（超出显示"...等共 N 条"） |

## 工作流程

```
会话结束（turn-stopping） → 后台运行 scan_ai_memories.py（增量，无新增零开销）
  → 有新会话 → 注入下一轮系统提示：【自动记忆管理】发现 N 条新会话待提炼：...
  → 模型看到 → 按「记忆库管理」技能规则提炼 → --mark 标记 → 下次扫描跳过
```

## 隐私

全部本地运行：扫描脚本、注入提示都在本机，不产生任何网络请求。技能库内容不外发。

## 与技能的关系（重要）

- 本插件**不含**：提炼模板、问题链卡格式、价值分类标准、config.json 路径——全是技能的。
- 本插件**只做**：检测"有活要干" + 把"活"摆到模型面前。
- 删掉本插件，技能照常手动可用；删掉技能，本插件扫描不到任何东西。
