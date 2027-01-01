# Changelog

## [0.10.1](https://github.com/huanyu-a/dsh-profile-config-sync/compare/v0.10.0...v0.10.1) (2027-01-01)


### Bug Fixes

* **sync:** apply 只展开本次仓库写入的文件并容忍单文件占用/二进制缓存 ([0fd2b96](https://github.com/huanyu-a/dsh-profile-config-sync/commit/0fd2b967d6089fe4af7497c9cc2f0a63cdc96032)), closes [#43](https://github.com/huanyu-a/dsh-profile-config-sync/issues/43)
* **sync:** 修复 [#42](https://github.com/huanyu-a/dsh-profile-config-sync/issues/42) 凭据门禁注释误判与 [#43](https://github.com/huanyu-a/dsh-profile-config-sync/issues/43) apply 扫描锁定 cache 中断 ([3d09de7](https://github.com/huanyu-a/dsh-profile-config-sync/commit/3d09de7377af23e8cb44ffff551add68b6ca6ee9))
* **sync:** 凭据标记扫描剥离配置注释并按真实令牌形态判定 Bearer，拦截文件先留底 ([a1e11ec](https://github.com/huanyu-a/dsh-profile-config-sync/commit/a1e11ec960da5ecf9b4903ed9ab0bc825a7cd090)), closes [#42](https://github.com/huanyu-a/dsh-profile-config-sync/issues/42)

## [0.10.0](https://github.com/huanyu-a/dsh-profile-config-sync/compare/v0.9.1...v0.10.0) (2027-01-01)


### Features

* **sync:** AGENTS.md 支持 macOS 与 Windows 专属规则分区共存供 Agent 按平台读取 ([9348e02](https://github.com/huanyu-a/dsh-profile-config-sync/commit/9348e02b40ccd3e6659c97e497f56e635ca3ecde)), closes [#33](https://github.com/huanyu-a/dsh-profile-config-sync/issues/33)
* **sync:** 云端单份共享备份与跨平台移植、AGENTS.md 显式合并并适配 DSH 0.3.0-rc.5 ([be15dfa](https://github.com/huanyu-a/dsh-profile-config-sync/commit/be15dfabdaeecdabbeff95a426b8b26f6a18fec6))


### Bug Fixes

* **sync:** pull 机器段合并保留本机独有 insert 子项并显式报告非 insert 移除项 ([caa9095](https://github.com/huanyu-a/dsh-profile-config-sync/commit/caa9095781123afb08498d377ae4b87279debd5f)), closes [#40](https://github.com/huanyu-a/dsh-profile-config-sync/issues/40)
* **sync:** 修复 prompt-commit 哈希防过期与写回遮蔽及跨平台共享根提示翻译 ([275781f](https://github.com/huanyu-a/dsh-profile-config-sync/commit/275781f59ac0dd93f084dff612e8acee4b23a80f)), closes [#37](https://github.com/huanyu-a/dsh-profile-config-sync/issues/37)
* **sync:** 凭据门禁补齐源码扩展名豁免并覆盖全部仓库执行体模块 ([86d52c4](https://github.com/huanyu-a/dsh-profile-config-sync/commit/86d52c4c6ddaf1c1cd217f79b32b5a6f5898e6a4)), closes [#38](https://github.com/huanyu-a/dsh-profile-config-sync/issues/38)
* **sync:** 加固提交凭据门禁、空默认分支推送与合并/恢复摘要准确性 ([7da415c](https://github.com/huanyu-a/dsh-profile-config-sync/commit/7da415c1b4e1a1a752b2aec98a3c5c527dd53773))
* **sync:** 提示词共享根优先并清理旧分区残留、修复 0 字节误判与锁文件排除 ([47b9d82](https://github.com/huanyu-a/dsh-profile-config-sync/commit/47b9d822147d6b50ba5ee8f5133caea6e94f0d64)), closes [#33](https://github.com/huanyu-a/dsh-profile-config-sync/issues/33)
* **sync:** 提示词分区共存、迁移安全清理、凭据门禁与 patch insert 保留的集成修复 ([f0be1f1](https://github.com/huanyu-a/dsh-profile-config-sync/commit/f0be1f164ed6afe5b3b8ede6381c3a1972ea0f87))
* **sync:** 提示词平台段被云端替换时显式告警并并入旧分区遗留提示 ([c66c4fc](https://github.com/huanyu-a/dsh-profile-config-sync/commit/c66c4fcde549febfcba3f6349b3edb356d66234a)), closes [#33](https://github.com/huanyu-a/dsh-profile-config-sync/issues/33)
* **webdav:** 迁移清理与删除队列分离并在上传回读验证后按内容等价清理 ([1b101a4](https://github.com/huanyu-a/dsh-profile-config-sync/commit/1b101a41287dcb5ea4dc596bd9e3c1a55b886561)), closes [#39](https://github.com/huanyu-a/dsh-profile-config-sync/issues/39)
* **webdav:** 阻止 .conflict 镜像留底上传并自动清理归档 ([c5b8c20](https://github.com/huanyu-a/dsh-profile-config-sync/commit/c5b8c20592509c5b4ef840b096fa07622110238d)), closes [#33](https://github.com/huanyu-a/dsh-profile-config-sync/issues/33)

## [0.9.1](https://github.com/huanyu-a/dsh-profile-config-sync/compare/v0.9.0...v0.9.1) (2026-12-16)


### Bug Fixes

* **sync:** 修复 issue [#30](https://github.com/huanyu-a/dsh-profile-config-sync/issues/30) scoped 包误判，适配 DSH 0.3.0-rc.3 并修正打包宿主内置 bundle 体检 ([dd30b42](https://github.com/huanyu-a/dsh-profile-config-sync/commit/dd30b42585b12dba99769be9c10310560dd29103))

## [0.9.0](https://github.com/huanyu-a/dsh-profile-config-sync/compare/v0.8.5...v0.9.0) (2026-12-13)


### Features

* **sync:** 适配 DSH 0.3.0-rc.1，跨版本保留启动配置并加固会话日志 ([37dc513](https://github.com/huanyu-a/dsh-profile-config-sync/commit/37dc5139b4f31d713e2dc931c127611e287c9a66))


### Bug Fixes

* **auto:** 补完 0.7.6 只修一半的那条 —— 自动复查循环不再沿用加载时的旧设置 ([2f311aa](https://github.com/huanyu-a/dsh-profile-config-sync/commit/2f311aacc9bcf9fc9800a0ac06ecebe0d1b47f8c))

## [0.8.5](https://github.com/huanyu-a/dsh-profile-config-sync/compare/v0.8.4...v0.8.5) (2026-12-05)


### Bug Fixes

* 修 updatePayload 引用未定义 dshHome + 更新后清理临时文件（不发版，仅推仓库） ([7fb1a52](https://github.com/huanyu-a/dsh-profile-config-sync/commit/7fb1a52177dbe2b81491f13dd885810e19b5031f))

## [0.8.4](https://github.com/huanyu-a/dsh-profile-config-sync/compare/v0.8.3...v0.8.4) (2026-12-05)


### Bug Fixes

* 上传失败报原因 + 排队状态自愈 + 老客户端更新清单 + 只读令牌附件提示（[#17](https://github.com/huanyu-a/dsh-profile-config-sync/issues/17) [#25](https://github.com/huanyu-a/dsh-profile-config-sync/issues/25) [#26](https://github.com/huanyu-a/dsh-profile-config-sync/issues/26) [#22](https://github.com/huanyu-a/dsh-profile-config-sync/issues/22) 追问） ([fd0ccb7](https://github.com/huanyu-a/dsh-profile-config-sync/commit/fd0ccb7f51035031123401609e5f2b917059363d))

## [0.8.3](https://github.com/huanyu-a/dsh-profile-config-sync/compare/v0.8.2...v0.8.3) (2026-12-01)


### Bug Fixes

* **sync:** 后台推送可叫停 + 解除遗留同步占用 + 反馈附件能显示（issue [#21](https://github.com/huanyu-a/dsh-profile-config-sync/issues/21) / [#17](https://github.com/huanyu-a/dsh-profile-config-sync/issues/17) 追问 / [#22](https://github.com/huanyu-a/dsh-profile-config-sync/issues/22)） ([49aca55](https://github.com/huanyu-a/dsh-profile-config-sync/commit/49aca5522fff9dabea392b4096869358cd680f14))

## [0.8.2](https://github.com/huanyu-a/dsh-profile-config-sync/compare/v0.8.1...v0.8.2) (2026-11-29)


### Bug Fixes

* **sync:** 被占用文件不再中断推送 + 低版本更新器死锁提示 + 拆分幂等（issue [#17](https://github.com/huanyu-a/dsh-profile-config-sync/issues/17) / [#16](https://github.com/huanyu-a/dsh-profile-config-sync/issues/16)） ([0ceba6d](https://github.com/huanyu-a/dsh-profile-config-sync/commit/0ceba6dc2f36d5739605f10b0fd790e13cda07cf))

## [0.8.1](https://github.com/huanyu-a/dsh-profile-config-sync/compare/v0.8.0...v0.8.1) (2026-11-29)


### Bug Fixes

* **sync:** 模型共享补齐 Windows/PowerShell 侧 —— PS capture/apply 与 Node 引擎逐字节一致 ([e35ccde](https://github.com/huanyu-a/dsh-profile-config-sync/commit/e35ccdeef1eb9a9fc3b4543b10001324681d3b3b))

## [0.8.0](https://github.com/huanyu-a/dsh-profile-config-sync/compare/v0.7.6...v0.8.0) (2026-11-29)


### Features

* **sync:** 模型配置跨机器共享 —— cordis.patch.yml 按条目拆，模型段进 profile/models.yml ([b4218ed](https://github.com/huanyu-a/dsh-profile-config-sync/commit/b4218edc97d81eb39240d7d1c9294f3f24eec94a))

## [0.7.6](https://github.com/huanyu-a/dsh-profile-config-sync/compare/v0.7.5...v0.7.6) (2026-11-28)


### Bug Fixes

* **auto:** 关掉开关后不再自动推拉 —— 取消真杀守护 + post-exit 动手前重读设置 ([6b60cfa](https://github.com/huanyu-a/dsh-profile-config-sync/commit/6b60cfa5515fbe08ff8e18f62695d8fc4ed6c2aa))

## [0.7.5](https://github.com/huanyu-a/dsh-profile-config-sync/compare/v0.7.4...v0.7.5) (2026-11-28)


### Bug Fixes

* **sync:** deleteCloud 跨引擎对齐 —— Node 侧真删云端 + 单项排除清旧副本 ([93a461e](https://github.com/huanyu-a/dsh-profile-config-sync/commit/93a461e6c44894d48fe5f82d24b8be8d15446e75))

## [0.7.4](https://github.com/huanyu-a/dsh-profile-config-sync/compare/v0.7.3...v0.7.4) (2026-11-28)


### Bug Fixes

* **capture:** 根外绝对路径体检先剥注释，别把历史沿革当死路径 ([3879de2](https://github.com/huanyu-a/dsh-profile-config-sync/commit/3879de2f25b49410b5451d280a6b1b975a611010))

## [0.7.3](https://github.com/huanyu-a/dsh-profile-config-sync/compare/v0.7.2...v0.7.3) (2026-11-28)


### Bug Fixes

* **feedback:** 反馈列表读仓库最新 50 条 issue，不再按 feedback 标签过滤 ([c077f75](https://github.com/huanyu-a/dsh-profile-config-sync/commit/c077f75569baff39fbb8316bbe885157b4293100))

## [0.7.2](https://github.com/huanyu-a/dsh-profile-config-sync/compare/v0.7.1...v0.7.2) (2026-11-28)


### Bug Fixes

* **workspace:** 登记表双入口守护 + dry-run 计划 —— storages/workspace.json 的两个写入口共用 mergeWorkspaceRegistryDoc ([fc82fde](https://github.com/huanyu-a/dsh-profile-config-sync/commit/fc82fde683a9946cd638c964504e517fd0f478c2))

## [0.7.1](https://github.com/huanyu-a/dsh-profile-config-sync/compare/v0.7.0...v0.7.1) (2026-11-28)


### Bug Fixes

* **update:** Windows 上插件自更新必失败 —— TransformBlock 传 FileStream 在 PowerShell 7 无重载 ([3f01b23](https://github.com/huanyu-a/dsh-profile-config-sync/commit/3f01b23732990d4f350139a1adecd5af0644df17))

## [0.7.0](https://github.com/huanyu-a/dsh-profile-config-sync/compare/v0.6.47...v0.7.0) (2026-11-28)


### Features

* **conversations:** session.lock 不进仓库，推送时清云端历史锁 ([38793c6](https://github.com/huanyu-a/dsh-profile-config-sync/commit/38793c6a181923cad4889abd49212d9a6b5b5778))
* **conversations:** 会话记录搬进 Node 引擎（macOS/Linux 也能同步会话） ([fbf9689](https://github.com/huanyu-a/dsh-profile-config-sync/commit/fbf96898d6933278fe3f4f7595583926c6f438e9))
* **extra:** 插件数据与额外路径进 Node 引擎（规则收进 runtime/extra-rules.mjs） ([637c1c8](https://github.com/huanyu-a/dsh-profile-config-sync/commit/637c1c8924d7e0e740e52cf343b5bf126e20aa0f))
* **fix:** 0.6.48 —— 修 issue [#7](https://github.com/huanyu-a/dsh-profile-config-sync/issues/7)/[#8](https://github.com/huanyu-a/dsh-profile-config-sync/issues/8)（第三方 WebDAV 连不上）与 [#9](https://github.com/huanyu-a/dsh-profile-config-sync/issues/9)（反馈带不了截图） ([4adcb74](https://github.com/huanyu-a/dsh-profile-config-sync/commit/4adcb7462f98df622e0dca3f63734894735aecd4))
* **fix:** 0.6.49 —— macOS 全面可用（+ WebDAV 自检与私钥拦截） ([e14069f](https://github.com/huanyu-a/dsh-profile-config-sync/commit/e14069fb9469e89218f64fb5f7a3bc1711da5865))
* **lanes:** 一份仓库三端共用 —— 机器相关文件按平台分目录 ([6778f84](https://github.com/huanyu-a/dsh-profile-config-sync/commit/6778f84acf23ee1b933069c3013329f23af31735))
* **local-plugins,mnemon,storages-record:** 再补三组 + 最小 zip 读写 ([8b86421](https://github.com/huanyu-a/dsh-profile-config-sync/commit/8b864212f04795db9ff46b676a1489ed0e4c37fe))
* **porting:** 跨平台拉取不做「只暂存」，改成真移植 ([02d0da5](https://github.com/huanyu-a/dsh-profile-config-sync/commit/02d0da5a995713b11046c597c7ebd209974bc77b))
* **prompt:** 全局提示按平台分开（B 方案） ([b57e5a9](https://github.com/huanyu-a/dsh-profile-config-sync/commit/b57e5a93b4de9f88eb53dee06afa61635bb48b38))
* **settings:** 插件设置与工作流进 Node 引擎 + 凭据嗅探收到共用模块 ([9f1c1ee](https://github.com/huanyu-a/dsh-profile-config-sync/commit/9f1c1ee73969a2ee0a57a1a54148a1eccea43b77))
* **shared:** 共享配置真正互相覆盖 —— 提示回到共享，技能/预设按云端镜像 ([aa338cb](https://github.com/huanyu-a/dsh-profile-config-sync/commit/aa338cbf48a300a23b89b8b2349452d3b7f9dbf5))
* **workspace:** 最后一组进 Node 引擎，只同步登记表（registry-only） ([65b2d6e](https://github.com/huanyu-a/dsh-profile-config-sync/commit/65b2d6ecfe1cd0a83e68913b6ff253ca274d3dec))


### Bug Fixes

* **apply:** 覆盖前留底一直是空操作（自己跟自己比） ([4a190f3](https://github.com/huanyu-a/dsh-profile-config-sync/commit/4a190f3eaa5dd12241694a928568b66831538dba))
* **capture:** 变更标签写真实落点（settings/&lt;平台&gt;/x.json） ([3c1324b](https://github.com/huanyu-a/dsh-profile-config-sync/commit/3c1324b04f6b7a3c3ca5d6b5f34a56ebf0f77d8d))
* **contract:** 契约按平台读，别在 macOS 上读到 Windows 那份 ([d0bef9a](https://github.com/huanyu-a/dsh-profile-config-sync/commit/d0bef9a19f1942b2cc419a5d671d5dd794a0d3c7))
* **macOS:** 后台自动拉取不再弹原生框（改由面板一键接手） ([25fd74f](https://github.com/huanyu-a/dsh-profile-config-sync/commit/25fd74fa9ac44dd864266a867bc1da5fb17ebd0a))
* **macOS:** 符号链接路径下的仓库不再被判成「不是仓库根」 ([25e2939](https://github.com/huanyu-a/dsh-profile-config-sync/commit/25e293901e83c299ab473caddeac1ead93d1f2cb))
* **panel:** 同步范围卡按平台标注不支持的组（不再能勾上却不生效） ([d50236f](https://github.com/huanyu-a/dsh-profile-config-sync/commit/d50236f4d6fbe935e2b2a992071291a630d31274))
* **panel:** 引擎覆盖全部 12 组后，不再提示「要 Windows 版才会同步」 ([c59ec14](https://github.com/huanyu-a/dsh-profile-config-sync/commit/c59ec1459052b2c850532582ee7889654a0605cb))
* **profile:** 抓 cordis.yml 与 pnpm-workspace.yaml（Windows 版一直抓，Node 引擎漏了） ([4cfe40a](https://github.com/huanyu-a/dsh-profile-config-sync/commit/4cfe40a3386c04573cc37434d4687e68b4754b68))
* **pull:** 跨平台拉取护栏 —— 另一套系统的 profile / 全局提示不覆盖本机 ([67340d7](https://github.com/huanyu-a/dsh-profile-config-sync/commit/67340d70482d38fe03d160e710d28bcb4c1373f6))
* **pull:** 跨平台时也不铺 settings 里那份整份工作区登记表 ([ef720fa](https://github.com/huanyu-a/dsh-profile-config-sync/commit/ef720fa02dcdebb61c841edba56054eca0f2e1ba))
* **repo:** 仓库自带执行体补齐（新机器没有插件副本也能跑 apply） ([d258c08](https://github.com/huanyu-a/dsh-profile-config-sync/commit/d258c0873790eabd63d2af7a33b4ce21b5af2e19))

## [0.5.0](https://github.com/huanyu-a/dsh-profile-config-sync/compare/v0.4.1...v0.5.0) (2026-11-25)


### Features

* 支持不关闭 DSH 在线推送、待办锚文本直达与脱离 Job Object 修复 ([158914d](https://github.com/huanyu-a/dsh-profile-config-sync/commit/158914d14d4989fd794edfaf3ab47efef96edb4c))

## [0.4.1](https://github.com/huanyu-a/dsh-profile-config-sync/compare/v0.4.0...v0.4.1) (2026-11-25)


### Bug Fixes

* 修复含空格路径传参崩溃、WebDAV 接入拉取/推送流水线与提示文案 ([8665735](https://github.com/huanyu-a/dsh-profile-config-sync/commit/86657350aeacf489a03407b90cb8b303d2acf7f9))

## [0.4.0](https://github.com/huanyu-a/dsh-profile-config-sync/compare/v0.3.99...v0.4.0) (2026-11-25)


### Features

* 0.4.0 多端通用（Windows/macOS/Linux）+ WebDAV 同步通道 ([e1f5e0e](https://github.com/huanyu-a/dsh-profile-config-sync/commit/e1f5e0e2cb140a652bb192dfb7651a0bb062ead4))


### Bug Fixes

* 深度审核发现的 6 个缺陷（含 1 个静默数据丢失、1 个隐私泄露） ([d243241](https://github.com/huanyu-a/dsh-profile-config-sync/commit/d243241dabd0cf08902a568b319f8ca5a8efe4be))
