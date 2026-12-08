# RemNote 待办定时分发

Windows 计划任务 `WakeWire - RemNote Todo 0200` 每天北京时间 01:00 将各 Document 的“凌晨处理”全部子节点移入“待发送”，02:00、11:00、17:00 运行定时发送。任务名称保留以沿用现有入口，仍由 `scripts/run-remnote-todo.ps1` 执行，统一纳入决策工作台的“运行与调度”。“暂不处理”用于手工暂存，旧名称也受同样的排除规则保护。

`scheduledMaintenanceConfigs` 可为不同知识库绑定额外的维护入口。Mac 的附加配置如同时扫描「一次性命令」，须明确绑定该 Document、维护入口文件和 `desktopDispatch.sourceHost: "mac"`，继续沿用同一个计划任务。

Windows 注册器用现有 `pythonw.exe` 和 DeveloperGovernance 的 `run-hidden.pyw` 启动 PowerShell，计划任务接收原工作流的退出码。现役任务可用 `install-remnote-todo-task.ps1 -UpdateActionOnly` 更新动作，按实际安装位置传入 `-RuntimeRoot` 和 `-Pythonw`，保留原触发、用户和配置。原生 Thread 归属仍使用原桌面接口。

普通入口绑定「一次性命令」的固定 Document ID。配置 `maintenanceDocumentsFile` 后，从维护根的直接 Document 实时发现当前身份和标题；保存的映射只补充 Context 和旧投递身份。所有入口复用同一个扫描、原文导出、去重、投递和受理归位实现，共享同一路由的四路并发。Context 与工程收尾要求通过原生 `thread/start.developerInstructions` 单独传入，用户消息仍为原文。Document 对应关系只提供检索起点，允许任务必要的跨项目协作。绑定见 [项目维护](remnote-maintenance.md)。

每个入口 Document 都具有“暂不处理”“凌晨处理”“待发送”。“待发送”的连续一级节点及各自子树按原顺序合为一批，遇到同级空叶节点即另起一批。删掉两条命令之间的空节点，或把命令移成一段连续内容，下次扫描时就会合为同一批。每组独立等待修复并发送到各自的 Thread。普通入口没有待发送事项时，沿用原来逐项派发 `%` 的行为。已完成及暂存分支不参与派发。

待发送先经过既有 RemNote 结构与语言修复服务及独立审查。`pendingRepairModule` 与 `pendingRepairConfig` 绑定该服务的适配与配置；缺少绑定、修复未完成、语义有歧义或回读指纹发生变化时保留原节点并报告，不能跳过修复。修复只处理正文，业务命令留待接收 Thread 执行。自动修复、定时与即时派发共用既有收据；派发与凌晨提升通过同一文件锁互斥。

本工作流设置 `target.maxConcurrent: 4`，最多并行运行四个独立 Thread；有空位即接收下一项，无需等待其他 Thread 的首轮完成。投放按扫描顺序发起，归位按原任务顺序等待受理确认。单个已有 Thread 的多条投递仍串行，其他未配置并发的路由保持原行为。

WakeWire 为每个新事项启动私有 Codex App Server，在配置的 `cwd` 创建 Thread。首轮受理即可移动原 Rem 到“已开始”。首轮结束后释放该 App Server，后台通过官方 app-tools 载入已有 Thread，移动到 `appProjectId` 指定的 Project，并核对 Thread ID、Project 和工作目录。载入会切换桌面主窗口。若应用暂不可用，补做归属时沿用已保存的投递和 Thread 身份。

母项上标记 `%`：直接投放该项及完整子树的原文。子项上标记 `%`：投放直接母项及其全部后代，只在前面增加一句“本次任务是下文母项的第 N 个子项及其下属内容，其他部分仅作背景。”已开始母项下的新 `%` 子项仍创建独立 Thread。

导出保留原句、顺序、层级、换行、公式和定义；只去掉目标项的派发符号，引用转换成可见文字，空白叶节点不计入子项序号。不摘要、不重写、不增加执行规则。新 Thread 的用户消息不包含调度程序添加的 RemNote 说明、节点 ID、MCP 读取要求、事件信封或 JSON 元数据，也不负责回源读取。具体业务原文本身若提及 RemNote，则照常保留。

WakeWire 在应用返回 Thread ID、确认首轮已受理后立即保存原生 ID。扫描器将事项的原节点及全部后代按原清单顺序追加到文档已有的“已开始”节点下，每项上下都有空节点，相邻事项共用一个空节点。移动和空行就位后才删去 `%`，并回读父节点、标题和引用；不添加“已开始：”前缀。旧前缀事项迁移时仅去掉前缀并移动原子树。Thread 历史仍由 Codex 管理；稳定事件 ID 保持不变，移动或标题回写失败后安全续做，不另建 Thread。未知投递结果保留记录并停止自动重放。

