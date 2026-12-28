<p align="center">
  <img src="./docs/images/dsh-adapter-logo.png" alt="DSH Adapter" width="120" />
</p>

<h1 align="center">DSH Adapter</h1>

<p align="center">
  <sub><a href="https://github.com/ZSeven-W/dsh-crew">dsh-crew</a> 的独立分支（MIT）&mdash; 见 <a href="./NOTICE">NOTICE</a>。</sub>
</p>

<p align="center">
  <strong>Claude Code / Codex 可以给 DSH agent 分派任务，在宿主里显示为原生子代理、进度可见。配置派发默认值、执行方式，以及接入视觉与生图能力，一键装进宿主。</strong><br />
  <sub>默认 hub-only &bull; 档位路由 &bull; 上游能力字典 &bull; 任务与历史看板 &bull; 视觉与生图 &bull; 一键安装</sub>
</p>

<p align="center">
  <sub>npm: <code>@zoraxylia/dsh-codex-adapter</code> &middot; 当前版本 <code data-adapter-version>0.2.45</code> &middot; 需要 DSH <code>0.2.2-rc.1+</code>（hub 模式）</sub>
</p>

<p align="center">
  <a href="./README.md"><b>简体中文</b></a> &middot; <a href="./README.en.md">English</a> &middot; <a href="./README.zh-TW.md">繁體中文</a> &middot; <a href="./README.ja.md">日本語</a> &middot; <a href="./README.ko.md">한국어</a> &middot; <a href="./README.fr.md">Français</a> &middot; <a href="./README.es.md">Español</a> &middot; <a href="./README.de.md">Deutsch</a> &middot; <a href="./README.pt.md">Português</a> &middot; <a href="./README.ru.md">Русский</a> &middot; <a href="./README.hi.md">हिन्दी</a> &middot; <a href="./README.tr.md">Türkçe</a> &middot; <a href="./README.th.md">ไทย</a> &middot; <a href="./README.vi.md">Tiếng Việt</a> &middot; <a href="./README.id.md">Bahasa Indonesia</a>
</p>

<p align="center">
  <a href="./LICENSE"><img src="https://img.shields.io/github/license/zx-yk/dsh-codex-adapter?color=64748b" alt="License" /></a>
  <img src="https://img.shields.io/badge/DSH-hub--only-4c8dff" alt="Hub only" />
</p>

<br />

<p align="center">
  <img src="./docs/images/settings-integrations.png" alt="DSH Adapter — 集成" width="100%" />
</p>
<p align="center"><sub>设置 → DSH Adapter → 集成：每个宿主一行，带状态色点，每次操作的结果就地显示。</sub></p>

> 已在 DSH `0.4.0-rc.1` 上验证派单和续接。保留对 `0.2.2-rc.1`、`0.3.0-rc.1` 起各版本线的支持。使用 DSH `0.4.0-rc.1` 时请安装适配器 `0.2.41` 或更高版本。旧宿主缺少 `agents.resume` 或 `agent.steer` 时，续接或纠偏会返回明确错误。详见 [兼容性说明](docs/COMPATIBILITY.md)。

## Worker 会话

hub worker 就是一个真实的 DSH agent 会话：`dsh_worker_continue`、`dsh_worker_message`、`dsh_worker_log` 与可选 lease 见 [docs/WORKER_SESSIONS.md](docs/WORKER_SESSIONS.md)。

## 为什么用它

