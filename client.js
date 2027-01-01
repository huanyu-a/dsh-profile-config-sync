/**
 * dsh-config-sync — 客户端半身（浏览器侧）
 *
 * 两个入口，共用一套数据：
 *   1) 左侧栏一行（slot: sidebar.panellist，id = config-sync）+ 配对的 main 面板，
 *      点开就是"配置同步"整页：仓库状态、版本契约、bundle 体检、生成退出后执行的脚本。
 *   2) 设置 → 通用 里的一行摘要（slot: settings.general.item），保留给习惯从设置进的人。
 *
 * 契约说明（从 dshmarket / dsh-mnemon 的实现里读出来的）
 *   - 侧栏行：ctx.slots.register({ name:'sidebar.panellist', id, order, label: () => '...' }, IconComponent)
 *     宿主按 id 负责点击后切换面板，所以必须再注册一个同名 key 的 main 面板：
 *   - 面板：ctx.slots.register({ name:'main', key: <同一 id> }, PageComponent)
 *     两者要在同一个 ctx.slots.inject('main', ...) 作用域里成对注册、成对回收。
 *
 * 纪律：不 import 任何 @deepseek-ai/dsh-client-* 包；样式只用 --dsw-alias-* token；
 * 不上 iframe；React 走 require('react')。
 * 唯一碰 document.body 的地方是"启动即弹上次同步结果"那个浮层：它必须在面板没打开时也能显示，
 * 只能自己 append 一个独立 div（不参与宿主布局，pointer-events:none，5 秒后自己移除）。
 */
