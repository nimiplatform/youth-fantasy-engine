import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server.browser'
import NimiAISlotsPanel from '@/components/nimi/NimiAISlotsPanel'
import NimiDataBar from '@/components/nimi/NimiDataBar'
import NimiHostLayer from '@/components/nimi/NimiHostLayer'
import { setNimiModeForTests, isNimiMode } from '@/lib/nimi/mode'
import {
  NimiRuntimeRequiredError,
  getNimiRuntimeSnapshot,
  getPassiveNimiScope,
  getPassiveSlotState,
  isNimiRuntimeRequiredError,
  isPromptedNimiGateError,
  patchNimiRuntimeState,
  requireNimiRuntimeForAction,
  resetNimiRuntimeForTests,
  setNimiRuntimeTestHooks,
} from '@/lib/nimi/runtime'
import { isCancelled } from '@/lib/aiCore/transport'
import { aiReadySnapshot } from '@/lib/aiCore/session'
import { decideDataDockView } from '@/lib/app/dataDockView'
import { tabVisible } from '@/lib/schema'
import {
  noticeSnapshot,
  resetTaskCenter,
  startTask,
  tasksSnapshot,
} from '@/lib/ai/aiTaskCenter'
import { DEFAULT_PACK } from '@/lib/schemaTemplates/index'
import { runRegenSummaries } from '@/components/editor/regenSummaries'
import { aiContinuityAuditWithStatus, aiForeshadowReviewWithStatus } from '@/lib/aiTasks/audit'
import { aiOocCheckWithStatus } from '@/lib/aiTasks/jieWenJi'

let pass = 0
let fail = 0
function ok(name: string, cond: boolean, extra = '') {
  if (cond) {
    pass += 1
    console.log(`PASS ${name}`)
  } else {
    fail += 1
    console.log(`FAIL ${name}${extra ? ` :: ${extra}` : ''}`)
  }
}

