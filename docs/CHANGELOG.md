# 实测记录（按版本倒叙，）

> README 只留最新 8 条；这里是完整记录。每条都是真跑出来的数字，不是估算；标 `—` 的是早期还没有版本号时的验证。

| 日期 | 版本 | 要点 |
|---|---|---|
| 2026-12-23 | 未发布（进行中） | **Issue #33/#34/#35 修复 + PR #31 议题自主实现 + DSH 0.3.0-rc.5 适配**：① #34 跨平台安全恢复：`apply.ps1` 去掉缺根目录 package.json 的 `Die`，改为唯一来源目录 `$ProfileSourceDir` 同源读取；缺启动配置 / 外平台 lane-only / 契约损坏时保留本机启动配置、暂存 `profile-from-cloud/raw/` 并继续可移植组，保留启动配置时跳过 pnpm install / 链接清理与 bundle 硬失败，共享模型照常更新；外平台分区提示翻译暂存 `prompt-from-cloud` 不覆盖手写本机提示；两端写 `apply-last-result.json`（full/partial）。② #35 显式合并：新增 `runtime/prompt-merge.mjs`（diff3 / 双边人工选择、未解决冲突 `mergedText` 恒空、严格原子写），挂在 `/config-sync/conflict` 的 `prompt-preview` / `prompt-commit`（13 条路由不变），SHA-256 预检（409）、冲突标记/空稿拒绝、备份校验与失败回滚、不改写外平台分区、scope 关闭 403、不自动推送；`sync.ps1` 支持 `choice=merge`；`client.js` 新增 `PromptMergeBox`/`PromptMergeCard` 与冲突行「合并预览」。③ PR #31 未直接合入（无门禁非空目录 `git init` 泄露风险、裸 `--force-with-lease` `stale info`、`fetch HEAD` 遇 unborn HEAD 失败），其指向的真实问题已独立修复并补齐复核 R1–R9（递归防泄露门禁、探测先于 init/capture、手工 init 无提交同样受控、空树显式 lease、真分支 refspec 远端探测与缓存清理、`.ps1` 跨平台骨架与 `同步-*` 本地 exclude、`-Manual` 手动 watcher 两端贯通、POSIX watcher 等 `spawn`/`error` 与防自杀、live push `StringDecoder`/`close`/去重复 push、pending/absolute 报告与 `restore` 自定义根）。④ 本机 DSH 已更新到 **0.3.0-rc.5**（npm/GitHub 最新 release）：实测接口/鉴权/13 路由/bundle 全加载/`engines.dsh` 豁免/会话 V4/projcache/workspace 均兼容，0 处因 rc.5 必改代码；`.agent-presets` 与 `prompt-inject.md` 标注为 legacy。验收：`selftest` **632 OK / 3 SKIP / 0 fail**、`webdav` 29、`clientcheck`、`session-compat` PASS；独立审查脚本 T1–T8 全过；6 份 PowerShell 脚本解析通过，CRLF+BOM 完整。经第二轮只读审查又加固：依赖名白名单防回滚 rmSync 路径穿越、补丁/模型/提示词统一拦截未确认 {{ROOT:*}}（PowerShell Get-MissingTokens 同步支持中文 key）、部分初始化 commit 失败后可安全重试 push/pull（执行体 sha 校验+叶子白名单+secret 扫描）、live push 按 runSeq 隔离旧进程收尾、watcher 锁保留 manual 标志、ls-remote 参数顺序修复恢复默认分支解析。未提交、未发版（版本仍为 `0.9.1`）。 |
| 2026-12-20 | 未发布（进行中） | **Issue 复核 + DSH 0.3.0-rc.4 适配核对**：GitHub 最新 issue 仍是 #30（0.9.1 `dd30b42` 已修复 scoped 依赖 / bundle 误报与 asar 挂载枚举，issue 保持 open，但代码与回归断言在 HEAD）；旧 open issue #17 是 0.8.2–0.8.4 已发修复的支持帖，等待用户补失败日志，无需新代码。DSH 最新 npm 版本 `0.3.0-rc.4` 的 release 只列 Bash 工具 `description` 参数兼容；rc.3→rc.4 对比 4 个提交，插件用到的 9 个宿主接口包（dsh-app-boot / dsh-plugin-manager / dsh-host-webserver / dsh-web-app / dsh-base / dsh-official-bundles / dsh-session-persistence-sqlite / dsh-cordis-host-runner / dsh-client-ui-plugin-manager）除 package.json 版本号外 `lib` 代码未变，升级指南无新增条目；自检夹具版本更新为 rc.4，接口无需改动。本机已更新至 rc.4 并在真实桌面宿主实测：client 侧栏 `config-sync` active；`/config-sync/status`、`/config-sync/scope` 无凭据返回 401（`/config-sync/nonexistent-xyz` 返回 404），路由已注册且鉴权生效；安装版 0.9.1 的 `missingDeps` / `unresolvedBundles` 对真实 profile 与 rc.4 宿主报告 11 个依赖、22 个 bundle，`missing=[]`、`unresolved=[]`（issue #30 修复有效）。仍保持未提交、未发版。 |
| 2026-12-16 | 未发布（进行中） | **单份共享备份 + 拉取时跨平台移植合并**（尚未发布、未改版本号，`package.json` / `release-notes.json` 仍是已发布的 `0.9.1`）：① 云端同一文件只保留一份共享副本——`profile/package.json`、`profile/cordis.patch.yml`、`profile/models.yml`、`profile/host-contract.json`、`prompt/AGENTS.md` 与工作区类 `settings/<laned>` 都写共享根，不再按平台分目录；② 旧 `profile/<平台>/`、`prompt/<平台>/`、`settings/<平台>/` 只读兼容：与共享根并存时取修改时间更新的一份（时间相同偏向共享根，`profileSnapshot` 选中的启动配置与契约同源），capture 写出共享根后清理旧分区，并把云端旧路径加入删除队列、下次推送清理（不先删后写丢数据）；③ Node 引擎拉取来自另一套系统的配置时按本机移植合并应用：`package.json` 本机优先 + 新增依赖（由客户端自带 `pnpm install` 安装，失败回滚 `package.json` 并报错，不可用的本地 `link:` / `file:` 丢弃并说明）；`cordis.patch.yml` 逐条翻译/过滤，本机找不到路径或没装对应插件的条目保留本机版本或跳过并记入 `skippedByScope`；共享 `profile/models.yml` 整段应用；`AGENTS.md` 翻译后应用并先备份（原文件留档 `prompt-from-cloud/AGENTS.md`）；④ Windows↔Mac 共用 `prompt/AGENTS.md` 双向互拉（PowerShell 侧直接读写共享根并展开占位符，按本机路径翻译在 Node 侧）；⑤ PowerShell `apply.ps1` 在版本漂移保留本机启动配置时，仍用共享 `profile/models.yml` 替换本机补丁的模型段（其它启动配置保留）；同平台版本不同仍保留本机启动配置，跨平台外来配置按移植合并应用（Node 侧）。验收：`tools/selftest.mjs` 584 OK / 3 SKIP / 0 fail、`tools/webdav-selftest.mjs` 29、`tools/clientcheck.mjs` 57、`session-compat` PASS；另在真实数据的隔离副本上 apply 成功（Windows package 移植合并、`pnpm install` 装上 `dsh-toolbox-ui`，patch 合并覆盖 9 项新增 4 项、跳过不可移植项，共享 models 生效）。未发布；已在当前 Mac 本机的真实 profile 上应用（有备份）。 |
| 2026-11-28 | 0.6.48 | **修 issue #7 / #8（第三方 WebDAV 连不上）与 #9（反馈带不了截图）**：① WebDAV 卡新增 **User-Agent** 输入项（#8）——部分第三方 DAV 按客户端名放行或拦截，没有这一项只能看到「连不上」。UA 留空 = **完全不发这个头**（实测 Node 的 `fetch` 永远自带 `node` 这个 UA、无法表达「不发」，所以传输层从 `fetch` 换成 `node:http`/`node:https`，自己处理重定向与 `Content-Length`；Windows PowerShell 与 macOS/Linux Node 引擎走同一个 `webdav.mjs`，行为一致）。UA 只接受单行可见 ASCII（≤ 200 字符、不含换行 / 中文 / 制表符），非法值保存时直接报错，不静默存成空。② 连不上时**按状态码分开说原因**（#7）——原来一律是「连不上或认证失败（PROPFIND 无响应）」；现在 401 / 403 / 404 / 405 / 重定向 / 超时 / 证书各有一句话并指出该改哪一项，「测试连接」还报出**实际发出去的 UA**。③ **问题反馈支持图片 / 视频 / 日志附件**（#9）——走 GitHub 的 release asset 接口传成反馈仓库自己的资产，正文引用（图片内联、视频与日志给链接），不借道第三方图床；asset 接口只有 release 有（Issue 没有），附件挂在草稿 release（tag `feedback-assets`）上；上限 4 个 / 单个 20 MB、类型白名单；不合格的逐条报错，**没有令牌时明确告知「附件没上传、请手动拖进网页」而不是静默丢弃**；建 Issue 失败时已上传的附件 URL 存进待发队列，补发时直接引用不重复上传。④ 顺带把 README 里「宿主挂 7 条路由」的陈旧数字改成实际的 13 条。验收：`tools/selftest.mjs` 374 条断言全绿（含 40 条新增）、`tools/clientcheck.mjs` 全绿；另有 6 条与本次改动无关的既有失败（需要真实远端与真实客户端安装目录的用例）改动前后完全一致。 |
| 2026-11-27 | 0.6.47 | **更新只查 npm + 在线安装**：更新检查整体换成 npm registry（dist-tags 定版本、单版本文档取 tarball/integrity、说明取包内 version.json），GitHub 四条清单源与「清单/令牌」设置退休；市场索引 source.type 改 npm；修「pnpm sha256 校验 npm 包必然失败」与「市场索引 publishTimestamp 用了毫秒导致 DSH 拒整个索引」两个真 bug。 |
| 2026-11-27 | 0.6.46 | **徽章数字接回计数**：不再手写「64 套 · 1065 条」，改由 finalize 从 `last-count.json` 生成（64 套 · 1061 条，与验收声明同口径）。 |
| 2026-11-27 | 0.6.45 | **文档对齐现实**：去掉「npm 上只到 0.4.1」的陈旧说法；发布命令块修掉版本号与包名自相矛盾；写清 `version.json` 不在 npm 包里。 |
| 2026-11-27 | 0.6.44 | **一致性**：历史字段 `dsh.engines.dsh` 对齐顶层 `>=0.2.2-rc.5`；README 中英去掉写死的 10297；审计补 2 条断言。 |
| 2026-11-27 | 0.6.43 | **修正下限**：0.6.42 的 `engines.dsh >=0.2.3` 会让 0.2.2-rc.5 运行时拒绝加载，改为 `>=0.2.2-rc.5`（准入接口在该版本已存在，实测复现了拒绝流程）。 |
| 2026-11-27 | 0.6.42 | **安全修复**：13 条 HTTP 路由接进宿主准入（`requestRejection`），裸 curl 200→401；补 `engines.dsh >=0.2.3`；新增 `route-admission` 套件 16 条。 |
| 2026-11-26 | 0.6.41 | WebDAV 模式下不再渲染 `? @ ?`：无 .git 的仓库目录改为「WebDAV 模式：这个目录不是 git 仓库，没有分支」/「不比提交前后」，未提交数照常；元信息尾巴只在有分支时追加。市场图标换 180×180、撤 3 张旧截图、README 加 6 枚徽章。 |
| 2026-11-26 | 0.6.40 | 只修工具链：clientcheck 里一条按实现细节写的断言（`missing ? null :`）在 0.6.36 合并云端卡后失效，使 CI publish 门禁变红；改为盯实际那道门。插件行为与 0.6.39 一致。 |
| 2026-11-26 | 0.6.39 | 更名与文档：面板 / 侧栏 / 设置摘要行统一改成「**配置备份与同步**」（Config Backup & Sync），副标题改成「多端配置备份、同步与还原：本机 → 仓库 → 云端 → 另一台机器」，包描述改成多端备份/同步/还原口径并补 `backup` / `restore` / `webdav` / `multi-device` 关键词，退出后同步窗口标题一起改名（`== DSH 配置同步 / x ==` 这类日志 banner 不动——面板靠它解析结果；历史小标题保留当时的叫法）。README 重写头部：定位段、四件事表（配置 / 备份 / 同步 / 还原）、一张流程线、目录锚点、发布状态压成一张表、「已知限制」单独列；新增「来源与版权」（上游 QcWyGm/dsh-config-sync-plugin，MIT，LICENSE 同步列出两行版权）；**实测记录改成版本倒叙**（同日期按版本号数值倒序）；并修掉头部停在 0.6.14 的陈旧数字。验收：63 套隔离夹具断言全绿（不含检查这份 README 的文档对账套件本身；另有 1 条权限断言在 Windows 上标 SKIP，不会假装通过） |
| 2026-11-26 | 0.6.38 | 安全必需项在 JS 侧补齐：`config-sync-extra.json` 的 exclude/skipDirs 是「整份替换」语义，本机存的是 50 条旧快照，0.6.12 新增的 browser-profiles 规则因此在面板与待推送里整条失效——capture 有 `Test-BlockedProfilePath` 硬拦（3,696 个文件 / 268MB 含密码库照样不进仓库），但待推送会把浏览器剖面里几千次 mtime 变动数成「待推送」，面板永远消不掉、退出自动推送每次白跑。现在 JS 也补同一份必需项（读时补、保存前再补一次，否则用户点一次保存又删掉），补齐会在插件数据卡片里明说，并加 PS↔JS 名单对拍。另外「会话记录」组在 capture 里是四块（sessions / attachments / projcache / policies），待推送以前只数 sessions：往附件里丢张图、某个会话的 projcache 更新，面板照样说「仓库与本机一致」，现已补齐（跳过名单里那条 `attachments` 一并去掉）。非 Windows 的待推送口径也改了：macOS/Linux 走 `runtime\sync-engine.mjs`，它只抓 profile / 提示 / Skills / 预设，面板以前却把会话记录、插件数据、额外路径也算成「待推送」（永远不会被推送的东西）。现在按执行体实际能力统计，并在状态里带上 `engineGroups` 让面板写明「这台机器只同步这四组」。剔除被拦的剖面与被排除文件后，本机 `status` 从 470ms 降到 220ms。验收：63 套隔离夹具断言全绿（不含检查这份 README 的文档对账套件本身；另有 1 条权限断言在 Windows 上标 SKIP，不会假装通过） |
| 2026-11-26 | 0.6.37 | 待推送口径与 capture 对齐：补上插件数据 / 额外路径 / 本地插件包 / 技能市场台账 / 插件设置 / 记忆数据六组（原先只算 7 组，插件数据变了面板仍说「仓库与本机一致」）；「插件设置与工作流」面板只列 4 条而 capture 抓 14 条 → 补齐 14 条并加对拍；post-exit 结果窗口改成可配置停留（验收不必等 6 分钟）；`.ps1` 增加 BOM 断言（5.1 无 BOM 会把中文按 ANSI 解成乱码）。验收：63 套隔离夹具断言全绿（另有 1 条权限断言在 Windows 上标 SKIP，不会假装通过） |
| 2026-11-26 | 0.6.36 | 取消勾选真的挡住待推送与自动推送；删除云端副本对 WebDAV 生效；两张云端卡合并 |
| 2026-11-26 | 0.6.35 | cordis.yml / package.json 等改原子写；7 份脚本行尾统一 CRLF（LF-only 会把下一行吞进注释） |
| 2026-11-26 | 0.6.34 | post-exit 的 workspace.json 等四处改原子写（半截写入会让 DSH 读不出工作区） |
| 2026-11-26 | 0.6.33 | 原子写与读重试铺满 common.ps1；读失败不许变成「静默用默认值」 |
| 2026-11-26 | 0.6.32 | PS 侧也原子化 + 读设置带重试（不再「临时读失败 → 静默改 git」） |
| 2026-11-26 | 0.6.31 | 原子写保留/设置权限位：含 WebDAV 密码的设置文件按 0600 落盘（POSIX） |
| 2026-11-26 | 0.6.30 | settings/roots/state/冲突清单改原子写：裸写实测让读者读到空文件 3919/4000 次 |
| 2026-11-26 | 0.6.29 | 验收计数对齐实测（891 → 893），代码与 0.6.28 相同 |
| 2026-11-26 | 0.6.28 | 拉取动手前先探测互斥（Test-SyncRunBusy），避免「仓库已更新、配置没落地」的半截状态 |
| 2026-11-26 | 0.6.27 | 真跑验证「持锁进程被强杀后仍能继续」（Mutex 相对锁文件的核心优势） |
| 2026-11-26 | 0.6.26 | README 说明 tools/version.json/releases 只在源码仓库、不随安装包发布 |
| 2026-11-26 | 0.6.25 | selftest 的 settings 检查改盯单源清单（原检查在 0.6.18 后永远数 0）+ README 记录跨平台缺口 |
| 2026-11-26 | 0.6.24 | 面板 -EncodedCommand 包装实测透出退出码 3 + README 写明非 Windows 侧无互斥 |
| 2026-11-26 | 0.6.23 | 退出码 3 直通 sync.ps1（不再被 Die 压成 1）+ post-exit 输出兜底识别 |
| 2026-11-26 | 0.6.22 | post-exit 把退出码 3 当跳过：否则一次并发会让 pull 自动 git reset 回滚 |
| 2026-11-26 | 0.6.21 | 面板接住退出码 3：显示「跳过：另一个同步正在进行（不是故障）」，不再挑日志尾巴当原因 |
| 2026-11-26 | 0.6.20 | 并发互斥（命名 Mutex，退出码 3 不假绿）+ 坏配置容错（坏 JSON 按默认规则继续） |
| 2026-11-26 | 0.6.19+ | 真实载荷 git pull 全链路（A 推 → B 克隆 → pull → 73 文件铺开、零占位符） |
| 2026-11-26 | 0.6.19+ | 真实抓取幂等（连抓两次零变化，1.6s / 73 文件） |
| 2026-11-26 | 0.6.19 | apply 补上 {{DSH_HOME}} / {{ROOT:*}} 展开（真实载荷实测：cordis.patch.yml 残留占位符） |
| 2026-11-26 | 0.6.18+ | 真实载荷 WebDAV 往返（73 个文件逐个 sha256 一致，73 次 PUT） |
| 2026-11-26 | 0.6.18 | 「把同步仓库当快照还原」修通：settings 按映射表落位 + 展开占位符 + prompt/AGENTS.md 回退 |
| 2026-11-26 | 0.6.17 | package.json 里 userHome 下的本地插件 link: 也归一（真实数据：@local/dsh-personal） |
| 2026-11-26 | 0.6.16 | profile 的 yml/json 里本机绝对路径改为占位符（真实数据：cordis.patch.yml 的 pwsh7.cmd 路径） |
| 2026-11-26 | 0.6.15 | 安全必需项不可被用户规则文件覆盖（本机旧名单曾让 browser-profiles 规则整条失效） |
| 2026-11-26 | 0.6.14 | git 模式补上剖面门禁（提交前撤回索引 + 写 exclude）；webdav 清扫同名单；git 模式首次端到端真跑 |
| 2026-11-26 | 0.6.13 | 修正拦截措辞：超 32MB 的文件不再被说成「含令牌」，三种原因（secret / profile / too-big）分开报 |
| 2026-11-26 | 0.6.12 | **安全**：拦住浏览器剖面泄漏——`browser-profiles` / `Login Data` / `Cookies` 等路径一律不抓、不传，并清掉仓库里历史遗留的 297MB |
| 2026-11-26 | 0.6.11 | Windows 侧 prompt 文件改成「入库换占位符、落地再展开」，与引擎一致：不再把 A 机的绝对路径带到 B 机 |
| 2026-11-26 | 0.6.10 | 自选目录支持三种形状（映射 / `[{name,path}]` / 纯路径数组），不再因为数组文件报 `[object Object]` 而挡住保存 |
| 2026-11-26 | 0.6.9 | 冲突清单损坏时不再「既看不见也清不掉」：GET 标 `broken`、`reset` 提前处理且幂等、坏文件保留不覆盖 |
| 2026-11-25 | 0.6.8 | JS 引擎开始读 `config-sync-roots.json`：自选目录与用户主目录都变成占位符（换机不再串路径），中文根的 `{{ROOT:资料}}` 也能被识别，目标机缺根时跳过并报「待确认路径」而不是写坏配置 |
| 2026-11-25 | 0.6.7 | JS 引擎开始真正执行「同步内容勾选」：`sync-engine.mjs` 的 capture/apply 读 `config-sync-scope.json`（必需组钉死、单项排除、坏文件按全勾），macOS / Linux 上排除项不再形同虚设 |
| 2026-11-25 | 0.6.6 | 自选同步目录在 macOS / Linux 上不再被静默丢弃（校验按平台分档进 `normalizeSyncExtraPaths`，非法路径整批 400 并点名） |
| 2026-11-25 | 0.6.5 | 保存任何设置都不再抹掉 WebDAV 配置（原先只写白名单字段，`webdav*`/`syncMode` 被清空、模式静默退回 git）；WebDAV「立即下载」允许填进空目录（新机器首次拉取）（含 git 模式单机推送 + 第二台机器 clone/pull + 从提交还原的完整往返）（新增「文档 ↔ 代码一致性」守卫：README 声明的排除名单条数、skipDirs 逐项、版本三元组、套数都对着代码与产物核对）（含真跑 post-exit.ps1「退出后自动推送/拉取」：云端确实收到 14 个文件、日志写着退出码 0、第二台机器按本机路径展开）（含真跑 restore.ps1 的回退验收：DryRun 不写盘、坏快照被拒且不动本机、删掉的文件能回来、快照缺的文件不被抹掉）（含真跑 sync.ps1 推送→假 NAS→拉取的完整 WebDAV 跨机往返）（含「上传时凭据文件一个字节都不外发」「状态接口不回吐密码」「中文+空格路径往返与脚本引号」「反馈仓库只指向自己的仓库」「每条待办都真有跳转按钮且目标区存在」的实时核对）（含破坏性路由只读性、越界写入、设置字段保留、更新清单解析与包校验、排队状态机、跨平台路径归一、工作区归档原子写、投影缓存守卫的「宁可不动」判定）|
| 2026-11-25 | 0.6.4 | 越界写入防护：WebDAV 下载逐段校验服务端 href（`..`/空段/绝对路径/盘符一律拒收并记账，先判路径再发请求）；冲突还原遇到会写出仓库的 path 直接 400 |
| 2026-11-25 | 0.6.3 | 推送/拉取先验「目录自己就是仓库根」（否则 git 会改到外层仓库）；`restore` 拒绝拼错的 `-SnapshotKind`，也不再拿空目录当平铺快照（原先会先建无用备份、打印「已还原 0 个文件」才报错） |
| 2026-11-25 | 0.6.1 | WebDAV 列子目录的解析基准改用「请求 URL 真实路径」（原来用配置里的目录名）：带 `/dav` 前缀的服务器（Nextcloud/坚果云/Alist）此前一个子目录都列不出来，推送全量重传、拉取只看到根目录文件 |
| 2026-11-25 | 0.6.0 | 带令牌下载在「模块被抢」的环境下不再静默 401：直接说明原因与办法（HttpWebRequest 兜底会吞掉 Authorization 头，实测确认） |
| 2026-11-25 | 0.5.9 | 下载兜底加固：`Invoke-WebRequest` 可能「命令在、调用崩」，改为 try/catch 后落 .NET；本机 HTTP 服务实测 URL→下载→sha256→安装 全链路 |
| 2026-11-25 | 0.5.8 | 模块路径自愈下沉到公共脚本：`Compress-Archive`/`Expand-Archive`（插件快照打包与解包）在同一坏环境下也恢复；回归测试用「PS7 目录在前」的 PSModulePath 复现故障并验证修复 |
| 2026-11-25 | 0.5.7 | 从 pwsh 启动的 DSH 里「更新插件」永远失败：子进程 5.1 继承 PS7 的 PSModulePath，`Get-FileHash`/`Invoke-WebRequest` 变「无法识别」，空 hash 被报成「安装包被改动」。脚本自愈模块路径 + .NET sha256/下载兜底 + 准确错误 |
| 2026-11-25 | 0.5.6 | 跨平台引擎补齐 git 动作：推送真的 add/commit/push、拉取真的 fetch+快进合并（之前两者都不碰 git，非 Windows 上等于同步不了）；契约判定搬进引擎；还原两种快照布局互认 |
| 2026-11-25 | 0.5.5 | 后台守护进程不再「窗口看不见就强杀客户端」：强杀只在插件自己请求过关闭时才授权（立即推送/拉取、确认自动拉取、更新、还原），被动等待只等并写清原因——把客户端收进托盘不会被静默杀掉 |
| 2026-11-25 | 0.5.4 | 版本契约改按「客户端 app 版本」写：首次推送以前会退回 `<AppRoot>\version`，那其实是 Electron 版本（实测 44.7.0），把契约污染成永远对不上；老格式契约在 JS / PowerShell 两侧都只提示一次并忽略，不再永久拦住拉取；`Resolve-AppRoot` 探测不存在的盘符时不再抛 DriveNotFoundException（restore 曾在第一步就崩） |
| 2026-11-25 | 0.5.3 | 在线推送日志只留正文：PowerShell `-EncodedCommand` 的 CLIXML 进度流以前会原样写进日志（实测单次 4.95 MB / 5069 行），现在按 `<S S="Error">`/Message/ToString 提取、去重、最多留 40 行，并加 8 MB 上限；stdout 与 stderr 重复的同一行不再写两遍；WebDAV 读响应体加独立超时（fetch 超时只管到响应头）；CLI 参数打错字会提示而不是静默用默认目录 |
| 2026-11-25 | 0.5.2 | 还原按快照类型分流（profile / plugin / session），插件快照能真正回滚插件目录；可展开 `{{DSH_HOME}}` 之类占位符的文件不再被「含未配置占位符」误跳过；legacy 契约（缺 electronVersion）不参与版本校验；自检的 sha256 窗口、镜像副本、SSH 断言改成环境自适应 |
| 2026-11-25 | 0.5.1 | 面板「清空同步范围」必须显式传 `groups: {}`：POST 空对象以前会把整份范围文件删掉（HTTP 400 挡住） |
| 2026-11-24 | 0.3.93 | 点 × 关闭 DSH 时立即判一次自动拉取/推送并排队 watcher，不再等 2 分钟复查窗口；autoRestart 语义统一为 !== false |
| 2026-11-24 | 0.3.92 | 远端「未提交」纳入本机待同步数据（pending），刷新按钮真正触发 git fetch；解决「远端数字一直是 0」 |
| 2026-11-24 | 0.3.91 | 设置-通用-配置同步摘要行展开时先 fetch 再刷新远端信息（不再陈旧、每 30 秒自动刷新）；四个生成脚本按钮换成「立即拉取/推送（会关闭 DSH）」两个，走自动同步同一队列 |
| 2026-11-24 | 0.3.90 | 顶部跳转按钮跟随当前位置高亮；待办去掉「本机数据」字眼、可展开看具体会话记录名与本机 profile |
| 2026-11-24 | 0.3.89 | 插件更新卡新增「npm 下载路径」；npm 双源（镜像+官方）兜底下载，仍按权威 sha256 校验 |
| 2026-11-23 | 0.3.86 | 「本机数据」挪进概览-待办，按同步内容的 12 组口径分类统计，会话样本显示会话标题而非 session id |
| 2026-11-23 | 0.3.85 | 去掉工作区显示卡片编辑态的强调色说明条，编辑与否只看标题行「修改」/「完成」按钮 |
| 2026-11-23 | 0.3.84 | 工作区显示卡片改成整卡一个「修改」按钮；会话行自带开关、加底色与分隔线，隐藏态删除线 |
| 2026-11-23 | 0.3.83 | 工作区显示卡片再折叠空会话与 Mnemon 空闲审查父容器；本机默认视图 99 → 10 条 |
| 2026-11-23 | 0.3.82 | 工作区显示卡片默认折叠智能体会话；隐藏/显示改走 workspaceRegistry，切完即时生效（不再需要重启） |
| 2026-11-21 | 0.3.75 | 隐藏/归档的工作区跨机同步（workspace-archives.v1.json 纳入 settings），B 机拉取后不再显示已隐藏的工作区与会话 |
| 2026-11-19 | 0.3.69 | 跨机搬运 billion-context 压缩状态（bili-state.mjs）；同步清单新增 plugin-missing / context-state 两类提示 |
| 2026-11-19 | 0.3.68 | 会话投影缓存守卫，治 agent-busy 建会话失败 |
| 2026-11-19 | 0.3.67 | 会话日志 seq 对账护栏（跨机写同一会话按 seq 求并集，不再整文件覆盖）；.gitattributes 钉 binary；capture hoist |
| 2026-11-19 | 0.3.66 | .gitattributes 消除 LF/CRLF 警告 |
| 2026-11-18 | 0.3.65 | 刷新按钮反馈（文字变「刷新中…」） |
| 2026-11-18 | 0.3.64 | 还原备份修复（写回原位）+ 失败原因集中展示 + 6 分钟自动关窗 |
| 2026-11-18 | 0.3.63 | 推送提速：Get-RelPath 快 10 倍 |
| 2026-11-18 | 0.3.62 | 拉取提速：341s → 109s（3.1×） |
| 2026-11-15 | 0.3.54 | 三处提速（快筛/历史缓存/单次 fetch），行为不变 |
| 2026-11-14 | — | 两台机器从零跑通（隔离环境）；会话日志首帧 4 字节残留修复 |
| 2026-11-11 | — | 单机隔离环境全链路验证（装插件 → 拉取 → 推送 → 还原） |