window.__ModuleLoader__.load({
  id: 'dsh-profile-config-sync',
  factory: (require) => {
    // 官方 bundle 都在 factory 内部自建 module/exports —— 外层没有这两个名字，
    // 直接用外层的 exports 会在真实加载器里 ReferenceError，整个 bundle import 失败。
    var module = { exports: {} }
    var exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    const react = require('react')
    const h = react.createElement

    const name = 'dsh-profile-config-sync'
    const inject = ['slots']
    const PANEL_ID = 'config-sync'

    /**
     * 语言：跟随客户端。zh-* 走中文，其余一律英文。
     *
     * 判定顺序（DSH 自己切换界面语言时**不会**改 navigator.language，所以不能只看它）：
     *   1. document.documentElement.lang —— DSH 切语言时写在这里（en / zh-CN …）；
     *   2. 页面里 dsh 暴露的语言设置（若有的版本只存设置不改 html lang）；
     *   3. navigator.languages / navigator.language —— 系统语言兜底。
     * 每次调用现读，不缓存：用户在设置里切语言后不必重启客户端就能跟着变。
     */
    const readTags = () => {
      const tags = []
      try {
        const html = document.documentElement && document.documentElement.getAttribute('lang')
        if (html) tags.push(String(html))
      } catch { }
      try {
        for (const item of [document.body && document.body.getAttribute('lang'), document.body && document.body.getAttribute('data-lang')]) {
          if (item) tags.push(String(item))
        }
      } catch { }
      try {
        const list = (navigator.languages && navigator.languages.length) ? navigator.languages : [navigator.language || '']
        for (const item of list) if (item) tags.push(String(item))
      } catch { }
      return tags
    }
    const langIsZh = () => {
      const tags = readTags()
      for (const item of tags) {
        const tag = String(item || '').trim().toLowerCase()
        if (!tag) continue
        if (/^(zh|cn|chinese)/.test(tag)) return true
        if (/^(en|english)/.test(tag)) return false
      }
      return true
    }
    const M = (zh, en) => (langIsZh() ? zh : en)
    // 0.6.49：本机是不是 Windows 形状（status.platform.local.isWindows）。
    // 面板里凡是「路径示例 / 脚本后缀」都该按它切，别再一律写 D:\ 与 .cmd。
    const isWindowsLike = (data) => Boolean(
      data && data.platform && data.platform.local && data.platform.local.isWindows,
    )
    const localeNow = () => (langIsZh() ? 'zh-CN' : 'en-US')
    const langHeaders = () => ({ 'accept-language': langIsZh() ? 'zh-CN,zh;q=0.9' : 'en-US,en;q=0.9' })

    const S = {
      // 侧栏 / 设置摘要行
      row: { display: 'flex', flexDirection: 'column', gap: '6px', padding: '6px 0', width: '100%' },
      head: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px', width: '100%' },
      headText: { display: 'flex', flexDirection: 'column', gap: '2px', minWidth: 0 },
      title: { fontSize: '14px', lineHeight: '20px', color: 'var(--dsw-alias-label-primary)' },
      sub: { fontSize: '12px', lineHeight: '18px', color: 'var(--dsw-alias-label-tertiary)', wordBreak: 'break-all' },
      chip: { display: 'inline-flex', alignItems: 'center', fontSize: '11px', lineHeight: '16px', padding: '2px 9px', borderRadius: '999px', whiteSpace: 'nowrap', letterSpacing: '0.2px' },
      btn: {
        fontSize: '12px', lineHeight: '20px', padding: '5px 13px', borderRadius: '8px', cursor: 'pointer',
        border: '1px solid var(--dsw-alias-border-l2)', background: 'var(--dsw-alias-bg-base)',
        color: 'var(--dsw-alias-label-primary)', transition: 'background .15s ease, border-color .15s ease',
      },
      btnPrimary: {
        fontSize: '12px', lineHeight: '20px', padding: '5px 13px', borderRadius: '8px', cursor: 'pointer',
        border: '1px solid var(--dsw-alias-button-primary-fill)',
        background: 'var(--dsw-alias-button-primary-fill)',
        color: 'var(--dsw-alias-label-primary-foreground)', fontWeight: 600,
        transition: 'background .15s ease, border-color .15s ease',
      },
      // 面板整页：竖向两段式 —— 页头固定在上、下面这段才是滚动区
      // 只有这样内容才不会滚过标题，跳转后分区标题也一定落在主标题下方
      page: {
        height: '100%', display: 'flex', flexDirection: 'column', overflow: 'hidden',
        boxSizing: 'border-box', background: 'var(--dsw-alias-bg-base)',
        color: 'var(--dsw-alias-label-primary)',
      },
      pageHeaderWrap: {
        flex: '0 0 auto', zIndex: 50, padding: '24px 28px 0',
        background: 'var(--dsw-alias-bg-base)',
      },
      pageHeaderInner: { maxWidth: '1140px', margin: '0 auto' },
      pageBody: {
        flex: '1 1 auto', minHeight: 0, overflowY: 'auto', overflowX: 'hidden',
        padding: '20px 28px 36px', boxSizing: 'border-box',
      },
      pageInner: { maxWidth: '1140px', margin: '0 auto', display: 'flex', flexDirection: 'column', gap: '20px' },
      pageTitle: { fontSize: '20px', lineHeight: '28px', fontWeight: 700, letterSpacing: '0.3px', color: 'var(--dsw-alias-label-primary)' },
      pageLead: { fontSize: '12px', lineHeight: '19px', color: 'var(--dsw-alias-label-tertiary)', margin: 0, maxWidth: '820px' },
      // 页头：左侧「标题 + 徽标 + 元信息 + 一句说明」，右侧独立操作区，底部一条分隔线
      pageHeader: {
        display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: '20px', flexWrap: 'wrap',
        padding: '2px 0 18px', borderBottom: '1px solid var(--dsw-alias-border-l1)',
      },
      pageHeaderMain: { display: 'flex', flexDirection: 'column', gap: '10px', minWidth: 0, flex: '1 1 460px' },
      pageTitleRow: { display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap' },
      badgeGroup: { display: 'inline-flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' },
      badgeKey: { fontSize: '11px', lineHeight: '16px', color: 'var(--dsw-alias-label-tertiary)' },
      headerActions: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', paddingTop: '2px' },
      // 标题下的一行元信息：小灰点分隔，只放"一眼要看"的事实，长句一律不进这里
      meta: {
        display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '6px 10px',
        fontSize: '12px', lineHeight: '18px', color: 'var(--dsw-alias-label-tertiary)',
        fontFamily: 'Consolas, ui-monospace, monospace',
      },
      metaSep: { color: 'var(--dsw-alias-label-quaternary, var(--dsw-alias-label-tertiary))', opacity: 0.8 },
      // 指标条：替代原来两张 Kv 卡，5 个小格子一行看完
      strip: {
        display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(100px, 1fr))',
        gap: '1px', borderRadius: '12px', overflow: 'hidden',
        border: '1px solid var(--dsw-alias-border-l1)',
        background: 'var(--dsw-alias-border-l1)',
      },
      metric: {
        display: 'flex', flexDirection: 'column', gap: '4px', padding: '11px 10px', minWidth: 0,
        background: 'var(--dsw-alias-settings-card-fill)',
      },
      metricLabel: { fontSize: '11px', lineHeight: '16px', color: 'var(--dsw-alias-label-tertiary)', whiteSpace: 'nowrap', letterSpacing: '0.2px', overflow: 'hidden', textOverflow: 'ellipsis' },
      metricValue: {
        fontSize: '14px', lineHeight: '20px', fontWeight: 600, color: 'var(--dsw-alias-label-primary)',
        fontFamily: 'Consolas, ui-monospace, monospace', wordBreak: 'break-all',
      },
      // 卡片标题行：标题 + 右侧状态/操作，统一成一行
      cardHead: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' },
      // 卡片底部的一行灰字（原先是整段解释，压缩成一句）
      footnote: { fontSize: '11px', lineHeight: '17px', color: 'var(--dsw-alias-label-tertiary)', overflowWrap: 'break-word' },
      // 卡片分组：小标题前面一根主色竖条当视觉锚点，网格宽屏两列 / 窄屏单列、卡片等高
      section: { display: 'flex', flexDirection: 'column', gap: '12px' },
      sectionHead: { display: 'flex', alignItems: 'baseline', gap: '10px', flexWrap: 'wrap' },
      sectionTitle: {
        display: 'flex', alignItems: 'center', gap: '9px',
        paddingLeft: '10px', borderLeft: '3px solid var(--dsw-alias-toast-action)',
        fontSize: '13px', lineHeight: '20px', fontWeight: 700, letterSpacing: '0.3px',
        color: 'var(--dsw-alias-label-primary)',
      },
      sectionHint: { fontSize: '11px', lineHeight: '18px', color: 'var(--dsw-alias-label-tertiary)' },
      grid: {
        display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(340px, 1fr))',
        gap: '12px', alignItems: 'stretch',
      },
      card: {
        display: 'flex', flexDirection: 'column', gap: '10px', padding: '15px 16px', minWidth: 0,
        border: '1px solid var(--dsw-alias-border-l1)', borderRadius: '12px',
        background: 'var(--dsw-alias-settings-card-fill)',
      },
      cardTitle: { fontSize: '13px', lineHeight: '18px', fontWeight: 600, color: 'var(--dsw-alias-label-primary)' },
      kvRow: { display: 'flex', gap: '10px', fontSize: '12px', lineHeight: '18px', alignItems: 'flex-start', padding: '2px 0' },
      kvKey: { minWidth: '100px', width: '100px', flexShrink: 0, color: 'var(--dsw-alias-label-tertiary)' },
      kvVal: { flex: 1, minWidth: 0, color: 'var(--dsw-alias-label-secondary)', overflowWrap: 'break-word' },
      advice: { fontSize: '12px', lineHeight: '20px', color: 'var(--dsw-alias-label-secondary)', margin: 0, paddingLeft: '18px', display: 'flex', flexDirection: 'column', gap: '4px' },
      anchorBtn: {
        display: 'inline-flex', alignItems: 'center', gap: '3px',
        marginLeft: '8px', padding: '1px 9px', borderRadius: '999px',
        fontSize: '11.5px', lineHeight: '18px', fontWeight: 600,
        border: '1px solid var(--dsw-alias-toast-action)',
        background: 'color-mix(in srgb, var(--dsw-alias-toast-action) 10%, transparent)',
        color: 'var(--dsw-alias-toast-action)', cursor: 'pointer',
        verticalAlign: 'baseline', textDecoration: 'none',
      },
      actions: { display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center' },
      hint: { fontSize: '12px', lineHeight: '19px', color: 'var(--dsw-alias-label-tertiary)', wordBreak: 'break-all' },
      code: {
        fontSize: '12px', lineHeight: '18px', padding: '9px 11px', borderRadius: '8px',
        background: 'var(--dsw-alias-fill-l1, var(--dsw-alias-bg-layer-2))', color: 'var(--dsw-alias-label-secondary)',
        fontFamily: 'Consolas, ui-monospace, monospace', whiteSpace: 'pre-wrap', wordBreak: 'break-all',
      },
      panel: {
        display: 'flex', flexDirection: 'column', gap: '10px', padding: '12px',
        border: '1px solid var(--dsw-alias-border-l1)', borderRadius: '10px',
        background: 'var(--dsw-alias-settings-card-fill)',
      },
      input: {
        flex: 1, minWidth: 0, fontSize: '12px', lineHeight: '18px', padding: '6px 10px',
        borderRadius: '8px', border: '1px solid var(--dsw-alias-border-l1)',
        background: 'var(--dsw-alias-bg-base)', color: 'var(--dsw-alias-label-primary)',
        fontFamily: 'Consolas, ui-monospace, monospace', outline: 'none',
      },
      inputReadonly: {
        flex: 1, minWidth: 0, fontSize: '12px', lineHeight: '18px', padding: '6px 10px',
        borderRadius: '8px', border: '1px solid transparent',
        background: 'transparent', color: 'var(--dsw-alias-label-secondary)',
        fontFamily: 'Consolas, ui-monospace, monospace',
      },
    }

    function chipStyle(kind) {
      // 底色用随主题翻转的 tertiary（light 淡彩 / dark 深彩），文字一律用正文色：
      // secondary 在 light/dark 都是同一批 400 级亮色、不翻转，dark 下亮底配近白字会看不清
      const map = {
        ok: 'var(--dsw-alias-state-success-tertiary)',
        warn: 'var(--dsw-alias-state-warn-tertiary)',
        pull: 'var(--dsw-alias-state-warn-tertiary)',
        init: 'var(--dsw-alias-state-warn-tertiary)',
        error: 'var(--dsw-alias-state-error-tertiary, var(--dsw-alias-file-diff-deleted-bg))',
        idle: 'var(--dsw-alias-fill-l1, var(--dsw-alias-bg-base))',
      }
      return Object.assign({}, S.chip, {
        background: map[kind] || map.idle,
        color: 'var(--dsw-alias-label-primary)',
        fontWeight: 500,
      })
    }

    /** 一个分区：小标题 + 一句说明 + 内部网格。卡片少时自动单列，宽了并排两列。 */
    function Section(title, hint, cards, id) {
      const list = (cards || []).filter(Boolean)
      if (!list.length) return null
      return h('div', { id: id ? 'sync-section-' + id : undefined, style: id ? { ...S.section, scrollMarginTop: '8px' } : S.section },
        h('div', { style: S.sectionHead },
          h('div', { style: S.sectionTitle }, title),
          hint ? h('span', { style: { ...S.sectionHint, opacity: 0.75 } }, `· `) : null,
          hint ? h('div', { style: S.sectionHint }, hint) : null,
        ),
        // 用展开而不是把数组直接当 children：数组 children 会被 React 当成列表，
        // 要求每一项都有 key（原来每区都在刷 "Each child in a list should have a unique key"，
        // 且报错位置指到 ConfigSyncPanel，很难对上号）。逐项展开就没有这个要求。
        h('div', { style: S.grid }, ...list),
      )
    }

    /**
     * 左侧徽标：只说**本机自身**的状态（配置是否齐、依赖是否缺、有没有未提交/未推送的改动）。
     * 「云端比本机领先多少」一律交给右侧云端徽标（cloudLine），否则标题行会同时出现
     * 「待处理」和「一致」两句都是在讲同一件事，看着像互相矛盾。
     */
    function summarize(data) {
      if (!data) return { kind: 'idle', text: M('尚未检测', 'Not checked yet') }
      const { repo, version, bundles, deps } = data
      const webdavOn = Boolean(data.webdav && data.webdav.active)
      if (!repo || (!repo.exists && !repo.empty)) return { kind: 'error', text: M('仓库路径未配置（见「本机仓库」卡）', 'Repo path not set (see the Local repo card)') }
      // 云端地址缺失只算"待处理"：云端有没有更新由右侧云端徽标讲，这里不重复报错
      if (!webdavOn && (!data.remote || !data.remote.configured)) return { kind: 'warn', text: M('云端仓库地址未配置', 'Cloud remote not set') }
      if (bundles.unresolved.length || deps.missing.length) {
        return {
          kind: 'error',
          text: M(
            `${bundles.unresolved.length} 个 bundle 解析不到 · ${deps.missing.length} 个依赖缺失`,
            `${bundles.unresolved.length} bundle(s) unresolved · ${deps.missing.length} dependency(ies) missing`,
          ),
        }
      }
      // 本机自身问题优先报完之后，才轮到「仓库还没内容」——空目录只是初始状态，不是错误
      if (repo.empty || repo.phase === 'missing') {
        return repo.mode === 'await-init'
          ? { kind: 'init', text: M('本机与云端都还没有内容：待「初始化推送」', 'Local repo and cloud are both empty — Initialize push') }
          : { kind: 'pull', text: M('本机仓库还没有内容：待从云端「拉取」', 'Local repo has no content yet — pull it from the cloud') }
      }
      if (version.local && version.contract && !version.match) {
        return {
          kind: 'warn',
          text: M(
            `版本不一致（本机 ${version.local} ≠ 契约 ${version.contract}）`,
            `Version mismatch (local ${version.local} ≠ contract ${version.contract})`,
          ),
        }
      }
      if (!webdavOn && repo.behind === null) return { kind: 'idle', text: M('读不到本机 git 状态（git 不可用或没 upstream）', 'Cannot read local git state (git missing or no upstream)') }
      if (repo.dirty > 0) return { kind: 'warn', text: M(`本机有 ${repo.dirty} 处未提交改动，建议推送`, `${repo.dirty} uncommitted change(s) — consider pushing`) }
      if (repo.ahead > 0) return { kind: 'warn', text: M(`本机有 ${repo.ahead} 个提交还没推送`, `${repo.ahead} local commit(s) not pushed yet`) }
      // git 干净不代表没东西要推：新会话/新资料还躺在 ~\.dsh 里，没 capture 之前仓库是完全干净的
      const local = data.local || {}
      // 三件不能混成一件事的：从没同步过 / 扫描没跑完 / 真的没有
      if (local.known === false) return { kind: 'idle', text: M('还没有同步记录：先推送或拉取一次', 'No sync record yet — push or pull once') }
      if (local.truncated) return { kind: 'warn', text: M('待推送扫描没跑完（文件太多或超时），数字可能偏小', 'Pending scan did not finish (too many files or timeout) — the count may be low') }
      // 非 Windows：别让「没有待推送」被读成「全都同步了」。0.6.49 起引擎覆盖全部 12 组，
      // 这时就直说「都同步」；没覆盖全的平台才列清单并提 Windows。
      if (Array.isArray(local.engineGroups) && local.pending === 0) {
        return {
          kind: 'idle',
          text: local.engineAllGroups
            ? M(
              `已同步（这台机器走跨平台引擎，${local.engineGroups.length} 组内容都与仓库一致）`,
              `Up to date (this machine uses the cross-platform engine; all ${local.engineGroups.length} groups match the repo)`,
            )
            : M(
              `已同步（这台机器走跨平台引擎，只处理 ${local.engineGroups.join(' / ')}；其余组要 Windows 版才会同步）`,
              `Up to date (this machine uses the cross-platform engine, which only handles ${local.engineGroups.join(' / ')}; the rest sync on Windows)`,
            ),
        }
      }
      if (local.pending > 0) {
        return {
          kind: 'warn',
          text: M(
            `本机有 ${local.pending} 个文件在上次同步后有更新，建议推送`,
            `${local.pending} local file(s) changed since the last sync — consider pushing`,
          ),
        }
      }
      return { kind: 'ok', text: M('仓库与本机一致', 'Repo matches this machine') }
    }

    function chipLabel(kind) {
      if (kind === 'ok') return M('一致', 'In sync')
      if (kind === 'error') return M('有问题', 'Problem')
      if (kind === 'pull') return M('待拉取', 'To pull')
      if (kind === 'init') return M('待初始化', 'To initialize')
      if (kind === 'warn') return M('待推送', 'To push')
      return M('未检测', 'Unchecked')
    }

    function badJson(res) { return new Error(M(`${res.status} 返回非 JSON`, `${res.status} returned non-JSON`)) }

    /** 单次 status 请求：15 秒超时（后端正常应在 2 秒内答完，超时基本就是后端卡住了）。 */
    async function statusOnce() {
      const controller = typeof AbortController === 'function' ? new AbortController() : null
      const timer = controller ? setTimeout(() => { try { controller.abort() } catch { } }, 15000) : null
      try {
        const res = await fetch('/config-sync/status', {
          cache: 'no-store',
          credentials: 'same-origin',
          headers: langHeaders(),
          signal: controller ? controller.signal : undefined,
        })
        const text = await res.text()
        let body
        try { body = text ? JSON.parse(text) : null } catch { throw badJson(res) }
        if (!res.ok || !body || body.ok !== true) throw new Error((body && body.error) || `${res.status}`)
        return body
      } finally {
        if (timer) clearTimeout(timer)
      }
    }

    /**
     * status 会自动重试：一次抖动（宿主代理断流、后端那一刻正忙、请求被掐断）
     * 不该让面板停在「读取失败」上等用户手动点「重新检测」。
     * 3 次都失败才抛——并且文案里明确说重试过，免得用户以为是永久故障。
     */
    async function callStatus() {
      let last = null
      for (let i = 0; i < 3; i++) {
        try {
          return await statusOnce()
        } catch (e) {
          last = e
          const aborted = Boolean(e && (e.name === 'AbortError' || /abort/i.test(String(e.message || ''))))
          if (aborted) last = new Error(M('读取超时（15 秒没有响应）', 'Read timed out (no response in 15s)'))
          if (i < 2) await new Promise((r) => setTimeout(r, i === 0 ? 800 : 1800))
        }
      }
      const reason = String((last && last.message) || last || '')
      throw new Error(M(`${reason}（已自动重试 3 次）`, `${reason} (retried 3 times)`))
    }

    /** 每个 POST 都现读 accept-language：用户切语言后不必重载模块，宿主错误信息也跟着走。 */
    const jsonHeaders = () => ({ 'content-type': 'application/json', ...langHeaders() })

    async function callPrepare(action, message, backupDir) {
      const res = await fetch('/config-sync/prepare', {
        method: 'POST',
        cache: 'no-store',
        credentials: 'same-origin',
        headers: jsonHeaders(),
        body: JSON.stringify({ action, message: message || '', backupDir: backupDir || '' }),
      })
      const text = await res.text()
      let body
      try { body = text ? JSON.parse(text) : null } catch { throw badJson(res) }
      if (!res.ok || !body || body.ok !== true) throw new Error((body && body.error) || `${res.status}`)
      return body
    }

    async function callSettings(payload) {
      const res = await fetch('/config-sync/settings', {
        method: 'POST',
        cache: 'no-store',
        credentials: 'same-origin',
        headers: jsonHeaders(),
        body: JSON.stringify(payload),
      })
      const text = await res.text()
      let body
      try { body = text ? JSON.parse(text) : null } catch { throw badJson(res) }
      if (!res.ok || !body || body.ok !== true) throw new Error((body && body.error) || `${res.status}`)
      return body
    }

    /**
     * 自动同步接口：check / pull-now / push-now / push-live / cancel。
     *
     * 0.6.49：宿主在 macOS 上用 osascript 弹原生确认框（display dialog）。面板点按钮时那个框
     * 可能被应用窗口挡住、甚至根本不出现在前台 —— 请求就这么挂到 12 分钟超时，用户看到的是
     * 「按钮转圈、没反应」。现在改成两段式：宿主第一遍回 needConfirm + 文案，面板自己问
     * （window.confirm），确认后带 confirmed:true 重发同一请求。命令行/curl 调用仍然走原生框。
     */
    async function autoFetch(payload, depth = 0) {
      const res = await fetch('/config-sync/auto', {
        method: 'POST',
        cache: 'no-store',
        credentials: 'same-origin',
        headers: jsonHeaders(),
        body: JSON.stringify(payload),
      })
      const text = await res.text()
      let body
      try { body = text ? JSON.parse(text) : null } catch { throw badJson(res) }
      if (body && body.needConfirm && depth < 2) {
        const canAsk = typeof window !== 'undefined' && typeof window.confirm === 'function'
        const ok = canAsk ? window.confirm(String(body.message || body.title || '继续？')) : false
        // 用户点了取消：不抛错（取消不是失败），把决定原样交回调用方
        if (!ok) return { ok: true, action: payload.action, cancelled: true, needConfirm: true }
        return autoFetch({ ...payload, confirmed: true }, depth + 1)
      }
      if (!res.ok || !body || body.ok !== true) throw new Error((body && body.error) || `${res.status}`)
      return body
    }
    async function callAuto(payload) { return autoFetch(payload) }

    /**
     * 同步内容勾选：GET 取十组内容与当前勾选，POST 落盘 `<DshHome>\config-sync-scope.json`。
     * 落盘后 capture.ps1 / apply.ps1 立刻按它跳过未勾选的内容（推送与拉取两侧同时生效）。
     */
    async function callScope(payload) {
      const res = await fetch('/config-sync/scope', payload
        ? {
          method: 'POST',
          cache: 'no-store',
          credentials: 'same-origin',
          headers: jsonHeaders(),
          body: JSON.stringify(payload),
        }
        : { cache: 'no-store', credentials: 'same-origin', headers: langHeaders() })
      const text = await res.text()
      let body
      try { body = text ? JSON.parse(text) : null } catch { throw badJson(res) }
      if (!res.ok || !body || body.ok !== true) throw new Error((body && body.error) || `${res.status}`)
      return body
    }

    /**
     * 插件数据 / 额外路径规则：GET 取 <DshHome>\config-sync-extra.json（排除名单、单文件上限、自选路径），
     * POST 覆盖保存。单文件上限服务端封顶 100MB（GitHub 拒收更大文件）。
     */
    async function callExtraConfig(payload) {
      const res = await fetch('/config-sync/extra-config', payload
        ? {
          method: 'POST',
          cache: 'no-store',
          credentials: 'same-origin',
          headers: jsonHeaders(),
          body: JSON.stringify(payload),
        }
        : { cache: 'no-store', credentials: 'same-origin', headers: langHeaders() })
      const text = await res.text()
      let body
      try { body = text ? JSON.parse(text) : null } catch { throw badJson(res) }
      if (!res.ok || !body || body.ok !== true) throw new Error((body && body.error) || `${res.status}`)
      return body
    }

    /**
     * 同步冲突：GET 取清单（两侧预览 + 每项当前选择），POST 存选择 / 还原单项 / 放弃清单。
     * 落地由 sync.ps1 在下次拉取时按同一份 JSON 执行，这里只改文件不动仓库。
     */
    async function callConflict(payload) {
      const res = await fetch('/config-sync/conflict', payload
        ? {
          method: 'POST',
          cache: 'no-store',
          credentials: 'same-origin',
          headers: jsonHeaders(),
          body: JSON.stringify(payload),
        }
        : { cache: 'no-store', credentials: 'same-origin', headers: langHeaders() })
      const text = await res.text()
      let body
      try { body = text ? JSON.parse(text) : null } catch { throw badJson(res) }
      if (!res.ok || !body || body.ok !== true) throw new Error((body && body.error) || `${res.status}`)
      return body
    }

    /** 插件更新：读版本清单（服务端缓存 30 分钟），check 时强制重查。 */
    async function callUpdate(payload) {
      const res = await fetch('/config-sync/update', payload
        ? {
          method: 'POST',
          cache: 'no-store',
          credentials: 'same-origin',
          headers: jsonHeaders(),
          body: JSON.stringify(payload),
        }
        : { cache: 'no-store', credentials: 'same-origin', headers: langHeaders() })
      const text = await res.text()
      let body
      try { body = text ? JSON.parse(text) : null } catch { throw badJson(res) }
      if (!res.ok || !body) throw new Error((body && body.error) || `${res.status}`)
      return body
    }

    /** 本机路径根：GET 拿当前值 + 待确认清单，POST 存用户选的本机路径。 */
    async function callRoots(payload) {
      const res = await fetch('/config-sync/roots', payload
        ? {
          method: 'POST',
          cache: 'no-store',
          credentials: 'same-origin',
          headers: jsonHeaders(),
          body: JSON.stringify(payload),
        }
        : { cache: 'no-store', credentials: 'same-origin', headers: langHeaders() })
      const text = await res.text()
      let body
      try { body = text ? JSON.parse(text) : null } catch { throw badJson(res) }
      if (!res.ok || !body || body.ok !== true) throw new Error((body && body.error) || `${res.status}`)
      return body
    }

    /** 问题反馈：GET 读 GitHub Issue 列表，POST 建 issue / 存令牌 / 补发队列，PATCH 改状态。 */
    async function callFeedback(payload, opts = {}) {
      const query = opts.query ? `?${new URLSearchParams(opts.query).toString()}` : ''
      const method = opts.method || (payload ? 'POST' : 'GET')
      const res = await fetch(`/config-sync/feedback${query}`, {
        method,
        cache: 'no-store',
        credentials: 'same-origin',
        headers: payload ? jsonHeaders() : langHeaders(),
        body: payload ? JSON.stringify(payload) : undefined,
      })
      const text = await res.text()
      let body
      try { body = text ? JSON.parse(text) : null } catch { throw badJson(res) }
      if (!res.ok || !body || body.ok !== true) throw new Error((body && body.error) || `${res.status}`)
      return body
    }

    /** 工作区显示状态：三态（显示 / 隐藏会话 / 归档工作区）+ 会话级独立隐藏。 */
    async function callWorkspaceView(payload, opts) {
      // 两类默认折叠的会话各有一个开关：agents=1 放回智能体，blank=1 放回空会话。
      const q = []
      if (opts && opts.includeAgents) q.push('agents=1')
      if (opts && opts.includeBlank) q.push('blank=1')
      const query = q.length > 0 ? '?' + q.join('&') : ''
      const res = await fetch('/config-sync/workspace-view' + query, payload
        ? {
          method: 'POST',
          cache: 'no-store',
          credentials: 'same-origin',
          headers: jsonHeaders(),
          body: JSON.stringify(payload),
        }
        : { cache: 'no-store', credentials: 'same-origin', headers: langHeaders() })
      const text = await res.text()
      let body
      try { body = text ? JSON.parse(text) : null } catch { throw badJson(res) }
      if (!res.ok || !body || body.ok !== true) throw new Error((body && body.error) || `${res.status}`)
      return body
    }
    /** 取一份体检数据 + 生成脚本动作，供两个入口复用。 */
    function useSync() {
      const [data, setData] = react.useState(null)
      const [err, setErr] = react.useState('')
      const [busy, setBusy] = react.useState(false)
      const [made, setMade] = react.useState(null)

      const refresh = react.useCallback(async (doneOrOpts, maybeOpts) => {
        const done = typeof doneOrOpts === 'function' ? doneOrOpts : null
        const opts = (typeof doneOrOpts === 'object' && doneOrOpts) ? doneOrOpts : (maybeOpts || {})
        const silent = Boolean(opts && opts.silent)
        if (!silent) setBusy(true)
        if (!silent) setErr('')
        try {
          const d = await callStatus()
          setData(d)
          if (done) done(null, d)
        } catch (e) {
          const msg = String((e && e.message) || e)
          if (!silent) setErr(msg)
          if (done) done(msg, null)
        } finally { if (!silent) setBusy(false) }
      }, [])

      react.useEffect(() => {
        let alive = true
        callStatus()
          .then((d) => { if (alive) setData(d) })
          .catch((e) => { if (alive) setErr(String((e && e.message) || e)) })
        return () => { alive = false }
      }, [])

      const prepare = react.useCallback(async (action, message, backupDir) => {
        setBusy(true)
        setErr('')
        try { setMade(await callPrepare(action, message, backupDir)) } catch (e) { setErr(String((e && e.message) || e)) } finally { setBusy(false) }
      }, [])

      return { data, err, busy, made, refresh, prepare }
    }

    function Kv(props) {
      return h('div', { style: S.kvRow },
        h('div', { style: S.kvKey }, props.k),
        h('div', { style: S.kvVal }, props.v),
      )
    }

    /* ==================== 0.4.0：跨端（Windows / macOS / Linux） ====================
     * 面板要回答三个问题，否则用户不知道这份配置能不能直接铺到本机：
     *   1. 本机是什么平台、客户端版本多少；
     *   2. 仓库里的契约来自哪个平台、本机与它兼不兼容；
     *   3. 还有哪些机器推过这份配置（machines/*.json）。
     * 三者都来自 /config-sync/status 的 platform 段，纯展示，不写任何东西。
     */

    /** 平台徽标：windows / posix 两族用不同底色，一眼看出跨没跨。 */
    function PlatformBadge(props) {
      const p = props.platform || {}
      const family = String(p.osFamily || '')
      return h('div', { style: S.badgeGroup },
        h('span', { style: S.badgeKey }, M('本机', 'Local')),
        h('span', { style: chipStyle(family === 'windows' ? 'pull' : 'ok') },
          `${p.osLabel || p.os || '?'}${p.arch ? ` · ${p.arch}` : ''}`))
    }

    /**
     * 跨端信息卡（只读）。
     *
     * 兼容性提示的口径与后端 checkContract 一致：
     *   ok（含 cross-platform）/ warn（版本漂移：保留本机启动配置，继续可移植内容）。
     * 这里**不**把「平台不同」画成错误 —— Windows 推、macOS 拉正是要支持的用法。
     */
    function PlatformCard(props) {
      const plat = props.data && props.data.platform
      if (!plat) return null
      const local = plat.local || {}
      const contract = plat.contract
      const compat = plat.compat || {}
      const machines = Array.isArray(plat.machines) ? plat.machines : []
      const tone = compat.level === 'block' ? 'var(--dsw-alias-state-error-primary)'
        : (compat.level === 'warn' ? 'var(--dsw-alias-state-warn-primary)' : 'var(--dsw-alias-label-secondary)')
      const compatText = (() => {
        if (!contract) {
          return M(
            '仓库还没有可用契约（旧仓库）：同平台保留本机启动配置；另一套系统的配置按本机路径移植合并',
            'No usable repo contract (legacy repo): same-platform pulls keep this machine\'s boot profile; another OS\'s config is ported and merged for this machine',
          )
        }
        if (compat.level === 'block') {
          return M(
            `本机客户端 ${local.dshVersion || '?'} 与仓库契约 ${contract.appVersion || '?'} 不兼容：保留本机启动配置`,
            `Local client ${local.dshVersion || '?'} is incompatible with the repo contract ${contract.appVersion || '?'}: this machine's boot profile is kept`,
          )
        }
        if (compat.level === 'warn') {
          return M(
            `版本漂移（本机 ${local.dshVersion || '?'} ≠ 契约 ${contract.appVersion || '?'}）：同平台保留本机启动配置；跨平台按本机移植合并；共享模型列表照常同步`,
            `Version drift (local ${local.dshVersion || '?'} ≠ contract ${contract.appVersion || '?'}): same-platform pulls keep this machine's boot profile; cross-platform config is ported and merged for this machine; the shared model list still syncs`,
          )
        }
        if (compat.crossPlatform) {
          return M(
            `跨端同步：这份配置来自 ${contract ? contract.os : '另一台机器'}，拉取会按本机路径移植合并（首次建议重启一次）`,
            `Cross-platform: this config came from ${contract ? contract.os : 'another machine'}; pull ports and merges it for this machine (restart once afterwards)`,
          )
        }
        return M('本机与仓库契约一致', 'Local matches the repo contract')
      })()
      return h('div', { style: S.card },
        h('div', { style: S.cardHead },
          h('div', { style: S.cardTitle }, M('跨端状态', 'Platform')),
          h('div', { style: S.actions },
            h(PlatformBadge, { platform: local }),
          ),
        ),
        h(Kv, { k: M('客户端', 'Client'), v: `app ${local.dshVersion || '?'} / Electron ${local.electronVersion || '?'}` }),
        h(Kv, {
          k: M('生成脚本', 'Scripts'),
          v: local.scriptKind === 'cmd'
            ? M('Windows：.cmd（PowerShell）', 'Windows: .cmd (PowerShell)')
            : M('macOS / Linux：.sh（Node 引擎）', 'macOS / Linux: .sh (Node engine)'),
        }),
        contract
          ? h(Kv, {
            k: M('仓库契约', 'Contract'),
            v: `${contract.appVersion || '?'}${contract.platforms && contract.platforms.length ? ` · ${contract.platforms.join(' / ')}` : ''}`,
          })
          : h(Kv, { k: M('仓库契约', 'Contract'), v: M('还没有（首次推送后生成）', 'none yet (written on first push)') }),
        h(Kv, { k: M('兼容性', 'Compatibility'), v: compatText }),
        machines.length
          ? h(Kv, {
            k: M('已登记机器', 'Machines'),
            v: machines.slice(0, 4).map((m) => `${m.osLabel || m.os || '?'}${m.lastSyncAt ? `（${String(m.lastSyncAt).slice(0, 10)}）` : ''}`).join('、')
              + (machines.length > 4 ? M(` 等 ${machines.length} 台`, ` and ${machines.length - 4} more`) : ''),
          })
          : null,
        h('div', { style: S.footnote }, M(
          '同步仓库只有一份：配置、技能、会话不按系统分叉；平台差异靠占位符在本机展开，客户端身份记在仓库的 machines/ 里。',
          'There is a single sync repo: configs, skills and sessions are not forked per OS. Platform differences expand from placeholders locally; each client is recorded under machines/.',
        )),
      )
    }

    /* ==================== 0.4.0：WebDAV 同步方式 ====================
     * 与 git 通道共用同一份仓库格式，只换传输层。
     * 密码只在本机保存：面板永远不回显，只显示「已设置 / 未设置」。
     */

    function callWebdav(payload) {
      return (async () => {
        const res = await fetch('/config-sync/webdav', {
          method: payload ? 'POST' : 'GET',
          headers: payload ? jsonHeaders() : langHeaders(),
          body: payload ? JSON.stringify(payload) : undefined,
        })
        const text = await res.text()
        let json = null
        try { json = JSON.parse(text) } catch { throw badJson(res) }
        if (!res.ok || json.ok === false) throw new Error(json.error || M(`${res.status} 失败`, `${res.status} failed`))
        return json
      })()
    }

    /**
     * 云端仓库与同步方式卡（合并原「云端仓库」与「同步方式（WebDAV）」）：
     *   - 先选同步模式：Git 仓库 / WebDAV / 自动（优先 WebDAV）
     *   - 按所选模式展开对应字段与操作，避免用 WebDAV 时还一直提示“先填 Git 远端地址”
     */
    function CloudTargetCard(props) {
      const remote = (props.data && props.data.remote) || {}
      const wdStatus = (props.data && props.data.webdav) || {}
      const [wdFetched, setWdFetched] = react.useState(null)
      const st = wdFetched || wdStatus
      const currentMode = st.mode || wdStatus.mode || 'git'
      const currentWdUrl = st.url || ''
      const currentWdUser = st.user || ''
      const currentWdDir = st.dir || ''
      // 0.6.48：自定义 User-Agent（留空 = 不发 User-Agent 头）
      const currentWdUa = st.userAgent || ''
      const currentGitUrl = remote.url || ''
      const currentGitKey = remote.sshKey || ''

      const [editing, setEditing] = react.useState(false)
      const [mode, setMode] = react.useState(currentMode)
      const [wdUrl, setWdUrl] = react.useState(currentWdUrl)
      const [wdUser, setWdUser] = react.useState(currentWdUser)
      const [wdPass, setWdPass] = react.useState('')
      const [wdDir, setWdDir] = react.useState(currentWdDir)
      const [wdUa, setWdUa] = react.useState(currentWdUa)
      const [gitUrl, setGitUrl] = react.useState(currentGitUrl)
      const [gitKey, setGitKey] = react.useState(currentGitKey)
      const [busy, setBusy] = react.useState(false)
      const [err, setErr] = react.useState('')
      const [msg, setMsg] = react.useState('')

      const loadWebdav = react.useCallback(async () => {
        try {
          const r = await callWebdav()
          setWdFetched(r)
        } catch { /* status 已带基础字段；不打断页面 */ }
      }, [])
      react.useEffect(() => { loadWebdav() }, [])

      react.useEffect(() => {
        if (editing) return
        setMode(currentMode)
        setWdUrl(currentWdUrl)
        setWdUser(currentWdUser)
        setWdDir(currentWdDir)
        setWdUa(currentWdUa)
        setWdPass('')
        setGitUrl(currentGitUrl)
        setGitKey(currentGitKey)
      }, [editing, currentMode, currentWdUrl, currentWdUser, currentWdDir, currentWdUa, currentGitUrl, currentGitKey])

      const wdConfigured = Boolean(st.configured || st.url)
      const gitConfigured = Boolean(remote.configured || remote.url)
      // 0.6.49 修复（用户实测）：卡片在「什么云端都还没配」时会**强制**进入编辑态，
      // 但那时 editing 仍是 false。原来 activeMode 取 `editing ? mode : currentMode`，
      // 于是选了 WebDAV 之后字段不跟着切 —— 显示的还是 Git 那套（远端地址 / SSH 私钥），
      // 保存时校验按 webdav 走，报「请填写 WebDAV 地址」，用户根本填不到那个框。
      // 现在由 isEditing 决定，强制编辑态也跟随下拉框。
      const isEditing = editing || (!wdConfigured && !gitConfigured && Boolean(props.data))
      const activeMode = isEditing ? mode : currentMode
      const missing = Boolean(props.data) && (
        activeMode === 'webdav' ? !wdConfigured
          : (activeMode === 'git' ? !gitConfigured : (!wdConfigured && !gitConfigured))
      )

      const sourceLabel = (s) => s === 'settings' ? M('本机设置', 'Machine settings')
        : (s === 'git' ? M('git 配置', 'git config')
          : (s === 'default' ? M('自动探测', 'Auto-detected') : M('未配置', 'Not set')))

      const startEdit = () => {
        setMode(currentMode)
        setWdUrl(currentWdUrl)
        setWdUser(currentWdUser)
        setWdDir(currentWdDir)
        setWdUa(currentWdUa)
        setWdPass('')
        setGitUrl(currentGitUrl)
        setGitKey(currentGitKey)
        setErr(''); setMsg(''); setEditing(true)
      }
      const cancelEdit = () => {
        setMode(currentMode)
        setWdUrl(currentWdUrl)
        setWdUser(currentWdUser)
        setWdDir(currentWdDir)
        setWdUa(currentWdUa)
        setWdPass('')
        setGitUrl(currentGitUrl)
        setGitKey(currentGitKey)
        setEditing(false); setErr(''); setMsg('')
      }

      const save = async () => {
        setBusy(true); setErr(''); setMsg('')
        try {
          if (mode === 'webdav' && !wdUrl.trim()) {
            throw new Error(M('请填写 WebDAV 地址', 'Enter a WebDAV URL'))
          }
          if (mode === 'git' && !gitUrl.trim()) {
            throw new Error(M('请填写 Git 远端地址', 'Enter a Git remote URL'))
          }
          if (mode === 'auto' && !wdUrl.trim() && !gitUrl.trim()) {
            throw new Error(M('自动模式下请至少填写 WebDAV 地址或 Git 远端地址', 'In Auto mode, provide at least a WebDAV URL or a Git remote URL'))
          }
          await callWebdav({ action: 'save', url: wdUrl, user: wdUser, dir: wdDir, mode, pass: wdPass, userAgent: wdUa })
          let gitSet = false
          // 0.6.49 修复：选了 WebDAV 就不该再动 git 设置。原来这里不看模式，
          // 用户在「远端地址」里先前填过的 DAV 地址会被当成 git 远端存下去，
          // 随后 git remote set-url 失败、整套回滚，报一个跟 WebDAV 毫无关系的错。
          const gitDirty = mode !== 'webdav'
            && (gitUrl.trim() !== currentGitUrl.trim() || gitKey.trim() !== currentGitKey.trim())
          if (gitDirty && (gitUrl.trim() || currentGitUrl.trim() || gitKey.trim() || currentGitKey.trim())) {
            const r = await callSettings({ remoteUrl: gitUrl, sshKey: gitKey })
            gitSet = Boolean(r && r.gitRemoteSet)
          }
          // 注意：这里**不清空** Git 那两格的本地 state —— 用户可能只是临时切到 WebDAV，
          // 清掉会让「再切回 Git」时私钥路径凭空消失（磁盘上的值还在，但看起来像丢了）。
          setEditing(false); setWdPass('')
          setMsg(M(
            `已保存${gitSet ? '，并已更新本机 git origin' : ''}`,
            `Saved${gitSet ? ' and updated local git origin' : ''}`,
          ))
          await loadWebdav()
          if (typeof props.onSaved === 'function') props.onSaved()
        } catch (e) { setErr(String((e && e.message) || e)) } finally { setBusy(false) }
      }

      const runWebdav = async (action) => {
        setBusy(true); setErr(''); setMsg('')
        try {
          const r = await callWebdav({ action })
          const res = r.result || r
          if (res.ok === false) {
            // 0.6.48：失败时把「该改哪一项」直接摊开（服务端已按状态码给出可执行的文案），
            // 并且顺带报出实际发出去的 UA —— 排查 UA 拦截时这是第一个要确认的事实。
            const parts = [String(res.error || M('操作失败', 'Operation failed'))]
            // 上传/下载的失败原因在 errors 数组里（每条一个文件），
            // 只报一句「操作失败」等于把服务端刚给出的诊断又丢了。
            if (Array.isArray(res.errors) && res.errors.length) {
              parts.push(res.errors.slice(0, 5).join('；'))
            }
            if (action === 'test' && res.userAgent !== undefined) {
              parts.push(M(`本次 User-Agent：${res.userAgent || '（未发送）'}`, `User-Agent sent: ${res.userAgent || '(none)'}`))
            }
            throw new Error(parts.join(' · '))
          }
          if (action === 'test') {
            const n = res.files ?? (res.rootFiles || 0) + (res.rootDirs || 0)
            setMsg(M(
              `连通正常：云端根目录 ${n} 项${res.exists === false ? '（目录还不存在，首次推送会自动创建）' : ''}${res.userAgent ? ` · UA ${res.userAgent}` : ' · 未发送 User-Agent'}`,
              `Connected: ${n} item(s) at the cloud root${res.exists === false ? ' (folder does not exist yet; the first push creates it)' : ''}${res.userAgent ? ` · UA ${res.userAgent}` : ' · no User-Agent sent'}`,
            ))
            if (typeof props.onSaved === 'function') props.onSaved()
            return
          }
          setMsg(M(
            `完成：上传 ${res.uploaded || 0} · 下载 ${res.downloaded || 0} · 跳过 ${res.skipped || 0} · 冲突 ${res.conflicts || 0}`,
            `Done: uploaded ${res.uploaded || 0} · downloaded ${res.downloaded || 0} · skipped ${res.skipped || 0} · conflicts ${res.conflicts || 0}`,
          ))
          if (typeof props.onSaved === 'function') props.onSaved()
        } catch (e) { setErr(String((e && e.message) || e)) } finally { setBusy(false) }
      }

      const field = (label, value, onCh, ph, type) => h('div', { style: S.kvRow },
        h('div', { style: S.kvKey }, label),
        isEditing
          ? h('input', {
            type: type || 'text', style: S.input, value, placeholder: ph, spellCheck: false,
            onChange: (e) => onCh(e.target.value),
          })
          : h('div', { style: { ...S.kvVal, fontFamily: 'Consolas, ui-monospace, monospace' } },
            value || M('（未设置）', '(not set)')),
      )

      const modeText = currentMode === 'webdav'
        ? M('WebDAV', 'WebDAV')
        : (currentMode === 'auto'
          ? (wdStatus.active ? M('自动（当前走 WebDAV）', 'Auto (using WebDAV)') : M('自动（当前走 Git）', 'Auto (using Git)'))
          : M('Git 仓库', 'Git repo'))
      const showWebdav = activeMode === 'webdav' || activeMode === 'auto'
      const showGit = activeMode === 'git' || activeMode === 'auto'

      return h('div', { style: S.card },
        h('div', { style: S.cardHead },
          h('div', { style: S.cardTitle }, M('云端仓库与同步方式', 'Cloud repo & transport')),
          isEditing && missing
            ? h('div', { style: { ...S.hint, flex: 1 } }, M('先选择并填好云端目标才能生成推送/拉取', 'Configure the cloud target to enable push/pull'))
            : null,
          isEditing
            ? h('div', { style: S.actions },
              h('button', { type: 'button', style: S.btnPrimary, disabled: busy, onClick: save }, busy ? M('保存中…', 'Saving…') : M('保存', 'Save')),
              (!wdConfigured && !gitConfigured) ? null : h('button', { type: 'button', style: S.btn, disabled: busy, onClick: cancelEdit }, M('取消', 'Cancel')),
            )
            : h('div', { style: S.actions },
              h('button', { type: 'button', style: S.btn, disabled: busy || !props.data, onClick: startEdit }, M('修改', 'Edit')),
            ),
        ),
        isEditing
          ? h('div', { style: S.kvRow },
            h('div', { style: S.kvKey }, M('同步模式', 'Mode')),
            h('select', {
              style: S.input, value: mode,
              onChange: (e) => setMode(e.target.value),
            },
              h('option', { value: 'git' }, M('Git 仓库（默认）', 'Git repo (default)')),
              h('option', { value: 'webdav' }, M('WebDAV', 'WebDAV')),
              h('option', { value: 'auto' }, M('自动（配了 WebDAV 就用，否则用 Git）', 'Auto (WebDAV when set, else Git)')),
            ))
          : h(Kv, { k: M('同步模式', 'Mode'), v: modeText }),
        showWebdav
          ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px', paddingTop: activeMode === 'auto' ? '6px' : '0px', borderTop: activeMode === 'auto' ? '1px solid var(--dsw-alias-border-l1)' : 'none' } },
            activeMode === 'auto' ? h('div', { style: { ...S.hint, fontWeight: 600 } }, M('WebDAV（优先）', 'WebDAV (primary)')) : null,
            field(M('WebDAV 地址', 'WebDAV URL'), isEditing ? wdUrl : currentWdUrl, setWdUrl, 'https://dav.example.com/remote.php/dav/files/me'),
            field(M('用户名', 'Username'), isEditing ? wdUser : currentWdUser, setWdUser, ''),
            isEditing
              ? h('div', { style: S.kvRow },
                h('div', { style: S.kvKey }, M('密码', 'Password')),
                h('input', {
                  type: 'password', style: S.input, value: wdPass,
                  placeholder: st.hasPassword ? M('已设置，留空表示不改', 'Set; leave blank to keep') : '',
                  spellCheck: false,
                  onChange: (e) => setWdPass(e.target.value),
                }))
              : h(Kv, {
                k: M('密码', 'Password'),
                v: st.hasPassword ? M('已设置（不回显）', 'set (not shown)') : M('未设置', 'not set'),
              }),
            field(M('远端目录', 'Remote dir'), isEditing ? wdDir : currentWdDir, setWdDir, 'dsh-config-sync'),
            // 0.6.48：UA。第三方 DAV 常按客户端名放行/拦截，默认 undici UA 会被 401/403。
            field(M('User-Agent', 'User-Agent'), isEditing ? wdUa : currentWdUa, setWdUa, M('留空 = 不发（默认）', 'blank = do not send')),
            isEditing
              ? h('div', { style: { ...S.footnote, marginTop: '-2px' } }, M(
                '部分第三方 WebDAV（群晖 / 坚果云 / 自建 DAV）会按客户端 User-Agent 放行或拦截；连不上且报 403 时，填它要求的客户端名（如 Mozilla/5.0 或 davfs2）。留空则不发 User-Agent。',
                'Some third-party WebDAV servers (Synology / Jianguoyun / self-hosted DAV) allow or block by client User-Agent; if you get 403, put the client name they expect (e.g. Mozilla/5.0 or davfs2). Leave blank to send no User-Agent.')) : null,
            h(Kv, {
              k: M('传输安全', 'Transport'),
              v: (st.secure === false)
                ? M('http 明文（有密码泄露风险）', 'http (credentials in clear text)')
                : M('https', 'https'),
            }),
            h('div', { style: S.actions },
              h('button', { type: 'button', style: S.btn, disabled: busy || isEditing || !wdConfigured, onClick: () => runWebdav('test') }, M('测试连接', 'Test')),
              h('button', { type: 'button', style: S.btn, disabled: busy || isEditing || !wdConfigured, onClick: () => runWebdav('upload') }, M('立即上传', 'Upload now')),
              h('button', { type: 'button', style: S.btn, disabled: busy || isEditing || !wdConfigured, onClick: () => runWebdav('download') }, M('立即下载', 'Download now')),
            ),
            h('div', { style: S.footnote }, M(
              'WebDAV 与 git 共用同一份仓库格式，只换传输层：上传不删云端多余文件（开启「同步内容 → 删除云端副本」时除外），下载不删本机多余文件；两边都有且不同时本机那份留底为 .conflict-<时间>。',
              'WebDAV reuses the same repo format and only swaps the transport: upload keeps extra cloud files (unless "Also delete the cloud copy" is on in Content), download keeps extra local files; when both differ the local copy is kept as .conflict-<time>.',
            )),
          )
          : null,
        showGit
          ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px', paddingTop: activeMode === 'auto' ? '6px' : '0px', borderTop: activeMode === 'auto' ? '1px solid var(--dsw-alias-border-l1)' : 'none' } },
            activeMode === 'auto' ? h('div', { style: { ...S.hint, fontWeight: 600 } }, M('Git 仓库（WebDAV 未配时备用）', 'Git repo (fallback)')) : null,
            field(M('远端地址', 'Remote URL'), isEditing ? gitUrl : currentGitUrl, setGitUrl, 'git@<host>:you/dsh-config.git'),
            field(M('SSH 私钥', 'SSH key'), isEditing ? gitKey : currentGitKey, setGitKey, M('C:\\Users\\你\\.ssh\\id_ed25519', 'C:\\Users\\you\\.ssh\\id_ed25519')),
            h(Kv, {
              k: M('私钥来源', 'Key source'),
              v: `${sourceLabel(remote.sshKeyFrom)}${remote.sshKeyExists ? '' : M('（文件不存在）', ' (file missing)')}`,
            }),
            h(Kv, { k: M('地址来源', 'URL source'), v: sourceLabel(remote.urlSource) }),
            h(Kv, { k: M('设置文件', 'Settings file'), v: remote.settingsPath || M('（未知）', '(unknown)') }),
            h('div', { style: S.footnote }, M(
              '远端地址支持任意 git 托管平台（Gitee / GitHub / GitLab / 自建 Gitea）：'
              + 'git@host:owner/repo.git、ssh://、https:// 三种写法都行；'
              + '例：git@gitee.com:you/dsh-config.git、git@github.com:you/dsh-config.git、https://gitlab.com/you/dsh-config.git。'
              + 'SSH 地址用私钥/ssh config 走认证，https 地址用 Git 凭据管理器里的账号或令牌。',
              'Any git host works (Gitee / GitHub / GitLab / self-hosted Gitea): '
              + 'git@host:owner/repo.git, ssh:// and https:// are all accepted; '
              + 'e.g. git@gitee.com:you/dsh-config.git, git@github.com:you/dsh-config.git, https://gitlab.com/you/dsh-config.git. '
              + 'SSH URLs authenticate with the key or ssh config; https URLs use the account or token in Git Credential Manager.',
            )),
            h('div', { style: S.footnote }, M(
              '只存私钥路径不存内容；保存远端地址会同步更新本机 git origin，git 失败则整套回滚。',
              'Only the key path is stored; saving also updates the local git origin, rolling everything back if git fails.',
            )),
          )
          : null,
        err ? h('div', { style: { ...S.footnote, color: 'var(--dsw-alias-state-error-primary)' } }, M(`失败：${err}`, `Failed: ${err}`)) : null,
        msg ? h('div', { style: { ...S.footnote, color: 'var(--dsw-alias-state-success-primary)' } }, msg) : null,
      )
    }

    /** 根据待办文案与当前体检状态映射直达目标区（用于「待办」里的锚文本快捷按钮）。 */
    function adviceTarget(text, data) {
      const s = String(text || '')
      const webdavOn = Boolean(data && data.webdav && data.webdav.active)
      if (/初始化推送|Initialize push/i.test(s)) {
        return { section: 'automation', label: M('前往初始化推送 →', 'Go to initialize push →') }
      }
      if (/连不上 WebDAV|Cannot reach WebDAV/i.test(s)) {
        return { section: 'targets', label: M('检查 WebDAV →', 'Check WebDAV →') }
      }
      if (/连不上云端|云端仓库地址|Cloud repo is not set|Cannot reach the cloud/i.test(s)) {
        return { section: 'targets', label: webdavOn ? M('检查 WebDAV →', 'Check WebDAV →') : M('去配置云端 →', 'Go to cloud settings →') }
      }
      if (/拉取|run Pull|\bPull\b/i.test(s) && !/只允许拉取|only Pull is allowed/i.test(s)) {
        return { section: 'automation', label: M('前往立即拉取 →', 'Go to pull →') }
      }
      if (/只允许拉取|only Pull is allowed/i.test(s)) {
        return { section: 'targets', label: webdavOn ? M('检查 WebDAV →', 'Check WebDAV →') : M('检查云端配置 →', 'Check cloud config →') }
      }
      if (/推送|run Push|\bPush\b/i.test(s)) {
        return { section: 'automation', label: M('前往立即推送 →', 'Go to push →') }
      }
      if (/仓库路径|本机仓库|Repo path|repo directory is not set|Local repo|仓库目录|runnable sync script/i.test(s)) {
        return { section: 'targets', label: M('去设置仓库 →', 'Go to repo settings →') }
      }
      if (/客户端根目录|client root/i.test(s)) {
        return { section: 'roots', openRoots: true, label: M('检查本机路径 →', 'Check local paths →') }
      }
      if (/客户端版本|two clients differ/i.test(s)) {
        return { section: 'platform', label: M('查看跨端契约 →', 'View contract →') }
      }
      if (/bundle|依赖|dependency/i.test(s)) {
        return { section: 'actions', label: M('查看生成脚本 →', 'View scripts →') }
      }
      return null
    }

    function Advice(props) {
      const onNav = typeof props.onNavigate === 'function' ? props.onNavigate : null
      return h('ul', { style: S.advice }, (props.items || []).map((a, i) => {
        const target = onNav ? adviceTarget(a, props.data) : null
        return h('li', { key: i },
          h('span', null, a),
          target
            ? h('button', {
              type: 'button',
              style: S.anchorBtn,
              title: M('点击直达对应操作区', 'Jump directly to this section'),
              onClick: () => onNav(target.section, target),
            }, target.label)
            : null,
        )
      }))
    }

    function MadeNote(props) {
      const made = props.made
      if (!made) return null
      const items = Array.isArray(made.built)
        ? made.built
        : [{ action: made.action, label: made.label, path: made.path, command: made.command, backup: made.backup, warnings: made.warnings }]
      const LABEL = {
        push: M('推送', 'Push'),
        pull: M('拉取', 'Pull'),
        restore: M('还原', 'Restore'),
        'restore-backup': M('还原指定备份', 'Restore chosen backup'),
        all: M('全部', 'All'),
      }
      const backup = items.map((it) => it.backup).find((b) => b && b.dir)
      const when = backup && backup.at ? new Date(backup.at).toLocaleString(localeNow(), { hour12: false }) : ''
      const warnItems = items.flatMap((it) => (Array.isArray(it.warnings) ? it.warnings.map((w) => ({ action: it.action, w })) : []))
      const key = 'warn_' + (warnItems.length ? 1 : 0)
      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
        items.map((it, i) => h('div', { key: i, style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
          h('div', { style: S.hint }, M(
            `已生成「${it.label || LABEL[it.action] || it.action}」：${it.path}`,
            `Generated "${it.label || it.action}": ${it.path}`,
          )),
          h('div', { style: S.code }, it.command),
        )),
        backup
          ? h('div', { style: S.hint }, M(
            `还原快照：${backup.dir}（${when}，${backup.count} 份中的最新）`,
            `Restore snapshot: ${backup.dir} (${when}; newest of ${backup.count})`,
          ))
          : null,
        warnItems.length
          ? h('div', { key, style: { display: 'flex', flexDirection: 'column', gap: '2px' } },
            warnItems.map((x, i) => h('div', {
              key: i,
              style: { ...S.hint, color: 'var(--dsw-alias-state-warn-primary)' },
            }, `[${LABEL[x.action] || x.action}] ${x.w}`)))
          : null,
        h('div', { style: S.footnote }, M(
          '脚本已带进程检查：退出 DSH 后双击；拉取 / 还原会先要你输 y 确认。',
          'Scripts check for a running client: double-click after quitting DSH; pull/restore ask for y first.',
        )),
        // 0.4.0：非 Windows 生成的是 .sh，操作方式与 .cmd 不同，必须写清楚。
        // 文件名不能写死：脚本名与 .cmd 一样是中文（同步-推送.sh / 同步-拉取.sh / 同步-还原.sh），
        // 英文提示里写 sync-push.sh 会让用户照着敲一个根本不存在的文件。
        made && made.platform && made.platform !== 'win32'
          ? h('div', { style: S.footnote }, M(
            'macOS / Linux：脚本是 .sh，先退出 DSH，再在终端里执行 `sh <上面显示的路径>`（或 `./<文件名>`）。',
            'macOS / Linux: the script is .sh — quit DSH first, then run `sh <the path shown above>` (or `./<file name>`) in a terminal.',
          ))
          : null,
      )
    }

    /**
     * 本机仓库卡：仓库目录（哪台机器上那份 dsh-config）。
     * 默认只读；没配过就强制停在编辑态——不先指定仓库，推送/拉取/还原都无从生成。
     */
    function RepoCard(props) {
      const repo = (props.data && props.data.repo) || {}
      // WebDAV 模式下仓库目录只是普通文件夹（没有 .git），分支/HEAD 与提交前后比较都不存在；
      // 以前这里一律回落到 '?'，面板上就显示成「? @ ?」「落后 ? · 领先 ?」，看着像坏了
      const wdOn = Boolean(props.data && props.data.webdav && props.data.webdav.active)
      const hasGitRef = Boolean(repo.branch || repo.head)
      // 空目录不算「没配好」：它是新机器还没拉取的状态，不该把人按在编辑态
      const missing = Boolean(props.data) && !repo.exists && !repo.empty
      const [editing, setEditing] = react.useState(false)
      const [path, setPath] = react.useState(repo.path || '')
      const [busy, setBusy] = react.useState(false)
      const [err, setErr] = react.useState('')
      const [msg, setMsg] = react.useState('')
      const sourceLabel = (s) => s === 'settings' ? M('本机设置', 'Machine settings')
        : (s === 'config' ? M('插件配置（cordis.patch.yml）', 'Plugin config (cordis.patch.yml)')
          : (s === 'env' ? M('环境变量 DSH_CONFIG_REPO', 'Env var DSH_CONFIG_REPO')
            : (s === 'auto' ? M('自动探测', 'Auto-detected') : M('未配置', 'Not set'))))

      // 没配仓库 = 强制编辑态，且不允许「取消」回到只读
      const forced = missing
      const isEditing = editing || forced

      const startEdit = () => { setPath(repo.path || ''); setErr(''); setMsg(''); setEditing(true) }
      const cancelEdit = () => { setEditing(false); setErr(''); setMsg('') }
      const save = async () => {
        setBusy(true); setErr(''); setMsg('')
        try {
          const r = await callSettings({ repoPath: path })
          setMsg(M(
            `已保存仓库路径${(r.repo && r.repo.hasGit) ? '' : '（空目录：首次「拉取」会自动 git init + fetch + checkout，把它变成仓库；在那之前只允许拉取）'}`,
            `Repo path saved${(r.repo && r.repo.hasGit) ? '' : ' (empty folder: the first Pull runs git init + fetch + checkout to turn it into the repo; until then only pull is allowed)'}`,
          ))
          setEditing(false)
          if (typeof props.onSaved === 'function') props.onSaved()
        } catch (e) {
          setErr(String((e && e.message) || e))
        } finally { setBusy(false) }
      }

      const row = h('div', { style: S.kvRow },
        h('div', { style: S.kvKey }, M('仓库路径', 'Repo path')),
        isEditing
          ? h('input', {
            type: 'text', style: S.input, value: path, spellCheck: false,
            // 0.6.49：占位符随平台走 —— 原来一律是 D:\dsh-config，
            // macOS 用户照着填会在本机建出一个叫 `D:\dsh-config` 的目录（实测踩过）。
            placeholder: isWindowsLike(props.data)
              ? M('D:\\dsh-config（那台机器上装仓库的目录）', 'D:\\dsh-config (directory holding the repo on this machine)')
              : M('/Users/你/dsh-config（那台机器上装仓库的目录）', '/Users/you/dsh-config (directory holding the repo on this machine)'),
            onChange: (e) => setPath(e.target.value),
          })
          : h('div', { style: { ...S.kvVal, fontFamily: 'Consolas, ui-monospace, monospace' } }, repo.path || M('（未配置）', '(not set)')),
      )

      return h('div', { style: S.card },
        h('div', { style: S.cardHead },
          h('div', { style: S.cardTitle }, M('本机仓库', 'Local repo')),
          isEditing && forced
            ? h('div', { style: { ...S.hint, flex: 1 } }, M('先填好仓库目录才能生成脚本', 'Set the repo path first — scripts need it'))
            : null,
          h('div', { style: S.actions },
            isEditing
              ? h(react.Fragment, null,
                h('button', { type: 'button', style: S.btnPrimary, disabled: busy || !path.trim(), onClick: save }, busy ? M('保存中…', 'Saving…') : M('保存', 'Save')),
                forced ? null : h('button', { type: 'button', style: S.btn, disabled: busy, onClick: cancelEdit }, M('取消', 'Cancel')),
              )
              : h('button', { type: 'button', style: S.btn, disabled: !props.data, onClick: startEdit }, M('修改', 'Edit')),
          ),
        ),
        row,
        h(Kv, {
          k: M('路径来源', 'Path source'),
          v: sourceLabel(repo.source) + (repo.exists ? '' : (repo.empty ? M('（空目录，待首次拉取）', ' (empty folder, waiting for the first pull)') : M('（这个路径不可用）', ' (path unavailable)'))),
        }),
        h(Kv, {
          k: M('分支 / HEAD', 'Branch / HEAD'),
          v: !repo.exists
            ? (repo.empty ? M('（待首次拉取）', '(after the first pull)') : M('（不可用）', '(unavailable)'))
            : (hasGitRef
              ? `${repo.branch || '?'} @ ${repo.head || '?'}`
              : (wdOn
                ? M('（WebDAV 模式：这个目录不是 git 仓库，没有分支）', '(WebDAV mode: this folder is not a git repository, so there is no branch)')
                : M('（这个目录还没有 git 提交）', '(this folder has no git commits yet)'))),
        }),
        h(Kv, {
          k: M('远端', 'Remote'),
          v: !repo.exists
            ? (repo.empty ? M('（拉取之后才有得比）', '(available after the first pull)') : M('（不可用）', '(unavailable)'))
            : (repo.behind === null || repo.ahead === null
              ? (wdOn
                ? M('（WebDAV 模式不比提交前后）', '(WebDAV mode: no commit comparison)')
                : M('（还没有上游分支，无法比较前后）', '(no upstream branch to compare)'))
                + ` · ${M('未提交', 'uncommitted')} ${repo.uncommitted ?? repo.dirty ?? '?'}` + (repo.pending ? `（${M('本机待同步', 'pending on this machine')} ${repo.pending}）` : '')
              : M(
                `落后 ${repo.behind} · 领先 ${repo.ahead} · 未提交 ${repo.uncommitted ?? repo.dirty ?? '?'}` + (repo.pending ? `（本机待同步 ${repo.pending}）` : ''),
                `behind ${repo.behind} · ahead ${repo.ahead} · uncommitted ${repo.uncommitted ?? repo.dirty ?? '?'}` + (repo.pending ? ` (${repo.pending} pending on this machine)` : ''),
              )),
        }),
        (repo.empty || repo.phase === 'missing')
          ? h('div', { style: { ...S.hint, color: 'var(--dsw-alias-state-warn-primary)' } },
            repo.mode === 'await-init'
              ? M(
                '本机仓库和云端仓库都还没有内容：点「初始化推送」把本机配置作为初始内容写进仓库并推上去（自动 git init + 写仓库骨架 + capture + 提交 + 推送）。这时拉取没有东西可拉。',
                'Both the local repo and the cloud are empty: Initialize push writes this machine\'s config in as the initial content (git init + repo skeleton + capture + commit + push). There is nothing to pull yet.',
              )
              : M(
                '本机仓库还没有内容：点「拉取」会从云端把仓库内容拉到这个路径（自动 git init + fetch + checkout）；拉下来之前不支持推送。',
                'The local repo has no content yet: Pull fetches the whole repo into this path (git init + fetch + checkout). Push is disabled until then.',
              ))
          : null,
        h('div', { style: S.footnote }, M(
          '路径只存本机设置文件（~/.dsh/dsh-config-sync.json），不进仓库，各机器各配各的。',
          'The path lives only in the local settings file (~/.dsh/dsh-config-sync.json), never in the repo.',
        )),
        forced
          ? h('div', { style: { ...S.hint, color: 'var(--dsw-alias-state-error-primary)' } },
            M(
              '必须先把仓库目录配好：否则推送/拉取/还原三份脚本都无法生成，体检也只能看个空壳。',
              'Configure the repo directory first — otherwise push/pull/restore cannot be generated and the check has nothing to inspect.',
            ))
          : null,
        err ? h('div', { style: { ...S.hint, color: 'var(--dsw-alias-state-error-primary)' } }, M(`保存失败：${err}`, `Save failed: ${err}`)) : null,
        msg ? h('div', { style: { ...S.hint, color: 'var(--dsw-alias-state-success-primary)' } }, msg) : null,
      )
    }

    // RemoteCard 已合并进 CloudTargetCard（同步方式 + 云端目标统一在一张卡里）

    /**
     * 「还原备份」卡：先看备份目录在哪（默认 <DshHome>\backups，可改成别的绝对路径），
     * 再把该目录下的快照逐份列出来（时间 / 相对时间 / 文件数 / 大小 / 插件数 / 能不能拿来还原）。
     *
     * 「立即还原」= 和「立即拉取」同一条流水线：点快照 → 弹确认框（服务端现算差异：会撤走哪些插件、
     * 会覆盖/写回哪些文件、会移走哪些快照之后新增的文件）→ 确认后排队 auto-sync，客户端退出后
     * 由 post-exit.ps1 弹可见窗口跑 restore.ps1 -RollbackToPoint → 完成后自动重启客户端。
     *
     * 为什么不能"点了就直接覆盖"：profile 文件在 DSH 运行时被客户端持有，边跑边覆盖会被退出时的
     * 回写再盖回去，甚至把 profile 弄坏。所以仍然必须走"退出后执行"，只是不再让用户自己双击 .cmd。
     * 需要生成脚本的老路径（用于手动/离线执行）仍保留在「动作」卡里。
     */
    function RestoreCard(props) {
      const backup = (props.data && props.data.backup) || {}
      const remote = (props.data && props.data.remote) || {}
      const snapshots = Array.isArray(backup.snapshots) ? backup.snapshots
        : (Array.isArray(backup.candidates) ? backup.candidates : [])
      const defaultRoot = backup.defaultRoot || remote.backupRoot || ''
      const [editing, setEditing] = react.useState(false)
      const [root, setRoot] = react.useState(remote.backupRoot || defaultRoot)
      const [busy, setBusy] = react.useState(false)
      const [err, setErr] = react.useState('')
      const [msg, setMsg] = react.useState('')
      const [made, setMade] = react.useState(null)
      const [confirm, setConfirm] = react.useState(null)   // { snap, preview }：确认环节
      const [queued, setQueued] = react.useState(null)     // restore-now 的排队结果
      const [manual, setManual] = react.useState(null)     // 认不出类型时的「手动还原」指引

      const startEdit = () => { setRoot(remote.backupRootCustom ? (remote.backupRoot || '') : ''); setErr(''); setMsg(''); setEditing(true) }
      const cancelEdit = () => { setEditing(false); setErr(''); setMsg('') }

      const save = async (payload) => {
        setBusy(true); setErr(''); setMsg('')
        try {
          const r = await callSettings(payload)
          setMsg(payload.clearBackupRoot
            ? M('已恢复默认备份目录', 'Backup folder reset to the default')
            : M(`已保存备份目录：${(r.remote && r.remote.backupRoot) || ''}`, `Backup folder saved: ${(r.remote && r.remote.backupRoot) || ''}`))
          setEditing(false)
          if (typeof props.onSaved === 'function') props.onSaved()
        } catch (e) {
          setErr(String((e && e.message) || e))
        } finally { setBusy(false) }
      }

      /**
       * 第一步：点「立即还原」不是直接动手，先向服务端要一份差异预览 ——
       * 会撤走哪些插件、会覆盖哪些文件、会移走哪些快照之后新增的文件，全部摆出来让人确认。
       */
      const askRestore = async (snap) => {
        setBusy(true); setErr(''); setMsg(''); setQueued(null)
        try {
          const r = await callAuto({ action: 'restore-preview', backupDir: snap.dir })
          setConfirm({ snap, preview: (r && r.preview) || {} })
        } catch (e) { setErr(String((e && e.message) || e)) } finally { setBusy(false) }
      }

      /** 第二步：确认之后才排队「退出后还原」，随后请求客户端正常关闭（和立即拉取同一条流水线）。 */
      const doRestore = async () => {
        if (!confirm) return
        setBusy(true); setErr('')
        try {
          const r = await callAuto({ action: 'restore-now', backupDir: confirm.snap.dir })
          setQueued({ snap: confirm.snap, resp: r })
          setConfirm(null)
        } catch (e) { setErr(String((e && e.message) || e)) } finally { setBusy(false) }
      }

      const when = (at) => (at ? new Date(at).toLocaleString(localeNow(), { hour12: false }) : '?')
      /** 相对时间：备份列表里"3 分钟前"比一串年月日更好判断新旧，具体时刻仍保留在旁边 */
      const rel = (at) => {
        if (!at) return '?'
        const diff = Date.now() - Number(at)
        if (diff < 0 || diff < 60000) return M('刚刚', 'just now')
        const min = Math.floor(diff / 60000)
        if (min < 60) return M(`${min} 分钟前`, `${min} min ago`)
        const hr = Math.floor(min / 60)
        if (hr < 24) return M(`${hr} 小时前`, `${hr} h ago`)
        const day = Math.floor(hr / 24)
        if (day < 30) return M(`${day} 天前`, `${day} d ago`)
        return M(`${Math.floor(day / 30)} 个月前`, `${Math.floor(day / 30)} mo ago`)
      }
      const size = (n) => {
        const v = Number(n) || 0
        if (v >= 1048576) return `${(v / 1048576).toFixed(1)} MB`
        if (v >= 1024) return `${(v / 1024).toFixed(1)} KB`
        return `${v} B`
      }

      /**
       * 快照类型。备份根 ~\.dsh\backups 是**三用途共用**的：
       *   配置快照（能回到某个时间点）/ 插件本体备份（能回滚插件）/ 会话目录备份（能还原会话）
       * 0.3.49 起三类都给还原入口；认不出类型的（冲突对照、手工拷来的）给手动还原指引 —— 不留死路。
       */
      const KIND_ZH = { profile: '配置', plugin: '插件', session: '会话', other: '其它' }
      const KIND_EN = { profile: 'config', plugin: 'plugin', session: 'session', other: 'other' }
      const kindOf = (s) => ((s && s.kind) || 'profile')
      const kindLabel = (k) => M(KIND_ZH[k] || KIND_ZH.other, KIND_EN[k] || KIND_EN.other)
      const kindBadge = (k) => h('span', {
        style: {
          ...S.hint,
          padding: '0 5px', borderRadius: '4px', lineHeight: '16px',
          border: '1px solid var(--dsw-alias-border-l1)',
          color: k === 'other' ? 'var(--dsw-alias-label-secondary)' : 'var(--dsw-alias-label-primary)',
        },
      }, kindLabel(k))
      const snapSummary = (s) => {
        const k = kindOf(s)
        if (k === 'profile') return M(`${s.plugins || 0} 个插件`, `${s.plugins || 0} plugins`)
        const n = Number(s.entries || 0)
        if (k === 'plugin') return M(`插件本体 ${n} 项`, `plugin files, ${n} items`)
        if (k === 'session') return M(`${n} 个会话目录`, `${n} session folders`)
        return M(`认不出类型，${n} 项`, `unrecognised, ${n} items`)
      }
      // 「手动还原」指引里的目标位置：认不出类型时按内容猜不到，索性把三类常见落点都摆出来
      const manualTargets = () => [
        M('插件本体 → 插件安装目录（如 D:\\DeepSeekHarness\\dsh-profile-config-sync-<ver>）', 'Plugin files → the plugin install folder (e.g. D:\\DeepSeekHarness\\dsh-profile-config-sync-<ver>)'),
        M('会话目录（--xxx--）→ ~\\.dsh\\sessions', 'Session folders (--xxx--) → ~\\.dsh\\sessions'),
        M('配置五件套（package.json / pnpm-lock.yaml / cordis.yml…）→ ~\\.dsh\\profiles\\desktop', 'Config files (package.json / pnpm-lock.yaml / cordis.yml…) → ~\\.dsh\\profiles\\desktop'),
      ]
      const rows = snapshots.length
        ? h('div', { style: { maxHeight: '260px', overflowY: 'auto', display: 'flex', flexDirection: 'column' } },
          snapshots.map((s) => h('div', {
            key: s.dir || s.name,
            style: {
              display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap',
              padding: '7px 2px',
              borderTop: '1px solid var(--dsw-alias-border-l1)',
            },
          },
          h('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px', minWidth: 0, flex: 1 } },
            h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' } },
              kindBadge(kindOf(s)),
              h('div', {
                style: { fontSize: '12px', lineHeight: '18px', color: 'var(--dsw-alias-label-primary)', fontFamily: 'Consolas, ui-monospace, monospace', wordBreak: 'break-all' },
              }, s.name)),
            h('div', { style: S.hint },
              `${when(s.at)} · ${rel(s.at)} · ${snapSummary(s)}`
              + (kindOf(s) !== 'profile' && s.entryNames && s.entryNames.length
                ? M('（含 ', ' (contains ') + s.entryNames.slice(0, 3).join('、') + (Number(s.entries) > 3 ? '…' : '') + M('）', ')')
                : '')),
          ),
          kindOf(s) === 'other'
            // 认不出类型的备份也给入口：弹一段「手动还原」指引（路径 + 里面有什么 + 该拷到哪）
            ? h('button', { type: 'button', style: S.btn, disabled: busy, onClick: () => setManual(s) }, M('手动还原', 'How to restore'))
            : (s.usable === false
              ? h('button', { type: 'button', style: { ...S.btn, opacity: 0.5, cursor: 'not-allowed' }, disabled: true }, M('空备份', 'Empty backup'))
              : h('button', { type: 'button', style: S.btn, disabled: busy, onClick: () => askRestore(s) },
                kindOf(s) === 'plugin' ? M('回滚插件', 'Roll back plugin')
                  : (kindOf(s) === 'session' ? M('还原会话', 'Restore sessions') : M('立即还原', 'Restore now')),
              )),
          )))
        : h('div', { style: S.hint }, backup.exists
          ? M('这个目录下还没有快照（每次拉取/落地前会自动打一份）', 'No snapshots in this backup folder yet (apply.ps1 makes one before every pull/apply)')
          : M(`备份目录不存在：${backup.root || defaultRoot}`, `Backup folder does not exist: ${backup.root || defaultRoot}`))

      /**
       * 确认环节 + 排队回执 + 上次还原结果。
       * 三个块都直接挂在卡片里（不是弹窗），这样确认时能同时看到快照列表做对照。
       */
      const listBox = (title, items, tone) => (items && items.length)
        ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px' } },
          h('div', { style: { ...S.hint, color: tone || 'var(--dsw-alias-label-secondary)' } }, title),
          h('div', {
            style: {
              ...S.hint, fontFamily: 'Consolas, ui-monospace, monospace',
              maxHeight: '110px', overflowY: 'auto', wordBreak: 'break-all',
            },
          }, items.join('  ·  ')))
        : null

      const pv = (confirm && confirm.preview) || {}
      const pvRemovePlugins = pv.pluginsRemove || []
      const pvInstallPlugins = pv.pluginsInstall || []
      const pvRemoveFiles = pv.willRemove || []
      const pvOverwrite = pv.willOverwrite || []
      const pvWrite = pv.willWrite || []

      const confirmKind = confirm ? kindOf(confirm.snap) : 'profile'
      const boxStyle = {
        display: 'flex', flexDirection: 'column', gap: '5px',
        padding: '9px 11px', borderRadius: '8px',
        border: '1px solid var(--dsw-alias-border-l1)',
        background: 'var(--dsw-alias-bg-module-platform)',
      }
      const confirmTitle = !confirm ? '' : (confirmKind === 'plugin'
        ? M(`确认把插件回滚到 ${confirm.snap.name}？`, `Roll the plugin back to ${confirm.snap.name}?`)
        : (confirmKind === 'session'
          ? M(`确认还原会话备份 ${confirm.snap.name}？`, `Restore session backup ${confirm.snap.name}?`)
          : M(`确认还原到 ${confirm.snap.name}？`, `Restore to ${confirm.snap.name}?`)))
      const confirmPrimary = confirmKind === 'plugin'
        ? M('确认回滚插件', 'Confirm plugin rollback')
        : (confirmKind === 'session' ? M('确认还原会话', 'Confirm session restore') : M('确认还原', 'Confirm restore'))

      // 插件 / 会话备份的确认块：只讲「写到哪、写几个、先备份到哪」，不给 willRemove —— 它们不是时点回退
      const kindConfirmBlock = (confirm && confirmKind !== 'profile')
        ? h('div', { style: boxStyle },
          h('div', { style: { ...S.cardTitle, fontSize: '13px' } }, confirmTitle),
          h('div', { style: S.hint }, M(
            `备份时间 ${when(confirm.snap.at)}（${rel(confirm.snap.at)}）· ${snapSummary(confirm.snap)}`,
            `Backup ${when(confirm.snap.at)} (${rel(confirm.snap.at)}) · ${snapSummary(confirm.snap)}`,
          )),
          listBox(M(`将写回到：${pv.target || ''}`, `Writing back into: ${pv.target || ''}`), pv.source ? [pv.source] : [], 'var(--dsw-alias-label-secondary)'),
          listBox(M(`会写回 ${Number(pv.total || 0)} 项`, `Writing back ${Number(pv.total || 0)} item(s)`), pv.items || []),
          h('div', { style: S.hint }, pv.note || ''),
          h('div', { style: S.hint }, M(
            `动手前先整份备份当前位置到 ${pv.backupTo || 'backups\\<自动命名>'}，不满意还能再退回来。`,
            `The current location is copied to ${pv.backupTo || 'backups\\<auto-named>'} first, so you can undo it.`,
          )),
          h('div', { style: { ...S.hint, color: 'var(--dsw-alias-state-warn-primary, #d97706)' } }, M(
            '确认后：客户端正常退出 → 弹出进度窗口执行 → 完成后自动重启客户端。',
            'After confirming: the client closes normally, a progress window runs it, then the client restarts automatically.',
          )),
          h('div', { style: S.actions },
            h('button', { type: 'button', style: S.btnPrimary, disabled: busy, onClick: doRestore },
              busy ? M('排队中…', 'Queuing…') : confirmPrimary),
            h('button', { type: 'button', style: S.btn, disabled: busy, onClick: () => setConfirm(null) }, M('取消', 'Cancel')),
          ),
        )
        : null

      const confirmBlock = (confirm && confirmKind === 'profile')
        ? h('div', {
          style: boxStyle,
        },
        h('div', { style: { ...S.cardTitle, fontSize: '13px' } }, confirmTitle),
        h('div', { style: S.hint }, M(
          `快照时间 ${when(confirm.snap.at)}（${rel(confirm.snap.at)}）· ${confirm.snap.plugins || 0} 个插件 · ${confirm.snap.bundles || 0} 个 bundle`,
          `Snapshot ${when(confirm.snap.at)} (${rel(confirm.snap.at)}) · ${confirm.snap.plugins || 0} plugins · ${confirm.snap.bundles || 0} bundles`,
        )),
        listBox(
          M(`将撤走 ${pvRemovePlugins.length} 个快照之后装上的插件`, `Removing ${pvRemovePlugins.length} plugin(s) installed after this snapshot`),
          pvRemovePlugins, 'var(--dsw-alias-state-error-primary)',
        ),
        listBox(
          M(`将移走 ${pvRemoveFiles.length} 个快照之后新增的文件`, `Moving out ${pvRemoveFiles.length} file(s) created after this snapshot`),
          pvRemoveFiles, 'var(--dsw-alias-state-error-primary)',
        ),
        listBox(
          M(`将覆盖 ${pvOverwrite.length} 个、写回 ${pvWrite.length} 个文件`, `Overwriting ${pvOverwrite.length}, writing back ${pvWrite.length} file(s)`),
          [].concat(pvOverwrite, pvWrite),
        ),
        listBox(
          M(`还原后要重新安装 ${pvInstallPlugins.length} 个插件`, `Re-installing ${pvInstallPlugins.length} plugin(s) afterwards`),
          pvInstallPlugins,
        ),
        h('div', { style: S.hint }, M(
          '动手前会把当前配置整份存到 backups\\manual-<时间戳>；撤走的东西另有 rollback 清单，随时能再还原回来。',
          'The current config is copied to backups\\manual-<timestamp> first, and everything removed is listed in a rollback manifest — both can be restored later.',
        )),
        h('div', { style: { ...S.hint, color: 'var(--dsw-alias-state-warn-primary, #d97706)' } }, M(
          '确认后：客户端正常退出 → 弹出进度窗口执行还原 → 完成后自动重启客户端。',
          'After confirming: the client closes normally, a progress window runs the restore, then the client restarts automatically.',
        )),
        h('div', { style: S.actions },
          h('button', { type: 'button', style: S.btnPrimary, disabled: busy, onClick: doRestore },
            busy ? M('排队中…', 'Queuing…') : M('确认还原', 'Confirm restore')),
          h('button', { type: 'button', style: S.btn, disabled: busy, onClick: () => setConfirm(null) }, M('取消', 'Cancel')),
        ),
        )
        : null

      /**
       * 认不出类型的备份也不是死路：弹出「手动还原」指引 ——
       * 备份位置、里面有什么、按内容对照目标位置、拷之前先另存。
       * 不硬猜目标：猜错一次就是把 profile 覆盖成插件包（0.3.48 前那类误判的教训）。
       */
      const manualBlock = manual
        ? h('div', { style: boxStyle },
          h('div', { style: { ...S.cardTitle, fontSize: '13px' } }, M(`手动还原：${manual.name}`, `Manual restore: ${manual.name}`)),
          h('div', {
            style: { ...S.hint, fontFamily: 'Consolas, ui-monospace, monospace', wordBreak: 'break-all' },
          }, M(`备份位置：${manual.dir}`, `Backup path: ${manual.dir}`)),
          h('div', { style: { ...S.hint, color: 'var(--dsw-alias-state-warn-primary, #d97706)' } }, M(
            '这份备份认不出类型，自动还原不知道该写回哪，按下面三步手动拷：',
            'This backup cannot be classified, so there is no automatic target. Copy it by hand:',
          )),
          h('div', { style: S.hint }, M('1. 先完全退出 DSH —— 配置、插件、会话在运行时都被客户端持有。', '1. Quit DSH completely — config, plugins and sessions are held while it runs.')),
          h('div', { style: S.hint }, M('2. 打开上面的备份目录，按里面的内容对照目标位置：', '2. Open the backup folder and match its contents to a target:')),
          manualTargets().map((line, i) => h('div', { key: 'mt' + i, style: { ...S.hint, paddingLeft: '12px' } }, line)),
          manual.entryNames && manual.entryNames.length
            ? h('div', {
              style: { ...S.hint, paddingLeft: '12px', fontFamily: 'Consolas, ui-monospace, monospace', wordBreak: 'break-all' },
            }, M('这份里看到：', 'Contains: ') + manual.entryNames.join('  ·  '))
            : null,
          h('div', { style: S.hint }, M('3. 拷之前把目标位置现有文件另存一份；拷完重启客户端。', '3. Back up the target first, then copy and restart the client.')),
          h('div', { style: S.actions },
            h('button', { type: 'button', style: S.btn, disabled: busy, onClick: () => setManual(null) }, M('知道了', 'Got it')),
          ),
        )
        : null

      const queuedBlock = queued
        ? h('div', { style: { ...S.footnote, color: 'var(--dsw-alias-state-success-primary)' } },
          M(
            `已排队：还原到 ${queued.snap.name}。客户端即将退出，退出后会弹出进度窗口；完成后自动重启。`,
            `Queued: restoring to ${queued.snap.name}. The client will close, a progress window will run it, then it restarts.`,
          ))
        : null

      const lastRes = props.data && props.data.auto && props.data.auto.lastResult
      const lastRestoreBlock = (lastRes && lastRes.mode === 'restore')
        ? h('div', { style: { ...S.footnote, color: lastRes.ok ? 'var(--dsw-alias-state-success-primary)' : 'var(--dsw-alias-state-error-primary)' } },
          M(
            `上次还原：${lastRes.ok ? '成功' : '失败'} · ${when(lastRes.at)} · ${lastRes.message || ''}${lastRes.log ? ` · 日志 ${lastRes.log}` : ''}`,
            `Last restore: ${lastRes.ok ? 'ok' : 'failed'} · ${when(lastRes.at)} · ${lastRes.message || ''}${lastRes.log ? ` · log ${lastRes.log}` : ''}`,
          ))
        : null

      return h('div', { style: S.card },
        h('div', { style: S.cardHead },
          h('div', { style: S.cardTitle }, M('还原备份', 'Restore backup')),
          h('span', { style: { ...S.footnote, fontFamily: 'Consolas, ui-monospace, monospace' } },
            backup.exists ? M(`${backup.count || 0} 份快照`, `${backup.count || 0} snapshot(s)`) : M('目录不存在', 'folder missing')),
          h('div', { style: { flex: 1 } }, null),
          h('div', { style: S.actions },
            editing
              ? h(react.Fragment, null,
                h('button', { type: 'button', style: S.btnPrimary, disabled: busy, onClick: () => save({ backupRoot: root.trim() }) }, busy ? M('保存中…', 'Saving…') : M('保存', 'Save')),
                h('button', { type: 'button', style: S.btn, disabled: busy, onClick: () => save({ clearBackupRoot: true }) }, M('恢复默认', 'Use default')),
                h('button', { type: 'button', style: S.btn, disabled: busy, onClick: cancelEdit }, M('取消', 'Cancel')),
              )
              : h('button', { type: 'button', style: S.btn, disabled: !props.data || busy, onClick: startEdit }, M('修改', 'Edit')),
          ),
        ),
        h('div', { style: S.kvRow },
          h('div', { style: S.kvKey }, M('备份目录', 'Backup folder')),
          editing
            ? h('input', {
              type: 'text', style: S.input, value: root, spellCheck: false,
              placeholder: defaultRoot || M('留空 = 默认 <用户目录>\\.dsh\\backups', 'Empty = default <home>\\.dsh\\backups'),
              onChange: (e) => setRoot(e.target.value),
            })
            : h('div', { style: { ...S.kvVal, fontFamily: 'Consolas, ui-monospace, monospace' } },
              `${remote.backupRoot || backup.root || defaultRoot}${(remote.backupRootCustom ? M('（本机设置）', ' (machine setting)') : M('（默认）', ' (default)'))}`),
        ),
        rows,
        confirmBlock,
        kindConfirmBlock,
        manualBlock,
        queuedBlock,
        lastRestoreBlock,
        made
          ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
            h('div', { style: { ...S.footnote, color: 'var(--dsw-alias-state-success-primary)' } },
              M(`已生成：${made.path}`, `Generated: ${made.path}`)),
            h('div', { style: S.code }, made.command || ''),
            h('div', { style: S.footnote }, M(
              '完全退出 DSH 后双击这份 .cmd：先打印计划，输 y 才真正写（写前自动备份当前状态）。',
              'Quit DSH, then double-click the .cmd: it prints the plan and only writes after y (backing up the current state first).',
            )),
          )
          : null,
        err ? h('div', { style: { ...S.footnote, color: 'var(--dsw-alias-state-error-primary)' } }, M(`操作失败：${err}`, `Failed: ${err}`)) : null,
        msg ? h('div', { style: { ...S.footnote, color: 'var(--dsw-alias-state-success-primary)' } }, msg) : null,
        h('div', { style: S.footnote }, M(
          '留空 = 默认 ~\\.dsh\\backups；只能选该目录下的备份。备份根里混着三类：配置快照（回到该时间点，之后新增的文件与插件移进 rollback，可再还原）· 插件备份（回滚插件本体）· 会话备份（把会话目录写回）。'
          + '认不出类型的给「手动还原」指引（路径 + 里面有什么 + 该拷到哪）。每类动手前都先把当前位置整份备份，不留糊涂账。',
          'Empty = default ~\\.dsh\\backups; only backups inside it are offered. Three kinds share this folder: config snapshots (roll back to that point; later additions move into the rollback folder and stay restorable), plugin backups (roll the plugin itself back), session backups (write session folders back).'
          + ' Anything unrecognised gets a manual restore hint (path, contents, and where to copy). Every kind backs up the current state first.',
        )),
      )
    }

    /**
     * 「同步冲突」卡：拉取被本机文件挡住时，sync.ps1 会先备份本机副本、再写一份冲突清单
     * （<DshHome>\sync-conflicts.json，含两侧预览）。
     * 这里逐项列出，点行展开看两边内容，选「用本机 / 用云端」，保存后由 sync.ps1 在下次拉取时落地：
     *   用云端 = 丢掉本机那份（备份里留着，随时可「还原」）
     *   用本机 = 先让云端版本落地，再把本机那份写回工作区，下次推送带上
     * 没冲突时这张卡不出现（不占版面）。
     */
    /**
     * AGENTS.md 显式合并框（issue #35）：预览 → 逐段解决冲突 → 可编辑确认 → 原子写入。
     * 两种用法：
     *   - 日常合并（不传 conflictItemPath）：合并 ~/.dsh/AGENTS.md 与所选仓库提示来源，确认后直接写本机；
     *   - 冲突行合并（传 conflictItemPath）：合并冲突项两侧备份，写入「合并-Merged」副本并把清单选择置为「合并」。
     */
    function PromptMergeBox(props) {
      const [src, setSrc] = react.useState(props.sourcePath || 'prompt/AGENTS.md')
      const [sources, setSources] = react.useState([])
      const [preview, setPreview] = react.useState(null)
      const [resolutions, setResolutions] = react.useState({})
      const [editText, setEditText] = react.useState('')
      const [writeRepo, setWriteRepo] = react.useState(true)
      const [busy, setBusy] = react.useState(false)
      const [err, setErr] = react.useState('')
      const [msg, setMsg] = react.useState('')

      react.useEffect(() => { setSrc(props.sourcePath || 'prompt/AGENTS.md') }, [props.sourcePath, props.conflictItemPath])
      react.useEffect(() => {
        callConflict().then((r) => { if (Array.isArray(r.promptSources)) setSources(r.promptSources) }).catch(() => {})
      }, [])

      const runPreview = async (resMap) => {
        setBusy(true); setErr(''); setMsg('')
        try {
          const payload = { action: 'prompt-preview', sourcePath: src, resolutions: resMap || {} }
          if (props.conflictItemPath) payload.conflictItemPath = props.conflictItemPath
          const r = await callConflict(payload)
          setPreview(r)
          const norm = {}
          for (const c of (r.conflicts || [])) {
            if (c.choice) norm[c.index] = c.choice === 'custom' ? { mode: 'custom', text: c.customText || '' } : c.choice
          }
          setResolutions(norm)
          if (!r.hasConflicts) setEditText(r.mergedText || '')
          else setEditText('')
        } catch (e) {
          setErr(String((e && e.message) || e))
          setPreview(null)
        } finally {
          setBusy(false)
        }
      }

      const chooseConflict = (idx, val) => {
        const next = { ...resolutions, [idx]: val }
        setResolutions(next)
        runPreview(next)
      }

      const runCommit = async () => {
        setBusy(true); setErr(''); setMsg('')
        try {
          const payload = {
            action: 'prompt-commit',
            sourcePath: src,
            mergedText: editText,
            localHash: preview.localHash,
            cloudHash: preview.cloudHash,
            repoWriteHash: preview.repoWriteHash,
            writeRepo,
          }
          if (props.conflictItemPath) payload.conflictItemPath = props.conflictItemPath
          const r = await callConflict(payload)
          setPreview(null)
          setResolutions({})
          setEditText('')
          setMsg(props.conflictItemPath
            ? M('已写入合并结果并设为该项「合并」选择：点下方「立即拉取」落地（不会自动推送）。', 'Merged copy saved and marked as Merge. Click "Pull now" to apply (nothing is auto-pushed).')
            : M(`合并已应用：${(r.written || []).join('、')}。备份目录：${r.backupDir}（未自动推送）`, `Merge applied (${(r.written || []).join(', ')}). Backup: ${r.backupDir}. Nothing auto-pushed.`))
          if (typeof props.onCommitted === 'function') props.onCommitted(r)
        } catch (e) {
          setErr(String((e && e.message) || e))
        } finally {
          setBusy(false)
        }
      }

      const boxPre = (title, text) => h('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px', minWidth: 0 } },
        h('div', { style: S.hint }, title),
        h('pre', {
          style: {
            margin: 0, padding: '6px 8px', maxHeight: '130px', overflow: 'auto',
            fontSize: '11px', lineHeight: '16px', whiteSpace: 'pre-wrap', wordBreak: 'break-word',
            fontFamily: 'Consolas, ui-monospace, monospace',
            border: '1px solid var(--dsw-alias-border-l1)', borderRadius: '6px',
            background: 'var(--dsw-alias-bg-base)', color: 'var(--dsw-alias-label-secondary)',
          },
        }, text || M('（空）', '(empty)')),
      )

      const selectableSources = sources.filter((s) => s.exists || s.rel === src)
      const choiceLabel = (c) => (c === 'local' ? M('本机', 'Local') : c === 'cloud' ? M('云端', 'Cloud') : c === 'both' ? M('两边保留', 'Both') : '')

      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px', marginTop: '4px' } },
        !props.conflictItemPath
          ? h('div', { style: { display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' } },
            h('span', { style: S.hint }, M('云端提示来源：', 'Cloud prompt source:')),
            h('select', {
              value: src,
              disabled: busy,
              onChange: (e) => { setSrc(e.target.value); setPreview(null); setErr(''); setMsg('') },
              style: { fontSize: '12px', padding: '3px 6px', borderRadius: '6px', border: '1px solid var(--dsw-alias-border-l2)', background: 'var(--dsw-alias-bg-base)', color: 'var(--dsw-alias-label-primary)' },
            }, (selectableSources.length ? selectableSources : [{ rel: 'prompt/AGENTS.md', exists: true }]).map((s) => h('option', { key: s.rel, value: s.rel }, `${s.rel}${s.exists ? '' : '（仓库暂无）'}`))),
          )
          : null,
        h('div', { style: S.footnote },
          M(
            '只在你点「确认合并」后才写入；预览不写任何文件。没有可信共同基线时按双边差异逐段让你选择，不会把两份全文直接拼起来。',
            'Nothing is written until you click Confirm. Without a trusted base, each differing block is reviewed by you instead of blindly concatenating the files.',
          )),
        h('div', { style: { display: 'flex', gap: '6px', alignItems: 'center', flexWrap: 'wrap' } },
          h('button', { type: 'button', style: S.btn, disabled: busy, onClick: () => runPreview(null) }, busy ? M('处理中…', 'Working…') : (preview ? M('重新预览', 'Preview again') : M('生成合并预览', 'Preview merge'))),
          preview && preview.hasConflicts
            ? h('span', { style: { ...S.footnote, color: 'var(--dsw-alias-state-warn-primary)' } },
              M(`还有 ${preview.unresolvedCount} 个差异段未选边（解决后才能确认）`, `${preview.unresolvedCount} block(s) unresolved (resolve before confirming)`))
            : null,
        ),
        preview
          ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
            h('div', { style: S.footnote },
              M(
                `${preview.mode === 'three-way' ? '三方合并（有共同基线）' : '双边差异审阅（无共同基线）'} · 本机 ${preview.stats.localLines} 行 / 云端 ${preview.stats.cloudLines} 行 · 差异段 ${preview.stats.conflictGroups} 个`,
                `${preview.mode === 'three-way' ? '3-way merge' : '2-way review'} · local ${preview.stats.localLines} lines / cloud ${preview.stats.cloudLines} lines · ${preview.stats.conflictGroups} diff block(s)`,
              )),
            h('div', { style: { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px' } },
              boxPre(M('本机（对比用，已展开占位符）', 'Local'), preview.localText),
              boxPre(M('云端来源（已展开占位符）', 'Cloud source'), preview.cloudText),
            ),
            (preview.conflicts || []).map((c) => h('div', {
              key: `${src}-${c.index}-${c.choice || 'open'}`,
              style: { border: '1px solid var(--dsw-alias-border-l1)', borderRadius: '6px', padding: '6px', display: 'flex', flexDirection: 'column', gap: '4px' },
            },
              h('div', { style: { display: 'flex', gap: '6px', alignItems: 'center', flexWrap: 'wrap' } },
                h('span', { style: { fontSize: '12px', fontWeight: 600 } }, M(`差异段 ${c.index + 1}`, `Diff block ${c.index + 1}`)),
                ['local', 'cloud', 'both'].map((val) => {
                  const current = resolutions[c.index] || c.choice || ''
                  return h('button', {
                    key: val, type: 'button', disabled: busy,
                    style: current === val ? S.btnPrimary : S.btn,
                    onClick: () => chooseConflict(c.index, val),
                  }, choiceLabel(val))
                }),
                c.choice ? h('span', { style: { ...S.footnote, color: 'var(--dsw-alias-state-success-primary)' } }, M(`已选：${choiceLabel(c.choice)}`, `Chosen: ${choiceLabel(c.choice)}`)) : null,
              ),
              h('div', { style: { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px' } },
                boxPre(M('本机差异段', 'Local block'), c.localLines.join('\n')),
                boxPre(M('云端差异段', 'Cloud block'), c.cloudLines.join('\n')),
              ),
            )),
            !preview.hasConflicts
              ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
                h('div', { style: S.hint }, M('合并结果（可继续手动微调，不含冲突标记才会允许写入）：', 'Merged result (editable; must not contain conflict markers):')),
                h('textarea', {
                  value: editText,
                  disabled: busy,
                  onChange: (e) => setEditText(e.target.value),
                  rows: Math.min(18, Math.max(7, editText.split('\n').length + 1)),
                  style: {
                    width: '100%', boxSizing: 'border-box', padding: '8px', fontSize: '12px', lineHeight: '17px',
                    fontFamily: 'Consolas, ui-monospace, monospace', borderRadius: '6px',
                    border: '1px solid var(--dsw-alias-border-l2)', background: 'var(--dsw-alias-bg-base)', color: 'var(--dsw-alias-label-primary)',
                  },
                }),
                !props.conflictItemPath
                  ? h('label', { style: { display: 'flex', gap: '6px', alignItems: 'center', fontSize: '12px', color: 'var(--dsw-alias-label-secondary)' } },
                    h('input', { type: 'checkbox', checked: writeRepo, onChange: (e) => setWriteRepo(e.target.checked) }),
                    M('同时更新本机仓库工作区的共享根提示词 prompt/AGENTS.md（转回占位符；不自动推送到云端；不改写平台分区文件）', 'Also update shared root prompt/AGENTS.md in the local repo working copy (tokenized back; never auto-pushed; lane files are left untouched)'))
                  : h('div', { style: S.footnote },
                    M('确认后写入冲突清单的「合并」选项，下次点「立即拉取」时由同步脚本落地（不会自动推送）。', 'Confirm marks this item as Merge; it is applied by the next Pull (never auto-pushed).')),
                h('div', null,
                  h('button', {
                    type: 'button',
                    style: S.btnPrimary,
                    disabled: busy || !editText.trim(),
                    onClick: runCommit,
                  }, busy ? M('写入中…', 'Writing…') : (props.conflictItemPath ? M('确认合并（写入清单选择）', 'Confirm merge (save choice)') : M('确认合并并应用', 'Confirm & apply merge')))),
              )
              : null,
          )
          : null,
        err ? h('div', { style: { ...S.footnote, color: 'var(--dsw-alias-state-error-primary)' } }, M(`操作失败：${err}`, `Failed: ${err}`)) : null,
        msg ? h('div', { style: { ...S.footnote, color: 'var(--dsw-alias-state-success-primary)' } }, msg) : null,
      )
    }

    /** 「跨端状态」区里的常驻入口卡：没冲突时也能显式预览合并 Mac / Windows / 本机的 AGENTS.md。 */
    function PromptMergeCard(props) {
      const [open, setOpen] = react.useState(false)
      return h('div', { style: S.card },
        h('div', { style: S.cardHead },
          h('div', { style: S.cardTitle }, M('AGENTS.md 提示词合并（跨平台）', 'Merge AGENTS.md (cross-platform)')),
          h('div', { style: { flex: 1 } }, null),
          h('button', { type: 'button', style: S.btn, onClick: () => setOpen((v) => !v) }, open ? M('收起', 'Hide') : M('展开合并工具', 'Open merge tool')),
        ),
        h('div', { style: S.hint },
          M(
            '日常同步按共享的 prompt/AGENTS.md 覆盖并先备份；想手动挑选 Mac 与 Windows 各自段落后合成一份时，在这里预览合并。全程需你确认，不会自动推送。',
            'Normal sync applies the shared prompt/AGENTS.md with backups. Use this tool when you want to review and merge sections from macOS and Windows into one prompt. Nothing is written without your confirmation and nothing is auto-pushed.',
          )),
        open ? h(PromptMergeBox, { sourcePath: 'prompt/AGENTS.md', onCommitted: props.onSaved }) : null,
      )
    }

    function ConflictCard(props) {
      const [state, setState] = react.useState(null)
      const [open, setOpen] = react.useState({})
      const [busy, setBusy] = react.useState(false)
      const [err, setErr] = react.useState('')
      const [msg, setMsg] = react.useState('')
      // 「放弃清单」的二次确认态：一次点击就删掉整份清单与已做的逐项选择，太容易被误触
      const [armDiscard, setArmDiscard] = react.useState(false)
      const [mergeOpen, setMergeOpen] = react.useState({})

      const load = async () => {
        setBusy(true); setErr('')
        try { setState(await callConflict()) } catch (e) { setErr(String((e && e.message) || e)) } finally { setBusy(false) }
      }
      react.useEffect(() => { load() }, [])

      const size = (n) => {
        const v = Number(n) || 0
        if (v >= 1048576) return `${(v / 1048576).toFixed(1)} MB`
        if (v >= 1024) return `${(v / 1024).toFixed(1)} KB`
        return `${v} B`
      }

      if (!state) {
        return h('div', { style: S.card },
          h('div', { style: S.cardTitle }, M('同步冲突', 'Sync conflicts')),
          h('div', { style: S.hint }, err
            ? M(`读取失败：${err}`, `Read failed: ${err}`)
            : M('正在读取冲突清单…', 'Loading conflicts…')),
          // 失败后没有重试入口的话，这张卡会一直钉在「读取失败」上：
          // 父层的「重新检测」只刷 /status，不会重拉这张卡。
          err ? h('button', { type: 'button', style: S.btn, disabled: busy, onClick: load }, M('重试', 'Retry')) : null,
        )
      }
      if (!state.exists) return null

      const items = Array.isArray(state.items) ? state.items : []
      const pending = items.filter((it) => !it.choice).length
      const chosen = items.length - pending

      const setChoice = (path, choice) => {
        setMsg('')
        setState({ ...state, items: items.map((it) => (it.path === path ? { ...it, choice } : it)) })
      }
      const setAll = (choice) => {
        setMsg('')
        setState({ ...state, items: items.map((it) => ({ ...it, choice })) })
      }
      const save = async () => {
        setBusy(true); setErr(''); setMsg('')
        try {
          const r = await callConflict({ items: items.map((it) => ({ path: it.path, choice: it.choice || '' })) })
          setMsg(r.pending
            ? M(`已保存：${r.chosen}/${r.total} 项已选，还有 ${r.pending} 项没选（选完才能拉取）`, `Saved: ${r.chosen}/${r.total} chosen, ${r.pending} still unset (a pull needs them all)`)
            : M(`已保存：${r.chosen}/${r.total} 项都选好了，去点「立即拉取」`, `Saved: all ${r.chosen}/${r.total} chosen — now click "Pull now"`))
          if (typeof props.onSaved === 'function') props.onSaved()
        } catch (e) { setErr(String((e && e.message) || e)) } finally { setBusy(false) }
      }
      const restore = async (path, side) => {
        setBusy(true); setErr(''); setMsg('')
        try {
          await callConflict({ action: 'restore', path, side })
          setMsg(side === 'cloud'
            ? M(`已从备份把云端副本还原到：${path}`, `Cloud copy restored from backup: ${path}`)
            : M(`已从备份把本机副本还原到：${path}`, `Local copy restored from backup: ${path}`))
        } catch (e) { setErr(String((e && e.message) || e)) } finally { setBusy(false) }
      }
      const discard = async () => {
        setBusy(true); setErr(''); setMsg('')
        try {
          await callConflict({ action: 'reset' })
          setState({ exists: false })
          if (typeof props.onSaved === 'function') props.onSaved()
        } catch (e) { setErr(String((e && e.message) || e)) } finally { setBusy(false) }
      }

      const preview = (title, text, empty) => h('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px', minWidth: 0 } },
        h('div', { style: S.hint }, title),
        h('pre', {
          style: {
            margin: 0, padding: '6px 8px', maxHeight: '180px', overflow: 'auto',
            fontSize: '11px', lineHeight: '16px', whiteSpace: 'pre-wrap', wordBreak: 'break-word',
            fontFamily: 'Consolas, ui-monospace, monospace',
            border: '1px solid var(--dsw-alias-border-l1)', borderRadius: '6px',
            background: 'var(--dsw-alias-bg-base)', color: 'var(--dsw-alias-label-secondary, var(--dsw-alias-label-primary))',
          },
        }, text || empty),
      )

      const rows = items.map((it) => {
        const expanded = open[it.path] === true
        return h('div', {
          key: it.path,
          style: { borderTop: '1px solid var(--dsw-alias-border-l1)', paddingTop: '6px', paddingBottom: '2px' },
        },
          h('div', {
            style: { display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer' },
            onClick: () => setOpen({ ...open, [it.path]: !expanded }),
          },
            h('span', { style: { flexShrink: 0, width: '10px', fontSize: '11px', color: 'var(--dsw-alias-label-tertiary)' } }, expanded ? '▾' : '▸'),
            h('div', { style: { flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: '1px' } },
              h('div', {
                style: { fontSize: '12px', lineHeight: '18px', fontFamily: 'Consolas, ui-monospace, monospace', wordBreak: 'break-all' },
              }, it.path),
              h('div', { style: S.hint },
                M(
                  `${it.kind === 'untracked' ? '本机未入库' : '本机已修改'} · 本机 ${size(it.localSize)} vs 云端 ${size(it.remoteSize)}${it.binary ? ' · 二进制，只看大小' : ''}`,
                  `${it.kind === 'untracked' ? 'untracked' : 'modified'} · local ${size(it.localSize)} vs cloud ${size(it.remoteSize)}${it.binary ? ' · binary, size only' : ''}`,
                )),
            ),
            h('div', { style: { display: 'flex', gap: '4px', flexShrink: 0 } },
              !it.binary && /^prompt\/(?:AGENTS\.md|(?:win32|darwin|linux)\/AGENTS\.md)$/.test(String(it.path).replace(/\\/g, '/'))
                ? h('button', {
                  type: 'button',
                  style: it.choice === 'merge' ? S.btnPrimary : S.btn,
                  onClick: (e) => { e.stopPropagation(); setMergeOpen({ ...mergeOpen, [it.path]: !mergeOpen[it.path] }) },
                }, it.choice === 'merge' ? M('已选合并 · 重开', 'Merge set · reopen') : M('合并预览', 'Merge…'))
                : null,
              h('button', {
                type: 'button',
                style: it.choice === 'local' ? S.btnPrimary : S.btn,
                onClick: (e) => { e.stopPropagation(); setChoice(it.path, 'local') },
              }, M('用本机', 'Keep local')),
              h('button', {
                type: 'button',
                style: it.choice === 'cloud' ? S.btnPrimary : S.btn,
                onClick: (e) => { e.stopPropagation(); setChoice(it.path, 'cloud') },
              }, M('用云端', 'Use cloud')),
            ),
          ),
          mergeOpen[it.path]
            ? h('div', { style: { marginLeft: '18px', marginTop: '6px' } },
              h(PromptMergeBox, {
                sourcePath: it.path,
                conflictItemPath: it.path,
                onCommitted: () => {
                  setState({ ...state, items: items.map((x) => (x.path === it.path ? { ...x, choice: 'merge' } : x)) })
                  if (typeof props.onSaved === 'function') props.onSaved()
                },
              }),
            )
            : null,
          expanded
            ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px', marginLeft: '18px', marginTop: '6px' } },
              h('div', { style: { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px' } },
                preview(M('本机版本（工作区）', 'Local (working tree)'), it.localPreview,
                  M('（空文件 / 无法预览）', '(empty or not previewable)')),
                preview(M('云端版本（远端提交）', 'Cloud (remote commit)'), it.remotePreview,
                  M('（空文件 / 无法预览）', '(empty or not previewable)')),
              ),
              h('div', { style: { display: 'flex', gap: '6px', alignItems: 'center', flexWrap: 'wrap' } },
                h('button', {
                  type: 'button',
                  style: S.btn,
                  disabled: busy || !it.localSaved,
                  onClick: () => restore(it.path, 'local'),
                }, M('还原本机副本', 'Restore local copy')),
                h('button', {
                  type: 'button',
                  style: S.btn,
                  disabled: busy || !it.cloudSaved,
                  onClick: () => restore(it.path, 'cloud'),
                }, M('还原云端副本', 'Restore cloud copy')),
                h('span', { style: S.footnote },
                  M(
                    (it.localSaved ? '本机副本已备份' : '本机副本备份缺失') + ' · ' + (it.cloudSaved ? '云端副本已备份' : '云端副本备份缺失（旧清单或备份失败）'),
                    (it.localSaved ? 'local copy saved' : 'local copy MISSING') + ' · ' + (it.cloudSaved ? 'cloud copy saved' : 'cloud copy MISSING (older list or backup failed)'),
                  )),
              ),
              h('div', { style: S.footnote },
                M('备份目录：' + (state.backupDir || '?'), 'Backup folder: ' + (state.backupDir || '?')),
              ),
            )
            : null,
        )
      })

      return h('div', { style: S.card },
        h('div', { style: S.cardHead },
          h('div', { style: S.cardTitle }, M('同步冲突', 'Sync conflicts')),
          h('span', { style: { ...S.footnote } },
            M(`${items.length} 个文件挡住拉取`, `${items.length} file(s) blocking the pull`)),
          h('div', { style: { flex: 1 } }, null),
          h('button', { type: 'button', style: S.btn, disabled: busy, onClick: load }, busy ? M('刷新中…', 'Refreshing…') : M('刷新', 'Refresh')),
        ),
        h('div', { style: S.hint },
          M(
            '这些文件本机有、云端也有同名版本，git 不肯直接覆盖。逐项选：用云端 = 丢弃本机那份；用本机 = 先让云端落地、再把本机版写回，下次推送带上。两份副本都会存进备份目录，展开后哪一份都能还原。',
            'These paths exist both locally and in the cloud, so git refuses to overwrite them. Pick per file: Cloud = drop the local copy; Local = apply the cloud version, then write the local one back so the next push carries it. Both copies are saved in the backup folder and either one can be restored.',
          )),
        h('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px', maxHeight: '420px', overflowY: 'auto' } }, rows),
        h('div', { style: { display: 'flex', gap: '6px', alignItems: 'center', flexWrap: 'wrap', marginTop: '4px' } },
          h('span', { style: S.hint },
            M(`已选 ${chosen}/${items.length}${pending ? `，${pending} 项未选` : ''}`, `${chosen}/${items.length} chosen${pending ? `, ${pending} unset` : ''}`)),
          h('div', { style: { flex: 1 } }, null),
          h('button', { type: 'button', style: S.btn, disabled: busy, onClick: () => setAll('cloud') }, M('全部用云端', 'All cloud')),
          h('button', { type: 'button', style: S.btn, disabled: busy, onClick: () => setAll('local') }, M('全部用本机', 'All local')),
          h('button', { type: 'button', style: S.btnPrimary, disabled: busy, onClick: save }, busy ? M('保存中…', 'Saving…') : M('保存选择', 'Save')),
          // 两段式：点一下就删掉整份清单（连同逐项选择），和旁边「保存选择」长得很像，
          // 误点等于白选一遍。第一次点只进入确认态，再点才真的删。
          h('button', {
            type: 'button', style: S.btn, disabled: busy,
            onClick: () => { if (!armDiscard) { setArmDiscard(true); return } setArmDiscard(false); discard() },
          }, armDiscard ? M('确认放弃？（点此删除清单）', 'Confirm discard (click again)') : M('放弃清单', 'Discard')),
        ),
        err ? h('div', { style: { ...S.footnote, color: 'var(--dsw-alias-state-error-primary)' } }, M(`操作失败：${err}`, `Failed: ${err}`)) : null,
        msg ? h('div', { style: { ...S.footnote, color: 'var(--dsw-alias-state-success-primary)' } }, msg) : null,
        h('div', { style: S.footnote },
          M(
            '保存后点「立即拉取」：脚本按选择先移走被挡的文件、快进到云端，再把「用本机」或「合并」的结果写回。清单与备份都留在本机。',
            'After saving, click "Pull now": the script clears the blocked files, fast-forwards, then writes back local or merged results. The list and backup stay on this machine.',
          )),
      )
    }

    /** 面板整页：左侧栏「配置同步」点开后看到的就是这个。 */
    /**
     * 「同步内容」卡：把云端同步的十组内容逐组列出，点行即可展开看明细，明细项也能单独取消。
     * 默认全勾；取消勾选后推送不再抓、拉取不再还原（两侧共用 <DshHome>\config-sync-scope.json）。
     * deleteCloud（默认关）是唯一的破坏性选项：打开后取消勾选会顺手删掉仓库里的副本。
     * 只读优先：进卡先只看不改，点「修改」才解锁勾选，改完点「保存」才落盘（取消=丢弃这次改动）。
     */
    /**
     * 「插件数据与额外路径」卡：新插件自己往 <DshHome>\<插件名>\ 或自选目录里写的配置/数据，
     * 靠这组的规则决定哪些跟着配置走。规则落在 <DshHome>\config-sync-extra.json：
     *   - 单文件上限（默认 100MB，GitHub 单文件硬限，调大也按 100MB 算）
     *   - 排除名单（通配，一行一条；可恢复默认）
     *   - 额外路径（自己加的绝对路径，目录或单个文件）
     * 保存后 capture 立刻按新规则抓取，apply 按 manifest 反向展开写回。
     */
    function ExtraCard() {
      const [data, setData] = react.useState(null)
      const [draft, setDraft] = react.useState(null)
      const [busy, setBusy] = react.useState(false)
      const [editing, setEditing] = react.useState(false)
      const [err, setErr] = react.useState('')
      const [msg, setMsg] = react.useState('')
      const [newPath, setNewPath] = react.useState('')
      const [newLabel, setNewLabel] = react.useState('')

      const toDraft = (d) => ({
        pdEnabled: d.config.pluginData.enabled !== false,
        exEnabled: d.config.extra.enabled !== false,
        maxMB: Math.round((d.config.pluginData.maxFileBytes || d.hardMaxBytes) / (1024 * 1024)),
        excludeText: (d.config.pluginData.exclude || []).join('\n'),
        skipDirs: [...(d.config.pluginData.skipDirs || [])],
        paths: (d.config.extra.paths || []).map((p) => ({ ...p })),
      })

      const load = async () => {
        setBusy(true); setErr(''); setMsg('')
        try {
          const r = await callExtraConfig()
          setData(r)
          setDraft(toDraft(r))
        } catch (e) {
          setErr(String((e && e.message) || e))
        } finally { setBusy(false) }
      }
      react.useEffect(() => { load() }, [])

      const save = async () => {
        if (!data || !draft) return
        setBusy(true); setErr(''); setMsg('')
        try {
          const maxMB = Math.min(Math.max(1, Number(draft.maxMB) || 100), Math.round(data.hardMaxBytes / (1024 * 1024)))
          const r = await callExtraConfig({
            config: {
              pluginData: {
                enabled: draft.pdEnabled,
                maxFileBytes: maxMB * 1024 * 1024,
                exclude: draft.excludeText.split(/\r?\n/).map((x) => x.trim()).filter(Boolean),
                skipDirs: draft.skipDirs,
              },
              extra: {
                enabled: draft.exEnabled,
                paths: draft.paths.map((p) => ({ id: p.id, src: p.src, label: p.label })),
              },
            },
          })
          setData(r)
          setDraft(toDraft(r))
          setEditing(false)
          setMsg(M('已保存规则，下次推送按新规则抓取', 'Rules saved; the next push follows them'))
        } catch (e) {
          setErr(String((e && e.message) || e))
        } finally { setBusy(false) }
      }

      // 取消：丢掉草稿，回到最后一次保存的状态（与「同步内容」卡同一套手势）
      const cancel = () => {
        if (data) setDraft(toDraft(data))
        setEditing(false)
        setErr(''); setMsg('')
      }

      const resetExclude = () => {
        if (!data || !editing) return
        setDraft({ ...draft, excludeText: (data.defaults.exclude || []).join('\n') })
        setMsg(M('已填回默认排除名单（还要点保存才生效）', 'Default exclusions restored in the form (click Save to apply)'))
      }
      const addPath = () => {
        const p = newPath.trim()
        if (!p || !draft || !editing) return
        if (!/^([A-Za-z]:[\\/]|\\\\)/.test(p)) {
          setErr(M('要填绝对路径，如 C:\\Users\\你\\某个目录（相对路径换机后对不上）', 'Use an absolute path such as C:\\Users\\you\\some-folder'))
          return
        }
        const label = newLabel.trim() || p.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || 'extra'
        setDraft({ ...draft, paths: [...draft.paths, { id: label, src: p, label }] })
        setNewPath(''); setNewLabel(''); setErr('')
        setMsg(M('已加进列表，点「保存」才真正生效', 'Added to the list — click Save to apply'))
      }
      const removePath = (idx) => {
        if (!draft || !editing) return
        setDraft({ ...draft, paths: draft.paths.filter((_, i) => i !== idx) })
        setMsg(M('已从列表移除，点「保存」才真正生效', 'Removed from the list — click Save to apply'))
      }

      if (!data || !draft) {
        return h('div', { style: S.card },
          h('div', { style: S.cardTitle }, M('插件数据与额外路径', 'Plugin data & extra paths')),
          h('div', { style: S.hint }, err ? M(`读取失败：${err}`, `Read failed: ${err}`) : M('正在读取规则…', 'Loading rules…')),
          err ? h('button', { type: 'button', style: S.btn, disabled: busy, onClick: load }, M('重试', 'Retry')) : null)
      }

      const hardMB = Math.round(data.hardMaxBytes / (1024 * 1024))
      return h('div', { style: S.card },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
          h('div', { style: S.cardTitle }, M('插件数据与额外路径', 'Plugin data & extra paths')),
          h('div', { style: { ...S.hint, flex: 1, minWidth: '160px' } },
            M('新插件自己的配置与数据：自动按插件目录收，规则可改', 'New plugins\' own config & data: collected per plugin folder, rules editable')),
          editing
            ? [
              h('button', { key: 'save', type: 'button', style: S.btnPrimary, disabled: busy, onClick: save },
                busy ? M('保存中…', 'Saving…') : M('保存', 'Save')),
              h('button', { key: 'cancel', type: 'button', style: S.btn, disabled: busy, onClick: cancel }, M('取消', 'Cancel')),
            ]
            : [
              h('button', { key: 'edit', type: 'button', style: S.btn, disabled: busy, onClick: () => { setEditing(true); setMsg(''); setErr('') } }, M('修改', 'Edit')),
              h('button', { key: 'reload', type: 'button', style: S.btn, disabled: busy, onClick: load }, busy ? M('刷新中…', 'Refreshing…') : M('刷新', 'Refresh')),
            ],
        ),
        h('div', { style: S.footnote },
          editing
            ? M('点「保存」写进 config-sync-extra.json，「取消」丢弃改动', 'Click Save to write config-sync-extra.json; Cancel drops the change')
            : M('只读：点右上「修改」才能改规则、加路径', 'Read-only: click Edit to change rules or add paths')),
        msg ? h('div', { style: { ...S.hint, color: 'var(--dsw-alias-state-success-primary, #1a7f37)' } }, msg) : null,
        err ? h('div', { style: { ...S.hint, color: 'var(--dsw-alias-state-error-primary)' } }, err) : null,
        h('div', { style: S.footnote }, `${data.path}${data.exists ? '' : M('（尚未创建，保存后生成）', ' (created on first save)')}`),

        // 两个整组开关
        h('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px', marginTop: '4px' } },
          h('label', { style: { display: 'flex', gap: '8px', alignItems: 'center', fontSize: '12px', opacity: editing ? 1 : 0.85 } },
            h('input', { type: 'checkbox', disabled: !editing, checked: draft.pdEnabled, onChange: (e) => setDraft({ ...draft, pdEnabled: e.target.checked }) }),
            h('span', null, M('插件数据（自动枚举本机各插件目录）', 'Plugin data (auto-scan each plugin folder)'))),
          h('label', { style: { display: 'flex', gap: '8px', alignItems: 'center', fontSize: '12px', opacity: editing ? 1 : 0.85 } },
            h('input', { type: 'checkbox', disabled: !editing, checked: draft.exEnabled, onChange: (e) => setDraft({ ...draft, exEnabled: e.target.checked }) }),
            h('span', null, M('额外路径（下面自己加的路径）', 'Extra paths (added below)'))),
        ),

        // 单文件上限
        h('div', { style: { display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap', marginTop: '6px' } },
          h('span', { style: { fontSize: '12px' } }, M('单文件上限', 'Max file size')),
          h('input', {
            type: 'number', min: 1, max: hardMB, disabled: !editing, value: draft.maxMB,
            onChange: (e) => setDraft({ ...draft, maxMB: e.target.value }),
            style: { width: '90px', padding: '3px 6px', fontSize: '12px' },
          }),
          h('span', { style: { fontSize: '12px' } }, 'MB'),
          h('span', { style: S.footnote }, M(`超过就跳过；上限 ${hardMB}MB（GitHub 单文件硬限，调大也按它算）`, `Bigger files are skipped; capped at ${hardMB}MB (GitHub single-file limit)`)),
        ),

        // 排除名单
        // 安全必需项补齐要让人看见：宿主会把 browser-profiles 这类条目补回生效名单，
        // 但不静默改用户的口径 —— 这里明确说「你的文件缺这几条，已按内置名单补齐」。
        (() => {
          const mm = data && data.config && data.config.pluginData && data.config.pluginData.missingMandatory
          if (!mm || (!(mm.skipDirs || []).length && !(mm.exclude || []).length)) return null
          const parts = [...(mm.skipDirs || []), ...(mm.exclude || [])].filter((v, i, a) => a.indexOf(v) === i)
          return h('div', { style: { ...S.footnote, marginTop: '6px', color: 'var(--dsw-alias-label-warn, #b45309)' } },
            M(
              `你的规则文件缺少安全必需项，已按内置名单补齐：${parts.join('、')}（这些是浏览器剖面/凭据库，删掉也不会同步；点保存会写回文件）`,
              `Your rules file was missing mandatory safety entries; they are restored: ${parts.join(', ')} (browser profiles / credential stores — never synced even if removed; saving writes them back).`,
            ))
        })(),
        h('div', { style: { display: 'flex', gap: '8px', alignItems: 'center', marginTop: '6px', flexWrap: 'wrap' } },
          h('div', { style: { fontSize: '12px' } }, M('排除名单（通配，一行一条）', 'Exclusions (wildcards, one per line)')),
          h('button', { type: 'button', style: S.btn, disabled: !editing || busy, onClick: resetExclude }, M('恢复默认', 'Restore defaults')),
        ),
        h('textarea', {
          value: draft.excludeText, spellCheck: false, readOnly: !editing,
          onChange: (e) => setDraft({ ...draft, excludeText: e.target.value }),
          style: {
            width: '100%', boxSizing: 'border-box', minHeight: '96px', fontFamily: 'ui-monospace, Consolas, monospace',
            fontSize: '12px', lineHeight: '16px',
            background: editing ? undefined : 'var(--dsw-alias-bg-secondary, #f7f7f8)',
          },
        }),

        // 额外路径
        h('div', { style: { fontSize: '12px', marginTop: '8px' } }, M('额外路径（绝对路径，目录或单个文件）', 'Extra paths (absolute, folder or single file)')),
        draft.paths.length === 0
          ? h('div', { style: S.footnote }, M('还没有加路径：只想同步插件目录就不用加', 'None yet — skip this if plugin folders are enough'))
          : h('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px' } },
            draft.paths.map((p, i) => h('div', { key: `${p.id}-${i}`, style: { display: 'flex', gap: '8px', alignItems: 'center', fontSize: '12px' } },
              h('span', { style: { minWidth: '90px' } }, p.label || p.id),
              h('span', { style: { flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: 'var(--dsw-alias-label-secondary)' } }, p.src),
              editing ? h('button', { type: 'button', style: S.btn, disabled: busy, onClick: () => removePath(i) }, M('移除', 'Remove')) : null,
            ))),
        editing
          ? h('div', { style: { display: 'flex', gap: '6px', alignItems: 'center', flexWrap: 'wrap', marginTop: '4px' } },
            h('input', {
              type: 'text', value: newLabel, placeholder: M('名字（可留空）', 'Name (optional)'),
              onChange: (e) => setNewLabel(e.target.value),
              style: { width: '140px', padding: '3px 6px', fontSize: '12px' },
            }),
            h('input', {
              type: 'text', value: newPath, placeholder: M('C:\\Users\\你\\某个目录 或某个文件', 'C:\\Users\\you\\some-folder'),
              onChange: (e) => setNewPath(e.target.value),
              style: { flex: 1, minWidth: '200px', padding: '3px 6px', fontSize: '12px' },
            }),
            h('button', { type: 'button', style: S.btn, disabled: busy, onClick: addPath }, M('添加', 'Add')),
          )
          : h('div', { style: S.footnote }, M('点「修改」后这里会出现输入框，可直接加路径', 'Click Edit and an input appears here to add a path')),
      )
    }

    function WorkspaceViewCard() {
      const [data, setData] = react.useState(null)
      const [err, setErr] = react.useState('')
      const [busy, setBusy] = react.useState(false)
      const [msg, setMsg] = react.useState('')
      const [expanded, setExpanded] = react.useState({})
      // 整张卡片只有一个「修改」按钮：进入编辑态后所有工作区与会话一起可改，
      // 不再每行各带一个按钮（那样按钮多、和会话对不上）。
      const [editing, setEditing] = react.useState(false)
      // 默认折叠智能体（subagent）会话：一屏全是子会话时根本找不到自己的会话。
      const [showAgents, setShowAgents] = react.useState(false)
      // 默认折叠空会话：建了没聊过、或者只是 Mnemon 空闲审查的父容器，列出只会干扰。
      const [showBlank, setShowBlank] = react.useState(false)

      const load = react.useCallback(async () => {
        setBusy(true); setErr('')
        try { setData(await callWorkspaceView(null, { includeAgents: showAgents, includeBlank: showBlank })) }
        catch (e) { setErr(String((e && e.message) || e)) }
        finally { setBusy(false) }
      }, [showAgents, showBlank])
      react.useEffect(() => { load() }, [load])

      const changeWorkspace = react.useCallback(async (wsId, state) => {
        setBusy(true); setErr(''); setMsg('')
        try {
          const d = await callWorkspaceView({ action: 'workspace', workspaceId: wsId, state, includeAgents: showAgents, includeBlank: showBlank }, { includeAgents: showAgents, includeBlank: showBlank })
          setData(d)
          setMsg(d.live === true
            ? M('已更新，会话列表已同步', 'Updated — the session list is in sync')
            : M('已更新；宿主服务暂不可用，已直接写入状态文件', 'Updated; host service unavailable, wrote the state file directly'))
        } catch (e) { setErr(String((e && e.message) || e)) }
        finally { setBusy(false) }
      }, [showAgents, showBlank])

      const changeSession = react.useCallback(async (sid, hidden) => {
        setBusy(true); setErr(''); setMsg('')
        try {
          const d = await callWorkspaceView({ action: 'session', sessionId: sid, hidden, includeAgents: showAgents, includeBlank: showBlank }, { includeAgents: showAgents, includeBlank: showBlank })
          setData(d)
          setMsg(d.live === true
            ? M('已更新，会话列表已同步', 'Updated — the session list is in sync')
            : M('已更新；宿主服务暂不可用，已直接写入状态文件', 'Updated; host service unavailable, wrote the state file directly'))
        } catch (e) { setErr(String((e && e.message) || e)) }
        finally { setBusy(false) }
      }, [showAgents, showBlank])

      const stateLabel = (st) => st === 'archive' ? M('归档', 'Archived')
        : st === 'hide-sessions' ? M('隐藏会话', 'Sessions hidden')
          : st === 'partial' ? M('部分隐藏', 'Partly hidden')
            : M('显示', 'Visible')

      const opts = [
        ['normal', M('显示', 'Visible')],
        ['hide-sessions', M('隐藏会话', 'Sessions hidden')],
        ['archive', M('归档工作区', 'Archive workspace')],
      ]
      const stop = (e) => e.stopPropagation()

      if (!data || !data.available) {
        return h('div', { style: S.card },
          h('div', { style: S.cardTitle }, M('工作区显示状态', 'Workspace visibility')),
          h('div', { style: S.hint }, err ? M('读取失败：' + err, 'Read failed: ' + err) : M('本机还没有工作区数据，DSH 初始化后可用。', 'No workspace data yet — available after DSH initializes.')),
          err ? h('button', { type: 'button', style: S.btn, disabled: busy, onClick: load }, M('重试', 'Retry')) : null)
      }

      const wss = data.workspaces || []
      const archived = wss.filter(w => w.state === 'archive').length
      const agentHidden = Number(data.agentHidden || 0)
      const blankHidden = Number(data.blankHidden || 0)
      return h('div', { style: S.card },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
          h('div', { style: S.cardTitle }, M('工作区显示状态', 'Workspace visibility')),
          h('div', { style: { ...S.hint, flex: 1, minWidth: '160px' } },
            editing
              ? M('点工作区展开会话；每条会话右侧的按钮就是它自己的显示/隐藏。改动即时生效。', 'Click a workspace to expand sessions; the button on each row toggles that session. Changes apply immediately.')
              : M('点工作区展开会话；要改状态先点右侧「修改」。改动即时生效，会话列表会跟着变。', 'Click a workspace to expand sessions; click Edit on the right to change states. Changes apply immediately and the session list follows.')),
          h('label', {
            style: { display: 'inline-flex', alignItems: 'center', gap: '4px', fontSize: '12px', color: 'var(--dsw-alias-label-secondary)', cursor: 'pointer' },
            title: M('默认隐藏空会话（没跑过对话的历史条目）与 Mnemon 空闲审查的父容器，勾选后一并列出', 'Blank sessions (never used) and Mnemon idle-review parents are hidden by default; tick to list them too'),
          },
            h('input', {
              type: 'checkbox',
              checked: showBlank,
              disabled: busy,
              onChange: (e) => setShowBlank(e.target.checked === true),
            }),
            h('span', null, M('显示空会话', 'Show blank')),
          ),
          h('label', {
            style: { display: 'inline-flex', alignItems: 'center', gap: '4px', fontSize: '12px', color: 'var(--dsw-alias-label-secondary)', cursor: 'pointer' },
            title: M('默认隐藏智能体（subagent）会话，勾选后一并列出', 'Agent (subagent) sessions are hidden by default; tick to list them too'),
          },
            h('input', {
              type: 'checkbox',
              checked: showAgents,
              disabled: busy,
              onChange: (e) => setShowAgents(e.target.checked === true),
            }),
            h('span', null, M('显示智能体', 'Show agents')),
          ),
          // 全卡片唯一的主操作按钮：编辑 / 完成切换（编辑态下高亮，位置不变）
          h('button', {
            type: 'button',
            style: editing ? { ...S.btnPrimary } : { ...S.btn },
            disabled: busy,
            onClick: () => setEditing(v => !v),
            title: editing ? M('退出编辑态', 'Leave edit mode') : M('进入编辑态，才能改状态', 'Enter edit mode to change states'),
          }, editing ? M('完成', 'Done') : M('修改', 'Edit')),
          h('button', { type: 'button', style: S.btn, disabled: busy, onClick: load }, busy ? M('刷新中…', 'Refreshing…') : M('刷新', 'Refresh')),
        ),
        msg ? h('div', { style: { ...S.hint, color: 'var(--dsw-alias-state-success-primary, #1a7f37)' } }, msg) : null,
        err ? h('div', { style: { ...S.hint, color: 'var(--dsw-alias-state-error-primary)' } }, err) : null,
        h('div', { style: S.footnote },
          M('共 ' + wss.length + ' 个工作区，' + archived + ' 个已归档；归档的工作区会从列表消失，会话仍保留。', wss.length + ' workspaces, ' + archived + ' archived; archived ones disappear from the list, sessions are kept.')
            + (agentHidden > 0 && !showAgents ? M('已隐藏 ' + agentHidden + ' 条智能体会话。', ' ' + agentHidden + ' agent sessions hidden.') : '')
            + (blankHidden > 0 && !showBlank ? M('已隐藏 ' + blankHidden + ' 条空会话（含空闲审查父容器）。', ' ' + blankHidden + ' blank sessions hidden (incl. idle-review parents).') : '')),
        wss.length === 0
          ? h('div', { style: S.footnote }, M('没有工作区。', 'No workspaces.'))
          : h('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px', marginTop: '2px' } },
            wss.map(w => {
              const open = !!expanded[w.workspaceId]
              const wsTone = w.state === 'archive' ? 'warn' : w.state === 'normal' ? 'ok' : 'pull'
              return h('div', {
                key: w.workspaceId,
                style: {
                  border: '1px solid ' + (editing ? 'var(--dsw-alias-border-l2)' : 'var(--dsw-alias-border-l1)'),
                  borderRadius: '8px', padding: '8px 10px',
                },
              },
                // 整行可点展开 / 收起（需求3）
                h('div', {
                  style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', cursor: 'pointer' },
                  onClick: () => setExpanded(e => ({ ...e, [w.workspaceId]: !open })),
                  title: open ? M('点击收起会话', 'Click to collapse sessions') : M('点击展开会话', 'Click to expand sessions'),
                },
                  h('span', { style: { fontSize: '12px', color: 'var(--dsw-alias-label-tertiary)', width: '12px' } }, open ? '▾' : '▸'),
                  h('span', { style: { fontSize: '12px', fontWeight: 600, minWidth: '90px' } }, w.title || w.workspaceId.slice(0, 8)),
                  // 非编辑态：状态只作为徽标展示（只读）；
                  // 编辑态：徽标右侧直接给出三态下拉，改的是这个工作区本身 —— 不再需要行内「修改」按钮。
                  editing
                    ? h('select', {
                      value: w.state === 'partial' ? 'partial' : w.state,
                      disabled: busy,
                      onClick: stop,
                      onChange: (e) => { if (e.target.value !== 'partial') changeWorkspace(w.workspaceId, e.target.value) },
                      title: M('这个工作区的三态', 'State of this workspace'),
                      style: { fontSize: '12px', padding: '3px 6px', borderRadius: '6px', border: '1px solid var(--dsw-alias-border-l2)', background: 'var(--dsw-alias-bg-base)', color: 'var(--dsw-alias-label-primary)' },
                    },
                      w.state === 'partial' ? h('option', { value: 'partial' }, stateLabel('partial')) : null,
                      opts.map(([v, label]) => h('option', { key: v, value: v }, label)),
                    )
                    : h('span', { style: chipStyle(wsTone) }, stateLabel(w.state)),
                  h('span', { style: { ...S.footnote, flex: 1 } }, M(w.sessionCount + ' 会话 · ' + w.hiddenCount + ' 隐藏', w.sessionCount + ' sessions · ' + w.hiddenCount + ' hidden')),
                ),
                // 展开的会话列表：每行是「会话名 + 它自己的开关」，按钮与会话同一行、紧跟其名，
                // 编辑态下用带词义的按钮文案（隐藏/显示，颜色区分），不再是一个孤零零的按钮。
                open
                  ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px', marginTop: '6px', paddingLeft: '18px' } },
                    (Array.isArray(w.sessions) ? w.sessions : []).length === 0
                      ? h('div', { style: S.footnote }, M('这个工作区还没有会话。', 'No sessions in this workspace.'))
                      : (Array.isArray(w.sessions) ? w.sessions : []).map(s => h('div', {
                        key: s.id,
                        style: {
                          display: 'flex', alignItems: 'center', gap: '8px', fontSize: '12px', lineHeight: '18px',
                          borderTop: '1px solid var(--dsw-alias-border-l1)',
                          // 编辑态给整行加底色，视线一眼能把「这一行会话」和「这一行的按钮」框在一起
                          padding: editing ? '3px 6px' : '3px 0',
                          borderRadius: editing ? '6px' : 0,
                          background: editing ? 'var(--dsw-alias-fill-l1, var(--dsw-alias-border-l1))' : 'transparent',
                        },
                      },
                        h('span', {
                          style: {
                            flex: '1 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
                            color: s.hidden ? 'var(--dsw-alias-label-tertiary)' : 'var(--dsw-alias-label-secondary)',
                            textDecoration: s.hidden ? 'line-through' : 'none',
                          },
                          title: (s.title || s.id) + '\n' + s.id,
                        }, s.title || s.id),
                        // 按钮与会话同行、等宽右对齐：换行也不会跑到别的会话旁边
                        editing
                          ? h('button', {
                            type: 'button',
                            style: s.hidden
                              ? { ...S.btn, minWidth: '56px', color: 'var(--dsw-alias-state-success-primary, #1a7f37)' }
                              : { ...S.btn, minWidth: '56px', color: 'var(--dsw-alias-state-error-primary)' },
                            disabled: busy,
                            title: (s.hidden ? M('让这条会话重新显示在列表里', 'Make this session visible again') : M('把这条会话从列表隐藏', 'Hide this session from the list')) + '\n' + (s.title || s.id),
                            onClick: () => changeSession(s.id, !s.hidden),
                          }, s.hidden ? M('显示', 'Show') : M('隐藏', 'Hide'))
                          : null,
                      )),
                  )
                  : null,
              )
            }),
          ),
        h('div', { style: S.footnote }, M('每条会话单独控制，不影响工作区三态；工作区三态会作用于整组会话。', 'Each session is controlled independently; workspace states affect the whole group.')),
      )
    }
    function ScopeCard() {
      const [state, setState] = react.useState(null)
      const [open, setOpen] = react.useState({})
      const [busy, setBusy] = react.useState(false)
      const [editing, setEditing] = react.useState(false)
      const [msg, setMsg] = react.useState('')
      const [err, setErr] = react.useState('')

      const load = async () => {
        setBusy(true)
        try {
          const r = await callScope()
          setState({ deleteCloud: r.deleteCloud === true, path: r.path || '', groups: r.groups || [] })
          setErr('')
        } catch (e) {
          setErr(String((e && e.message) || e))
        } finally { setBusy(false) }
      }
      react.useEffect(() => { load() }, [])

      const save = async (next) => {
        setBusy(true); setErr(''); setMsg('')
        try {
          const groups = {}
          for (const g of next.groups || []) {
            const excluded = (g.items || []).filter((i) => i.enabled === false).map((i) => i.id)
            groups[g.id] = { enabled: g.enabled !== false, excluded }
          }
          await callScope({ deleteCloud: next.deleteCloud === true, groups })
          setState(next)
          setEditing(false)
          const offGroups = (next.groups || []).filter((g) => g.enabled === false).length
          const offItems = (next.groups || []).reduce((n, g) => n + (g.items || []).filter((i) => i.enabled === false).length, 0)
          setMsg(offGroups || offItems
            ? M(`已保存：整组不同步 ${offGroups} 组、组内排除 ${offItems} 项`, `Saved: ${offGroups} group(s) off, ${offItems} item(s) excluded`)
            : M('已保存：云端同步全部内容', 'Saved: everything is synced'))
        } catch (e) {
          setErr(String((e && e.message) || e))
        } finally { setBusy(false) }
      }

      // 勾选只改本次编辑的草稿，不落盘；「保存」才发请求，「取消」直接 reload 丢弃
      const toggleGroup = (id) => {
        if (!state || !editing) return
        const g0 = state.groups.find((x) => x.id === id)
        if (g0 && g0.required === true) return   // 必需组钉死，点也点不动
        setState({ ...state, groups: state.groups.map((g) => (g.id === id ? { ...g, enabled: g.enabled === false } : g)) })
        setMsg('')
      }
      const toggleItem = (gid, iid) => {
        if (!state || !editing) return
        setState({
          ...state,
          groups: state.groups.map((g) => (g.id === gid
            ? { ...g, items: g.items.map((i) => (i.id === iid ? { ...i, enabled: i.enabled === false } : i)) }
            : g)),
        })
        setMsg('')
      }
      const toggleDeleteCloud = () => {
        if (!state || !editing) return
        setState({ ...state, deleteCloud: state.deleteCloud !== true })
        setMsg('')
      }
      const cancelEdit = () => { setMsg(''); setErr(''); setEditing(false); load() }

      if (!state) {
        return h('div', { style: S.card },
          h('div', { style: S.cardTitle }, M('同步内容', 'Sync content')),
          h('div', { style: S.hint }, err ? M(`读取失败：${err}`, `Read failed: ${err}`) : M('正在读取同步范围…', 'Loading sync scope…')),
          err ? h('button', { type: 'button', style: S.btn, disabled: busy, onClick: load }, M('重试', 'Retry')) : null,
        )
      }

      const total = state.groups.reduce((n, g) => n + (g.items || []).length, 0)
      const checked = state.groups.reduce((n, g) => (g.enabled === false ? n : n + (g.items || []).filter((i) => i.enabled !== false).length), 0)

      return h('div', { style: S.card },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
          h('div', { style: S.cardTitle }, M('同步内容', 'Sync content')),
          h('div', { style: { ...S.hint, flex: 1, minWidth: '160px' } },
            editing
              ? M(`改完点「保存」才生效（当前 ${checked}/${total} 项参与同步）`, `Click Save to apply (${checked}/${total} items currently active)`)
              : M(`只读：点「修改」后才能取消勾选（当前 ${checked}/${total} 项参与同步）`, `Read-only: click Edit to change the selection (${checked}/${total} items currently active)`)),
          editing
            ? h('button', { type: 'button', style: S.btnPrimary, disabled: busy, onClick: () => save(state) }, busy ? M('保存中…', 'Saving…') : M('保存', 'Save'))
            : null,
          editing
            ? h('button', { type: 'button', style: S.btn, disabled: busy, onClick: cancelEdit }, M('取消', 'Cancel'))
            : null,
          editing
            ? null
            : h('button', { type: 'button', style: S.btn, disabled: busy, onClick: () => { setMsg(''); setErr(''); setEditing(true) } }, M('修改', 'Edit')),
          h('button', { type: 'button', style: S.btn, disabled: busy, onClick: load }, busy ? M('刷新中…', 'Refreshing…') : M('刷新', 'Refresh')),
        ),
        h('label', { style: { display: 'flex', gap: '8px', alignItems: 'flex-start', cursor: editing ? 'pointer' : 'default' } },
          h('input', {
            type: 'checkbox', checked: state.deleteCloud === true, disabled: busy || !editing,
            onChange: toggleDeleteCloud, style: { marginTop: '2px', flexShrink: 0 },
          }),
          h('div', { style: { minWidth: 0 } },
            h('div', { style: { fontSize: '12px', lineHeight: '18px', color: 'var(--dsw-alias-label-primary)' } },
              M('取消勾选时顺手删掉云端副本', 'Also delete the cloud copy when unchecked')),
            h('div', { style: S.footnote },
              M(
                '默认关闭：云端保留，重新勾上即继续同步；打开后删除不可恢复。',
                'Off by default: the cloud copy is kept and re-checking resumes it; when on, deletion is permanent.',
              )),
          ),
        ),
        h('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px', maxHeight: '340px', overflowY: 'auto' } },
          state.groups.map((g) => {
            const items = g.items || []
            const excluded = items.filter((i) => i.enabled === false).length
            const expanded = open[g.id] === true
            const groupOn = g.enabled !== false
            // 0.6.49：宿主会按平台告诉这一组「本机引擎到底会不会同步」（非 Windows 只有四组）。
            // 不支持的组一律禁用勾选并标注原因 —— 让人勾着却永远不生效是最糟的那种"看起来能用"。
            const supported = g.supported !== false
            const canExpand = items.length > 0
            return h('div', {
              key: g.id,
              style: { borderTop: '1px solid var(--dsw-alias-border-l1)', paddingTop: '6px', paddingBottom: '2px' },
            },
              // 整行可点：点一下展开明细，再点收起（不再单独放「明细」按钮）
              h('div', {
                style: { display: 'flex', alignItems: 'center', gap: '8px', cursor: canExpand ? 'pointer' : 'default' },
                onClick: canExpand ? () => setOpen({ ...open, [g.id]: !expanded }) : undefined,
              },
                canExpand
                  ? h('span', {
                    style: { flexShrink: 0, width: '10px', fontSize: '11px', color: 'var(--dsw-alias-label-tertiary)' },
                  }, expanded ? '▾' : '▸')
                  : h('span', { style: { flexShrink: 0, width: '10px' } }),
                h('input', {
                  type: 'checkbox', checked: groupOn,
                  disabled: busy || !editing || g.required === true || !supported,
                  title: !supported
                    ? M('此平台暂不支持：要 Windows 版才会同步这一组', 'Not supported on this platform yet — this group syncs on Windows')
                    : (g.required === true
                      ? M('必需内容：取消会让另一台机器拉取时直接报错', 'Required: unchecking it makes the other machine fail on pull')
                      : (editing ? '' : M('只读：先点「修改」', 'Read-only: click Edit first'))),
                  onClick: (e) => e.stopPropagation(),   // 勾选别当成"点行展开"
                  onChange: () => toggleGroup(g.id), style: { flexShrink: 0 },
                }),
                h('div', { style: { flex: 1, minWidth: 0, display: 'flex', alignItems: 'baseline', gap: '6px', flexWrap: 'wrap' } },
                  h('div', {
                    style: {
                      fontSize: '12.5px', lineHeight: '18px',
                      color: groupOn ? 'var(--dsw-alias-label-primary)' : 'var(--dsw-alias-label-tertiary)',
                      textDecoration: groupOn ? 'none' : 'line-through',
                    },
                  }, g.required === true
                    ? `${g.title} · ${M('必需', 'required')}`
                    : (supported ? g.title : `${g.title} · ${M('此平台暂不支持', 'not on this platform')}`)),
                  g.desc
                    ? h('div', { style: S.footnote },
                      g.required === true
                        ? `${g.desc} · ${M('必需内容：取消后拉取会直接报错', 'Required content: unchecking makes pull fail')}`
                        : g.desc)
                    : null,
                ),
                h('span', { style: S.hint }, items.length ? `${items.length - excluded}/${items.length}` : M('无明细', 'no items')),
              ),
              expanded
                ? h('div', {
                  style: {
                    display: 'flex', flexDirection: 'column', gap: '2px',
                    marginLeft: '26px', marginTop: '4px', maxHeight: '180px', overflowY: 'auto',
                  },
                },
                  items.map((i) => h('label', {
                    key: i.id,
                    style: {
                      display: 'flex', gap: '8px', alignItems: 'center', fontSize: '12px',
                      cursor: editing ? 'pointer' : 'default', opacity: groupOn ? 1 : 0.6,
                    },
                  },
                    h('input', {
                      type: 'checkbox', checked: i.enabled !== false, disabled: busy || !editing,
                      title: editing ? '' : M('只读：先点「修改」', 'Read-only: click Edit first'),
                      onChange: () => toggleItem(g.id, i.id), style: { flexShrink: 0 },
                    }),
                    h('span', { style: { wordBreak: 'break-all' } }, i.label),
                  )),
                )
                : null,
            )
          }),
        ),
        msg ? h('div', { style: S.footnote }, msg) : null,
        err ? h('div', { style: { ...S.footnote, color: 'var(--dsw-alias-state-error-primary)' } }, M(`保存失败：${err}`, `Save failed: ${err}`)) : null,
        h('div', { style: S.footnote },
          M(
            `勾选记在本机 ${state.path || 'config-sync-scope.json'}（不进仓库），推送与拉取共用。`,
            `Choices live on this machine in ${state.path || 'config-sync-scope.json'} (never committed); push and pull share them.`,
          )),
      )
    }

    /**
     * 自动同步卡：两个开关（默认关）+ 云端一致性状态。
     * 打开后：启动延迟检查一次；云端更新 → 系统确认框 → 退出后拉取（按设置自动重启）；
     * 本机领先 → 排队等 DSH 退出后推送。插件不自己退进程后干活，原因见宿主注释。
     */
    function AutoCard(props) {
      const auto = (props.data && props.data.auto) || {}
      const repo = (props.data && props.data.repo) || {}
      // 门禁由后端算（repo.pushAllowed / pullAllowed）；这里只管有没有路径、按钮要不要强调
      const pushAllowed = repo.pushAllowed === true
      const canPullNow = repo.pullAllowed === true
      // 两边都空：这次推送就是「初始化推送」，按钮换个说法，别让人以为在推一个已有仓库
      const initMode = repo.mode === 'await-init'
      const drift = auto.drift || null
      const [busy, setBusy] = react.useState('')
      const [err, setErr] = react.useState('')
      const [msg, setMsg] = react.useState('')
      const [liveLocal, setLiveLocal] = react.useState(null)
      const [nowTick, setNowTick] = react.useState(() => Date.now())

      const save = async (patch) => {
        setBusy('save'); setErr(''); setMsg('')
        try {
          await callSettings(patch)
          setMsg(M('已保存', 'Saved'))
          if (typeof props.onSaved === 'function') props.onSaved()
        } catch (e) { setErr(String((e && e.message) || e)) } finally { setBusy('') }
      }

      const act = async (action, extra) => {
        setBusy(action); setErr(''); setMsg('')
        if (action === 'push-live') {
          setLiveLocal({
            running: true,
            startedAt: Date.now(),
            finishedAt: 0,
            ok: null,
            phase: 'starting',
            message: initMode
              ? M('正在核对云端状态并启动初始化推送…', 'Checking cloud state and starting initialize push…')
              : M('正在核对云端状态并启动后台推送…', 'Checking cloud state and starting background push…'),
            recent: [],
            initPush: initMode,
          })
        }
        try {
          // 0.6.49：走 autoFetch —— 需要确认时在面板里问，不再依赖宿主弹的原生框
          const body = await autoFetch({ action, ...(extra || {}) })
          // push-cancel 自己也回 cancelled:true，但语义是「推送已停止」而不是「这次操作被用户撤销」，
          // 必须在通用分支之前处理：否则面板既不刷新推送状态、还会显示一句含义不对的「已取消」。
          if (action === 'push-cancel') {
            if (body && body.livePush) setLiveLocal(body.livePush)
            setMsg(body && body.ok
              ? (body.orphans
                ? M(`已清掉 ${body.orphans} 个遗留的同步进程，现在可以重新推送`, `Cleared ${body.orphans} leftover sync process(es) — you can push again`)
                : M('已停止后台推送；已传上去的文件留在云端，下次推送接着传', 'Background push stopped; uploaded files stay in the cloud and the next push resumes'))
              : M((body && body.error) || '当前没有正在跑的后台推送', 'No background push is running'))
            if (typeof props.onSaved === 'function') props.onSaved({ silent: true })
            setBusy('')
            return
          }
          if (body && body.cancelled) { setBusy(''); setMsg(M('已取消', 'Cancelled')); return }
          if (action === 'check') {
            const d = body.drift
            setMsg(d
              ? M(`云端：落后 ${d.behind} 个提交，领先 ${d.ahead} 个提交`, `Cloud: ${d.behind} commit(s) behind, ${d.ahead} ahead`)
              : (body.error || M('读不到远端', 'Cannot read the remote')))
          } else if (action === 'push-live') {
            if (body.livePush) setLiveLocal(body.livePush)
          } else {
            setMsg(body.closeRequested
              ? M('已排队：客户端马上关闭，退出后执行；拉取完成后按设置自动重开', 'Queued: the client closes now and the sync runs after exit; it relaunches per your settings when pulling finishes')
              : M('已排队：退出 DSH 后自动执行', 'Queued: runs automatically after DSH exits'))
          }
          if (typeof props.onSaved === 'function') props.onSaved(action === 'push-live' ? { silent: true } : undefined)
        } catch (e) {
          if (action === 'push-live') setLiveLocal(null)
          setErr(String((e && e.message) || e))
        } finally { setBusy('') }
      }

      const sw = (patchKey, stateKey, label, hintText) => {
        // 设置接口的字段名是 autoPull / autoPush，体检返回的是 auto.pull / auto.push，别拿混。
        const on = auto[stateKey] === true
        return h('div', {
          style: {
            display: 'flex', flexDirection: 'column', gap: '2px', padding: '7px 0',
            borderTop: '1px solid var(--dsw-alias-border-l1)',
          },
        },
        h('label', {
          style: {
            display: 'flex', alignItems: 'center', gap: '8px', cursor: busy ? 'default' : 'pointer',
            fontSize: '12.5px', lineHeight: '18px', color: 'var(--dsw-alias-label-primary)',
          },
        },
        h('input', {
          type: 'checkbox', checked: on, disabled: Boolean(busy),
          onChange: (e) => save({ [patchKey]: e.target.checked }),
        }),
        h('span', null, label),
        h('span', {
          style: {
            ...S.footnote, marginLeft: 'auto',
            color: on ? 'var(--dsw-alias-state-success-primary)' : 'var(--dsw-alias-label-tertiary)',
          },
        }, on ? M('已开启', 'On') : M('已关闭', 'Off')),
        ),
        h('div', { style: { ...S.footnote, paddingLeft: '22px' } }, hintText),
        )
      }

      const pending = auto.pending
      const serverLive = auto.livePush || null
      const hasServerLive = Boolean(serverLive && (serverLive.running || serverLive.finishedAt))
      // 后端状态一旦到齐（或已有更新时间戳）就以真实状态为准，避免旧的乐观占位盖住真实进度
      const livePush = hasServerLive && (!liveLocal || serverLive.startedAt >= (liveLocal.startedAt || 0) - 2000)
        ? serverLive
        : (liveLocal || serverLive)
      const liveRunning = Boolean(livePush && livePush.running)
      react.useEffect(() => {
        if (!liveRunning) return undefined
        setNowTick(Date.now())
        const timer = setInterval(() => setNowTick(Date.now()), 1000)
        return () => clearInterval(timer)
      }, [liveRunning])
      react.useEffect(() => {
        if (hasServerLive && !serverLive.running && liveLocal) setLiveLocal(null)
      }, [hasServerLive, serverLive && serverLive.running, serverLive && serverLive.finishedAt])
      // 后台调度拿不到请求语言，宿主把原因中英各存一份，这里按当前界面语言挑
      const pendingReason = pending ? (langIsZh() ? (pending.reasonZh || pending.reason) : (pending.reasonEn || pending.reason)) : ''
      const liveSteps = (() => {
        if (!livePush) return []
        const isWebdav = livePush.transport === 'webdav' || Boolean(props.data && props.data.webdav && props.data.webdav.active)
        const base = []
        if (livePush.initPush) base.push({ key: 'init', label: M('初始化仓库', 'Init repo') })
        base.push({ key: 'capture', label: M('抓取配置', 'Capture') })
        if (!isWebdav) base.push({ key: 'commit', label: M('提交变更', 'Commit') })
        base.push({ key: 'upload', label: isWebdav ? M('上传 WebDAV', 'Upload WebDAV') : M('推送远端', 'Push remote') })
        return base
      })()
      const phaseRank = { starting: -1, init: 0, capture: 1, commit: 2, upload: 3, done: 99, error: -2 }
      const curRank = phaseRank[String((livePush && livePush.phase) || 'starting')] ?? -1
      const elapsedSec = (livePush && livePush.startedAt)
        ? Math.max(0, Math.floor(((livePush.finishedAt || nowTick) - livePush.startedAt) / 1000))
        : 0
      return h('div', { style: S.card },
        h('div', { style: S.cardHead },
          h('div', { style: S.cardTitle }, M('自动同步', 'Auto sync')),
          h('div', { style: { ...S.footnote, flex: 1 } }, M('默认关闭；不开就是纯手动', 'Off by default — leaving them off keeps it manual')),
        ),
        sw('autoPull', 'pull', M('启动时自动拉取', 'Pull on startup'),
          M('云端有新提交 → 弹确认 → 退出后拉取，失败自动还原',
            'New commits upstream → confirm → pull after exit; failures roll back to the previous config')),
        sw('autoPush', 'push', M('退出时自动推送', 'Push on exit'),
          M('有改动 / 新资料 / 未推送提交 → 每 2 分钟复查，退出后推送',
            'Changes / new data / unpushed commits → re-checked every 2 min, pushed after exit')),
        pending
          ? h('div', { style: { ...S.hint, color: 'var(--dsw-alias-state-warn-primary)' } },
            M(
              `已排队：退出后${pending.mode === 'pull' ? '拉取' + (pending.restart ? '并重启客户端' : '') : '推送'}`
              + `（${new Date(pending.at).toLocaleTimeString(localeNow(), { hour12: false })}`
              + `${pendingReason ? M(`，原因：${pendingReason}`, `, reason: ${pendingReason}`) : ''}）`,
              `Queued: ${pending.mode === 'pull' ? 'pull' + (pending.restart ? ' and relaunch the client' : '') : 'push'} after exit `
              + `(${new Date(pending.at).toLocaleTimeString(localeNow(), { hour12: false })}`
              + `${pendingReason ? `, reason: ${pendingReason}` : ''})`,
            ))
          : null,
        // 0.6.49：后台自动拉取在 macOS 上不再弹原生框（启动时的对话框常被窗口挡住，
        // 用户看不见就等于永不发生）。宿主把提示挂进 status.auto.pullPrompt，这里明说一句，
        // 让用户知道「该点下面那个按钮」——而不是以为自动同步在工作。
        auto.pullPrompt && !pending
          ? h('div', { style: { ...S.hint, color: 'var(--dsw-alias-state-warn-primary)' } },
            M(
              `云端领先 ${auto.pullPrompt.behind} 个提交：自动拉取需要你点一下「立即拉取」（退出后才会执行）`,
              `The cloud is ${auto.pullPrompt.behind} commit(s) ahead — click "Pull now" to sync (it runs after DSH exits)`,
            ))
          : null,
        !auto.script
          ? h('div', { style: { ...S.hint, color: 'var(--dsw-alias-state-warn-primary)' } },
            // 0.6.49：执行体名随平台（Windows post-exit.ps1 / macOS、Linux post-exit.mjs）
            M(`找不到 ${isWindowsLike(data) ? 'post-exit.ps1' : 'post-exit.mjs'}：自动同步排不了队，重装插件即可`,
              `${isWindowsLike(data) ? 'post-exit.ps1' : 'post-exit.mjs'} is missing from both the plugin and the repo, so auto sync cannot queue — reinstall the plugin (the current package ships runtime/)`))
          : null,
        h('div', { style: S.actions },
          h('button', {
            type: 'button',
            style: canPullNow ? S.btnPrimary : { ...S.btnPrimary, opacity: 0.5, cursor: 'not-allowed' },
            disabled: Boolean(busy) || !canPullNow || liveRunning,
            title: canPullNow ? '' : M('云端还是空的：没有内容可拉，先「初始化推送」', 'The cloud is still empty — nothing to pull, initialize push first'),
            onClick: () => act('pull-now'),
          }, M('立即拉取（会关闭 DSH）', 'Pull now (closes DSH)')),
          h('button', {
            type: 'button',
            style: (pushAllowed && !liveRunning) ? S.btnPrimary : { ...S.btnPrimary, opacity: 0.5, cursor: 'not-allowed' },
            disabled: Boolean(busy) || !pushAllowed || liveRunning,
            title: pushAllowed
              ? M('不关闭 DSH 直接在后台抓配置并上传（只读本地配置，安全不打断当前对话）', 'Capture and push in background without closing DSH')
              : M('云端已有内容：本机还是空的，先拉取', 'The cloud already has content — pull first'),
            onClick: () => act('push-live'),
          }, busy === 'push-live'
            ? M('准备启动…', 'Starting…')
            : (liveRunning
              ? M('后台推送中…', 'Pushing in background…')
              : (initMode
                ? M('初始化推送（不关 DSH）', 'Initialize push (keep DSH open)')
                : M('立即推送（不关 DSH）', 'Push now (keep DSH open)')))),
          // issue #21：上传卡在 429 限流重试时，原来只有一个禁用按钮，用户没法叫停。
          // 正在跑就给一个明确可点的「停止推送」，杀掉整棵进程树，已传的文件留在云端。
          // 上一次推送因互斥被跳过时，给一个「解除同步占用」：清掉上次会话遗留的同步进程。
          // 不给这个入口，用户只能重启机器（实测 issue #17 追问）。
          (!liveRunning && liveLocal && liveLocal.skipped)
            ? h('button', {
              type: 'button',
              style: S.btn,
              disabled: busy === 'push-cancel',
              title: M('清掉上一次会话遗留、仍占着同步互斥的进程（只认本 DSH 目录的同步脚本）', 'Kill leftover sync processes from a previous session that still hold the sync mutex (only this DSH home)'),
              onClick: () => act('push-cancel', { force: true }),
            }, busy === 'push-cancel' ? M('正在清理…', 'Clearing…') : M('解除同步占用', 'Clear sync lock'))
            : null,
          liveRunning
            ? h('button', {
              type: 'button',
              style: S.btn,
              disabled: busy === 'push-cancel',
              title: M('停止这次后台推送（已传上去的文件留在云端，下次推送接着传）', 'Stop this background push (uploaded files stay in the cloud; the next push resumes)'),
              onClick: () => act('push-cancel'),
            }, busy === 'push-cancel' ? M('正在停止…', 'Stopping…') : M('停止推送', 'Stop push'))
            : null,
          h('button', {
            type: 'button',
            style: (pushAllowed && !liveRunning) ? S.btn : { ...S.btn, opacity: 0.5, cursor: 'not-allowed' },
            disabled: Boolean(busy) || !pushAllowed || liveRunning,
            title: pushAllowed
              ? M('先退出 DSH 再推，可确保内存中尚未落盘的改动一并写入', 'Exit DSH before pushing so in-memory changes flush first')
              : M('云端已有内容：本机还是空的，先拉取', 'The cloud already has content — pull first'),
            onClick: () => act('push-now'),
          }, initMode
            ? M('初始化推送（会关闭 DSH）', 'Initialize push (closes DSH)')
            : M('退出后推送（会关闭 DSH）', 'Push after exit (closes DSH)')),
          pending ? h('button', { type: 'button', style: S.btn, disabled: Boolean(busy), onClick: () => act('cancel') }, M('取消排队', 'Cancel queue')) : null,
        ),
        livePush && (livePush.running || livePush.finishedAt)
          ? h('div', {
            style: {
              padding: '9px 11px', borderRadius: '8px', fontSize: '12px', lineHeight: '18px',
              display: 'flex', flexDirection: 'column', gap: '6px',
              border: '1px solid ' + (livePush.running
                ? 'var(--dsw-alias-toast-action)'
                : (livePush.ok ? 'var(--dsw-alias-state-success-primary)' : 'var(--dsw-alias-state-error-primary)')),
              background: 'var(--dsw-alias-fill-l1, var(--dsw-alias-bg-layer-2))',
              color: livePush.running
                ? 'var(--dsw-alias-label-primary)'
                : (livePush.ok ? 'var(--dsw-alias-state-success-primary)' : 'var(--dsw-alias-state-error-primary)'),
            },
          },
          h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap' } },
            h('div', { style: { fontWeight: 600 } },
              (livePush.running ? '⏳ ' : (livePush.ok ? '✓ ' : '✕ ')) + (livePush.message || '')),
            h('div', { style: { ...S.footnote, fontFamily: 'Consolas, ui-monospace, monospace' } },
              livePush.running
                ? M(`已耗时 ${elapsedSec}s`, `${elapsedSec}s elapsed`)
                : M(`耗时 ${elapsedSec}s`, `${elapsedSec}s`)),
          ),
          liveSteps.length
            ? h('div', { style: { display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center' } },
              liveSteps.map((st, idx) => {
                const stRank = phaseRank[st.key] ?? idx
                const done = livePush.phase === 'done' || (curRank > stRank && curRank >= 0)
                const active = livePush.running && curRank === stRank
                const failed = !livePush.running && livePush.ok === false && curRank === stRank
                return h('span', {
                  key: st.key,
                  style: {
                    ...S.chip,
                    border: '1px solid ' + (active
                      ? 'var(--dsw-alias-toast-action)'
                      : (done
                        ? 'var(--dsw-alias-state-success-primary)'
                        : (failed ? 'var(--dsw-alias-state-error-primary)' : 'var(--dsw-alias-border-l1)'))),
                    background: done
                      ? 'var(--dsw-alias-state-success-tertiary)'
                      : (failed ? 'var(--dsw-alias-state-error-tertiary, var(--dsw-alias-file-diff-deleted-bg))' : 'var(--dsw-alias-bg-base)'),
                    color: active
                      ? 'var(--dsw-alias-toast-action)'
                      : (done ? 'var(--dsw-alias-label-primary)' : 'var(--dsw-alias-label-secondary)'),
                    fontWeight: active ? 600 : 500,
                  },
                }, `${done ? '✓ ' : (active ? '▸ ' : (failed ? '✕ ' : ''))}${idx + 1}. ${st.label}`)
              }))
            : null,
          (livePush.running || livePush.ok === false) && Array.isArray(livePush.recent) && livePush.recent.length
            ? h('div', {
              style: {
                ...S.code, padding: '6px 8px', fontSize: '11px', lineHeight: '16px',
                maxHeight: '96px', overflowY: 'auto',
              },
            }, livePush.recent.join('\n'))
            : null,
          livePush.finishedAt
            ? h('div', { style: S.footnote },
              M(`完成时间：${new Date(livePush.finishedAt).toLocaleTimeString(localeNow(), { hour12: false })}`,
                `Finished at: ${new Date(livePush.finishedAt).toLocaleTimeString(localeNow(), { hour12: false })}`)
              + (livePush.log ? ` · ${livePush.log}` : ''))
            : (livePush.log
              ? h('div', { style: S.footnote }, M(`日志：${livePush.log}`, `Log: ${livePush.log}`))
              : null),
          )
          : null,
        initMode
          ? h('div', { style: { ...S.hint, color: 'var(--dsw-alias-state-warn-primary)' } },
            M(
              '本机仓库和云端仓库都还是空的：点「初始化推送（不关 DSH）」会直接在后台抓配置并上传；若需先让内存状态完全落盘，也可选「初始化推送（会关闭 DSH）」。这时没有东西可拉，拉取按钮是灰的。',
              'Both the local repo and the cloud are empty: "Initialize push (keep DSH open)" captures and uploads in background; use "(closes DSH)" if you want in-memory state flushed first. Pull stays disabled until content exists.',
            ))
          : null,
        (!pushAllowed || !canPullNow)
          ? h('div', { style: { ...S.hint, color: 'var(--dsw-alias-state-warn-primary)' } },
            !pushAllowed && !initMode
              ? (repo.empty || repo.remoteEmpty === false
                ? M(
                  '本机仓库还是空目录、云端已有内容：先「立即拉取」把云端仓库拉下来，之后才能推送。',
                  'The local repo is empty while the cloud has content: run Pull first; push unlocks after that.',
                )
                : M(
                  '本机仓库不可用：先在「本机仓库」卡里设好路径，才能推送。',
                  'The local repo is unusable: set the path in the Local repo card before pushing.',
                ))
              : null)
          : null,
        msg ? h('div', { style: S.hint }, msg) : null,
        err ? h('div', { style: { ...S.hint, color: 'var(--dsw-alias-state-error-primary)' } }, err) : null,
        noticesBlock(auto.lastResult && auto.lastResult.notices),
      )
    }

    /**
     * 未同步文件常驻区块：只在上次同步确实有文件没同步成时出现。
     * 用常驻而不是 toast，是因为「跳过一个大文件」不会造成失败提示，
     * 只弹一次 5 秒等于没告诉人；面板这块一直挂着，直到下一次同步清掉。
     */
    function noticesBlock(notices) {
      if (!notices || !notices.total) return null
      const kindLabel = (k) => ({
        'plugin-missing': M('插件没装', 'Plugin missing'),
        'unreadable': M('被占用/无权限读', 'Locked / unreadable'),
        'context-state': M('缺压缩状态', 'No compaction state'),
        'too-large': M('超过单文件上限', 'Over size cap'),
        history: M('历史里的超限文件', 'Oversized in history'),
        failed: M('失败', 'Failed'),
        skipped: M('跳过', 'Skipped'),
      }[k] || k)
      const rows = (notices.items || []).map((it, i) => h('div', {
        key: `notice-${i}`,
        style: { display: 'flex', gap: '6px', alignItems: 'baseline', fontSize: '11.5px', lineHeight: '18px' },
      },
      h('span', { style: { color: 'var(--dsw-alias-state-warn-primary)', whiteSpace: 'nowrap' } }, `[${kindLabel(it.kind)}]`),
      h('span', { style: { wordBreak: 'break-all', color: 'var(--dsw-alias-label-primary)' } }, it.path),
      it.bytes ? h('span', { style: { color: 'var(--dsw-alias-label-tertiary)', whiteSpace: 'nowrap' } }, `${(it.bytes / 1048576).toFixed(1)} MB`) : null,
      ))
      const parts = []
      if (notices.byKind) {
        if (notices.byKind['too-large']) parts.push(M(`${notices.byKind['too-large']} 个超过单文件上限`, `${notices.byKind['too-large']} over the size cap`))
        if (notices.byKind.history) parts.push(M(`${notices.byKind.history} 个在历史提交里`, `${notices.byKind.history} already in history`))
        if (notices.byKind.failed) parts.push(M(`${notices.byKind.failed} 个失败`, `${notices.byKind.failed} failed`))
        if (notices.byKind.skipped) parts.push(M(`${notices.byKind.skipped} 个被跳过`, `${notices.byKind.skipped} skipped`))
        if (notices.byKind['plugin-missing']) parts.push(M(`${notices.byKind['plugin-missing']} 个插件没装`, `${notices.byKind['plugin-missing']} plugin(s) missing`))
        if (notices.byKind['context-state']) parts.push(M(`${notices.byKind['context-state']} 个会话缺压缩状态`, `${notices.byKind['context-state']} session(s) without compaction state`))
      }
      return h('div', {
        style: {
          marginTop: '6px', padding: '8px 10px', borderRadius: '6px',
          border: '1px solid var(--dsw-alias-state-warn-primary)',
          background: 'color-mix(in srgb, var(--dsw-alias-state-warn-primary) 8%, transparent)',
        },
      },
      // 标题按「实际是哪类问题」说人话：插件没装/缺压缩状态不是「文件没同步」，
      // 混在一起会让人以为磁盘上少了东西。
      (() => {
        const fileish = (notices.byKind && (notices.byKind['too-large'] || notices.byKind.history || notices.byKind.failed || notices.byKind.skipped)) || 0
        const pluginN = (notices.byKind && notices.byKind['plugin-missing']) || 0
        const stateN = (notices.byKind && notices.byKind['context-state']) || 0
        const headline = fileish
          ? M(`上次同步有 ${notices.total} 项没处理完${parts.length ? `（${parts.join('、')}）` : ''}`,
              `Last sync left ${notices.total} item(s) unresolved${parts.length ? ` (${parts.join(', ')})` : ''}`)
          : (pluginN || stateN)
            ? M(`上次同步后有 ${notices.total} 项需要处理${parts.length ? `（${parts.join('、')}）` : ''}`,
                `After the last sync ${notices.total} item(s) need attention${parts.length ? ` (${parts.join(', ')})` : ''}`)
            : M(`上次同步有 ${notices.total} 项没处理完`, `Last sync left ${notices.total} item(s) unresolved`)
        return h('div', { style: { fontSize: '12px', fontWeight: 600, color: 'var(--dsw-alias-state-warn-primary)' } }, headline)
      })(),
      h('div', { style: { ...S.footnote, marginTop: '3px' } },
        M('文件类的仍在本机磁盘上，只是没进仓库；插件类要先装好再拉一次。',
          'File items are still on this machine, just not in the repo; the next sync re-checks them. Plugin items need an install here first, then pull again.')),
      (notices.byKind && notices.byKind['plugin-missing'])
        ? h('div', { style: { ...S.footnote, marginTop: '3px', color: 'var(--dsw-alias-state-warn-primary)' } },
          M('插件没装：拉取不装依赖。先在 profile 目录执行 pnpm install（或去掉 -SkipInstall 重跑 apply.ps1），装好后再拉一次。',
            'Missing plugins: pulling only restores config, it does not install dependencies. Run pnpm install in the profile dir first (or re-run apply.ps1 without -SkipInstall), then pull again.'))
        : null,
      (notices.byKind && notices.byKind['context-state'])
        ? h('div', { style: { ...S.footnote, marginTop: '3px', color: 'var(--dsw-alias-state-warn-primary)' } },
          M('会话缺压缩状态：这些会话在本机可能报上下文超长。在主力机重新推送一次（会带上压缩状态），或设 BILLION_CONTEXT_PLUGIN=0 让原生压缩兜底。',
            'Missing compaction state: billion-context blocks were not synced, so those sessions may hit a context-overflow error here. Push again from the main machine, or set BILLION_CONTEXT_PLUGIN=0 here to fall back to DSH native compaction.'))
        : null,
      h('div', { style: { marginTop: '4px' } }, rows),
      notices.truncated
        ? h('div', { style: { ...S.footnote, marginTop: '3px' } },
          M(`只列前 ${rows.length} 个，完整清单：~/.dsh/sync-notices.json`,
            `Showing the first ${rows.length}; full list: ~/.dsh/sync-notices.json`))
        : null,
      notices.byKind && notices.byKind.history
        ? h('div', { style: { ...S.footnote, marginTop: '4px', color: 'var(--dsw-alias-state-warn-primary)' } },
          M('历史里的超限文件会让整次推送被拒收：换一份新仓库（本卡「初始化推送」），或用 git filter-repo 清史。',
            'Oversized files already in history make the whole push get rejected: point at a fresh empty repo (Initialize push here), or rewrite history with git filter-repo.'))
        : null,
      )
    }

    function ConfigSyncPanel() {
      const { data, err, busy, made, refresh, prepare } = useSync()
      const [note, setNote] = react.useState('')
      const [checking, setChecking] = react.useState(false)
      const [toast, setToast] = react.useState('')
      const [upd, setUpd] = react.useState(null)
      const [updBusy, setUpdBusy] = react.useState(false)
      // 0.6.47：更新源固定是 npm，「更新清单地址 / 更新令牌」两项配置撤掉，
      // 所以这里不再有编辑态与对应输入框。旧的本机设置仍留在配置文件里，不主动删。
      const [updMsg, setUpdMsg] = react.useState('')
      const [updErr, setUpdErr] = react.useState('')
      // 「本机路径」平时不占版面：只在标题行按钮被点开时才渲染；按钮本身在
      // 「根外路径 / 被覆盖的配置」两类告警下变橙并带数字（待确认路径不算告警）。
      const [showRoots, setShowRoots] = react.useState(false)
      // 待办明细展开态：按分组 id 记，点分组标题即展开/收起该组的具体名称（会话记录名 / 本机 profile 文件）
      const [pendingOpen, setPendingOpen] = react.useState({})
      // 待办卡总开关：默认展开，让具体会话记录名 / 本机 profile 一进来就可见
      const [pendingDetailOpen, setPendingDetailOpen] = react.useState(true)
      // 顶部跳转按钮的当前位置高亮：跟随滚动区里最靠上的可见分区
      const [activeSection, setActiveSection] = react.useState('overview')
      const bodyRef = react.useRef(null)
      // 定时器放 ref 里：数据每刷新一次 effect 就会重跑，若在 effect 里 return 清理函数，
      // 会把还没到点的"5 秒后消失"定时器一起清掉，提示就一直挂在屏幕上。
      const toastTimer = react.useRef(null)
      const headerRef = react.useRef(null)
      const summary = summarize(data)
      // 门禁分三条：有路径就能生成还原脚本；拉取允许「真仓库 or 空目录」；推送只允许真仓库。
      // 空目录 = 新机器还没拉过，面板只放行「拉取」，推送按钮直接禁掉（后端也会再拦一次）。
      const hasRepoPath = Boolean(data && data.repo && data.repo.path)
      // 门禁统一由后端算好（repo.pullAllowed / pushAllowed），面板只做呈现：
      //   真仓库 → 推拉都行；本机空 + 云端有内容 → 只拉；本机空 + 云端也空 → 只「初始化推送」。
      const canPull = Boolean(data && data.repo && data.repo.pullAllowed === true)
      const canPush = Boolean(data && data.repo && data.repo.pushAllowed === true)
      // 云端仓库没配 = 推送/拉取禁用（还原只动本机快照，不拦）。
      // 0.4.0：WebDAV 模式（或 auto 且已配 WebDAV）不需要 git 远端，
      // 否则选了 WebDAV 的人会被这条门禁挡住，明明能同步却说「未配置」。
      const noRemote = (() => {
        if (!data) return true
        const wd = data.webdav || {}
        if (wd.active) return false
        return !data.remote || !data.remote.configured
      })()

      // 插件版本：打开面板查一次，之后每 30 分钟复查（服务端自己也缓存，网络开销≈0）。
      // 老版本机器就是靠这一条知道云端发了新版本。
      react.useEffect(() => {
        let alive = true
        const run = async () => {
          try {
            const u = await callUpdate()
            if (alive) setUpd(u)
          } catch (e) {
            if (alive) setUpd({ ok: false, error: String((e && e.message) || e), checkedAt: Date.now() })
          }
        }
        run()
        const timer = setInterval(run, 30 * 60 * 1000)
        return () => { alive = false; clearInterval(timer) }
      }, [])

      // 滚动时找出最靠近滚动区顶部的分区，作为顶部跳转按钮的高亮目标。
      // 分区是动态的（冲突/本机路径卡可能不渲染），所以直接查 DOM 而不是维护一份 id 表。
      react.useEffect(() => {
        const body = bodyRef.current
        if (!body) return
        let raf = 0
        const update = () => {
          raf = 0
          const top = body.getBoundingClientRect().top
          const nodes = body.querySelectorAll('[id^="sync-section-"]')
          let current = ''
          for (const el of nodes) {
            if (el.getBoundingClientRect().top - top <= 28) current = el.id.slice('sync-section-'.length)
            else break
          }
          if (current) setActiveSection((prev) => (prev === current ? prev : current))
        }
        const onScroll = () => { if (!raf) raf = requestAnimationFrame(update) }
        body.addEventListener('scroll', onScroll, { passive: true })
        const t = setTimeout(update, 0) // 数据变化、DOM 重排后再算一次
        return () => { body.removeEventListener('scroll', onScroll); if (raf) cancelAnimationFrame(raf); clearTimeout(t) }
      }, [data])

      const showToast = (text) => {
        setToast(text)
        if (toastTimer.current) clearTimeout(toastTimer.current)
        toastTimer.current = setTimeout(() => setToast(''), 5000)
      }

      // 「重新检测」按钮：必须给明确反馈。状态本就是最新时数据不会变，按钮只是闪一下
      // 「检测中…」就恢复，用户会以为点了没反应；这里成功/失败都弹一条 toast。
      const doRefresh = () => refresh((failure) => {
        if (failure) {
          showToast(M(`重新检测失败：${failure}`, `Re-check failed: ${failure}`))
        } else {
          const t = new Date().toLocaleTimeString()
          showToast(M(`已重新检测，数据已是最新（${t}）`, `Re-checked, data is up to date (${t})`))
        }
      })

      // 「下载更新」= 只下载，不动插件目录（宿主 action: prepare）：
      // 下到 <DshHome>\update-staging\ 并校验 sha256。插件文件一个字节都没改，
      // 所以宿主不会重建插件树，当前这个页面不会跳走。
      const downloadUpdate = async () => {
        setUpdBusy(true)
        setUpdMsg(M('正在下载更新包（不改动插件目录，页面不会跳走）…', 'Downloading the package (the plugin directory stays untouched)…'))
        try {
          const r = await callUpdate({ action: 'prepare' })
          setUpd(r)
          const v = (r && r.prepared && r.prepared.version) || (r && r.remote && r.remote.version) || ''
          const kb = Math.round(((r && r.prepared && r.prepared.size) || 0) / 1024)
          setUpdMsg(M(`已下载 ${v}${kb ? `（${kb} KB）` : ''}，点「重启并安装」生效`, `Downloaded ${v}${kb ? ` (${kb} KB)` : ''} — click "Restart & install" to apply`))
          showToast(M(`更新包已下载（${v}），点「重启并安装」生效`, `Update package downloaded (${v}) — click "Restart & install" to apply`))
        } catch (e) {
          const msg = String((e && e.message) || e)
          setUpdMsg(M('下载失败：', 'Download failed: ') + msg)
          showToast(M('下载失败：', 'Download failed: ') + msg)
        } finally {
          setUpdBusy(false)
        }
      }

      // 「重启并安装」= 退出 DSH，退出后的脚本用已下好的本地包覆盖安装，然后自动拉起新版本。
      // 覆盖发生在 DSH 退出之后，所以不会打断你正在看的页面；全程只需这一次重启。
      const restartAndInstall = async () => {
        setUpdBusy(true)
        setUpdMsg(M('DSH 即将退出，退出后安装并自动重启…', 'DSH will exit; the package is installed afterwards and DSH relaunches…'))
        try {
          const r = await callUpdate({ action: 'install-restart' })
          // closeRequested=false 说明后端没能让客户端退出（taskkill 被拦 / app.quit 被模态框挡住），
          // 这时再喊「马上退出」就是骗人：安装要等到真的退出之后才会发生。
          if (r && r.closeRequested === false) {
            setUpdMsg(M('已排队：没能让客户端自动退出，请手动完全退出 DSH，退出后会自动安装并重启',
              'Queued: the client did not exit automatically. Quit DSH fully; the install and relaunch run afterwards.'))
            showToast(M('已排队：请手动退出 DSH（窗口 + 托盘），退出后自动安装并重启',
              'Queued: quit DSH fully (window and tray); install and relaunch run afterwards.'))
          } else {
            showToast(M('DSH 即将退出并自动安装、重启…', 'DSH will exit, install, and relaunch…'))
          }
        } catch (e) {
          const msg = String((e && e.message) || e)
          setUpdMsg(M('安装失败：', 'Install failed: ') + msg)
          showToast(M('安装失败：', 'Install failed: ') + msg)
        } finally {
          // 必须复位：退出没真的发生时（上面 closeRequested=false 就是这种），
          // 卡上 7 个按钮会全部 disabled 且本会话内没有复位入口。
          setUpdBusy(false)
        }
      }

      // 老路径遗留（install-live 装好了但没重启）：只重启，不装东西
      const restartDsh = async () => {
        setUpdBusy(true)
        try {
          await callUpdate({ action: 'restart' })
          showToast(M('DSH 即将退出并自动重启…', 'DSH will exit and relaunch…'))
        } catch (e) {
          showToast(M('重启失败：', 'Restart failed: ') + String((e && e.message) || e))
        } finally {
          setUpdBusy(false)
        }
      }

      const checkUpdateNow = async () => {
        setUpdBusy(true)
        try {
          setUpd(await callUpdate({ action: 'check' }))
        } catch (e) {
          setUpd({ ok: false, error: String((e && e.message) || e), checkedAt: Date.now() })
        } finally {
          setUpdBusy(false)
        }
      }
      // 0.6.47：更新源固定是 npm，不再有「更新清单地址 / 更新令牌」可配。
      // 旧的设置项仍留在本机配置文件里（不主动删用户填过的东西），但更新检查不读它们。
      // 需要换源时用 npm 自己的 registry 配置（.npmrc），不在插件里另开一套。

      // 打开面板就自动检查一次云端，之后每 2 分钟复查一次（只读，不改仓库、不动 profile）
      react.useEffect(() => {
        let alive = true
        const run = async () => {
          if (alive) setChecking(true)
          try {
            await callAuto({ action: 'check' })
          } catch { /* 检查失败不该挡住页面，状态行会显示失败原因 */ }
          if (alive) setChecking(false)
          // 静默刷新：这里是每 2 分钟的自动复查。用非静默的 refresh() 会把整页 busy 置真
          //（按钮周期性变灰），网络抖动时还会把「读取失败」写进页面，而 data 明明是有效的。
          if (alive && typeof refresh === 'function') refresh({ silent: true })
        }
        run()
        const timer = setInterval(run, 2 * 60 * 1000)
        return () => { alive = false; clearInterval(timer) }
      }, [])

      const lastLiveFinishedRef = react.useRef(0)

      const jumpToSection = (sidOrTarget, opts) => {
        const sid = (sidOrTarget && typeof sidOrTarget === 'object') ? sidOrTarget.section : sidOrTarget
        const options = (sidOrTarget && typeof sidOrTarget === 'object') ? sidOrTarget : opts
        if (!sid) return
        if (options && options.openRoots && !showRoots) setShowRoots(true)
        setActiveSection(sid)
        const scrollNow = () => {
          const el = document.getElementById('sync-section-' + sid)
          if (!el) return
          const body = bodyRef && bodyRef.current
          if (body && typeof body.scrollTo === 'function') {
            const top = el.getBoundingClientRect().top - body.getBoundingClientRect().top + body.scrollTop - 8
            body.scrollTo({ top: Math.max(0, top), behavior: 'smooth' })
          } else if (typeof el.scrollIntoView === 'function') {
            el.scrollIntoView({ behavior: 'smooth', block: 'start' })
          }
          try {
            if (typeof el.animate === 'function') {
              el.animate([
                { boxShadow: '0 0 0 2px var(--dsw-alias-toast-action)' },
                { boxShadow: '0 0 0 0px transparent' },
              ], { duration: 1500, easing: 'ease-out' })
            }
          } catch { }
        }
        if (options && options.openRoots && !showRoots) {
          setTimeout(scrollNow, 60)
        } else {
          scrollNow()
        }
      }

      const liveRunning = Boolean(data && data.auto && data.auto.livePush && data.auto.livePush.running)
      // 后台在线推送进行中时，每 800ms 静默轮询状态直到结束，并弹出完成/失败提示。
      // 用「自调度 setTimeout + in-flight 门闩」而不是 setInterval：/status 要跑备份枚举与本机待推送统计，
      // 推送期间经常超过 800ms，setInterval 会让请求不断叠加（失败还要退避重试，越叠越多）。
      react.useEffect(() => {
        if (!liveRunning) return undefined
        let alive = true
        let pending = false
        let timer = null
        const tick = async () => {
          if (!alive) return
          if (!pending) {
            pending = true
            try {
              if (typeof refresh === 'function') await refresh({ silent: true })
            } catch { /* 静默轮询失败不影响页面 */ } finally { pending = false }
          }
          if (alive) timer = setTimeout(tick, 800)
        }
        timer = setTimeout(tick, 800)
        return () => { alive = false; if (timer) clearTimeout(timer) }
      }, [liveRunning])

      react.useEffect(() => {
        const lp = data && data.auto && data.auto.livePush
        if (!lp || lp.running || !lp.finishedAt) return
        if (lastLiveFinishedRef.current === 0) {
          // 首次挂载时如果已经是很久以前完成的旧记录不重弹；10 秒内刚完成则弹提示
          if (Date.now() - lp.finishedAt > 10000) {
            lastLiveFinishedRef.current = lp.finishedAt
            return
          }
        }
        if (lastLiveFinishedRef.current === lp.finishedAt) return
        lastLiveFinishedRef.current = lp.finishedAt
        showToast(lp.message || (lp.ok ? M('推送完成', 'Push completed') : M('推送失败', 'Push failed')))
      }, [data])

      // 上次「退出后自动同步」的结果：15 分钟内、且没弹过，就弹 5 秒提示。
      // 判据与「启动即弹」共用 takeFreshResult（同一个 localStorage 键，不会弹两次）。
      react.useEffect(() => {
        const text = takeFreshResult(data && data.auto && data.auto.lastResult)
        if (!text) return
        setToast(text)
        if (toastTimer.current) clearTimeout(toastTimer.current)
        toastTimer.current = setTimeout(() => setToast(''), 5000)
      }, [data])

      // 云端一致性：和「一致 / 仓库与本机一致」同一个徽标样式，绿=一致、红=不一致，
      // 后面跟一句具体状态；全自动检查（挂载即查 + 每 2 分钟复查），不给手动按钮。
      const cloudLine = (() => {
        const auto = (data && data.auto) || {}
        const repo = (data && data.repo) || {}
        // 本机还没内容时后端会把 check 短路掉（不算错误），这里也先判一次，
        // 免得落到下面「lastCheckAt 有值但 lastCheckError 为空」的分支，被误显示成检查失败
        if (repo.empty || repo.phase === 'missing') {
          return repo.mode === 'await-init'
            ? { kind: 'init', text: M('本机与云端都还没有内容：初始化推送一次就能和云端比对', 'Local repo and cloud are both empty — initialize push once to compare') }
            : { kind: 'pull', text: M('本机仓库还没有内容：拉取一次就能和云端比对', 'Local repo has no content yet — pull once to compare') }
        }
        if (auto.checking || checking) return { kind: 'idle', text: M('云端检查中…', 'Checking the cloud…') }
        const drift = auto.drift
        if (drift) {
          if (drift.transport === 'webdav') {
            return { kind: 'ok', text: M(`WebDAV 已连接（云端 ${drift.files ?? 0} 项）`, `WebDAV connected (${drift.files ?? 0} item(s))`) }
          }
          const same = drift.behind === 0 && drift.ahead === 0
          if (same) return { kind: 'ok', text: M('云端已同步到最新，无需拉取', 'Cloud is up to date — nothing to pull') }
          const parts = []
          if (drift.behind > 0) parts.push(M(`落后 ${drift.behind} 个提交`, `${drift.behind} commit(s) behind`))
          if (drift.ahead > 0) parts.push(M(`领先 ${drift.ahead} 个提交`, `${drift.ahead} ahead`))
          return { kind: 'error', text: M(`云端与本机不一致：${parts.join(' · ')}`, `Cloud differs from this machine: ${parts.join(' · ')}`) }
        }
        if (auto.lastCheckAt) {
          return { kind: 'error', text: M(`云端检查失败：${auto.lastCheckError || '读不到远端'}`, `Cloud check failed: ${auto.lastCheckError || 'cannot read the remote'}`) }
        }
        return { kind: 'idle', text: M('云端检查中…', 'Checking the cloud…') }
      })()

      const cloudLabel = cloudLine.kind === 'ok' ? M('一致', 'In sync')
        : (cloudLine.kind === 'error' ? M('不一致', 'Out of sync')
          : (cloudLine.kind === 'pull' ? M('待拉取', 'To pull')
            : (cloudLine.kind === 'init' ? M('待初始化', 'To initialize') : M('检查中', 'Checking'))))

      // 插件更新卡：老版本机器进来第一眼就能看到"有新版本 x.y.z"和更新按钮；
      // 更新相关的配置（清单地址、只读令牌）也收在这张卡里，别散到「云端仓库」去。
      const updCard = (() => {
        const u = upd || {}
        const cfg = u.config || {}
        const local = (u.local && u.local.version) || '…'
        const remote = (u.remote && u.remote.version) || ''
        const has = u.hasUpdate === true
        const installed = u.installed || null
        const restartRequired = u.restartRequired === true
        // 0.3.7 主路径：包已经下到暂存目录（插件目录没动），等一次「重启并安装」
        const prepared = u.prepared || null
        const preparedReady = !!(prepared && prepared.ready)
        const preparedKb = Math.round((prepared && prepared.size ? prepared.size : 0) / 1024)
        const failed = !has && u.ok === false && !restartRequired
        // 低于 0.7.1 的版本自带坏掉的更新器（算 sha512 时 FileStream 传给 TransformBlock(byte[])，
        // PowerShell 7 找不到重载 → 退出码 7，永远装不上新版）。装新版又得靠它 —— 自举死锁。
        // 面板要把这句讲明白，并给出能真正破局的手动命令（实测 issue #16）。
        const legacyUpdater = u.legacyUpdater === true
        const kind = (restartRequired || preparedReady || has) ? 'warn' : (failed ? 'error' : 'ok')
        const notesText = (u.remote && (langIsZh() ? (u.remote.notes || u.remote.notesEn) : (u.remote.notesEn || u.remote.notes))) || ''
        // 检查失败时仅在 error 尚未带明细时补充 sourceNote，避免把各源报错打印两遍
        const badSources = (Array.isArray(u.sources) ? u.sources : []).filter((x) => x && x.ok === false)
        const errText = String(u.error || '')
        const alreadyDetailed = badSources.length > 0 && badSources.some((x) => errText.includes(x.host || x.url || ''))
        const sourceNote = (badSources.length && !alreadyDetailed)
          ? M(
            `（${badSources.map((x) => `${x.host || x.url}: ${x.error || '失败'}`).join('；')}）`,
            ` (${badSources.map((x) => `${x.host || x.url}: ${x.error || 'failed'}`).join('; ')})`,
          )
          : ''
        const legacyHint = legacyUpdater
          ? M(
            ` · 注意：${local} 这一版的更新器有已知缺陷（算不出安装包 sha512，装不上新版），要先手动升一次：`
            + `用 DSH 自带 pnpm 执行 “pnpm add -w dsh-profile-config-sync@latest”`,
            ` · Note: ${local} ships a broken updater (it cannot compute the package sha512, so it never installs a new version). `
            + `Update once by hand: run "pnpm add -w dsh-profile-config-sync@latest" with DSH's bundled pnpm`,
          )
          : ''
        const label = restartRequired
          ? M('已安装，待重启', 'Installed, restart pending')
          : (preparedReady
            ? M('已下载，待安装', 'Downloaded, install pending')
            : (has
              ? M(`有新版本 ${remote}`, `New version ${remote}`)
              : (failed ? M('检查失败', 'Check failed') : (u.checkedAt ? M('已是最新', 'Up to date') : M('检查中', 'Checking')))))
        const text = restartRequired
          ? M(
            `已装好 ${(installed && installed.version) || remote}，当前进程还是 ${local}；点「重启 DSH」后生效`,
            `Installed ${(installed && installed.version) || remote}; this process still runs ${local} — click "Restart DSH" to apply`,
          )
          : (preparedReady
            ? M(
              `已下载 ${prepared.version}${preparedKb ? `（${preparedKb} KB）` : ''} · 点「重启并安装」退出后装好并自动重开`,
              `Downloaded ${prepared.version}${preparedKb ? ` (${preparedKb} KB)` : ''} — "Restart & install" exits, installs and relaunches`,
            ) + legacyHint
            : (has
              ? M(
                `当前 ${local} → 可更新到 ${remote}${notesText ? ` · ${notesText}` : ''}`,
                `Current ${local} → can update to ${remote}${notesText ? ` · ${notesText}` : ''}`,
              ) + legacyHint
              : (failed
                ? M(`读不到 npm 上的版本信息：${u.error || '未知原因'}${sourceNote}`, `Cannot read the version info from npm: ${u.error || 'unknown reason'}${sourceNote}`)
                : (u.checkedAt ? M(`当前 ${local}，npm 上没有更新的版本`, `Current ${local}; no newer version on npm`) : M('正在读 npm 上的版本…', 'Reading the version list from npm…')))))
        return h('div', { style: S.card },
          h('div', { style: S.cardHead },
            h('div', { style: S.cardTitle }, M('插件更新', 'Plugin update')),
            h('span', { style: chipStyle(kind) }, label),
            h('div', { style: { flex: 1, minWidth: '8px' } }, null),
            h('div', { style: S.actions },
              restartRequired
                ? h('button', {
                  type: 'button', style: S.btnPrimary, disabled: updBusy,
                  onClick: restartDsh,
                }, updBusy ? M('重启中…', 'Restarting…') : M('重启 DSH', 'Restart DSH'))
                : (preparedReady
                  ? h('button', {
                    type: 'button', style: S.btnPrimary, disabled: updBusy,
                    onClick: restartAndInstall,
                  }, updBusy ? M('安装中…', 'Installing…') : M('重启并安装', 'Restart & install'))
                  : (has ? h('button', {
                    type: 'button', style: S.btnPrimary, disabled: updBusy || !u.remote,
                    onClick: downloadUpdate,
                  }, updBusy ? M('下载中…', 'Downloading…') : M(`下载更新 ${remote}`, `Download ${remote}`)) : null)),
              h('button', { type: 'button', style: S.btn, disabled: updBusy, onClick: checkUpdateNow }, M('检查更新', 'Check for updates')),
            ),
          ),
          h('div', { style: S.hint }, text),
          h('div', null,
            h(Kv, {
              k: M('更新源', 'Source'),
              v: M('npm（只查 npm，不查 GitHub）', 'npm only (GitHub is not checked)'),
            }),
            h(Kv, {
              k: M('npm 包', 'npm package'),
              v: (cfg.packageName || 'dsh-profile-config-sync'),
            }),
            h(Kv, {
              k: M('本次查询', 'Last query'),
              v: u.sourceUsed
                ? u.sourceUsed
                : M('本次检查还没读到版本信息', 'No version info reached yet'),
            }),
            u.remote && u.remote.npmTgz
              ? h(Kv, {
                k: M('下载地址', 'Download URL'),
                v: u.remote.npmTgz,
              })
              : null,
          ),
          h('div', { style: S.footnote },
            M(
              '更新只查 npm registry，不看 GitHub。下载只写 update-staging 并按 npm 给的 integrity 校验，插件目录不动；「重启并安装」在退出后覆盖安装并自动重开，失败自动回滚。',
              'Updates are checked against the npm registry only, never GitHub. The download only writes to update-staging and is verified with the integrity value npm provides; "Restart & install" overwrites after exit and relaunches, rolling back on failure.',
            )),
          updMsg ? h('div', { style: { ...S.footnote, color: 'var(--dsw-alias-state-success-primary)' } }, updMsg) : null,
          updErr ? h('div', { style: { ...S.footnote, color: 'var(--dsw-alias-state-error-primary)' } }, updErr) : null,
        )
      })()

      // 概览不再用两张 Kv 卡：压成一行指标条（5 格）+ 只在有事时才出现的「待办」。
      // 明细（Electron 版本、未解析项名字）挪到标题下的元信息行，避免正文堆字。
      const metric = (label, value, kind) => h('div', { style: S.metric },
        h('div', { style: S.metricLabel }, label),
        h('div', {
          style: {
            ...S.metricValue,
            color: kind === 'error' ? 'var(--dsw-alias-state-error-primary)'
              : (kind === 'warn' ? 'var(--dsw-alias-state-warn-primary)' : 'var(--dsw-alias-label-primary)'),
          },
        }, value),
      )
      const versionText = !data ? '…'
        : `${data.version.local || '?'} / ${data.version.contract || '?'}`
      const metrics = h('div', { style: S.strip },
        metric(M('本机 / 契约', 'App / contract'), versionText,
          data && data.version.local && data.version.contract && !data.version.match ? 'warn' : 'ok'),
        metric('bundle',
          !data ? '…' : (data.bundles.unresolved.length
            ? M(`缺 ${data.bundles.unresolved.length} / ${data.bundles.total}`, `${data.bundles.unresolved.length} missing / ${data.bundles.total}`)
            : M(`全部可解析 ${data.bundles.total}`, `all ${data.bundles.total} resolvable`)),
          data && data.bundles.unresolved.length ? 'error' : 'ok'),
        metric(M('依赖', 'Dependencies'),
          !data ? '…' : (data.deps.missing.length
            ? M(`缺 ${data.deps.missing.length} / ${data.deps.total}`, `${data.deps.missing.length} missing / ${data.deps.total}`)
            : M(`齐全 ${data.deps.total}`, `all ${data.deps.total} present`)),
          data && data.deps.missing.length ? 'error' : 'ok'),
        metric(M('备份快照', 'Snapshots'),
          !data ? '…' : (data.backup && data.backup.count ? M(`${data.backup.count} 份`, `${data.backup.count}`) : M('还没有', 'none')),
          data && data.backup && data.backup.count ? 'ok' : 'warn'),
        metric(M('上次同步', 'Last sync'), (() => {
          const local = data && data.local
          if (!local || !local.known) return M('从未', 'never')
          const when = local.lastSyncAt ? new Date(local.lastSyncAt) : null
          const base = when
            ? `${when.getMonth() + 1}/${when.getDate()} ${String(when.getHours()).padStart(2, '0')}:${String(when.getMinutes()).padStart(2, '0')}`
            : '?'
          return local.pending > 0 ? M(`${base}（+${local.pending}）`, `${base} (+${local.pending})`) : base
        })(), data && data.local && data.local.pending > 0 ? 'warn' : 'ok'),
      )
      // 待办：按「同步内容」分组列出待推送项，点分组展开看具体名称（会话记录名 / 本机 profile 文件）
      const localBlock = data && data.local && data.local.known ? (() => {
        const local = data.local
        const when = local.lastSyncAt ? new Date(local.lastSyncAt).toLocaleString(localeNow(), { hour12: false }) : '?'
        const groups = Array.isArray(local.groups) ? local.groups : []
        const meta = h('div', { style: S.footnote }, M(
          `上次同步 ${when} · ${local.pending > 0 ? `有 ${local.pending} 个文件待推送` : '没有新写入'}${local.mode ? `（${local.mode}）` : ''}`,
          `Last sync ${when} · ${local.pending > 0 ? `${local.pending} file(s) to push` : 'nothing new'}${local.mode ? ` (${local.mode})` : ''}`,
        ))
        // 每组一行：分组名 + 数量 + 展开箭头；展开后列出该组的具体名称
        const groupRows = groups.length
          ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px' } }, groups.map((g, i) => {
            const open = pendingOpen[g.id] === true
            const items = Array.isArray(g.items) ? g.items : []
            const canExpand = items.length > 0
            return h('div', { key: g.id || i, style: { display: 'flex', flexDirection: 'column', gap: '2px' } },
              h('div', {
                style: { display: 'flex', alignItems: 'center', gap: '6px', cursor: canExpand ? 'pointer' : 'default', borderRadius: '6px', padding: '2px 4px' },
                title: canExpand ? (open ? M('点击收起明细', 'Click to collapse') : M('点击展开明细', 'Click to expand')) : undefined,
                onClick: canExpand ? () => setPendingOpen((prev) => ({ ...prev, [g.id]: !open })) : undefined,
              },
                h('span', { style: { flexShrink: 0, width: '10px', fontSize: '11px', color: 'var(--dsw-alias-label-tertiary)' } }, canExpand ? (open ? '▾' : '▸') : ''),
                h('span', { style: { ...S.chip, background: 'var(--dsw-alias-fill-l1, var(--dsw-alias-border-l1))' } }, langIsZh() ? g.zh : g.en),
                h('span', { style: { ...S.footnote, color: 'var(--dsw-alias-label-tertiary)' } }, `×${g.count}`),
              ),
              open && canExpand
                ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px', padding: '2px 0 2px 20px' } },
                  items.map((name, j) => h('div', {
                    key: j,
                    style: { ...S.footnote, fontFamily: 'Consolas, ui-monospace, monospace', wordBreak: 'break-all' },
                  }, name)),
                  g.count > items.length
                    ? h('div', { style: { ...S.footnote, opacity: 0.7 } }, M(`还有 ${g.count - items.length} 项未列出`, `${g.count - items.length} more not listed`))
                    : null,
                )
                : null,
            )
          }))
          : null
        return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px' } }, meta, groupRows)
      })() : null

      const overview = h('div', { style: { gridColumn: '1 / -1', display: 'flex', flexDirection: 'column', gap: '8px' } },
        metrics,
        (localBlock || (data && Array.isArray(data.advice) && data.advice.length))
          ? h('div', { style: { ...S.card, gap: '6px', padding: '10px 13px' } },
            h('div', { style: S.cardHead },
              h('div', { style: S.cardTitle }, M('待办', 'To-do')),
              localBlock
                ? h('button', {
                  type: 'button',
                  style: { marginLeft: 'auto', fontSize: '11px', lineHeight: '16px', padding: '1px 8px', borderRadius: '6px', cursor: 'pointer', border: '1px solid var(--dsw-alias-border-l2)', background: 'var(--dsw-alias-bg-base)', color: 'var(--dsw-alias-label-secondary)' },
                  title: pendingDetailOpen ? M('收起待办明细', 'Collapse details') : M('展开待办明细', 'Expand details'),
                  onClick: () => setPendingDetailOpen((v) => !v),
                }, pendingDetailOpen ? M('收起', 'Collapse') : M('展开', 'Expand'))
                : null,
            ),
            pendingDetailOpen ? localBlock : (localBlock ? h('div', { style: S.footnote },
              h('span', null, M(
                `${data.local.pending > 0 ? `有 ${data.local.pending} 个文件待推送` : '没有新写入'} · 点「展开」看具体会话记录与本机 profile`,
                `${data.local.pending > 0 ? `${data.local.pending} file(s) to push` : 'nothing new'} · click Expand for session names and local profile`,
              )),
              data.local.pending > 0
                ? h('button', {
                  type: 'button',
                  style: S.anchorBtn,
                  onClick: () => jumpToSection('automation'),
                }, M('前往立即推送 →', 'Go to push →'))
                : null,
            ) : null),
            data && Array.isArray(data.advice) && data.advice.length ? h(Advice, { items: data.advice, data, onNavigate: jumpToSection }) : null)
          : null,
      )

      // 仓库路径可配：默认只读展示，点「修改」才编辑；没配过就强制停在编辑态（见 RepoCard）
      const repoCard = data ? h(RepoCard, { data, onSaved: refresh }) : h('div', { style: S.card },
        h('div', { style: S.cardTitle }, M('本机仓库', 'Local repo')),
        h(Kv, { k: M('仓库路径', 'Repo path'), v: '…' }),
      )

      const actionCard = h('div', { style: S.card },
        h('div', { style: S.cardHead },
          h('div', { style: S.cardTitle }, M('生成退出后执行的脚本', 'Generate post-exit scripts')),
        ),
        h('div', { style: { ...S.kvRow, alignItems: 'center' } },
          h('div', { style: S.kvKey }, M('提交说明', 'Commit note')),
          h('input', {
            type: 'text',
            style: S.input,
            value: note,
            placeholder: M('可选：这次改了什么（写进提交信息，时间自动附上）', 'Optional: what changed (written into the push commit message; the timestamp is added automatically)'),
            spellCheck: false,
            onChange: (e) => setNote(e.target.value),
          }),
        ),
        h('div', { style: S.footnote },
          data && data.backup && data.backup.latest
            ? M(
              `还原快照：${data.backup.latest}（${data.backup.count} 份中的最新）`,
              `Restore snapshot: ${data.backup.latest} (newest of ${data.backup.count})`,
            )
            : M('还原快照：还没有备份快照（需先拉取，或指定 -FromCommit）', 'Restore snapshot: no backups yet (restore has nothing to fall back to — pull first, or pass -FromCommit)')),
        data && data.repo && !data.repo.exists && !data.repo.empty
          ? h('div', { style: { ...S.footnote, color: 'var(--dsw-alias-state-error-primary)' } },
            M('仓库路径未配置：先在本机仓库卡里设好',
              'Repo path is not set: configure it in the Local repo card, otherwise scripts cannot be generated.'))
          : null,
        data && data.repo && (data.repo.phase === 'empty' || data.repo.phase === 'missing')
          ? h('div', { style: { ...S.footnote, color: 'var(--dsw-alias-state-warn-primary)' } },
            data.repo.mode === 'await-init'
              ? M('本机与云端都空：只生成「推送」（会初始化仓库），没有东西可拉',
                'Both the local repo and the cloud are empty: only Push can be generated (push initializes the repo and writes the skeleton); there is nothing to pull.')
              : M('本机仓库是空的：只生成「拉取」，拉完才能推送',
                'The local repo has no content yet: only Pull (plus Restore) can be generated now. Pull brings the whole cloud repo into this path; push unlocks after that.'))
          : null,
        data && !(data.webdav && data.webdav.active) && data.remote && !data.remote.configured
          ? h('div', { style: { ...S.footnote, color: 'var(--dsw-alias-state-error-primary)' } },
            M('远端地址未配置：只能生成还原',
              'Cloud remote not set: push/pull unavailable (restore still works).'))
          : null,
        data && data.repo && data.repo.ahead > 0
          ? h('div', { style: { ...S.footnote, color: 'var(--dsw-alias-state-warn-primary)' } },
            M(`本机领先远端 ${data.repo.ahead} 个提交：改动要推送才入库；拉取会用仓库版本覆盖本机配置。`,
              `${data.repo.ahead} local commit(s) not pushed: pushing publishes them, pulling overwrites local config.`))
          : null,
        h('div', { style: S.actions },
          h('button', { type: 'button', style: S.btnPrimary, disabled: busy || (!canPull && !canPush) || noRemote, onClick: () => prepare('all', note) },
            canPush && canPull ? M('一键生成 推送 / 拉取 / 还原', 'Generate push / pull / restore')
              : (canPush ? M('一键生成 推送 / 还原', 'Generate push / restore') : M('一键生成 拉取 / 还原', 'Generate pull / restore'))),
          h('button', { type: 'button', style: S.btn, disabled: busy || !canPush || noRemote, onClick: () => prepare('push', note) }, M('只生成推送', 'Push only')),
          h('button', { type: 'button', style: S.btn, disabled: busy || !canPull || noRemote, onClick: () => prepare('pull') }, M('只生成拉取', 'Pull only')),
          h('button', { type: 'button', style: S.btn, disabled: busy || !hasRepoPath, onClick: () => prepare('restore') }, M('只生成还原', 'Restore only')),
        ),
        h(MadeNote, { made }),
        h('div', { style: S.footnote },
          M('推送 / 拉取要等 DSH 完全退出后跑：生成脚本 → 退出 → 双击。',
            'Push/pull must run after DSH fully exits: generate, quit, then double-click.')),
      )

      const workspaceViewCard = h(WorkspaceViewCard, {})
      const cloudCard = data ? h(CloudTargetCard, { data, onSaved: refresh }) : null
      const autoCard = data ? h(AutoCard, { data, onSaved: refresh }) : null
      const platformCard = h(PlatformCard, { data })
      const promptMergeCard = h(PromptMergeCard, { onSaved: refresh })
      // 「还原备份」自己拿 status 里的 backup 段（快照列表），改动后让父层 refresh 重新读
      const restoreCard = data ? h(RestoreCard, { data, onSaved: refresh }) : null
      // 「同步内容」卡自己拉 /config-sync/scope，不依赖 status（status 读的是仓库与本机，跟勾选无关）
      const scopeCard = h(ScopeCard, {})
      const extraCard = h(ExtraCard, {})
      // 「本机路径」与「问题反馈」自己持有数据（roots 文件是本机私有，feedback 在仓库里）
      // 这一区平时不进页面：只有标题行的按钮被点开才渲染。
      // 三类都算告警（待确认路径 / 根外绝对路径 / 被覆盖的配置），数量挂在按钮上。
      const lpAlert = (data && data.localPaths && data.localPaths.alert) || 0
      const rootsCard = showRoots ? h(RootsCard, { onRootsSaved: refresh }) : null
      const feedbackCard = h(FeedbackCard, {})
      // 冲突卡只在真有清单时才出现：没冲突就不占版面
      const conflictCard = data && data.conflicts && data.conflicts.exists
        ? h(ConflictCard, { data, onSaved: refresh })
        : null

      return h('div', { style: S.page },
        // 页头在滚动区之外：内容滚不到它上面，区标签跳转后的标题也只出现在它下面
        h('div', { style: S.pageHeaderWrap },
          h('div', { style: S.pageHeaderInner },
            h('div', { ref: headerRef, style: S.pageHeader },
            h('div', { style: S.pageHeaderMain },
              h('div', { style: S.pageTitleRow },
                h('div', { style: S.pageTitle }, M('配置备份与同步', 'Config Backup & Sync')),
                h('div', { style: S.badgeGroup },
                  h('span', { style: S.badgeKey }, M('本机', 'local')),
                  h('span', { style: chipStyle(summary.kind) }, chipLabel(summary.kind)),
                ),
                // 云端状态：跟左边同一个徽标样式（绿=一致、红=不一致），挂载即查 + 每 2 分钟复查
                h('div', { style: S.badgeGroup },
                  h('span', { style: S.badgeKey }, M('云端', 'cloud')),
                  h('span', { style: chipStyle(cloudLine.kind) }, cloudLabel),
                ),
              ),
              // 一行元信息：版本与仓库位置。状态说明交给上面的徽标和下面的指标条，这里不再重复。
              // 仓库位置只在真有 git 分支时才写 branch @ head；WebDAV 模式退化成写传输方式，
              // 免得出现「app x / Electron y · ? @ ?」这种看着像坏掉的尾巴。
              h('div', { style: S.meta },
                data ? [
                  h('span', { key: 'app' }, `app ${data.version.local || '?'} / Electron ${data.version.electron || '?'}`),
                  (() => {
                    const label = data.repo && data.repo.exists
                      ? (data.repo.branch || data.repo.head
                        ? `${data.repo.branch || '?'} @ ${(data.repo.head || '').split(' ')[0] || '?'}`
                        : (data.webdav && data.webdav.active ? 'WebDAV' : ''))
                      : ''
                    return label
                      ? [
                        h('span', { key: 's2', style: S.metaSep }, '·'),
                        h('span', { key: 'repo' }, label),
                      ]
                      : null
                  })(),
                ] : h('span', null, summary.text),
              ),
              h('div', { style: S.pageLead },
                M('多端配置备份、同步与还原：本机 → 仓库 → 云端 → 另一台机器。改完立即生效；写回与还原在退出客户端后执行。',
                  'Multi-device backup, sync and restore: this machine → repo → cloud → another machine. Edits apply at once; write-back and restore run after the client quits.')),
            ),
            h('div', { style: S.headerActions },
              // 「本机路径」区唯一的入口：平时普通按钮，只有根外路径/被覆盖这两类告警才变橙并带数字
              h('button', {
                type: 'button',
                style: (!showRoots && lpAlert > 0)
                  ? { ...S.btn, color: 'var(--dsw-alias-state-warn-primary)', borderColor: 'var(--dsw-alias-state-warn-primary)' }
                  : S.btn,
                title: (!showRoots && lpAlert > 0)
                  ? M('本机路径有告警（根外路径 / 被覆盖的配置）', 'Local paths need attention (outside-root paths / overwritten configs)')
                  : M('查看本机路径与占位符的对照', 'Show local paths and their placeholders'),
                onClick: () => setShowRoots((v) => !v),
              },
                showRoots
                  ? M('收起本机路径', 'Hide local paths')
                  : (lpAlert > 0
                    ? M(`本机路径 · ${lpAlert} 项告警`, `Local paths · ${lpAlert} alert(s)`)
                    : M('本机路径', 'Local paths'))),
              h('button', { type: 'button', style: S.btn, disabled: busy, onClick: doRefresh },
                busy ? M('检测中…', 'Checking…') : M('重新检测', 'Re-check')),
            ),
            h('div', { style: { display: 'flex', gap: '4px', flexWrap: 'wrap', width: '100%', borderTop: '1px solid var(--dsw-alias-border-l1)', paddingTop: '8px' } },
              [
                ['overview', M('概览', 'Overview')],
                ...(conflictCard ? [['conflict', M('同步冲突', 'Sync conflicts')]] : []),
                ...(showRoots ? [['roots', M('本机路径', 'Local paths')]] : []),
                ['targets', M('同步目标', 'Targets')],
                ['platform', M('跨端状态', 'Platform')],
                ['automation', M('自动化', 'Automation')],
                ['actions', M('生成脚本', 'Scripts')],
                ['restore', M('还原备份', 'Restore')],
                ['scope', M('同步内容', 'Content')],
                ['extra', M('插件数据', 'Plugin data')],
                ['workspace', M('工作区显示', 'Workspaces')],
                ['feedback', M('问题反馈', 'Feedback')],
              ].map((pair) => {
                const sid = pair[0], label = pair[1]
                // 当前所处的分区：主色底 + 主色字，和概览区标题竖条同一套视觉锚点
                const active = activeSection === sid
                return h('button', {
                  key: sid, type: 'button',
                  style: {
                    fontSize: '12px', lineHeight: '18px', padding: '3px 10px', borderRadius: '6px', cursor: 'pointer',
                    border: '1px solid ' + (active ? 'var(--dsw-alias-toast-action)' : 'transparent'),
                    background: active ? 'var(--dsw-alias-toast-action)' : 'transparent',
                    color: active ? 'var(--dsw-alias-label-primary-foreground, var(--dsw-alias-label-primary))' : 'var(--dsw-alias-label-secondary)',
                    fontWeight: active ? 600 : 400,
                  },
                  title: active ? M('当前所在区', 'Current section') : M('跳转到此区', 'Jump to section'),
                  onClick: () => jumpToSection(sid),
                }, label)
              }),
            ),
          ),
        ),
        ),
        h('div', { ref: bodyRef, style: S.pageBody },
          h('div', { style: S.pageInner },
          toast
            ? h('div', {
              style: {
                position: 'fixed', left: '50%', top: '24px', transform: 'translateX(-50%)', zIndex: 9999,
                padding: '10px 16px', borderRadius: '8px', fontSize: '13px', lineHeight: 1.5,
                maxWidth: '70vw', wordBreak: 'break-all',
                background: 'var(--dsw-alias-settings-card-fill)',
                color: 'var(--dsw-alias-label-primary)',
                border: '1px solid var(--dsw-alias-border-l2)',
                boxShadow: '0 6px 18px var(--dsw-alias-border-l2)',
              },
            }, toast)
            : null,
          err ? h('div', { style: { ...S.hint, color: 'var(--dsw-alias-state-error-primary)' } }, M(`读取失败：${err}`, `Read failed: ${err}`)) : null,
          // 按内容分区：状态在上、配置居中、动作在下；每区内部网格并排（宽屏两列）
          Section(M('概览', 'Overview'), M('版本、依赖、快照与待办一眼看完', 'Versions, dependencies, snapshots and to-do at a glance'), [overview], 'overview'),
          conflictCard
            ? Section(M('同步冲突', 'Sync conflicts'), M('这些文件挡住了拉取：逐项选完保存，再点「立即拉取」', 'These files block the pull: pick per file, save, then pull'), [conflictCard], 'conflict')
            : null,
          Section(M('本机路径', 'Local paths'), M('每台机器确认一次即可：仓库里用占位符，落地时按这里展开', 'Confirm once per machine: the repo stores placeholders, expanded with these paths'), [rootsCard], 'roots'),
          Section(M('同步目标', 'Sync targets'), M('本机仓库、同步方式（Git / WebDAV）与云端目标统一在这里设置', 'Local repo, sync transport (Git / WebDAV), and cloud target settings'), [repoCard, cloudCard].filter(Boolean), 'targets'),
          Section(M('跨端状态', 'Cross-platform'), M('本机平台、仓库契约来自哪个平台与已登记机器', 'Local platform, which platform the contract came from, and registered machines'), [platformCard, promptMergeCard].filter(Boolean), 'platform'),
          Section(M('自动化与插件更新', 'Automation & plugin update'), M('退出后自动做什么、插件自己怎么升级', 'What runs automatically after exit, and how the plugin upgrades'), [autoCard, updCard].filter(Boolean), 'automation'),
          Section(M('退出后执行', 'After exit'), M('生成脚本 → 退出客户端后跑一遍', 'Generate the script → it runs after the client quits'), [actionCard], 'actions'),
          Section(M('还原备份', 'Restore backup'), M('点快照 → 确认差异 → 排队还原（退出客户端后执行）', 'Pick a snapshot → confirm the diff → queued restore (runs after the client quits)'), [restoreCard].filter(Boolean), 'restore'),
          Section(M('同步内容', 'Sync content'), M('十二组内容，默认全勾；必需组锁定', 'Twelve groups, all checked; required groups are locked'), [scopeCard], 'scope'),
          Section(M('插件数据与额外路径', 'Plugin data & extra paths'), M('插件自己的配置与数据：默认自动收，可改排除名单与体积上限', 'A plugin\'s own config and data: collected automatically, with editable exclusions and a size cap'), [extraCard], 'extra'),
          // 需求4：工作区显示卡片移到「问题反馈」前
          Section(M('工作区显示', 'Workspace visibility'), M('点工作区展开会话，点「修改」后才可切换状态；工作区与会话独立操作', 'Click a workspace to expand; click Edit to change states; workspaces and sections are independent'), [workspaceViewCard], 'workspace'),
          // 反馈放在最后一区
          Section(M('问题反馈', 'Feedback'), M('提交即建 GitHub Issue，跨机器共用；离线先排队', 'Each report becomes a GitHub Issue, shared across machines; offline reports queue locally'), [feedbackCard], 'feedback'),
          ),
        ),
      )
    }

    /**
     * 本机路径确认卡。
     * 仓库里存的配置不写死盘符：{{APP_ROOT}} / {{DSH_HOME}} / {{WORKSPACE_HOME}} / {{ROOT:<key>}}，
     * 落地前要换成这台机器的真实路径。以前只靠脚本自动探测，换机器就猜；现在探测值先填好给你改，
     * 确认过的存进 <dshHome>\config-sync-roots.json，下次不再问。
     */
    function RootsCard(props) {
      const [data, setData] = react.useState(null)
      const [busy, setBusy] = react.useState(false)
      const [err, setErr] = react.useState('')
      const [msg, setMsg] = react.useState('')
      const [editing, setEditing] = react.useState(false)
      const [draft, setDraft] = react.useState(null)
      const [newKey, setNewKey] = react.useState('')
      const [newPath, setNewPath] = react.useState('')

      const snap = (r) => ({
        appRoot: (r && r.roots && r.roots.appRoot) || '',
        dshHome: (r && r.roots && r.roots.dshHome) || '',
        workspaceHome: (r && r.roots && r.roots.workspaceHome) || '',
        custom: { ...((r && r.roots && r.roots.custom) || {}) },
      })

      const load = async () => {
        setBusy(true); setErr(''); setMsg('')
        try {
          const r = await callRoots()
          setData(r)
          const next = snap(r)
          // 两件事一起判：
          // ① 编辑态下不用服务端值覆盖未保存的草稿（手填的路径会无声消失）；
          // ② 一个根都没探测到（forced：没路径就先填）时也要把空草稿灌进去，
          //    否则输入框永远不出现、保存按钮恒 disabled，「首次填根」直接成死局。
          const noRoots = !(next.appRoot || next.dshHome || next.workspaceHome)
          if (!draft && (editing || noRoots)) setDraft(next)
        } catch (e) {
          setErr(String((e && e.message) || e))
        } finally { setBusy(false) }
      }
      react.useEffect(() => { load() }, [])

      // 只读优先：进卡先只看不改，点「修改」才解锁；没探测到任何根时强制停在编辑态
      const detected = snap(data)
      const forced = !!data && !(detected.appRoot || detected.dshHome || detected.workspaceHome)
      const isEditing = editing || forced

      const startEdit = () => { setDraft(snap(data)); setErr(''); setMsg(''); setEditing(true) }
      const cancelEdit = () => { setEditing(false); setDraft(null); setNewKey(''); setNewPath(''); setErr(''); setMsg('') }
      const setField = (k, v) => setDraft((f) => ({ ...(f || {}), [k]: v }))
      const setCustom = (k, v) => setDraft((f) => ({ ...(f || {}), custom: { ...((f && f.custom) || {}), [k]: v } }))
      const delCustom = (k) => setDraft((f) => {
        const c = { ...((f && f.custom) || {}) }
        delete c[k]
        return { ...(f || {}), custom: c }
      })
      const addCustom = () => {
        const k = newKey.trim()
        const p = newPath.trim()
        if (!k || !p) return
        setDraft((f) => ({ ...(f || {}), custom: { ...((f && f.custom) || {}), [k]: p } }))
        setNewKey(''); setNewPath('')
      }
      const save = async () => {
        if (!draft) return
        setBusy(true); setErr(''); setMsg('')
        try {
          const r = await callRoots({ roots: draft })
          setMsg([r.note, ...((r.warns || []).map((w) => `⚠ ${w}`))].filter(Boolean).join(' '))
          setEditing(false)
          setDraft(null)
          await load()
          if (props && typeof props.onRootsSaved === 'function') props.onRootsSaved()
        } catch (e) {
          setErr(String((e && e.message) || e))
        } finally { setBusy(false) }
      }

      /**
       * 采纳一条推荐目录：记进本机自选目录（下次推送起这些路径变成占位符，对方机器拉取时换回自己的值）。
       * 不需要先进编辑态——一次点一个，写完就重新读，面板上那一行立刻变成「已采纳」。
       */
      const adoptAbsolute = async (it) => {
        if (!data || busy || !it || !it.suggest) return
        setBusy(true); setErr(''); setMsg('')
        try {
          const rootsNow = data.roots || {}
          const custom = { ...((rootsNow.custom) || {}) }
          const base = String(it.suggestKey || 'dir')
          let key = base
          let n = 2
          while (Object.keys(custom).some((k) => k.toLowerCase() === key.toLowerCase())) { key = `${base}${n}`; n += 1 }
          custom[key] = it.suggest
          const r = await callRoots({ roots: { appRoot: rootsNow.appRoot, dshHome: rootsNow.dshHome, workspaceHome: rootsNow.workspaceHome, custom } })
          setMsg([r.note, ...((r.warns || []).map((w) => `⚠ ${w}`))].filter(Boolean).join(' '))
          await load()
          if (props && typeof props.onRootsSaved === 'function') props.onRootsSaved()
        } catch (e) {
          setErr(String((e && e.message) || e))
        } finally { setBusy(false) }
      }

      // 这一区显不显示由父层决定（标题行那个按钮），组件自己不吞自己：
      // 以前在这里 return null，Section 收到的仍是 React 元素、照样渲染分区标题，
      // 页面上就留下一个空标题——那正是 0.3.37 要修掉的显示问题。
      const missing = (data && data.missing) || []
      const rootRows = [
        { key: 'appRoot', label: M('客户端安装目录', 'Client install root'), token: '{{APP_ROOT}}', ph: 'D:\\DeepSeekHarness' },
        { key: 'dshHome', label: M('.dsh 目录', '.dsh folder'), token: '{{DSH_HOME}}', ph: 'C:\\Users\\<user>\\.dsh' },
        { key: 'workspaceHome', label: M('工作区根', 'Workspace root'), token: '{{WORKSPACE_HOME}}', ph: 'D:\\DeepSeekHarness\\workspace' },
      ]
      const shown = isEditing ? draft : detected
      const customKeys = shown ? Object.keys(shown.custom || {}) : []
      const mono = { fontFamily: 'Consolas, ui-monospace, monospace', wordBreak: 'break-all' }

      const rootRow = (row) => h('div', { key: row.key, style: S.kvRow },
        h('div', { style: S.kvKey }, row.label),
        isEditing
          ? h('div', { style: { display: 'flex', gap: '6px', alignItems: 'center', flex: 1 } },
            h('input', {
              type: 'text', style: S.input, value: ((shown && shown[row.key]) || ''), spellCheck: false,
              placeholder: row.ph,
              onChange: (e) => setField(row.key, e.target.value),
            }),
            // 填错想退回自动探测值：一键填回，免得手抄（appRoot 尤其不该手改）
            (data && data.detected && data.detected[row.key] && data.detected[row.key] !== ((shown && shown[row.key]) || ''))
              ? h('button', {
                type: 'button', style: S.btn, disabled: busy,
                title: M('填回自动探测到的目录', 'Fill in the auto-detected folder'),
                onClick: () => setField(row.key, data.detected[row.key]),
              }, M('用探测值', 'Detected'))
              : null)
          : h('div', { style: S.kvVal },
            h('div', { style: { ...mono, color: (shown && shown[row.key]) ? 'inherit' : 'var(--dsw-alias-text-tertiary, #888)' } },
              (shown && shown[row.key]) || M('（没探测到，点「修改」填一个）', '(not detected - click Edit and fill one in)')),
            h('div', { style: S.footnote }, row.token)),
      )


      return h('div', { style: S.card },
        h('div', { style: S.cardHead },
          h('div', { style: S.cardTitle }, M('本机路径', 'Local paths')),
          h('div', { style: { flex: 1 } }, null),
          // 待确认也算告警：chip 用橙色
          missing.length
            ? h('span', { style: { ...S.chip, color: 'var(--dsw-alias-state-warn-primary)' } },
              M(`待确认 ${missing.length} 项`, `${missing.length} to confirm`))
            : (data
              ? h('span', { style: { ...S.chip, color: 'var(--dsw-alias-state-success-primary, #2e7d32)' } }, M('已确认', 'Confirmed'))
              : null),
          isEditing && forced
            ? h('div', { style: { ...S.hint, flex: 1 } }, M('没探测到路径，先填好再保存', 'Nothing detected - fill these in first'))
            : null,
          h('div', { style: S.actions },
            isEditing
              ? h(react.Fragment, null,
                h('button', { type: 'button', style: S.btnPrimary, disabled: busy || !draft, onClick: save },
                  busy ? M('保存中…', 'Saving…') : M('保存', 'Save')),
                forced ? null : h('button', { type: 'button', style: S.btn, disabled: busy, onClick: cancelEdit }, M('取消', 'Cancel')),
              )
              : h('button', { type: 'button', style: S.btn, disabled: !data || busy, onClick: startEdit }, M('修改', 'Edit')),
            h('button', { type: 'button', style: S.btn, disabled: busy, onClick: load },
              busy ? M('读取中…', 'Loading…') : M('重新读取', 'Reload')),
          ),
        ),
        // 待确认路径也算告警，块标题随徽标一起用橙色（明细列表照旧）
        missing.length
          ? h('div', { style: { ...S.panel, gap: '4px' } },
            h('div', { style: { ...S.hint, color: 'var(--dsw-alias-state-warn-primary)' } },
              M(`上次拉取有 ${missing.length} 项配置没写进去（它们引用的目录这台机器还没确认）：填好下面的路径再保存，之后重新拉取一次即可。`,
                `${missing.length} config(s) were skipped during the last pull (the folders they reference are not confirmed on this machine): fill in the paths below, save, then pull again.`)),
            missing.slice(0, 20).map((m, i) => h('div', { key: i, style: S.hint },
              `· ${m.token || '?'} — ${m.label || m.file || ''}${m.hint ? `：${m.hint}` : ''}`)))
          : null,
        shown
          ? rootRows.map(rootRow)
          : h('div', { style: S.hint }, M('读取中…', 'Loading…')),
        shown && customKeys.length
          ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
            h('div', { style: S.footnote }, M('自选目录（插件装在别处时要指定）', 'Custom folders (needed when plugins live elsewhere)')),
            customKeys.map((k) => h('div', { key: `c-${k}`, style: S.kvRow },
              h('div', { style: S.kvKey }, `ROOT:${k}`),
              isEditing
                ? h('div', { style: { display: 'flex', gap: '8px', alignItems: 'flex-start' } },
                  h('input', {
                    type: 'text', style: S.input, value: (shown.custom && shown.custom[k]) || '', spellCheck: false,
                    placeholder: M('这台机器上对应的绝对路径', 'Absolute path on this machine'),
                    onChange: (e) => setCustom(k, e.target.value),
                  }),
                  h('button', { type: 'button', style: S.btn, disabled: busy, onClick: () => delCustom(k) }, M('删除', 'Remove')),
                )
                : h('div', { style: S.kvVal },
                  h('div', { style: mono }, (shown.custom && shown.custom[k]) || M('（空）', '(empty)')),
                  h('div', { style: S.footnote }, `{{ROOT:${k}}}`)),
            )))
          : null,
        isEditing
          ? h('div', { style: S.kvRow },
            h('div', { style: S.kvKey }, M('新增目录', 'Add folder')),
            h('div', { style: { display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' } },
              h('input', {
                type: 'text', style: { ...S.input, maxWidth: '160px' }, value: newKey, spellCheck: false,
                placeholder: M('键名，如 comfyui', 'key, e.g. comfyui'),
                onChange: (e) => setNewKey(e.target.value.replace(/[^A-Za-z0-9_.-]/g, '')),
              }),
              h('input', {
                type: 'text', style: { ...S.input, maxWidth: '320px' }, value: newPath, spellCheck: false,
                placeholder: M('这台机器上的绝对路径', 'Absolute path on this machine'),
                onChange: (e) => setNewPath(e.target.value),
              }),
              h('button', { type: 'button', style: S.btn, disabled: !newKey.trim() || !newPath.trim(), onClick: addCustom }, M('添加', 'Add')),
            ))
          : null,
        data && data.detected && !isEditing
          ? h('div', { style: S.footnote },
            M(
              `自动探测：安装目录 ${data.detected.appRoot || '（没找到）'}；.dsh ${data.detected.dshHome || '?'}；工作区根 ${data.detected.workspaceHome || '（从工作区登记表推不出来）'}`,
              `Detected: app root ${data.detected.appRoot || '(not found)'}; .dsh ${data.detected.dshHome || '?'}; workspace root ${data.detected.workspaceHome || '(could not infer from the workspace registry)'}`,
            ))
          : null,
        // 跨机路径提示（0.3.43）：只有这份配置确实是另一台机器推上来的才显示。
        // 本机自己推出去的路径在本机当然都在，列出来只会让人以为出了问题。
        data && data.absolutePaths && data.absolutePaths.total && data.absolutePaths.fromOtherMachine
          ? (() => {
            const apItems = data.absolutePaths.items || [];
            const confItems = apItems.filter((it) => (it.scope || 'config') === 'config');
            const dataItems = apItems.filter((it) => it.scope === 'data');
            const rowOf = (it, i) => h('div', { key: `ap-${it.scope || 'c'}-${i}`, style: { display: 'flex', gap: '8px', alignItems: 'baseline', flexWrap: 'wrap', paddingBottom: '2px' } },
              h('div', { style: { ...S.hint, fontFamily: 'Consolas, ui-monospace, monospace', flex: '1 1 300px', wordBreak: 'break-all' } }, `· ${it.path}`),
              it.suggest
                ? h(react.Fragment, null,
                  h('div', { style: S.hint }, '→'),
                  h('div', { style: { ...S.hint, fontFamily: 'Consolas, ui-monospace, monospace', wordBreak: 'break-all' } }, it.suggest),
                  h('div', { style: S.footnote }, it.suggestNote || ''),
                  it.adopted
                    ? h('span', { style: { ...S.chip, color: 'var(--dsw-alias-state-success-primary, #2e7d32)' } }, M('已采纳', 'Accepted'))
                    : h('button', { type: 'button', style: S.btn, disabled: busy, onClick: () => adoptAbsolute(it) }, M('采纳', 'Accept')))
                : h('div', { style: S.hint }, M('本机没有等价目录：可忽略，或自己改文件里的路径', 'No equivalent folder on this machine: skip it, or edit that path by hand')))
            return h('div', { style: { ...S.panel, gap: '6px' } },
              h('div', { style: { ...S.hint, color: 'var(--dsw-alias-state-warn-primary)' } },
                M(`这份配置是 ${data.absolutePaths.machine || '另一台机器'} 推送的：其中有 ${data.absolutePaths.total} 处绝对路径不属于本机任何已确认根。箭头右边是按本机情况推出来的目录，点「采纳」就记进本机自选目录——下次推送起它们变成占位符，哪台机器拉取都换回自己的路径。`,
                  `This config was pushed from ${data.absolutePaths.machine || 'another machine'}: ${data.absolutePaths.total} absolute path(s) in it belong to no root confirmed on this machine. The folder after the arrow is what this machine would use - Accept records it as a custom root, so from the next push on they become placeholders that each machine expands to its own path.`)),
              confItems.length
                ? h('div', { style: { ...S.footnote, fontWeight: 600 } }, M(`配置文件里的路径（${confItems.length} 条）`, `Paths inside config files (${confItems.length})`))
                : null,
              confItems.map(rowOf),
              dataItems.length
                ? h('div', { style: { ...S.footnote, fontWeight: 600, marginTop: '6px' } }, M(`工作区与会话记录里的路径（${dataItems.length} 条）`, `Paths in workspace / session records (${dataItems.length})`))
                : null,
              dataItems.length
                ? h('div', { style: S.footnote },
                  M('决定工作区与历史会话落在哪个目录。已是本机路径的会自动对齐；下面这些还指着对方机器，点「采纳」补成自选目录。',
                    'These decide which folder a workspace opens in and which folder a session returns to. The pull already aligns them with this machine\'s workspace locations; listed below are the records still pointing at the other machine - Accept adds them as custom roots too.'))
                : null,
              dataItems.map(rowOf),
              h('div', { style: S.footnote },
                M(`${data.absolutePaths.suggested || 0} 条有推荐、${data.absolutePaths.adoptedCount || 0} 条已采纳。清单来自 ${data.absolutePaths.machine || '对方机器'} 的推送（${data.absolutePaths.at || '时间未记'}）。`,
                  `${data.absolutePaths.suggested || 0} with a suggestion, ${data.absolutePaths.adoptedCount || 0} already accepted. List produced by the push from ${data.absolutePaths.machine || 'the other machine'} (${data.absolutePaths.at || 'no timestamp'}).`)))
          })()
          : null,
        data && data.overwrite && data.overwrite.total
          ? h('div', { style: { ...S.panel, gap: '4px' } },
            h('div', { style: { ...S.hint, color: 'var(--dsw-alias-state-warn-primary)' } },
              M(`上次拉取覆盖了 ${data.overwrite.total} 份本机配置（覆盖前的版本已备份）。如果那些是你刚改的路径，得先「推送」再「拉取」才能保住。`,
                `The last pull overwrote ${data.overwrite.total} local config file(s) (previous versions are backed up). If those were your own edits, push first and pull after, or they are lost.`)),
            data.overwrite.items.slice(0, 6).map((it, i) => h('div', { key: `ov-${i}`, style: S.hint },
              `· ${it.label || it.repo}${it.backup ? `（备份 ${it.backup}）` : ''}`)))
          : null,
        data && data.file
          ? h('div', { style: S.footnote }, M(`存在：${data.file}（本机私有，不进仓库）`, `Stored at: ${data.file} (local only, never committed)`))
          : null,
        data
          ? h('div', { style: S.footnote }, M(
            '改动只影响之后的推送/拉取：已经落到本机的配置，要再拉取一次才会用上新路径。',
            'Changes apply to the next push/pull: configs already applied on this machine pick up the new paths only on the next pull.'))
          : null,
        msg ? h('div', { style: S.hint }, msg) : null,
        err ? h('div', { style: { ...S.hint, color: 'var(--dsw-alias-state-error-primary)' } }, M(`失败：${err}`, `Failed: ${err}`)) : null,
      )
    }

    /**
     * 问题反馈卡：写进仓库的 feedback\ 目录并推到云端，另一台机器拉取后同样能看到。
     * 推送失败不算失败：文件已经留在本机仓库里，下次推送会一起上去。
     */
    /** 问题反馈：提交即建 GitHub Issue（带 label feedback），列表读仓库最新 50 条 Issue（不按标签过滤，
     *  网页上手工建的也能看到），点「已解决」就关单。 */
    function FeedbackCard() {
      const empty = { connected: false, repo: '', defaultRepo: '', label: 'feedback', items: [], counts: { open: 0, closed: 0, total: 0 }, outbox: [], error: '', ghFile: '', version: '', owner: '', login: '', canClose: false, readAnon: false, note: '', tokenPresent: false, tokenSource: 'none', tokenEnv: '', tokenSaved: false, envCandidates: [] }
      const [st, setSt] = react.useState(empty)
      const [title, setTitle] = react.useState('')
      const [text, setText] = react.useState('')
      const [token, setToken] = react.useState('')
      const [repoInput, setRepoInput] = react.useState('')
      const [askToken, setAskToken] = react.useState(false)
      const [busy, setBusy] = react.useState(false)
      const [msg, setMsg] = react.useState('')
      const [err, setErr] = react.useState('')
      // 0.6.48（issue #9）：附件（图片 / 视频 / 日志）。选文件后读成 base64 跟着提交走，
      // 服务端传到仓库的 release assets，正文引用 —— 不借道第三方图床。
      const [files, setFiles] = react.useState([])
      // 筛选：状态走本地过滤（一次拉全量、计数才准），关键词也本地过，输入即筛，不打接口
      const [filter, setFilter] = react.useState('open')
      const [kw, setKw] = react.useState('')

      const MAX_ATTACH = 4
      const MAX_ATTACH_MB = 20
      const ATTACH_OK = /\.(png|jpe?g|gif|webp|bmp|svg|mp4|mov|webm|log|txt|md|json)$/i

      /** 读一个 File 成 base64（去掉 data: 前缀）。FileReader 在面板进程里可用。 */
      const readAsBase64 = (file) => new Promise((resolve, reject) => {
        try {
          const fr = new FileReader()
          fr.onload = () => {
            const s = String(fr.result || '')
            const comma = s.indexOf(',')
            resolve(comma >= 0 ? s.slice(comma + 1) : '')
          }
          fr.onerror = () => reject(new Error(String((fr.error && fr.error.message) || 'read failed')))
          fr.readAsDataURL(file)
        } catch (e) { reject(e) }
      })

      const addFiles = async (list) => {
        const picked = Array.from(list || [])
        if (!picked.length) return
        setErr(''); setMsg('')
        const next = [...files]
        const problems = []
        for (const f of picked) {
          if (next.length >= MAX_ATTACH) { problems.push(M(`附件最多 ${MAX_ATTACH} 个`, `At most ${MAX_ATTACH} attachments`)); break }
          if (!ATTACH_OK.test(f.name || '')) {
            problems.push(M(`${f.name}：不支持的类型（只收图片 / 视频 / 日志）`, `${f.name}: unsupported type (images, videos, logs only)`))
            continue
          }
          if ((f.size || 0) > MAX_ATTACH_MB * 1024 * 1024) {
            problems.push(M(`${f.name}：超过 ${MAX_ATTACH_MB} MB`, `${f.name}: larger than ${MAX_ATTACH_MB} MB`))
            continue
          }
          try {
            const data = await readAsBase64(f)
            if (!data) { problems.push(M(`${f.name}：读不出内容`, `${f.name}: cannot read content`)); continue }
            next.push({ name: f.name || 'attachment', size: f.size || 0, type: f.type || '', data })
          } catch (e) {
            problems.push(M(`${f.name}：${String((e && e.message) || e)}`, `${f.name}: ${String((e && e.message) || e)}`))
          }
        }
        setFiles(next)
        if (problems.length) setErr(problems.join('；'))
        else if (next.length > files.length) setMsg(M(`已加 ${next.length - files.length} 个附件（点「提交到 GitHub」一起发）`, `Added ${next.length - files.length} attachment(s) — they go with the report`))
      }

      const removeFile = (idx) => { setFiles(files.filter((_, i) => i !== idx)); setErr(''); setMsg('') }

      const load = async (forceRefresh = false) => {
        setBusy(true)
        try {
          const r = await callFeedback(null, forceRefresh ? { query: { refresh: '1' } } : undefined)
          setSt({ ...empty, ...r })
          if (r && r.repo && !askToken) setRepoInput(String(r.repo))
          setErr(String(r.error || ''))
        } catch (e) {
          setErr(String((e && e.message) || e))
        } finally { setBusy(false) }
      }
      react.useEffect(() => { load(false) }, [])

      const submit = async () => {
        setBusy(true); setErr(''); setMsg('')
        try {
          // 只把 { name, type, data } 发出去：size 是本机展示用的，服务端不需要
          const attachments = files.map((f) => ({ name: f.name, type: f.type, data: f.data }))
          const r = await callFeedback({ title, body: text, attachments })
          // 权限不足时给的是人话原因（不是「404 Not Found」），并附可直接补图的网页地址
          const attachNote = (r && r.attachmentBlocked)
            ? `；${r.attachmentBlocked}${r.attachmentEditUrl ? ` ${r.attachmentEditUrl}` : ''}`
            : ((r && Array.isArray(r.attachmentErrors) && r.attachmentErrors.length)
              ? M(`；有附件没传上去：${r.attachmentErrors.join('、')}`, `; some attachments failed: ${r.attachmentErrors.join(', ')}`)
              : '')
          if (r && r.needToken && r.fallbackUrl) {
            // 没有令牌：把这单交给浏览器——预填好标题/正文/环境块，登录状态下点一下就建好了
            try { window.open(r.fallbackUrl, '_blank', 'noopener') } catch { }
            const pending = (r.pendingAttachments || []).length
              ? M(
                `；附件（${(r.pendingAttachments || []).join('、')}）没能上传，请在页面里手动拖进正文`,
                `; attachments (${(r.pendingAttachments || []).join(', ')}) were not uploaded — drag them into the body`,
              )
              : ''
            setMsg(M('没有令牌，已打开浏览器里的新建 issue 页面（标题和正文都填好了），点一下提交即可。', 'No token: opened the prefilled new-issue page in the browser - press submit there.') + pending + attachNote)
            setFiles([])
          } else if (r && r.number) {
            const n = (r.attachments || []).length
            setMsg(M(
              `已建 Issue #${r.number}，列表里能看到，网页上也点得开。${n ? `（带了 ${n} 个附件）` : ''}`,
              `Issue #${r.number} created; it shows in the list and opens in the browser.${n ? ` (${n} attachment(s))` : ''}`,
            ) + attachNote)
            setTitle('')
            setText('')
            setFiles([])
          } else {
            const kept = (r && (r.attachments || []).length) ? M('（附件已上传，补发时会自动引用）', '(attachments uploaded; Flush will reference them)') : ''
            setMsg(M(`没连上 GitHub（${(r && r.error) || '网络不通'}），已存进本机待发队列（${r ? r.remaining : 0} 条），联网后点「补发」。`,
              `Could not reach GitHub (${(r && r.error) || 'network'}). Saved to the local queue (${r ? r.remaining : 0} item(s)); press Flush when online.`) + kept + attachNote)
            if (!(r && (r.attachments || []).length)) setFiles([])
          }
          await load()
        } catch (e) {
          setErr(String((e && e.message) || e))
        } finally { setBusy(false) }
      }

      const saveToken = async (opts = {}) => {
        setBusy(true); setErr(''); setMsg('')
        try {
          const body = { repo: (opts.repo || repoInput || st.repo || '').trim() }
          if (opts.clearToken) {
            body.clearToken = true
            body.clearEnv = Boolean(opts.clearEnv)
          } else if (opts.tokenEnv) {
            body.tokenEnv = String(opts.tokenEnv).trim()
          } else if (token.trim()) {
            body.token = token.trim()
          }
          const res = await callFeedback(body, { query: { action: 'token' } })
          setToken('')
          setAskToken(false)
          if (opts.clearToken) {
            setMsg(M('已清除本机保存的明文令牌（后续优先读本机环境变量或 git 凭据，绝不推送进同步仓库）。', 'Cleared the stored plaintext token (env vars / git credential will be used instead, never pushed).'))
          } else if (res && res.tokenSource === 'env') {
            setMsg(M(`已绑定环境变量 ${res.tokenEnv || ''}（实时读取，不写入明文令牌，绝不推送进同步仓库）。`, `Bound env var ${res.tokenEnv || ''} (read dynamically, no plaintext token saved or pushed).`))
          } else {
            setMsg(M('已保存到本机私有配置（绝不推送进同步仓库），连接正常。', 'Saved locally (never committed or pushed); connection works.'))
          }
          await load(true)
        } catch (e) {
          setErr(String((e && e.message) || e))
        } finally { setBusy(false) }
      }

      const flush = async () => {
        setBusy(true); setErr(''); setMsg('')
        try {
          const r = await callFeedback({}, { query: { action: 'flush' } })
          setMsg(M(`补发 ${(r.sent || []).length} 条，还剩 ${r.remaining || 0} 条。`, `Flushed ${(r.sent || []).length}, ${r.remaining || 0} left.`))
          await load()
        } catch (e) {
          setErr(String((e && e.message) || e))
        } finally { setBusy(false) }
      }

      const setState = async (number, next) => {
        setBusy(true); setErr('')
        try {
          await callFeedback({ state: next }, { query: { number }, method: 'PATCH' })
          await load()
        } catch (e) {
          setErr(String((e && e.message) || e))
        } finally { setBusy(false) }
      }

      const fmt = (s) => {
        if (!s) return '?'
        try { return new Date(s).toLocaleString(localeNow(), { hour12: false }) } catch { return s }
      }

      const dot = (color) => h('span', {
        style: { display: 'inline-block', width: '7px', height: '7px', borderRadius: '50%', background: color, marginRight: '6px', verticalAlign: 'middle' },
      }, null)

      const open = st.counts.open
      const closed = st.counts.closed
      const total = st.counts.total || st.items.length

      // 关键词：编号、标题、作者、正文都算（正文是 Issue 的 body，含环境块）
      const shown = st.items.filter((it) => {
        if (filter === 'open' && it.state !== 'open') return false
        if (filter === 'closed' && it.state !== 'closed') return false
        const q = kw.trim().toLowerCase()
        if (!q) return true
        const hay = `${it.number} ${it.title || ''} ${it.user || ''} ${it.body || ''}`.toLowerCase()
        return hay.includes(q)
      })

      const seg = (key, label) => h('button', {
        key,
        type: 'button',
        style: filter === key ? S.btnPrimary : S.btn,
        onClick: () => setFilter(key),
      }, label)

      const tokenSourceHint = () => {
        if (st.note) return st.note
        if (st.tokenSource === 'env' && st.tokenEnv) {
          return M(
            `令牌来源：本机环境变量 ${st.tokenEnv}（实时读取，不落盘、绝不推送进同步仓库）；仓库记在 ${st.ghFile || 'config-sync-gh.json'}`,
            `Token source: local env var ${st.tokenEnv} (read dynamically, never saved or pushed); repo lives in ${st.ghFile || 'config-sync-gh.json'}`,
          )
        }
        if (st.tokenSource === 'git-credential') {
          return M(
            `令牌来源：本机 git 凭据（仅内存使用，不落盘、绝不推送进同步仓库）；仓库记在 ${st.ghFile || 'config-sync-gh.json'}`,
            `Token source: local git credential (memory only, never saved or pushed); repo lives in ${st.ghFile || 'config-sync-gh.json'}`,
          )
        }
        if (st.tokenSource === 'gh-cli') {
          return M(
            `令牌来源：本机 GitHub CLI（gh auth token，仅内存使用，不落盘、绝不推送进同步仓库）；仓库记在 ${st.ghFile || 'config-sync-gh.json'}`,
            `Token source: local GitHub CLI (gh auth token, memory only, never saved or pushed); repo lives in ${st.ghFile || 'config-sync-gh.json'}`,
          )
        }
        if (st.tokenSaved) {
          return M(
            `令牌/仓库记在 ${st.ghFile || 'config-sync-gh.json'}（本机私有，绝不推送进同步仓库；也可改用 $GITHUB_TOKEN）`,
            `Token and repo live in ${st.ghFile || 'config-sync-gh.json'} (local only, never pushed; or switch to $GITHUB_TOKEN)`,
          )
        }
        return M(
          `支持读取本机环境变量（DSH_CONFIG_SYNC_GH_TOKEN / GITHUB_TOKEN / GH_TOKEN）；只存仓库与变量名于 ${st.ghFile || 'config-sync-gh.json'}（绝不推送令牌）`,
          `Supports local env vars (DSH_CONFIG_SYNC_GH_TOKEN / GITHUB_TOKEN / GH_TOKEN); only repo/var name live in ${st.ghFile || 'config-sync-gh.json'} (tokens never pushed)`,
        )
      }

      return h('div', { style: S.card },
        h('div', { style: S.cardHead },
          h('div', { style: S.cardTitle }, M('问题反馈', 'Feedback')),
          h('div', { style: { flex: 1 } }, null),
          h('span', { style: S.chip }, M(`${open} 待处理 / 共 ${total}`, `${open} open / ${total} total`)),
          h('button', { type: 'button', style: S.btn, disabled: busy, onClick: () => load(true) }, busy ? M('刷新中…', 'Refreshing…') : M('刷新', 'Refresh')),
        ),
        h('div', { style: S.kvRow },
          h('div', { style: S.kvKey }, M('连接', 'Connect')),
          h('div', { style: S.kvVal },
            h('div', null,
              dot(st.canClose && st.connected ? 'var(--dsw-alias-state-success-primary, #35a854)' : ((st.items.length || st.tokenPresent) ? 'var(--dsw-alias-state-warn-primary, #d97706)' : 'var(--dsw-alias-state-error-primary)')),
              st.canClose && st.connected
                ? M(`GitHub ${st.repo} · 已用 ${st.login} 登录（可提交、可关单）`, `GitHub ${st.repo} · signed in as ${st.login} (can submit and close)`)
                : st.connected
                  ? M(`GitHub ${st.repo} · 令牌属于 ${st.login || '?'}，不是仓库所有者，只能读和提交`, `GitHub ${st.repo} · token belongs to ${st.login || '?'}, not the repo owner: read and submit only`)
                  : st.readAnon
                    ? M(`GitHub ${st.repo} · 匿名读取（公开仓库，不需要令牌；提交走浏览器）`, `GitHub ${st.repo} · anonymous read (public repo, no token; submit via browser)`)
                    : st.tokenPresent
                      ? M(`GitHub ${st.repo || st.defaultRepo || 'huanyu-a/dsh-profile-config-sync'} · 已读取本机令牌${st.login ? `（${st.login}）` : ''}，但连不上 GitHub API（请检查网络/代理）`, `GitHub ${st.repo || st.defaultRepo || 'huanyu-a/dsh-profile-config-sync'} · local token loaded${st.login ? ` (${st.login})` : ''}, but cannot reach GitHub API (check network/proxy)`)
                      : M('还没连上 GitHub（令牌没取到或网络不通）', 'Not connected to GitHub (no token or no network)'),
            ),
            h('div', { style: S.footnote }, tokenSourceHint()),
          ),
        ),
        (askToken || (!st.connected && !st.tokenPresent))
          ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
            h('div', { style: S.kvRow },
              h('div', { style: S.kvKey }, M('仓库', 'Repo')),
              h('div', { style: { ...S.kvVal, display: 'flex', gap: '8px', alignItems: 'center' } },
                h('input', {
                  type: 'text', style: S.input, value: repoInput, spellCheck: false,
                  placeholder: st.defaultRepo || 'huanyu-a/dsh-profile-config-sync',
                  onChange: (e) => setRepoInput(e.target.value),
                }),
                st.defaultRepo && repoInput.trim() !== st.defaultRepo
                  ? h('button', {
                    type: 'button', style: S.btn, disabled: busy,
                    onClick: () => { setRepoInput(st.defaultRepo); saveToken({ repo: st.defaultRepo }) },
                  }, M(`改用 ${st.defaultRepo}`, `Use ${st.defaultRepo}`))
                  : null,
              ),
            ),
            h('div', { style: S.kvRow },
              h('div', { style: S.kvKey }, M('令牌', 'Token')),
              h('div', { style: { ...S.kvVal, display: 'flex', flexDirection: 'column', gap: '6px' } },
                h('div', { style: { display: 'flex', gap: '8px' } },
                  h('input', {
                    type: 'password', style: S.input, value: token, spellCheck: false, autoComplete: 'off',
                    placeholder: M('填 $GITHUB_TOKEN / env:GH_TOKEN 读环境变量，或粘贴令牌（留空也可只改仓库）', 'Enter $GITHUB_TOKEN / env:GH_TOKEN for env var, or paste a token'),
                    onChange: (e) => setToken(e.target.value),
                  }),
                  h('button', {
                    type: 'button', style: S.btnPrimary,
                    disabled: busy || (!token.trim() && repoInput.trim() === String(st.repo || '')),
                    onClick: () => saveToken(),
                  }, M('保存', 'Save')),
                ),
                h('div', { style: { display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center' } },
                  ...(Array.isArray(st.envCandidates) ? st.envCandidates : []).map((envName) => h('button', {
                    key: envName, type: 'button', style: S.btn, disabled: busy,
                    onClick: () => saveToken({ tokenEnv: envName }),
                  }, M(`使用环境变量 ${envName}`, `Use env ${envName}`))),
                  st.tokenSaved
                    ? h('button', {
                      type: 'button', style: S.btn, disabled: busy,
                      onClick: () => saveToken({ clearToken: true }),
                    }, M('清除已存令牌（改用环境变量）', 'Clear saved token (use env)'))
                    : null,
                ),
              ),
            ),
          )
          : null,
        h('div', { style: S.kvRow },
          h('div', { style: S.kvKey }, M('标题', 'Title')),
          h('input', {
            type: 'text', style: S.input, value: title, spellCheck: false,
            placeholder: M('一句话说清是什么问题（例如：拉取后桌宠配置没跟着过来）', 'One line about the problem (e.g. pet config did not come over after a pull)'),
            onChange: (e) => setTitle(e.target.value),
          }),
        ),
        h('div', { style: S.kvRow },
          h('div', { style: S.kvKey }, M('详情', 'Details')),
          h('textarea', {
            style: { ...S.input, minHeight: '64px', resize: 'vertical', fontFamily: 'inherit' },
            value: text, spellCheck: false, rows: 3,
            placeholder: M('现象、期望、怎么复现（版本、机器、时间会自动附在末尾）', 'What happened, what you expected, how to reproduce (version, machine and time are appended automatically)'),
            onChange: (e) => setText(e.target.value),
          }),
        ),
        // 0.6.48（issue #9）：附件。截图 / 录屏是「界面不对」「同步报错」这类反馈里最关键的证据，
        // 以前只能靠打字描述。选完文件后读成 base64 跟提交一起发，服务端传到仓库资产、正文引用。
        h('div', { style: S.kvRow },
          h('div', { style: S.kvKey }, M('附件', 'Attachments')),
          h('div', { style: { ...S.kvVal, display: 'flex', flexDirection: 'column', gap: '6px' } },
            h('div', { style: { display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' } },
              h('input', {
                key: 'file', type: 'file', multiple: true, disabled: busy,
                accept: '.png,.jpg,.jpeg,.gif,.webp,.bmp,.svg,.mp4,.mov,.webm,.log,.txt,.md,.json',
                style: { fontSize: '12px' },
                onChange: (e) => { addFiles(e.target.files); try { e.target.value = '' } catch { } },
              }),
              h('span', { style: S.footnote }, M(
                `图片 / 视频 / 日志，最多 ${MAX_ATTACH} 个、每个 ${MAX_ATTACH_MB} MB`,
                `Images / videos / logs, up to ${MAX_ATTACH} files, ${MAX_ATTACH_MB} MB each`,
              )),
            ),
            files.length
              ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px' } },
                files.map((f, i) => h('div', { key: `${f.name}-${i}`, style: { display: 'flex', gap: '8px', alignItems: 'center', fontSize: '12px' } },
                  h('span', { style: { flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, f.name),
                  h('span', { style: S.footnote }, `${Math.max(1, Math.round((f.size || 0) / 1024))} KB`),
                  h('button', { type: 'button', style: S.btn, disabled: busy, onClick: () => removeFile(i) }, M('移除', 'Remove')),
                )))
              : null,
            h('div', { style: S.footnote }, M(
              '附件会作为 GitHub 资产上传到本反馈仓库，Issue 正文引用它：换机器、别人看都能打开，不依赖你本机的文件还在。没有令牌时附件传不上去，会提示手动拖进网页。',
              'Attachments are uploaded as assets of the feedback repo and referenced from the issue body: readable from any machine, no dependency on your local file. Without a token they cannot be uploaded, and you are told to drag them into the page.',
            )),
          ),
        ),
        h('div', { style: S.actions },
          h('button', { type: 'button', style: S.btnPrimary, disabled: busy || !title.trim(), onClick: submit },
            busy ? M('提交中…', 'Submitting…') : M('提交到 GitHub', 'Submit to GitHub')),
          h('button', { type: 'button', style: S.btn, disabled: busy, onClick: () => setAskToken(!askToken) },
            M(askToken ? '收起令牌' : '换令牌', askToken ? 'Hide token' : 'Change token')),
          st.outbox.length
            ? h('button', { type: 'button', style: S.btn, disabled: busy, onClick: flush }, M(`补发 ${st.outbox.length} 条`, `Flush ${st.outbox.length}`))
            : null,
          h('div', { style: S.footnote }, M('反馈是 GitHub Issue，另一台机器打开面板看到的是同一份', 'Each report is a GitHub Issue; the other machine sees the same list')),
        ),
        msg ? h('div', { style: S.hint }, msg) : null,
        err ? h('div', { style: { ...S.hint, color: 'var(--dsw-alias-state-error-primary)' } }, M(`失败：${err}`, `Failed: ${err}`)) : null,
        st.outbox.length
          ? h('div', { style: S.hint }, M(`本机还有 ${st.outbox.length} 条没发出去（网络恢复后点「补发」）`, `${st.outbox.length} item(s) still queued locally (press Flush when the network is back)`))
          : null,
        st.items.length
          ? h('div', { style: { ...S.panel, gap: '8px' } },
            h('div', { style: { display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' } },
              seg('open', M(`未解决 ${open}`, `Open ${open}`)),
              seg('closed', M(`已解决 ${closed}`, `Closed ${closed}`)),
              seg('all', M(`全部 ${total}`, `All ${total}`)),
              h('div', { style: { flex: 1 } }, null),
              h('input', {
                type: 'text', style: { ...S.input, maxWidth: '260px' }, value: kw, spellCheck: false,
                placeholder: M('搜索：编号 / 标题 / 内容', 'Search: number / title / body'),
                onChange: (e) => setKw(e.target.value),
              }),
              kw ? h('button', { type: 'button', style: S.btn, onClick: () => setKw('') }, M('清空', 'Clear')) : null,
            ),
            h('div', { style: S.footnote },
              M(`显示 ${shown.length} / ${filter === 'all' ? total : (filter === 'open' ? open : closed)} 条${kw ? `（关键词「${kw}」）` : ''}；读仓库最新 50 条 Issue（含网页上手工建的），更早的请点 GitHub 页`,
                `${shown.length} of ${filter === 'all' ? total : (filter === 'open' ? open : closed)} shown${kw ? ` (keyword "${kw}")` : ''}; reads the repo's latest 50 issues (including ones filed on the web), older ones on the GitHub page`)),
            shown.length
              // 与后端 per_page=50 对齐：早先这里只渲染前 20 条，于是「全部 4」却只看到 1 条时
              // 用户以为列表没读全。现在读多少显示多少（最多 50）。
              ? shown.slice(0, 50).map((it) => h('div', { key: it.number, style: S.kvRow },
                h('div', { style: { ...S.kvKey, width: '42px', minWidth: '42px' } }, `#${it.number}`),
                h('div', { style: S.kvVal },
                  h('a', {
                    href: it.url, target: '_blank', rel: 'noreferrer',
                    style: { color: 'inherit', textDecoration: 'none', cursor: 'pointer' },
                  }, it.title || '(无标题)'),
                  h('div', { style: S.footnote },
                    `${it.state} · ${fmt(it.createdAt)}${it.user ? ` · ${it.user}` : ''}${it.comments ? ` · ${it.comments} 条评论` : ''}`)),
                h('button', {
                  type: 'button',
                  style: S.btn,
                  disabled: busy || !st.canClose,
                  title: st.canClose ? '' : M('只有仓库所有者能关单', 'Only the repo owner can close issues'),
                  onClick: () => setState(it.number, it.state === 'closed' ? 'open' : 'closed'),
                }, !st.canClose ? M('仅所有者', 'Owner only') : (it.state === 'closed' ? M('重开', 'Reopen') : M('已解决', 'Resolve'))),
              ))
              : h('div', { style: S.footnote }, kw ? M('没有匹配的反馈，换个关键词或清空搜索。', 'Nothing matches; try another keyword or clear the search.') : M('这个状态下没有反馈。', 'No feedback in this state.')),
          )
          : h('div', { style: S.footnote }, M('还没有反馈记录。', 'No feedback yet.')),
        h('div', { style: S.footnote },
          M('读列表不用令牌；提交和关单要令牌，且只有仓库所有者能关单。没令牌时提交会打开浏览器里预填好的页面。',
            'Reading needs no token (public repo, 60 anonymous requests/hour); submitting and closing do, and only the repo owner can close. Without a token, submitting opens a prefilled new-issue page in the browser.')),
      )
    }

    /** 侧栏行的图标：两条反向箭头（同步）。宿主会按 id 处理点击与选中态。 */
    function SidebarIcon(owner) {
      const size = (owner && owner.size) || 16
      return h('svg', {
        width: size, height: size, viewBox: '0 0 16 16', fill: 'none',
        stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round',
        'aria-hidden': 'true',
      },
        h('path', { d: 'M3 5.5h8.5' }),
        h('path', { d: 'M9.2 3.2 11.5 5.5 9.2 7.8' }),
        h('path', { d: 'M13 10.5H4.5' }),
        h('path', { d: 'M6.8 8.2 4.5 10.5 6.8 12.8' }),
      )
    }

    /** 设置 → 通用 里的一行摘要（保留入口，不重复大面板）。 */
    function ConfigSyncRow() {
      const { data, err, busy, refresh } = useSync()
      const [open, setOpen] = react.useState(false)
      const [actBusy, setActBusy] = react.useState('')
      const [actMsg, setActMsg] = react.useState('')
      const [actErr, setActErr] = react.useState('')
      const summary = summarize(data)
      const repo = (data && data.repo) || {}
      const canPull = repo.pullAllowed === true
      const canPush = repo.pushAllowed === true

      // 远端数字不刷新的根因有两层：
      // 1) 落后/领先来自 git tracking ref，必须 fetch 才更新 —— check 动作会 fetch；
      // 2) 用户说的「没更新」还包括本机还没 capture 进仓库的待同步数据 —— 后端已并进 repo.uncommitted/pending。
      // 「刷新」按钮与展开时的自动刷新都走这条链：先 check（fetch），再 refresh 拉新快照。
      const refreshRemoteNow = react.useCallback(async () => {
        try { await callAuto({ action: 'check' }) } catch { /* 离线就按本机缓存显示，不打扰 */ }
        refresh()
      }, [refresh])
      react.useEffect(() => {
        if (!open) return
        refreshRemoteNow()
        const timer = setInterval(refreshRemoteNow, 30000)
        return () => { clearInterval(timer) }
      }, [open, refreshRemoteNow])

      // 立即拉取 / 立即推送：和大面板「自动同步」卡同一条 /config-sync/auto 队列，
      // 点完排队、关掉 DSH 后由 post-exit.ps1 真正执行（本进程不自己动手）。
      const actNow = async (action) => {
        setActBusy(action); setActErr(''); setActMsg('')
        try {
          const res = await callAuto({ action })
          setActMsg(res.closeRequested
            ? M('已排队：客户端马上关闭，退出后执行；拉取完成后按设置自动重开', 'Queued: the client closes now and the sync runs after exit; it relaunches per your settings when pulling finishes')
            : M('已排队：退出 DSH 后自动执行', 'Queued: runs automatically after DSH exits'))
          refresh()
        } catch (e) { setActErr(String((e && e.message) || e)) } finally { setActBusy('') }
      }

      const head = h('div', { style: S.head },
        h('div', { style: S.headText },
          h('div', { style: S.title }, M('配置备份与同步', 'Config Backup & Sync')),
          h('div', { style: S.sub }, busy ? M('检测中…', 'Checking…') : summary.text),
          data ? h('div', { style: S.sub }, `app ${data.version.local || '?'} / ${M('契约', 'contract')} ${data.version.contract || '?'}`) : null,
        ),
        h('div', { style: { display: 'flex', gap: '8px', alignItems: 'center', flexShrink: 0 } },
          h('span', { style: chipStyle(summary.kind) }, chipLabel(summary.kind)),
          h('button', { type: 'button', style: S.btn, onClick: () => setOpen((v) => !v) }, open ? M('收起', 'Collapse') : M('查看', 'View')),
          h('button', { type: 'button', style: S.btn, disabled: busy, onClick: refreshRemoteNow }, busy ? M('刷新中…', 'Refreshing…') : M('刷新', 'Refresh')),
        ),
      )

      if (!open) {
        return h('div', { style: S.row }, head,
          err ? h('div', { style: { ...S.hint, color: 'var(--dsw-alias-state-error-primary)' } }, M(`读取失败：${err}`, `Read failed: ${err}`)) : null)
      }

      return h('div', { style: S.row },
        head,
        err ? h('div', { style: { ...S.hint, color: 'var(--dsw-alias-state-error-primary)' } }, M(`读取失败：${err}`, `Read failed: ${err}`)) : null,
        h('div', { style: S.panel },
          data ? h(Kv, {
            k: M('仓库', 'Repo'),
            v: data.repo.exists
              ? (data.repo.branch || data.repo.head
                ? `${data.repo.path} (${data.repo.branch || '?'} @ ${data.repo.head || '?'})`
                : `${data.repo.path}${data.webdav && data.webdav.active ? M('（WebDAV 模式，无 git 分支）', ' (WebDAV mode, no git branch)') : ''}`)
              : M('还没配置（请到面板里设置）', 'Not configured (set it in the panel)'),
          }) : null,
          data ? h(Kv, {
            k: M('远端', 'Remote'),
            v: data.repo.behind === null
              ? M('读不到', 'Unavailable')
              : M(
                `落后 ${data.repo.behind} · 领先 ${data.repo.ahead} · 未提交 ${data.repo.uncommitted ?? data.repo.dirty}` + (data.repo.pending ? `（本机待同步 ${data.repo.pending}）` : ''),
                `behind ${data.repo.behind} · ahead ${data.repo.ahead} · uncommitted ${data.repo.uncommitted ?? data.repo.dirty}` + (data.repo.pending ? ` (${data.repo.pending} pending on this machine)` : ''),
              ),
          }) : null,
          data ? h(Kv, {
            k: 'bundle',
            v: M(
              `${data.bundles.total} 项，解析不到 ${data.bundles.unresolved.length} 项` + (data.bundles.unresolved.length ? `：${data.bundles.unresolved.join(', ')}` : ''),
              `${data.bundles.total} total, ${data.bundles.unresolved.length} unresolved` + (data.bundles.unresolved.length ? `: ${data.bundles.unresolved.join(', ')}` : ''),
            ),
          }) : null,
          data && data.remote ? h(Kv, { k: M('远端地址', 'Remote URL'), v: data.remote.url || M('（未配置）', '(not set)') }) : null,
          data && data.remote ? h(Kv, { k: M('SSH 私钥', 'SSH key'), v: data.remote.sshKey || M('（未配置）', '(not set)') }) : null,
          data ? h(Advice, { items: data.advice }) : null,
          h('div', { style: S.actions },
            h('button', {
              type: 'button',
              style: canPull ? S.btnPrimary : { ...S.btnPrimary, opacity: 0.5, cursor: 'not-allowed' },
              disabled: Boolean(actBusy) || !canPull,
              title: canPull ? '' : M('云端还是空的：没有内容可拉，先「立即推送」', 'The cloud is still empty — nothing to pull, push first'),
              onClick: () => actNow('pull-now'),
            }, actBusy === 'pull-now' ? M('排队中…', 'Queueing…') : M('立即拉取（会关闭 DSH）', 'Pull now (closes DSH)')),
            h('button', {
              type: 'button',
              style: canPush ? S.btnPrimary : { ...S.btnPrimary, opacity: 0.5, cursor: 'not-allowed' },
              disabled: Boolean(actBusy) || !canPush,
              title: canPush ? '' : M('本机还是空的、云端已有内容：先「立即拉取」', 'The local repo is empty while the cloud has content — pull first'),
              onClick: () => actNow('push-now'),
            }, actBusy === 'push-now' ? M('排队中…', 'Queueing…') : M('立即推送（会关闭 DSH）', 'Push now (closes DSH)')),
          ),
          actErr ? h('div', { style: { ...S.hint, color: 'var(--dsw-alias-state-error-primary)' } }, actErr) : null,
          actMsg ? h('div', { style: { ...S.hint, color: 'var(--dsw-alias-state-success-primary)' } }, actMsg) : null,
        ),
      )
    }

    /**
     * 上次自动同步的结果是否该弹：15 分钟内 + 这次进程没弹过。
     * 返回提示文案，不该弹就返回空串；命中后立刻记进 localStorage（同一条只弹一次）。
     */
    function takeFreshResult(last) {
      if (!last || !last.at) return ''
      const age = Date.now() - last.at
      if (age < 0 || age > 15 * 60 * 1000) return ''
      let seen = ''
      try { seen = window.localStorage.getItem('dsh-config-sync:lastResultAt') || '' } catch { }
      if (seen === String(last.at)) return ''
      try { window.localStorage.setItem('dsh-config-sync:lastResultAt', String(last.at)) } catch { }
      const who = last.mode === 'pull' ? M('自动拉取', 'Auto pull') : M('自动推送', 'Auto push')
      return last.ok
        ? M(`${who}完成：${last.message}`, `${who} finished: ${last.message}`)
        : M(
          `${who}失败：${last.message}${last.log ? '（日志：' + last.log + '）' : ''}`,
          `${who} failed: ${last.message}${last.log ? ' (log: ' + last.log + ')' : ''}`,
        )
    }

    /**
     * 客户端一打开就弹上次同步结果 —— 以前只在「配置同步」面板里弹，
     * 用户关掉 DSH 让它推送完、再打开 DSH 看到的却是毫无提示的主界面，必须自己点进面板才知道。
     * 这里不依赖面板挂载：直接查一次 status，自己 append 一个浮层，5 秒后收回。
     */
    function showResultToast(text) {
      try {
        const box = document.createElement('div')
        box.textContent = text
        box.style.cssText = [
          'position:fixed', 'left:50%', 'top:24px', 'transform:translateX(-50%)',
          'z-index:2147483000', 'padding:10px 16px', 'border-radius:8px',
          'font-size:13px', 'line-height:1.5', 'max-width:70vw', 'word-break:break-all',
          'box-shadow:0 6px 18px var(--dsw-alias-border-l2)',
          'background:var(--dsw-alias-settings-card-fill)',
          'border:1px solid var(--dsw-alias-border-l2)',
          'color:var(--dsw-alias-label-primary)', 'pointer-events:none',
        ].join('; ')
        document.body.appendChild(box)
        setTimeout(() => { try { box.remove() } catch { } }, 5000)
      } catch (error) {
        try { console.warn('[dsh-config-sync] startup toast failed:', error) } catch { }
      }
    }

    async function announceLastResult() {
      try {
        const res = await fetch('/config-sync/status', { cache: 'no-store', credentials: 'same-origin' })
        if (!res.ok) return
        const data = await res.json()
        const text = takeFreshResult(data && data.auto && data.auto.lastResult)
        if (text) showResultToast(text)
      } catch { /* 插件路由还没起好就静默跳过，面板里仍会显示同一结果 */ }
    }

    // ==================== 0.3.76：会话缓存守卫（客户端半身） ====================
    // 宿主侧没法拦 agent-busy（它是 sessionController 内部抛的 RemoteError），
    // 所以在这里包一层 sessions.create：撞上就上报、清缓存、去掉旧 sessionId 重试一次。
    const BUSY_RE = /session\/agent-busy|is owned by subagent routing/i

    /** 从错误里抠出撞车的 sessionId；不是 agent-busy 就返回空串。 */
    function busySessionId(error) {
      const text = String((error && (error.message || error)) || '')
      if (!BUSY_RE.test(text)) return ''
      const quoted = text.match(/session\s+"([^"]+)"/i) || text.match(/session\s+'([^']+)'/i)
      return quoted ? String(quoted[1] || '') : ''
    }

    /** 告诉宿主半身「这条会话撞了 agent-busy」，让它清缓存。失败也不影响新建会话。 */
    async function reportAgentBusy(sessionId) {
      try {
        const res = await fetch('/config-sync/cache-guard', {
          method: 'POST',
          cache: 'no-store',
          credentials: 'same-origin',
          headers: jsonHeaders(),
          body: JSON.stringify({ action: 'busy', sessionId: sessionId || '' }),
        })
        if (!res.ok) return false
        const body = await res.json()
        return Boolean(body && body.ok)
      } catch { return false }
    }

    /**
     * 包一层 sessions.create：
     * 正常路径零开销；只有抛 agent-busy 时才清缓存、把可复用的旧 sessionId 去掉重试一次。
     * 返回还原函数，插件卸载时把 create 换回去（宿主热重载不残留）。
     */
    function guardSessionCreate(sessions) {
      if (!sessions || typeof sessions.create !== 'function') return () => { }
      const original = sessions.create
      let installed = true
      sessions.create = async function patchedCreate(opts) {
        try {
          return await original.call(this, opts)
        } catch (error) {
          const sessionId = busySessionId(error)
          if (sessionId === '') throw error
          try { console.warn('[dsh-config-sync] new session hit agent-busy:', sessionId, '→ 清投影缓存后重试') } catch { }
          const reported = await reportAgentBusy(sessionId)
          // 只有宿主确实动了缓存才重试，否则原错误照抛，免得反复撞同一堵墙。
          if (!reported) throw error
          const retry = { ...(opts || {}) }
          delete retry.sessionId
          return await original.call(this, retry)
        }
      }
      return () => {
        try {
          if (installed) sessions.create = original
        } catch { }
        installed = false
      }
    }

    function apply(ctx) {
      // 侧栏行 + 配对面板：两个 slot 必须各自 inject（嵌套），再在作用域里成对 register。
      // 只 inject('main') 就向 sidebar.panellist 注册是无效的——区域还没被注入，注册落不下去。
      try {
        ctx.slots.inject('main', () => ctx.slots.inject('sidebar.panellist', () => {
          const offPanel = ctx.slots.register({ name: 'main', key: PANEL_ID }, ConfigSyncPanel)
          const offRow = ctx.slots.register({
            name: 'sidebar.panellist',
            id: PANEL_ID,
            order: 35,
            label: () => M('配置备份与同步', 'Config Backup & Sync'),
            locale: 'config-sync',
          }, SidebarIcon)
          return () => {
            if (typeof offRow === 'function') offRow()
            if (typeof offPanel === 'function') offPanel()
          }
        }))
      } catch (error) {
        // 老版本宿主没有 sidebar.panellist 就静默降级到设置页；但要把原因留在控制台
        try { console.warn('[dsh-config-sync] sidebar entry registration failed:', error) } catch { }
      }

      try {
        ctx.slots.inject('settings.general.item', () => ctx.slots.register({
          name: 'settings.general.item',
          id: 'config-sync',
          order: 20,
        }, ConfigSyncRow))
      } catch (error) {
        try { console.warn('[dsh-config-sync] settings entry registration failed:', error) } catch { }
      }

      // 界面还没完全起来时 fetch 可能扑空，所以稍等一会儿再查；只查一次，不轮询。
      try { setTimeout(announceLastResult, 1500) } catch { }

      // 0.3.76：给客户端的 sessions 服务套上 agent-busy 自愈钩子。
      // 拿不到 sessions（老版本宿主 / 服务还没起来）就静默跳过，面板功能不受影响。
      try {
        if (typeof ctx.get === 'function') {
          const sessions = ctx.get('sessions')
          if (sessions) {
            const off = guardSessionCreate(sessions)
            if (typeof ctx.effect === 'function') ctx.effect(() => () => { try { off() } catch { } })
          }
        } else if (typeof ctx.inject === 'function') {
          ctx.inject(['sessions'], (scoped) => {
            const off = guardSessionCreate(scoped.sessions || scoped.get('sessions'))
            return () => { try { off() } catch { } }
          })
        }
      } catch (error) {
        try { console.warn('[dsh-config-sync] session cache guard install failed:', error) } catch { }
      }
    }

    exports.name = name
    exports.inject = inject
    exports.apply = apply
    return module.exports
  },
})