[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（DSH）是一个开源 agent 框架，自带工具、沙箱、预设和会话历史。DSH Adapter 把这些 agent 变成你当前宿主可以直接调用的能力。

调度方保留自己的模型和计划，具体工作由运行中的 DSH 实例里的真实 agent 完成——这也是为什么进度、token 和结果能像原生子代理一样展示，并且任务结束后仍能在 DSH Web UI 里查到完整会话。

- **原生可见，不是黑盒。** worker 在 Claude Code / Codex 里以子代理形式出现，能看到当前步骤、正在用的工具和 token；Claude Code 还支持状态栏 HUD。
- **档位有真实路由。** `flash` 做机械活、`pro` 做推理活；每个档位指向 DSH 已配置的 provider/model。未绑定时插件会探测真正能出流的路由并记住它，依据的是 provider 自己的模型能力字典。
- **没有暗回退。** 派发默认 hub-only：DSH 不可达就直接报错，而不是悄悄切到打包插件根本无法提供的独立运行时。
- **多模态不离开 harness。** 纯文本模型通过你已有的 CLI、DSH 自己的 provider，或任意 OpenAI 兼容端点获得“眼睛”和“画笔”。
- **有看板，不只是日志。** 实时任务与持久历史在同一个 tab 里，带数量、耗时和失败原因。

## 快速开始

1. **把插件装进 DSH**

   ```bash
   dsh plugin --profile desktop add @zoraxylia/dsh-codex-adapter
   ```

   （从市场安装的是同一个包；两条路最终都落到 DSH profile 里。）

2. **启动 DSH，打开 设置 → DSH Adapter**

   宿主插件会挂载本地 hub，worker 作为本实例内的 DSH 会话运行，复用 DSH 已配置的模型凭据。

   进入 **全局配置 → 派发 → 新会话的项目归属** 可以选择新会话在 DSH 侧栏中的位置。

   - **全部归入同一项目（默认）**。不同目录的任务都放进 `Codex Tasks`，每个任务仍有独立会话，文件操作和目录锁仍按任务指定的工作目录执行。项目目录留空时使用 `~/.config/dsh-adapter/projects/codex-tasks`。也可指定本机绝对路径，已有项目沿用原名。
   - **按工作目录分别创建项目**。同一目录的任务复用对应项目，不同目录的任务分开显示。

   更改设置只影响新建的 Hub 会话，已有会话和续接任务保留在原项目中。

3. **安装你要用的宿主集成**

   | 宿主 | 安装会写入什么 |
   |---|---|
   | Claude Code | `~/.claude/settings.json` 里的本地 marketplace + 启用插件 + MCP 权限，可选状态栏 HUD |
   | Codex | `~/.codex/agents` 下的 `ds-flash` / `ds-pro` 角色、prompts，以及全局 `[mcp_servers.dsh-adapter]`（可开关） |
   | Antigravity / Grok | 对应 CLI 的 MCP 注册 |

   重启一次宿主客户端。Codex 桌面端和 CLI 共用同一份 `~/.codex`，装一次两边都能用。

## 界面

<table>
<tr>
<td width="50%">

<img src="./docs/images/settings-dispatch.png" alt="派发策略" width="100%" />
<sub><b>派发策略。</b>默认档位与推理强度、档位约束、失败升档，以及两档各自挂载的 Agent 预设。</sub>

</td>
<td width="50%">

<img src="./docs/images/settings-runtime.png" alt="执行与多模态" width="100%" />
<sub><b>执行与多模态。</b>执行模式（默认 hub）、超时、hub 地址、视觉/生图 provider、自定义 provider。</sub>

</td>
</tr>
<tr>
<td colspan="2">

<img src="./docs/images/settings-history.png" alt="历史看板" width="100%" />
<sub><b>历史看板。</b>持久历史（成功/失败数量、平均耗时），以及按工作区分组的实时任务看板。</sub>

</td>
</tr>
</table>

## 怎么用

### Codex（桌面端或 CLI）

桌面端没有“创建子代理”的 UI，所以安装器会把 MCP server 注册到全局，任何会话都能直接调：

```
用 dsh_run_worker 修复 D:/repo 里失败的测试，档位 pro，cwd D:/repo，超时 900，最后贴出 diff 和测试输出。
```

任务运行期间，可以让 Codex 持续跟进，而不是靠猜：

```
用 dsh_worker_watch 跟进 hub-1-…，after=<cursor>，wait_seconds=30，
每发生一次工具调用（包括执行的命令）就告诉我。
```

该工具返回下一段实时事件——工具名、参数、结果摘要、助手文本、步骤边界——并给出下一次调用的 cursor。`dsh_worker_status` 也会带上每个任务最近 12 条事件。

任务结束后还可以原地继续，而不是重新开一个失忆的 worker：

```
用 dsh_worker_continue 继续 hub-1-…，让它把刚才的改动跑一遍测试。
```

CLI 额外得到两个 agent 角色：

```
spawn ds-flash 把 src/config.ts 里的 getter 改名并跑测试
spawn ds-pro 审查 db/migrations 下的迁移并列出风险
```

### Claude Code

插件的 marketplace 条目会暴露同一套工具。直接让模型派活，或使用内置 prompt：

```
/dsh-status      # 实时任务、锁与 token
/dsh-config      # 会话级档位 / 模式 / 路由设置
```

### 工具列表

| 工具 | 作用 |
|---|---|
| `dsh_run_worker` | 运行一个任务并阻塞到完成（可带 `budget`、`idempotency_key`） |
| `dsh_spawn_worker` | 后台启动任务，返回 job id（可带 `budget`、`idempotency_key`） |
| `dsh_worker_status` | 实时任务、当前工具、token、工作区锁、失败类型 |
| `dsh_worker_result` | 取任务最终结果，可等待 |
| `dsh_worker_watch` | 跟进运行中的任务：按 cursor 返回新的工具调用、参数、结果与助手文本 |
| `dsh_worker_log` | 读取单个任务有界的步骤/工具/文本/回合日志 |
| `dsh_worker_message` | 给运行中的 worker 追加指令（`steer` / `interrupt` / `queue` / `inject`，可置前到队首），可带 `client_message_id` 去重 |
| `dsh_worker_diff` | 查看 worker 改了哪些文件（`workspaceChanges` 每轮摘要）；传 `index` 取单个文件的 diff |
| `dsh_worker_inbox` | 查看运行中 worker 的待处理 inbox，撤回、修改或清空尚未被取用的消息 |
| `dsh_worker_history` | 查询持久化的历史任务记录（支持过滤、分页与统计） |
| `dsh_worker_worktree` | 列出仓库的 git worktree，或删除一个隔离派发创建的 worktree/分支 |
| `dsh_worker_continue` | 原会话空闲时可直接续接，无需操作桌面。默认沿用父任务角色。获准实施且原会话已有写权限时传 `role: "developer"`，只读复核传 `role: "reviewer"`。重试沿用相同的任务号、角色和请求键 |
| `dsh_worker_cancel` | 取消任务并释放锁 |
| `dsh_worker_config` | 读取或修改会话级档位/模式/路由/策略 |
| `dsh_worker_probe` | 用极小的请求测试某个 provider/model |
| `dsh_workflow_save` | 保存或更新可复用的工作流模板（多步骤 DAG，支持审批与断点续跑） |
| `dsh_workflow_list` | 列出工作流模板 |
| `dsh_workflow_plan` | 预览一次工作流运行的步骤顺序与参数替换（不派发） |
| `dsh_workflow_start` | 启动一次工作流运行（逐步派发 worker，记录日志） |
| `dsh_workflow_status` | 查看工作流运行状态或列出全部运行 |
| `dsh_workflow_approve` | 批准一个待审批的工作流运行 |
| `dsh_workflow_resume` | 续跑失败/取消的工作流（只重跑失败或跳过的步骤） |
| `dsh_workflow_cancel` | 取消工作流运行 |
| `dsh_checkpoint_create` | 为 git 仓库创建文件检查点，可回滚 worker 改动 |
| `dsh_checkpoint_list` | 列出检查点 |
| `dsh_checkpoint_restore` | 恢复检查点（带回滚保护） |
| `dsh_checkpoint_remove` | 删除检查点记录与 pinned ref |
| `dsh_checkpoint_cleanup` | 清理旧检查点 |
| `dsh_schedule_save` | 创建或更新定时派发计划（interval/once） |
| `dsh_schedule_list` | 列出定时派发计划 |
| `dsh_schedule_delete` | 删除定时派发计划 |
| `dsh_schedule_toggle` | 启用或停用定时派发计划 |
| `dsh_schedule_tick` | 立即执行到期的定时派发 |
| `describe_image` / `generate_image` | 通过配置的桥接做视觉与生图 |
| `dsh_mission_save` | 创建或更新 mission 任务板 |
| `dsh_mission_list` | 列出 mission |
| `dsh_mission_get` | 查看一个 mission 的任务与进度汇总 |
| `dsh_mission_add_task` | 给 mission 添加任务（可带依赖） |
| `dsh_mission_update_task` | 更新任务状态、关联 job id 或追加备注 |
| `dsh_mission_remove` | 删除 mission 及其任务 |
| `dsh_memory_save` | 保存或更新记忆/技能条目（kind=memory 或 skill） |
| `dsh_memory_list` | 列出或搜索记忆与技能条目 |
| `dsh_memory_remove` | 删除一条记忆/技能条目 |
| `dsh_hook_save` | 保存或更新事件钩子。自动派出的后续任务不会再触发钩子 |
| `dsh_hook_list` | 列出事件钩子及其最近运行状态 |
| `dsh_hook_remove` | 删除事件钩子 |
| `dsh_hook_toggle` | 启用或停用事件钩子 |

## 档位、路由与能力

档位表达的是“需要多少能力”，不是写死的模型。解析顺序：

1. 调用方显式传入的 `provider` / `model`；
2. 设置页保存的绑定（`flash_provider`、`flash_model` 等）；
3. 内置默认值。

未绑定时，插件会探测 DSH 已配置的 provider，绑定第一个真正能出流的路由并持久化。推理强度取“宿主本地模型元数据 ∩ **provider 自己的 `/v1/models` 能力字段**”，上游已去掉的等级不会发送；模型完全不声明推理能力时，直接不发送 effort，而不是猜一个。

```bash
npm run caps:sync                       # 查看本地与上游的差异
npm run caps:sync -- --provider <id> --write   # 写入 DSH profile
```

## 配置项

| 键 | 默认 | 含义 |
|---|---|---|
| `mode` | `hub` | `hub` 要求 DSH；`auto` 可回落独立进程；`standalone` 永不使用 hub |
| `default_tier` | `flash` | 未指定档位时使用 |
| `project_mode` | `single` | 全部归入同一项目，选择 `per-cwd` 可按目录分组 |
| `queue_if_busy` | `true` | 新版 Hub 遇到目录占用时排队，单次派单可覆盖 |
| `notify_jobs` | `true` | 面板提醒完成、失败、超时和待答复的任务 |
| `default_effort` | `high` | `off` / `minimal` / `low` / `medium` / `high` / `xhigh` / `max` |
| `default_timeout_seconds` | `1800` | 单任务上限（由 hub 强制执行） |
| `stall_timeout_seconds` | `600` | hub 任务超过该时长没有任何会话事件即判失败 |
| `tier_policy` | `auto` | `flash-only` / `pro-only` 强制约束所有派发 |
| `escalate_on_failure` | `false` | flash 失败后自动用 pro 重试一次 |
| `preset_flash` / `preset_pro` | `default` | hub worker 挂载的 Agent 预设 |
| `idle_release_seconds` | `300` | 任务结束后保留热会话（warm）的时长，0 表示立即释放 |
| `hub_url` | 自动同步 | 本地 hub 地址，宿主每次启动会重写 |
| `vision_provider` / `vision_model` | `codex` / `default` | 视觉桥后端 |
| `imagegen_provider` | `codex` | 生图后端 |
| `custom_providers` | `[]` | OpenAI 兼容端点或本地命令 |
| `codex_global_mcp` | `true` | 是否注册 Codex 全局 MCP（CLI + 桌面端） |
| `caps_ttl_seconds` | `21600` | 上游能力缓存时长 |

## 视觉与生图

DSH 的聊天模型是纯文本的，桥接让它们在不离开 harness 的前提下获得视觉与生图能力：

- **优先用 DSH 自己的 provider。** DSH 里声明了图片输入的 provider 会自动成为可用后端，不用填 base URL，也不用重复存 key。把模型换成原生多模态后，桥接会自动沉默：检测到模型本身支持图片输入时跳过转写，避免重复内容。
- **订阅制 CLI。** Claude、Codex、Grok、Antigravity 都能回答 `describe_image`，也能用 `generate_image` 出图。
- **自定义 provider。** 任意 OpenAI 兼容端点或本地命令；key 从环境变量或本地凭据库读取，不写进插件配置。

粘贴的图片仍显示在会话里，纯文本模型收到的是转写后的文本块。

## 任务、历史与护栏

- **实时看板**按工作目录显示运行进度、实际占用者和排队位置。待回答的任务续接成功后，原问题退出在办列表，历史仍保留。重新打开面板时，缓存中的任务若从实时列表消失，会先按任务编号查一次历史再判断是否失联。
- **文件变更**可用 `dsh_worker_diff` 查看宿主记录的文件列表和增删行数，再传 `index` 查看单个文件的差异。历史保留摘要，具体差异依赖宿主仍保留对应记录。
- **历史记录**支持按项目、目录、模型、日期、状态或关键词筛选。点击统计项可查看对应任务。会话明细保留首单、纠偏和续接关系。历史文件 `~/.config/dsh-adapter/history.jsonl` 最多保留 2,000 条或 8 MiB，达到任一上限就从最旧记录开始裁剪。
- **派单与续接**都支持 `idempotency_key`。回执丢失时，先用 `dsh_worker_status` 核对在办和待确认请求，再按原编号查历史。重试同一次续接时保留原任务编号和请求编号。确实要再执行一次时换新请求编号。项目关联失败可从面板或历史重试，原任务不会重跑。
- **隔离工作树**保留仓库内的相对目录。例如从 `packages/app` 派单，任务会在新工作树的 `packages/app` 下启动，`worktree.path` 仍指向根目录。恢复检查点或移除工作树时，若目标目录与正在写入的任务重叠，会返回占用者，等释放后再操作。
- **工作流**按依赖依次执行，长任务返回运行编号后使用 `dsh_workflow_status` 跟踪。隔离步骤在自己的 Git 工作树中执行，恢复时核对已有作业。
- **环境诊断**列出安装版本、运行中的 Hub、已报告版本的 MCP 进程、npm 最新版与宿主模型目录。更新插件后重启 DSH 和 MCP。
- **并行派单**以实际工作目录为准。新版 Hub 默认让同目录或父子目录的后续写入排队，执行超时从开始运行时计算。传入 `queue_if_busy: false` 可立即获知占用者。只有 `role: "reviewer"` 允许显式开启 `allow_concurrent_cwd: true`。嵌套派单默认限制为 3 层。
- **路由信任**：每个 hub HTTP 路由先问 DSH 的 `ctx.connection.requestRejection()`（Host/Origin 围栏加浏览器认证），所以浏览器里打开的页面无法驱动 loopback API。打包的 MCP 客户端只走 loopback、不带浏览器标记，本地通道照常可用。

## 架构

```
Claude Code / Codex                 DSH（本机）
  │  MCP tool call                    ┌──────────────────────────────┐
  ├──────────────► MCP server ───────►│ hub 插件（宿主）              │
  │                                   │  · 解析档位 → 路由            │
  │                                   │  · 探测 / 绑定 / 持久化       │
  │                                   │  · 创建 DSH 会话              │
  │  ◄──────────── job events ────────│  · 发布状态                   │
  │                                   └──────────────┬───────────────┘
  │                                                  │
  │                                    DSH agent 会话（Web UI 可见）
```

MCP server 只是一个瘦客户端：在 hub 模式下它不持有模型凭据，也不直接调用 provider。hub 运行在 DSH 宿主插件里，这也是会话和进度可见的原因。

## 要求与排查

- **DSH 必须在运行。** 派发默认 hub-only；打包插件既不带 DSH SDK 也不带 worker runtime，无法自行运行 worker。
- **提示 “hub not reachable”**：启动 DSH，或确认 `hub_url` 与当前端口一致。宿主启动时会重写它，MCP 客户端从 0.1.19 起每次调用都会重新读取。
- **Codex 桌面端看不到工具**：装完后重启客户端；同时确认全局 MCP 开关是开的（设置 → 集成）。
- **worker 疑似卡住**：看板在 120 秒无事件后显示“疑似卡住”，hub 在 `stall_timeout_seconds`（默认 600 秒）后判失败并释放工作区锁。PTC 的 `run_code` 是常见原因：它的 workflow 关闭了运行时超时。
- **派发报推理强度不支持**：对 profile 跑一次 `npm run caps:sync`，本地字典可能落后于上游。
- **Windows 下所有命令都报 `SetNamedSecurityInfoW failed (Win32 5)`**：系统临时目录不能让当前用户继承完全控制（TEMP 被改到别处时常见）。插件启动时会检测并把自己的 `TMP`/`TEMP` 指向 `%LOCALAPPDATA%\dsh-adapter\temp`，`GET /_dsh/dsh-adapter/doctor` 会显示实际使用的目录，无需手动改权限。
- **standalone 相关提示**：`standalone` 只适用于源码 checkout；安装版会明确提示“在 DSH 内运行”，而不是让你去装包。

## 开发

发布步骤与 GitHub Releases 检查清单：[docs/RELEASING.md](./docs/RELEASING.md)。

```bash
pnpm install
pnpm test                  # 单元与接线测试（node:test）
pnpm run verify            # 客户端 / 进程端点 / 护栏三组验证脚本
pnpm run smoke:pack        # 构建、打包、临时安装、MCP 握手
npm run caps:sync          # 对比本地与上游模型能力
```

仓库本身就是一个 Claude Code marketplace（`.claude-plugin/`），Codex 的角色和 prompts 在 `codex/` 下。

## 许可

MIT。分支自 [ZSeven-W/dsh-crew](https://github.com/ZSeven-W/dsh-crew)，上游版权与署名保留在 [NOTICE](./NOTICE) 与原始 [LICENSE](./LICENSE) 中。