标题更新保留 Markdown 格式、精确 Rem 引用、节点 ID 和子树。含标题图片或无法唯一还原的同名引用时保留原标题并记录错误，避免损坏。父子同时标记 `%` 时保留冲突标记，不猜测重叠执行范围。

## 安装和检查

配置仅存本机活动数据目录，不进入 Git。字段为 `documentRemId`、`cwd`、`mcpUrl`、`wakewireHome`、`provider`；`setup` 补充或沿用 `routeId`。MCP 地址必须是回环地址。本地投放使用 WakeWire 管理接口现有认证，不通过限制字段长度的 webhook 映射。旧的 webhook source 在升级时禁用，投递历史和原 Thread 全部保留。

```powershell
node <installed-dist>/workflows/remnote-todo-cli.js setup <absolute-config.json>
node <installed-dist>/workflows/remnote-todo-cli.js check <absolute-config.json>
node <installed-dist>/workflows/remnote-todo-cli.js catalog <absolute-config.json>
node <installed-dist>/workflows/remnote-todo-cli.js buckets <absolute-config.json>
node <installed-dist>/workflows/remnote-todo-cli.js promote <absolute-config.json>
node <installed-dist>/workflows/remnote-todo-cli.js scan <absolute-config.json>
```

`setup` 和 `check` 核验本机配置与服务版本，`check` 另核验各入口的 Document 身份及维护根父链。`scan` 只读扫描并输出计数和原文哈希，不投递、不移动、不创建归位节点；`run` 或 Windows 计划触发时才消费标记。

Windows 用户须登录，WakeWire 和本地 RemNote 桥接须可用。Project 归属需要 ChatGPT 桌面端中的 Codex 正在运行。扫描结果存储在配置目录的 `last-run.json`。

计划任务直接以隐藏窗口运行 PowerShell，保留子流程的非零退出码，不能用 `conhost --headless` 的退出码代替工作流结果。新配置下只运行统一入口；旧 `maintenanceConfigFile` 执行逻辑仅供尚未迁移的配置兼容。读取失败会记录具体方法及节点 ID，一份 Document 出错不阻止其他来源扫描；未知投递不会自动重放。报告包含每份 Document 的扫描结果和被旧投递记录抑制的事项。`legacyReceipts` 保存旧 Document/route 身份，用于迁移去重，失败或未知的旧记录也不会自动重投。

所有入口跳过各自的「已完成」子树。新维护 Document 缺少「已开始」时，仅在首轮受理后创建并回读，再沿用原归位规则；不自动标记任务完成。源码实现与提示词位于 `src/workflows/remnote-command-sources.ts`。配置中的真实标题、节点身份、源码路径和任务正文只存本机，不进入仓库。

「排队处理」是项目 Document 下的状态节点。普通扫描跳过整个分区。所属设备的决策工作台每次只导出第一个实体命令及其子树，跳过空白叶节点。同级命令各自投递，无须加百分号。首次投递前回读队首位置及正文，首轮受理后将原节点归入「已开始」。前序离开工作台「工作中」分区后放行下一条，待答卡保留。原回执或设备分区暂不可确认时，同项目等待核对。排队命令的正文沿用原大纲导出，附图用原节点身份指引回读。显式 `buckets` 命令可为绑定项目补齐「排队处理」。

桌面投递每次检查一次原批次回执后释放库写锁。Bridge 后续按原批次重试，已冻结的指定命令直接核对原回执。定时扫描和凌晨归位遇到同库写入时最多等候两分钟，其他库各自使用自己的写锁。

RemNote 返回明确的只读请求超时或连接中断时，同一次扫描最多补读两次。分页继续使用原节点与游标。归位写入和投递结果仍由原回执核对，未知结果保留待确认。

维护入口按 Document 成批，序号及混合标记规则见 [项目维护](remnote-maintenance.md)。`remnote-command-batch.ts` 只组织批次与受理后的编号前移，原文导出和原节点归位继续共用本实现。待恢复批次保存在原 deliveries 记录的本机元数据中；普通命令不携带批次计划。

决策工作台通过管理接口 `GET /api/routes/:id/command-threads?documentRemId=...` 读取指定 Document 已获首轮回执的批次。接口返回 Thread 身份、受理批次的投放时间和原事项身份，供工作台核对「工作中」状态，正文仍留在原回执。

本地路由使用 `promptMode: verbatim`、`sandbox: user-config` 和 `projectPlacement: after-turn`。私有 App Server 采用本机的权限配置。保存的 `appOwnerThreadId` 供桌面工具在首轮结束后办理归属，投放可由独立进程发起。

需要暂停时停用 Windows 计划和对应路由。保留投递记录用于去重与恢复。