async function run() {
  console.log('—— nimiRuntime：Nimi 运行时门控与零静默弹窗校验 ——')
  try {
    // 1. Default Node env has Nimi mode disabled so legacy tests stay unaffected.
    ok('Node 环境默认不启用 Nimi 模式', !isNimiMode())

    setNimiModeForTests(true)
    resetNimiRuntimeForTests()
    ok('测试钩子可启用 Nimi 模式', isNimiMode())

    // 2. Passive reads NEVER call requireRuntime or openCenter!
    let requireCalls = 0
    let openCenterCalls = 0
    setNimiRuntimeTestHooks({
      async requireRuntime(opts) {
        requireCalls += 1
        return {
          ok: false,
          reason: 'disconnected',
          reasonCode: 'NIMI_CONNECTION_REQUIRED',
          prompted: !opts?.silent,
          ...(opts?.slotId ? { slotId: opts.slotId } : {}),
        }
      },
      getPassiveScope: () => null,
      getSlotState: () => null,
      openCenter() {
        openCenterCalls += 1
      },
    })

    const passiveScope = getPassiveNimiScope()
    const passiveSlot = getPassiveSlotState('writing')
    const snap = getNimiRuntimeSnapshot()
    const ready = aiReadySnapshot()
    ok('被动读 scope 返回 null 且零弹窗', passiveScope === null && requireCalls === 0 && openCenterCalls === 0)
    ok('被动读 slot 返回 null 且零弹窗', passiveSlot === null && requireCalls === 0)
    ok('未连接时默认处于 guest 模式', snap.active && snap.connectionMode === 'guest')
    ok('guest-preview 下 AI 按钮保持可点击（点击后按需弹窗）', ready.ready && ready.label.includes('Nimi'))

    // 3. Explicit user action calls requireNimiRuntime with context and suppresses redundant red toast.
    let caughtPrompted: unknown = null
    try {
      await requireNimiRuntimeForAction({ feature: 'AI 续写', action: 'ai', slotId: 'writing' })
    } catch (err) {
      caughtPrompted = err
    }
    ok('用户触发 AI 时调用 requireNimiRuntime', requireCalls === 1)
    ok('未连接抛出 NimiRuntimeRequiredError（prompted=true）',
      isNimiRuntimeRequiredError(caughtPrompted)
      && caughtPrompted.reasonCode === 'NIMI_CONNECTION_REQUIRED'
      && caughtPrompted.prompted === true
      && caughtPrompted.slotId === 'writing')
    ok('prompted=true 被 isCancelled 识别以抑制冗余红错',
      isPromptedNimiGateError(caughtPrompted) && isCancelled(caughtPrompted))

    // 4. Silent / non-prompted gate error is NOT suppressed as cancelled.
    let caughtSilent: unknown = null
    try {
      await requireNimiRuntimeForAction({ feature: '后台检查', action: 'ai', slotId: 'review', silent: true })
    } catch (err) {
      caughtSilent = err
    }
    ok('silent=true 未弹窗时不视作静默取消',
      caughtSilent instanceof NimiRuntimeRequiredError
      && caughtSilent.prompted === false
      && !isPromptedNimiGateError(caughtSilent)
      && !isCancelled(caughtSilent))

    // 5. aiTaskCenter drops a prompted-gate task cleanly with ZERO red error toast.
    resetTaskCenter()
    startTask({
      ownerTab: 'editor',
      title: 'AI 续写',
      kind: 'continue',
      run: async () => {
        await requireNimiRuntimeForAction({ feature: 'AI 续写', action: 'ai', slotId: 'writing' })
        return 'never'
      },
    })
    await new Promise(resolve => setTimeout(resolve, 20))
    ok('aiTaskCenter 捕获 prompted 门控后不留失败任务', tasksSnapshot().length === 0)
    ok('aiTaskCenter 捕获 prompted 门控后零红色错误提示', noticeSnapshot() === null)

    // 6. DataDock & static community decoupling.
    const nimiDock = decideDataDockView({ desktop: false, portable: false, web: false, guest: false, nimi: true, dev: true })
    ok('DataDock 在 Nimi 模式下走 nimi 存储条且无 dev 假提示',
      nimiDock.render && nimiDock.storageBar === 'nimi' && !nimiDock.showDevHint)
    ok('Nimi 模式下隐藏社区投稿广场页签', !tabVisible('community', { type: 'full', features: [], pack: DEFAULT_PACK }))

    // 7. Live acceptance regressions (#36): prompted Nimi gate propagates cleanly without red error downgrade.
    let regenCalls = 0
    let regenThrown: unknown = null
    try {
      await runRegenSummaries(
        [
          { id: 'c1', projectId: 'p1', volumeId: 'v1', title: '第一章', content: '正文一', summary: '', wordCount: 3, order: 0, status: '草稿', createdAt: 1, updatedAt: 1 },
          { id: 'c2', projectId: 'p1', volumeId: 'v1', title: '第二章', content: '正文二', summary: '', wordCount: 3, order: 1, status: '草稿', createdAt: 2, updatedAt: 2 },
        ],
        {
          signal: new AbortController().signal,
          isAborted: () => false,
          summarize: async () => {
            regenCalls += 1
            await requireNimiRuntimeForAction({ feature: '批量摘要', action: 'ai', slotId: 'review' })
            return ''
          },
          save: async () => {},
          syncMaster: async () => {},
        },
      )
    } catch (err) {
      regenThrown = err
    }
    ok('批量重生成摘要遇到 prompted 门控立即透传且停止后续章节',
      isPromptedNimiGateError(regenThrown) && regenCalls === 1)

    for (const [label, fn] of [
      ['aiContinuityAuditWithStatus', () => aiContinuityAuditWithStatus('设定', '正文')],
      ['aiForeshadowReviewWithStatus', () => aiForeshadowReviewWithStatus('设定')],
      ['aiOocCheckWithStatus', () => aiOocCheckWithStatus('设定', '正文')],
    ] as const) {
      let thrown: unknown = null
      try {
        await fn()
      } catch (err) {
        thrown = err
      }
      ok(`${label} 遇到 prompted 门控时透传而非降级为失败文案`, isPromptedNimiGateError(thrown))
    }

    // 8. Clean non-intrusive onboarding & direct AI catch guard regressions (#36).
    const root = process.cwd()
    const readSrc = (rel: string) => readFileSync(resolve(root, rel), 'utf8')
    const appSrc = readSrc('src/App.tsx')
    const welcomeSrc = readSrc('src/components/app/WelcomeWizard.tsx')
    ok('首启向导期间不叠浮左下角 DataDock（避免 1280/1440 遮挡表单）',
      appSrc.includes('{!needWelcome && <DataDock />}'))
    ok('WelcomeWizard 无侵入式 Nimi 状态条且保留三选一干净开屏',
      !welcomeSrc.includes('data-nimi-welcome-status')
      && !welcomeSrc.includes('已连接到 Nimi PC')
      && !welcomeSrc.includes('浏览器本地草稿')
      && !welcomeSrc.includes('syncOrConnectNimiLibrary')
      && welcomeSrc.includes('写我的第一本书')
      && welcomeSrc.includes('先看看示例')
      && welcomeSrc.includes('我有备份')
      && welcomeSrc.includes('isNimiMode()'))

    // 8b. Non-intrusive NimiDataBar & transient-only NimiHostLayer render checks.
    const forbiddenStatusPhrases = [
      '已连接到 Nimi PC',
      '浏览器本地草稿',
      '未同步到 Nimi PC',
      '已原子提交到托管书库',
      '与 Nimi PC 已断开',
      'Nimi PC 授权已撤销',
    ]
    patchNimiRuntimeState({
      active: true,
      connectionMode: 'guest',
      pcDisplayName: '',
      conflictMessage: null,
      uncommittedDraft: false,
      lastCommitError: null,
      pendingGuestImport: null,
    })
    const guestDataBarHtml = renderToStaticMarkup(createElement(NimiDataBar))
    ok('NimiDataBar 访客态仅渲染中性备份与次级同步按钮且零状态横幅',
      guestDataBarHtml.includes('导出备份')
      && guestDataBarHtml.includes('导入备份')
      && guestDataBarHtml.includes('同步到 Nimi PC')
      && !guestDataBarHtml.includes('data-button-variant="primary"')
      && !guestDataBarHtml.includes('载入远端版')
      && !guestDataBarHtml.includes('保留本地提交')
      && forbiddenStatusPhrases.every(p => !guestDataBarHtml.includes(p)))

    patchNimiRuntimeState({
      active: true,
      connectionMode: 'connected',
      pcDisplayName: 'MyNimiPC',
      conflictMessage: null,
      uncommittedDraft: false,
      lastCommitError: null,
      pendingGuestImport: null,
    })
    const connectedDataBarHtml = renderToStaticMarkup(createElement(NimiDataBar))
    ok('NimiDataBar 正常已连接态同样零常驻连接徽标且无冲突按钮',
      connectedDataBarHtml.includes('导出备份')
      && connectedDataBarHtml.includes('导入备份')
      && connectedDataBarHtml.includes('同步到 Nimi PC')
      && !connectedDataBarHtml.includes('MyNimiPC')
      && !connectedDataBarHtml.includes('载入远端版')
      && !connectedDataBarHtml.includes('保留本地提交')
      && forbiddenStatusPhrases.every(p => !connectedDataBarHtml.includes(p)))

    patchNimiRuntimeState({
      active: true,
      connectionMode: 'guest',
      conflictMessage: 'stale-conflict',
    })
    const disconnectedConflictHtml = renderToStaticMarkup(createElement(NimiDataBar))
    ok('NimiDataBar 未连接时即使残留 conflictMessage 也不渲染冲突按钮',
      !disconnectedConflictHtml.includes('载入远端版')
      && !disconnectedConflictHtml.includes('保留本地提交'))

    patchNimiRuntimeState({
      active: true,
      connectionMode: 'connected',
      conflictMessage: '远端书库版本较新',
    })
    const connectedConflictHtml = renderToStaticMarkup(createElement(NimiDataBar))
    ok('NimiDataBar 仅在 connected && conflictMessage 时渲染冲突处理按钮',
      connectedConflictHtml.includes('载入远端版')
      && connectedConflictHtml.includes('保留本地提交'))

    const noop = () => {}
    patchNimiRuntimeState({
      active: true,
      connectionMode: 'guest',
      conflictMessage: null,
      uncommittedDraft: false,
      lastCommitError: null,
      pendingGuestImport: null,
    })
    const healthyGuestHostHtml = renderToStaticMarkup(
      createElement(NimiHostLayer, { onLibraryChanged: noop, onSessionCleared: noop }),
    )
    patchNimiRuntimeState({
      active: true,
      connectionMode: 'connected',
      conflictMessage: null,
      uncommittedDraft: false,
      lastCommitError: null,
      pendingGuestImport: null,
    })
    const healthyConnectedHostHtml = renderToStaticMarkup(
      createElement(NimiHostLayer, { onLibraryChanged: noop, onSessionCleared: noop }),
    )
    ok('NimiHostLayer 在正常访客态与正常已连接态均返回 null（零常驻横幅）',
      healthyGuestHostHtml === '' && healthyConnectedHostHtml === '')

    patchNimiRuntimeState({
      active: true,
      connectionMode: 'connected',
      pendingGuestImport: { viewKey: 'acct-1', projectCount: 1, projectNames: ['试写草稿'] },
    })
    const transientHostHtml = renderToStaticMarkup(
      createElement(NimiHostLayer, { onLibraryChanged: noop, onSessionCleared: noop }),
    )
    ok('NimiHostLayer 仅在瞬时异常或待确认草稿导入时渲染顶栏',
      transientHostHtml.includes('data-nimi-host-banners')
      && transientHostHtml.includes('导入到当前书库'))

    // 8c. P3 regression: NimiHostLayer trims duplicate platform connection/revocation chrome
    //     while preserving App-owned data warnings (disconnected-dirty, commit error, conflict).
    patchNimiRuntimeState({
      active: true,
      connectionMode: 'revoked',
      pendingGuestImport: null,
      conflictMessage: null,
      uncommittedDraft: false,
      lastCommitError: null,
    })
    const revokedHostHtml = renderToStaticMarkup(
      createElement(NimiHostLayer, { onLibraryChanged: noop, onSessionCleared: noop }),
    )
    ok('NimiHostLayer 在 revoked 态不再渲染重复平台授权撤销横幅（由 <nimi-shell> 承载）',
      revokedHostHtml === '')

    patchNimiRuntimeState({
      active: true,
      connectionMode: 'disconnected-dirty',
      pendingGuestImport: null,
      conflictMessage: null,
      uncommittedDraft: true,
      lastCommitError: '当前有未提交的本地修改暂留在内存中，恢复连接后会自动继续提交；也可先导出本地备份。',
    })
    const disconnectedDirtyHtml = renderToStaticMarkup(
      createElement(NimiHostLayer, { onLibraryChanged: noop, onSessionCleared: noop }),
    )
    ok('NimiHostLayer 在 disconnected-dirty 态保留未提交数据警告且不含重复平台重连按钮',
      disconnectedDirtyHtml.includes('存在未提交草稿')
      && !disconnectedDirtyHtml.includes('重新连接 Nimi PC')
      && !disconnectedDirtyHtml.includes('重试提交'))

    patchNimiRuntimeState({
      active: true,
      connectionMode: 'connected',
      pendingGuestImport: null,
      conflictMessage: null,
      uncommittedDraft: true,
      lastCommitError: '写入托管书库超时',
    })
    const commitErrorHtml = renderToStaticMarkup(
      createElement(NimiHostLayer, { onLibraryChanged: noop, onSessionCleared: noop }),
    )
    ok('NimiHostLayer 在已连接提交失败态保留业务保存失败警告与重试提交按钮',
      commitErrorHtml.includes('存在未提交草稿')
      && commitErrorHtml.includes('写入托管书库超时')
      && commitErrorHtml.includes('重试提交')
      && !commitErrorHtml.includes('重新连接 Nimi PC'))

    patchNimiRuntimeState({
      active: true,
      connectionMode: 'connected',
      pendingGuestImport: null,
      conflictMessage: '远端书库版本较新',
      uncommittedDraft: true,
      lastCommitError: '远端书库版本较新',
    })
    const conflictHostHtml = renderToStaticMarkup(
      createElement(NimiHostLayer, { onLibraryChanged: noop, onSessionCleared: noop }),
    )
    ok('NimiHostLayer 在冲突态保留版本冲突处理条',
      conflictHostHtml.includes('托管书库版本冲突')
      && conflictHostHtml.includes('载入远端已提交版')
      && conflictHostHtml.includes('保留本地并提交'))

    // 8d. App Shell 0.27 isNimiSlotReady regression in NimiAISlotsPanel.
    patchNimiRuntimeState({
      active: true,
      connectionMode: 'connected',
      slots: {
        writing: {
          slotId: 'writing',
          capabilityContract: 'text.generate',
          label: 'Story Writing',
          modelName: 'demo-local-7b',
          source: 'local',
          posture: 'local-configured',
          ready: true,
        },
        review: {
          slotId: 'review',
          capabilityContract: 'text.generate',
          label: 'Manuscript Review',
          modelName: 'demo-review-7b',
          source: 'local',
          posture: 'local-unavailable',
          ready: false,
        },
      },
    })
    const slotsPanelHtml = renderToStaticMarkup(createElement(NimiAISlotsPanel))
    ok('NimiAISlotsPanel 经 isNimiSlotReady 准确区分 ready=true 与 ready=false（暂不可用）',
      slotsPanelHtml.includes('已配置')
      && slotsPanelHtml.includes('暂不可用')
      && slotsPanelHtml.includes('未配置'))

    resetNimiRuntimeForTests()

    const guardedCallers = [
      'src/components/editor/useManualSummary.ts',
      'src/lib/creative/creativeSession.ts',
      'src/components/outline/PlotCanvas.tsx',
      'src/components/audit/CheckTools.tsx',
      'src/components/audit/ManuscriptCheckPanel.tsx',
      'src/components/app/Dashboard.tsx',
      'src/components/tavern/useFreeTurn.ts',
      'src/components/tavern/TavernPlot.tsx',
    ]
    ok('关键直接 AI 调用点全部守卫 isPromptedNimiGateError 避免冗余红错',
      guardedCallers.every(rel => readSrc(rel).includes('isPromptedNimiGateError')))

    // 9. Track 2 live regression (#56): Nimi host banner is in-flow and toasts offset below it.
    const hostLayerSrc = readSrc('src/components/nimi/NimiHostLayer.tsx')
    const dialogsSrc = readSrc('src/components/dialogs/dialogs.tsx')
    ok('NimiHostLayer 采用文档流顶栏并同步 --nimi-banner-h（避免压住工具栏与欢迎图标）',
      !hostLayerSrc.includes('fixed top-3')
      && hostLayerSrc.includes('--nimi-banner-h')
      && hostLayerSrc.includes('shrink-0 w-full'))
    ok('Toast 容器按 --nimi-banner-h 自动下移（避免与 Nimi 同步告警条重叠）',
      dialogsSrc.includes('var(--nimi-banner-h, 0px)'))

    // 10. Track 2 P0 regression (#62): lifecycle starts once in main.tsx, never inside remountable NimiHostLayer.
    const mainSrc = readSrc('src/main.tsx')
    ok('Nimi 宿主生命周期仅在 main.tsx 根入口启动一次（NimiHostLayer 重挂载不销毁 activeManaged）',
      mainSrc.includes('startNimiGuestLifecycle()')
      && !hostLayerSrc.includes('startNimiGuestLifecycle'))

    setNimiModeForTests(false)
    ok('非 Nimi 模式下保留社区投稿广场页签', tabVisible('community', { type: 'full', features: [], pack: DEFAULT_PACK }))
  } finally {
    setNimiModeForTests(null)
    resetNimiRuntimeForTests()
    resetTaskCenter()
  }

  console.log(`\n———— nimiRuntime：${pass} 通过 / ${fail} 失败 ————`)
  // react-dom/client (transitively loaded by dialogs.tsx) initializes scheduler's MessageChannel
  // whose MessagePort keeps Node's event loop alive unless explicitly exited.
  process.exit(fail > 0 ? 1 : 0)
}

void run()
