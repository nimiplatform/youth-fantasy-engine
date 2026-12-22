import crypto from 'node:crypto'
import type { NimiAppScope, NimiAppSessionSnapshot, NimiShellElement } from '@nimiplatform/app-shell'
import type { NimiLocalAppAssetRecord } from '@nimiplatform/sdk/app'
import { ops, setCurrentProject } from '@/lib/db/core'
import { setNimiModeForTests } from '@/lib/nimi/mode'
import {
  attachNimiShellBridge,
  getNimiRuntimeSnapshot,
  resetNimiRuntimeForTests,
  setNimiRuntimeTestHooks,
} from '@/lib/nimi/runtime'
import {
  configureNimiGuestLifecycleForTests,
  discardGuestDrafts,
  getActiveNimiManagedStore,
  handleNimiScopeConnected,
  handleNimiScopeDisconnected,
  handleNimiScopeRevoked,
  importGuestDraftsToNimi,
  resolveNimiConflictKeepLocal,
  syncOrConnectNimiLibrary,
} from '@/lib/nimi/guestLifecycle'
import { createNimiManagedStore } from '@/lib/nimi/managedStoreOps'
import { resetTaskCenter, startTask, tasksSnapshot } from '@/lib/ai/aiTaskCenter'
import { keyPathOf } from '@/lib/storage/schemaRegistry'
import type { StoreOps } from '@/lib/storage/storeOps'
import type { Chapter, Project, Volume } from '@/lib/types'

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

function makeFreshMemoryStore(): StoreOps {
  const map = new Map<string, Map<string, unknown>>()
  const tableOf = (store: string) => {
    let t = map.get(store)
    if (!t) {
      t = new Map()
      map.set(store, t)
    }
    return t
  }
  return {
    async getAll<T>(store: string): Promise<T[]> {
      return [...tableOf(store).values()] as T[]
    },
    async get<T>(store: string, key: string): Promise<T | undefined> {
      return tableOf(store).get(key) as T | undefined
    },
    async put(store: string, value: unknown): Promise<void> {
      const kp = keyPathOf(store)
      const key = String((value as Record<string, unknown>)[kp])
      tableOf(store).set(key, value)
    },
    async del(store: string, key: string): Promise<void> {
      tableOf(store).delete(key)
    },
    async getAllByIndex<T>(store: string, indexName: string, value: unknown): Promise<T[]> {
      return [...tableOf(store).values()].filter(r => (r as Record<string, unknown>)[indexName] === value) as T[]
    },
    async bulkPut(store: string, values: unknown[]): Promise<void> {
      for (const v of values) await this.put(store, v)
    },
    async bulkDel(store: string, keys: (string | number)[]): Promise<void> {
      for (const k of keys) tableOf(store).delete(String(k))
    },
  }
}

function makeAccountRuntime(viewKey: string) {
  const docs = new Map<string, string>()
  const assets = new Map<string, { bytes: Uint8Array; record: NimiLocalAppAssetRecord }>()

  const makeNotFound = (p: string) => Object.assign(new Error(`APP_STORAGE_ENTRY_NOT_FOUND: ${p}`), {
    reasonCode: 'APP_STORAGE_ENTRY_NOT_FOUND',
  })

  const createScope = (scopeViewKey: string = viewKey) => {
    const controller = new AbortController()
    const client = {
      storage: {
        async readJson(p: string) {
          if (controller.signal.aborted) throw new Error('SCOPE_ABORTED')
          const raw = docs.get(p)
          if (raw === undefined) throw makeNotFound(p)
          return JSON.parse(raw)
        },
        async writeJson(p: string, v: unknown) {
          if (controller.signal.aborted) throw new Error('SCOPE_ABORTED')
          docs.set(p, JSON.stringify(v))
        },
        async removeJson(p: string) {
          if (controller.signal.aborted) throw new Error('SCOPE_ABORTED')
          docs.delete(p)
        },
        assets: {
          async stat(p: string) {
            if (controller.signal.aborted) throw new Error('SCOPE_ABORTED')
            const entry = assets.get(p)
            if (!entry) throw makeNotFound(p)
            return entry.record
          },
          async list() {
            if (controller.signal.aborted) throw new Error('SCOPE_ABORTED')
            return { assets: [...assets.values()].map(v => v.record), nextCursor: undefined }
          },
          async write(input: { relativePath: string; body: Uint8Array; mediaType?: string; overwrite?: boolean; expectedSha256?: string }) {
            if (controller.signal.aborted) throw new Error('SCOPE_ABORTED')
            if (input.expectedSha256 && input.overwrite) throw new Error('invalid overwrite + expectedSha256')
            const existing = assets.get(input.relativePath)
            if (input.expectedSha256 && (!existing || existing.record.sha256 !== input.expectedSha256)) {
              throw new Error('ASSET_CONFLICT')
            }
            if (!input.expectedSha256 && input.overwrite === false && existing) {
              throw new Error('ASSET_ALREADY_EXISTS')
            }
            const bytes = new Uint8Array(input.body)
            const sha256 = `sha256:${crypto.createHash('sha256').update(bytes).digest('hex')}`
            const now = new Date().toISOString()
            const record: NimiLocalAppAssetRecord = {
              relativePath: input.relativePath,
              mediaType: input.mediaType ?? 'application/json',
              sizeBytes: bytes.byteLength,
              sha256,
              createdAt: existing?.record.createdAt ?? now,
              updatedAt: now,
            }
            assets.set(input.relativePath, { bytes, record })
            return record
          },
          async read(input: { relativePath: string }) {
            if (controller.signal.aborted) throw new Error('SCOPE_ABORTED')
            const entry = assets.get(input.relativePath)
            if (!entry) throw makeNotFound(input.relativePath)
            return {
              asset: entry.record,
              range: { offset: 0, length: entry.bytes.byteLength, totalSize: entry.bytes.byteLength },
              body: (async function* () {
                yield new Uint8Array(entry.bytes)
              })(),
            }
          },
          async remove(p: string) {
            if (controller.signal.aborted) throw new Error('SCOPE_ABORTED')
            assets.delete(p)
          },
        },
      },
    } as unknown as NimiAppScope['client']

    const scope: NimiAppScope = {
      client,
      features: { ai: true, storage: true, modelSettings: true } as unknown as NimiAppScope['features'],
      signal: controller.signal,
      viewKey: scopeViewKey,
    }
    return { scope, controller }
  }

  const overwriteRemoteJson = (relativePath: string, value: unknown) => {
    const bytes = new TextEncoder().encode(JSON.stringify(value))
    const sha256 = `sha256:${crypto.createHash('sha256').update(bytes).digest('hex')}`
    const now = new Date().toISOString()
    const existing = assets.get(relativePath)
    const record: NimiLocalAppAssetRecord = {
      relativePath,
      mediaType: 'application/json',
      sizeBytes: bytes.byteLength,
      sha256,
      createdAt: existing?.record.createdAt ?? now,
      updatedAt: now,
    }
    assets.set(relativePath, { bytes, record })
  }

  return { createScope, assets, overwriteRemoteJson }
}

function makeIsolatedScope(viewKey: string): NimiAppScope {
  return makeAccountRuntime(viewKey).createScope().scope
}

async function run() {
  console.log('—— nimiGuestLifecycle：访客草稿隔离 / 显式确认导入 / 切号与撤销清内存 ——')
  const guestOps = makeFreshMemoryStore()
  const noopKb = {
    list: async () => [],
    put: async () => {},
    del: async () => {},
    getBody: async () => '',
    putBody: async () => {},
    delBody: async () => {},
    clearProject: async () => {},
  }
  const noopVec = {
    load: async () => [],
    bulkPut: async () => {},
    delByRef: async () => {},
    clearProject: async () => {},
    stats: async () => ({ chunks: 0, chapters: 0, docs: 0, baseless: 0, model: '', updatedAt: 0 }),
    index: async () => ({ hashes: new Map<string, string>(), refs: new Set<string>() }),
  }

  try {
    setNimiModeForTests(true)
    resetNimiRuntimeForTests()
    configureNimiGuestLifecycleForTests({ guestOps, guestKb: noopKb, guestVec: noopVec, debounceMs: 0 })

    // 1. Write a draft in guest mode BEFORE connecting Nimi PC.
    const guestProject: Project = {
      id: 'guest-book-1',
      name: '未登录试写草稿',
      intro: '访客模式写下的第一章',
      createdAt: 1000,
      updatedAt: 1000,
      genre: '东方修真',
      projectType: 'full',
    }
    const guestVol: Volume = { id: 'g-vol-1', projectId: guestProject.id, order: 1, title: '第一卷', description: '', createdAt: 1000 }
    const guestCh: Chapter = {
      id: 'g-ch-1',
      projectId: guestProject.id,
      volumeId: guestVol.id,
      order: 1,
      title: '第一章 夜雨',
      content: '雨打青瓦，少年推开柴门。',
      summary: '开篇',
      wordCount: 11,
      status: '草稿',
      createdAt: 1000,
      updatedAt: 1000,
    }
    await ops.put('projects', guestProject)
    await ops.put('volumes', guestVol)
    await ops.put('chapters', guestCh)

    // 2. Connect to Account A -> MUST NOT silently merge guest drafts! Must surface explicit one-time confirmation banner!
    const scopeA = makeIsolatedScope('acct-a')
    await handleNimiScopeConnected(scopeA, 'acct-a')

    const snapA = getNimiRuntimeSnapshot()
    const acctAProjectsBeforeImport = await ops.getAll<Project>('projects')
    ok('连接账号 A 后不静默合并访客草稿', acctAProjectsBeforeImport.length === 0)
    ok('连接账号 A 后弹出一次性草稿导入确认状态',
      snapA.pendingGuestImport !== null
      && snapA.pendingGuestImport.projectCount === 1
      && snapA.pendingGuestImport.projectNames[0] === '未登录试写草稿')

    // 3. Explicit user confirmation -> imports guest draft into Account A, commits atomically, and clears guest DB!
    const imported = await importGuestDraftsToNimi()
    ok('显式确认导入返回导入数量 1', imported.importedCount === 1)
    ok('导入完成后隐藏确认横幅', getNimiRuntimeSnapshot().pendingGuestImport === null)
    const guestProjectsAfterImport = await guestOps.getAll<Project>('projects')
    ok('提交验证成功后清空浏览器访客草稿避免重复提示', guestProjectsAfterImport.length === 0)

    // Verify Account A Runtime durably holds the imported book and chapter!
    const verifyA = createNimiManagedStore(scopeA, { debounceMs: 0 })
    await verifyA.hydrate()
    const persistedAProjects = await verifyA.storeOps.getAll<Project>('projects')
    const persistedAChapters = await verifyA.storeOps.getAll<Chapter>('chapters')
    ok('账号 A 托管书库已持久保存导入的作品与章节',
      persistedAProjects.length === 1
      && persistedAProjects[0]!.name === '未登录试写草稿'
      && persistedAChapters.length === 1
      && persistedAChapters[0]!.content === '雨打青瓦，少年推开柴门。')
    verifyA.dispose()

    // 4. Start a running AI task under Account A, then switch to Account B -> must abort task and isolate memory!
    setCurrentProject(persistedAProjects[0]!.id)
    let taskAborted = false
    resetTaskCenter()
    startTask({
      ownerTab: 'editor',
      title: '长任务',
      kind: 'test-long',
      run: (ctx) => new Promise((_resolve, reject) => {
        ctx.signal.addEventListener('abort', () => {
          taskAborted = true
          reject(new Error('aborted'))
        })
      }),
    })
    const scopeB = makeIsolatedScope('acct-b')
    await handleNimiScopeConnected(scopeB, 'acct-b')
    ok('切换账号 B 时立即中止账号 A 的运行中 AI 任务', taskAborted && tasksSnapshot().length === 0)
    const acctBProjects = await ops.getAll<Project>('projects')
    ok('账号 B 看不到任何账号 A 的私密作品数据', acctBProjects.length === 0)

    // 5. Write private book to Account B, then revoke -> clears memory completely & returns to guestOps!
    await ops.put('projects', {
      id: 'acct-b-secret',
      name: '账号B私密新书',
      intro: '',
      createdAt: 2000,
      updatedAt: 2000,
    })
    await guestOps.put('projects', {
      id: 'guest-temp-2',
      name: '待丢弃草稿',
      intro: '',
      createdAt: 2001,
      updatedAt: 2001,
    })
    handleNimiScopeRevoked()
    ok('权限撤销后状态切为 revoked', getNimiRuntimeSnapshot().connectionMode === 'revoked')
    const afterRevokeProjects = await ops.getAll<Project>('projects')
    ok('权限撤销后内存中零账号 B 私密数据残留',
      !afterRevokeProjects.some(p => p.id === 'acct-b-secret'))

    // 6. Explicit discardGuestDrafts removes guest drafts cleanly without merging!
    await discardGuestDrafts()
    ok('显式丢弃草稿清空本地访客库', (await guestOps.getAll<Project>('projects')).length === 0)

    // 7. Regression: transient Web disconnect (`nimi:disconnected({ retained: true })` followed IMMEDIATELY
    //    by `nimi:scope-change({ scope: null, viewKey })`) MUST NOT purge uncommitted drafts or switch back to guest!
    configureNimiGuestLifecycleForTests({ guestOps, guestKb: noopKb, guestVec: noopVec, debounceMs: 60_000 })
    const scopeC = makeIsolatedScope('acct-c')
    const shellEvents = new EventTarget()
    let fakeScope: NimiAppScope | null = scopeC
    let fakeSnap: NimiAppSessionSnapshot = {
      webView: null,
      pendingRevocation: false,
      identity: {
        status: 'signed-in',
        user: { displayName: '作者C' },
        viewKey: 'acct-c',
        signal: new AbortController().signal,
      },
      runtime: { status: 'connected', scope: scopeC, displayName: 'MyPC' },
      busy: 'none',
      issue: null,
      revoked: false,
      view: { viewKey: 'acct-c', scope: scopeC },
    }
    const fakeShell = {
      ready: true,
      get scope() {
        return fakeScope
      },
      get snapshot() {
        return fakeSnap
      },
      listSlotStates: () => [],
      addEventListener: shellEvents.addEventListener.bind(shellEvents),
      removeEventListener: shellEvents.removeEventListener.bind(shellEvents),
    } as unknown as NimiShellElement

    const detachBridge = attachNimiShellBridge(
      {
        onScopeConnected: handleNimiScopeConnected,
        onScopeDisconnected: handleNimiScopeDisconnected,
        onScopeRevoked: handleNimiScopeRevoked,
      },
      fakeShell,
    )
    await new Promise(resolve => setTimeout(resolve, 20))

    // Write an uncommitted draft under Account C (debounceMs = 60s so it is uncommitted).
    await ops.put('projects', {
      id: 'acct-c-draft',
      name: '断线保留未提交草稿',
      intro: '',
      createdAt: 3000,
      updatedAt: 3000,
    })
    ok('写入草稿后标记 uncommittedDraft=true', getNimiRuntimeSnapshot().uncommittedDraft === true)

    // Simulate real <nimi-shell> transient Web disconnect sequence:
    // (1) snapshot.view retains viewKey with scope: null,
    // (2) nimi:disconnected({ manual: false, retained: true }),
    // (3) IMMEDIATELY nimi:scope-change({ scope: null, viewKey: 'acct-c' }).
    fakeScope = null
    fakeSnap = {
      ...fakeSnap,
      runtime: { status: 'disconnected', displayName: 'MyPC' },
      view: { viewKey: 'acct-c', scope: null },
    }
    shellEvents.dispatchEvent(new CustomEvent('nimi:disconnected', { detail: { manual: false, retained: true } }))
    shellEvents.dispatchEvent(new CustomEvent('nimi:scope-change', { detail: { scope: null, viewKey: 'acct-c' } }))
    await new Promise(resolve => setTimeout(resolve, 20))

    const snapDuringTransient = getNimiRuntimeSnapshot()
    const projectsDuringTransient = await ops.getAll<Project>('projects')
    ok('瞬断事件序列（disconnected retained=true 后紧跟 scope-change scope=null）保留未提交草稿且不清空',
      snapDuringTransient.connectionMode === 'disconnected-dirty'
      && snapDuringTransient.uncommittedDraft === true
      && projectsDuringTransient.some(p => p.id === 'acct-c-draft'))

    // Subsequent true sign-out (view cleared -> null, scope-change viewKey: null) DOES purge private state cleanly!
    fakeSnap = {
      webView: null,
      pendingRevocation: false,
      identity: { status: 'signed-out' },
      runtime: { status: 'disconnected' },
      busy: 'none',
      issue: null,
      revoked: false,
      view: null,
    }
    shellEvents.dispatchEvent(new CustomEvent('nimi:scope-change', { detail: { scope: null, viewKey: null } }))
    await new Promise(resolve => setTimeout(resolve, 20))
    const projectsAfterSignOut = await ops.getAll<Project>('projects')
    ok('瞬断后若用户真正退出登录（view=null）则正常清理私密状态',
      !projectsAfterSignOut.some(p => p.id === 'acct-c-draft')
      && getNimiRuntimeSnapshot().connectionMode === 'guest')
    detachBridge()

    // 8. P0 regression (#62): duplicate same-scope connect callback during debounced project creation
    //    MUST NOT dispose activeManaged or discard unflushed newly created books/chapters!
    configureNimiGuestLifecycleForTests({ guestOps, guestKb: noopKb, guestVec: noopVec, debounceMs: 50 })
    const scopeD = makeIsolatedScope('acct-d')
    await handleNimiScopeConnected(scopeD, 'acct-d')
    await ops.put('projects', {
      id: 'proj-track2',
      name: '星海剑录Track2',
      intro: '新建书籍持久化回归',
      createdAt: 4000,
      updatedAt: 4000,
    })
    await ops.put('chapters', {
      id: 'ch-track2-1',
      projectId: 'proj-track2',
      volumeId: 'vol-track2-1',
      order: 1,
      title: '第1章 启程',
      content: '星海剑录正文落地测试',
      summary: '',
      wordCount: 10,
      status: '草稿',
      createdAt: 4000,
      updatedAt: 4000,
    })
    // Trigger duplicate connect with the SAME live scope BEFORE the 50ms debounce fires!
    await handleNimiScopeConnected(scopeD, 'acct-d')
    const immediatelyAfterDup = await ops.getAll<Project>('projects')
    ok('同 scope 重入不销毁 activeManaged、新建作品立即仍在内存中',
      immediatelyAfterDup.some(p => p.id === 'proj-track2'))
    // Wait for the original 50ms debounced flush to commit to Runtime (bounded wait to avoid CPU-load flake).
    const flushDeadline = Date.now() + 1000
    while (getNimiRuntimeSnapshot().uncommittedDraft && Date.now() < flushDeadline) {
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    ok('同 scope 重入后防抖提交正常落盘（uncommittedDraft=false）',
      getNimiRuntimeSnapshot().uncommittedDraft === false)
    // Verify a cold reload from the same Runtime storage recovers the newly created book & chapter!
    configureNimiGuestLifecycleForTests({ guestOps: makeFreshMemoryStore(), guestKb: noopKb, guestVec: noopVec, debounceMs: 0 })
    await handleNimiScopeConnected(scopeD, 'acct-d')
    const reloadedProjects = await ops.getAll<Project>('projects')
    const reloadedChapters = await ops.getAll<Chapter>('chapters')
    ok('清本地后冷重载从 Runtime 托管书库完整读回新建作品与章节',
      reloadedProjects.some(p => p.id === 'proj-track2' && p.name === '星海剑录Track2')
      && reloadedChapters.some(c => c.id === 'ch-track2-1' && c.content === '星海剑录正文落地测试'))

    // 9. P1 regression: same-identity transient disconnect (scope aborted while uncommittedDraft === true)
    //    followed by same-identity reconnect with a fresh scope MUST preserve uncommitted edits
    //    and flush them to the new scope (while still detecting CAS conflicts & wiping on account switch).
    configureNimiGuestLifecycleForTests({ guestOps: makeFreshMemoryStore(), guestKb: noopKb, guestVec: noopVec, debounceMs: 60_000 })
    const runtimeE = makeAccountRuntime('acct-e')
    const connE1 = runtimeE.createScope()
    await handleNimiScopeConnected(connE1.scope, 'acct-e')

    const baseProjectE: Project = {
      id: 'proj-e-1',
      name: '断线重连测试书',
      intro: '初始简介',
      createdAt: 5000,
      updatedAt: 5000,
      genre: '都市异能',
      projectType: 'full',
    }
    const baseChapterE: Chapter = {
      id: 'ch-e-1',
      projectId: baseProjectE.id,
      volumeId: 'vol-e-1',
      order: 1,
      title: '第1章 初始',
      content: '已提交的初稿正文',
      summary: '',
      wordCount: 8,
      status: '草稿',
      createdAt: 5000,
      updatedAt: 5000,
    }
    await ops.put('projects', baseProjectE)
    await ops.put('chapters', baseChapterE)
    await getActiveNimiManagedStore()!.flush()

    // User edits the chapter while debounce is pending (uncommittedDraft === true).
    await ops.put('chapters', {
      ...baseChapterE,
      content: '断线前刚写完的未提交关键剧情',
      updatedAt: 5100,
    })
    ok('同账号断线前存在未提交编辑（uncommittedDraft=true）',
      getNimiRuntimeSnapshot().uncommittedDraft === true)

    // Transient disconnect aborts old scope while retaining view.
    connE1.controller.abort()
    handleNimiScopeDisconnected({ manual: false, retained: true })
    ok('瞬断后进入 disconnected-dirty 且未提交内容仍在内存',
      getNimiRuntimeSnapshot().connectionMode === 'disconnected-dirty'
      && (await ops.get<Chapter>('chapters', 'ch-e-1'))?.content === '断线前刚写完的未提交关键剧情')

    // Same identity reconnects with a brand-new live scope -> must preserve & flush to new scope!
    const connE2 = runtimeE.createScope()
    await handleNimiScopeConnected(connE2.scope, 'acct-e')
    const chAfterReconnect = await ops.get<Chapter>('chapters', 'ch-e-1')
    const snapAfterReconnect = getNimiRuntimeSnapshot()
    ok('同账号重连后保留未提交编辑并自动提交到新 scope（不清空）',
      chAfterReconnect?.content === '断线前刚写完的未提交关键剧情'
      && snapAfterReconnect.connectionMode === 'connected'
      && snapAfterReconnect.uncommittedDraft === false
      && snapAfterReconnect.dirtyCount === 0
      && snapAfterReconnect.conflictMessage === null)

    // Cold reload from Runtime storage verifies durable commit on the new scope!
    const verifyE = createNimiManagedStore(connE2.scope, { debounceMs: 0 })
    await verifyE.hydrate()
    ok('同账号重连自动提交结果已持久落盘（冷重载可完整读回）',
      (await verifyE.storeOps.get<Chapter>('chapters', 'ch-e-1'))?.content === '断线前刚写完的未提交关键剧情')
    verifyE.dispose()

    // CAS conflict guard: if remote changed while offline, rebind + flush MUST surface CAS conflict
    // without wiping local uncommitted edits!
    await ops.put('chapters', {
      ...baseChapterE,
      content: '离线期间冲突待解决的本地新稿',
      updatedAt: 5200,
    })
    connE2.controller.abort()
    handleNimiScopeDisconnected({ manual: false, retained: true })

    // Simulate another device advancing the remote book manifest while this tab was disconnected.
    const bookManifestPathE = 'books/b-proj-e-1/manifest.json'
    const remoteBookRawE = JSON.parse(
      new TextDecoder().decode(runtimeE.assets.get(bookManifestPathE)!.bytes),
    ) as Record<string, unknown>
    runtimeE.overwriteRemoteJson(bookManifestPathE, {
      ...remoteBookRawE,
      revision: 99,
      updatedAt: 9999,
    })

    const connE3 = runtimeE.createScope()
    await handleNimiScopeConnected(connE3.scope, 'acct-e')
    const snapOnConflict = getNimiRuntimeSnapshot()
    const localDuringConflict = await ops.get<Chapter>('chapters', 'ch-e-1')
    ok('断线期间远端变更时重连仍触发 CAS 冲突且保留本地未提交修改',
      snapOnConflict.connectionMode === 'connected'
      && Boolean(snapOnConflict.conflictMessage)
      && snapOnConflict.uncommittedDraft === true
      && localDuringConflict?.content === '离线期间冲突待解决的本地新稿')

    // User resolves conflict by keeping local -> persists cleanly!
    await resolveNimiConflictKeepLocal()
    const snapAfterResolve = getNimiRuntimeSnapshot()
    ok('重连冲突后选择保留本地并提交可干净落盘',
      snapAfterResolve.conflictMessage === null
      && snapAfterResolve.uncommittedDraft === false)

    // Fail-closed guard: rebindScope MUST reject cross-account scopes, and switching accounts
    // from disconnected-dirty MUST still wipe Account E's uncommitted edits!
    let crossRebindRejected = false
    try {
      getActiveNimiManagedStore()!.rebindScope(makeIsolatedScope('acct-f'))
    } catch {
      crossRebindRejected = true
    }
    ok('rebindScope 严格拒绝跨账号 viewKey 重绑', crossRebindRejected)

    await ops.put('chapters', {
      ...baseChapterE,
      content: '账号E未提交私密草稿不可泄露给账号F',
      updatedAt: 5300,
    })
    connE3.controller.abort()
    handleNimiScopeDisconnected({ manual: false, retained: true })
    await handleNimiScopeConnected(makeIsolatedScope('acct-f'), 'acct-f')
    const acctFChapters = await ops.getAll<Chapter>('chapters')
    ok('disconnected-dirty 状态下切换不同账号 F 仍彻底清空账号 E 未提交私密修改',
      acctFChapters.length === 0 && getNimiRuntimeSnapshot().viewKey === 'acct-f')

    // 10. App Shell lifecycle regressions:
    //     (a) nimi:revoked + nimi:scope-change(reason='revoked') + nimi:state-change preserves revoked mode & clears metadata
    //     (b) explicit signed-out clears revocation lock via state-change (when scope/viewKey already null) AND via scope-change
    //     (c) manual-disconnect purges uncommitted drafts (never stays disconnected-dirty)
    //     (d) cross-account viewKey change while transiently disconnected immediately purges prior account private state
    configureNimiGuestLifecycleForTests({ guestOps: makeFreshMemoryStore(), guestKb: noopKb, guestVec: noopVec, debounceMs: 60_000 })
    const runtimeG = makeAccountRuntime('acct-g')
    const connG = runtimeG.createScope()
    const shellEventsG = new EventTarget()
    let fakeScopeG: NimiAppScope | null = connG.scope
    let fakeSnapG: NimiAppSessionSnapshot = {
      webView: null,
      pendingRevocation: false,
      identity: {
        status: 'signed-in',
        user: { displayName: '作者G' },
        viewKey: 'acct-g',
        signal: new AbortController().signal,
      },
      runtime: { status: 'connected', scope: connG.scope, displayName: 'PC-G' },
      busy: 'none',
      issue: null,
      revoked: false,
      view: { viewKey: 'acct-g', scope: connG.scope },
    }
    const fakeShellG = {
      ready: true,
      get scope() {
        return fakeScopeG
      },
      get snapshot() {
        return fakeSnapG
      },
      listSlotStates: () => [],
      addEventListener: shellEventsG.addEventListener.bind(shellEventsG),
      removeEventListener: shellEventsG.removeEventListener.bind(shellEventsG),
    } as unknown as NimiShellElement

    const detachG = attachNimiShellBridge(
      {
        onScopeConnected: handleNimiScopeConnected,
        onScopeDisconnected: handleNimiScopeDisconnected,
        onScopeRevoked: handleNimiScopeRevoked,
      },
      fakeShellG,
    )
    await new Promise(resolve => setTimeout(resolve, 20))

    await ops.put('projects', {
      id: 'acct-g-secret',
      name: '账号G私密书',
      intro: '',
      createdAt: 6000,
      updatedAt: 6000,
    })

    // (a) Revocation sequence: nimi:revoked -> nimi:scope-change(reason='revoked') -> nimi:state-change
    fakeScopeG = null
    fakeSnapG = {
      webView: null,
      pendingRevocation: false,
      identity: { status: 'signed-out' },
      runtime: { status: 'disconnected' },
      busy: 'none',
      issue: { area: 'runtime', message: 'paused', reasonCode: 'RUNTIME_CLIENT_SOURCE_PAUSED' },
      revoked: true,
      view: null,
    }
    shellEventsG.dispatchEvent(new CustomEvent('nimi:revoked', { detail: { reasonCode: 'RUNTIME_CLIENT_SOURCE_PAUSED' } }))
    shellEventsG.dispatchEvent(new CustomEvent('nimi:scope-change', {
      detail: { scope: null, viewKey: null, retained: false, reason: 'revoked' },
    }))
    shellEventsG.dispatchEvent(new CustomEvent('nimi:state-change', { detail: { snapshot: fakeSnapG } }))
    await new Promise(resolve => setTimeout(resolve, 20))
    const snapAfterRevokeSeq = getNimiRuntimeSnapshot()
    const projectsAfterRevokeSeq = await ops.getAll<Project>('projects')
    ok('撤销事件序列（revoked → scope-change reason=revoked → state-change）保持 revoked 且清空私密元数据',
      snapAfterRevokeSeq.connectionMode === 'revoked'
      && snapAfterRevokeSeq.viewKey === null
      && snapAfterRevokeSeq.userDisplayName === ''
      && snapAfterRevokeSeq.pcDisplayName === ''
      && !projectsAfterRevokeSeq.some(p => p.id === 'acct-g-secret'))

    // (b1) Explicit signed-out AFTER revocation via state-change alone (scope/viewKey already null) clears revocation lock!
    fakeSnapG = {
      webView: null,
      pendingRevocation: false,
      identity: { status: 'signed-out' },
      runtime: { status: 'disconnected', reason: 'signed-out' },
      busy: 'none',
      issue: null,
      revoked: false,
      view: null,
    }
    shellEventsG.dispatchEvent(new CustomEvent('nimi:state-change', { detail: { snapshot: fakeSnapG } }))
    await new Promise(resolve => setTimeout(resolve, 20))
    ok('撤销后显式退出登录（state-change runtime.reason=signed-out）清除 revoked 锁定回到 guest',
      getNimiRuntimeSnapshot().connectionMode === 'guest' && getNimiRuntimeSnapshot().viewKey === null)

    // (b2) Explicit signed-out via nimi:scope-change(reason='signed-out') after revocation also clears revocation lock!
    shellEventsG.dispatchEvent(new CustomEvent('nimi:revoked', { detail: { reasonCode: 'RUNTIME_CLIENT_NOT_ADMITTED' } }))
    ok('再次撤销进入 revoked 状态', getNimiRuntimeSnapshot().connectionMode === 'revoked')
    shellEventsG.dispatchEvent(new CustomEvent('nimi:scope-change', {
      detail: { scope: null, viewKey: null, retained: false, reason: 'signed-out' },
    }))
    await new Promise(resolve => setTimeout(resolve, 20))
    ok('scope-change(reason=signed-out) 清除 revoked 锁定回到 guest',
      getNimiRuntimeSnapshot().connectionMode === 'guest')

    // (c) Manual disconnect with uncommitted draft MUST purge private state (retained=false, reason='manual-disconnect')
    const connG2 = runtimeG.createScope()
    fakeScopeG = connG2.scope
    fakeSnapG = {
      webView: null,
      pendingRevocation: false,
      identity: {
        status: 'signed-in',
        user: { displayName: '作者G' },
        viewKey: 'acct-g',
        signal: new AbortController().signal,
      },
      runtime: { status: 'connected', scope: connG2.scope, displayName: 'PC-G' },
      busy: 'none',
      issue: null,
      revoked: false,
      view: { viewKey: 'acct-g', scope: connG2.scope },
    }
    shellEventsG.dispatchEvent(new CustomEvent('nimi:scope-change', {
      detail: { scope: connG2.scope, viewKey: 'acct-g', retained: false, reason: 'connected' },
    }))
    await new Promise(resolve => setTimeout(resolve, 20))
    await ops.put('projects', {
      id: 'acct-g-manual-disc',
      name: '手动断开前未提交稿',
      intro: '',
      createdAt: 6100,
      updatedAt: 6100,
    })
    fakeScopeG = null
    fakeSnapG = {
      ...fakeSnapG,
      runtime: { status: 'disconnected', reason: 'manual-disconnect', displayName: 'PC-G' },
      view: null,
    }
    shellEventsG.dispatchEvent(new CustomEvent('nimi:scope-change', {
      detail: { scope: null, viewKey: null, retained: false, reason: 'manual-disconnect' },
    }))
    shellEventsG.dispatchEvent(new CustomEvent('nimi:disconnected', { detail: { manual: true, retained: false } }))
    await new Promise(resolve => setTimeout(resolve, 20))
    const projectsAfterManualDisc = await ops.getAll<Project>('projects')
    ok('manual-disconnect（retained=false）彻底清理私密状态且不留 disconnected-dirty',
      getNimiRuntimeSnapshot().connectionMode === 'guest'
      && getNimiRuntimeSnapshot().uncommittedDraft === false
      && !projectsAfterManualDisc.some(p => p.id === 'acct-g-manual-disc'))

    // (d) Cross-account viewKey change while transiently disconnected MUST immediately purge prior account drafts!
    const connG3 = runtimeG.createScope()
    fakeScopeG = connG3.scope
    fakeSnapG = {
      webView: null,
      pendingRevocation: false,
      identity: {
        status: 'signed-in',
        user: { displayName: '作者G' },
        viewKey: 'acct-g',
        signal: new AbortController().signal,
      },
      runtime: { status: 'connected', scope: connG3.scope, displayName: 'PC-G' },
      busy: 'none',
      issue: null,
      revoked: false,
      view: { viewKey: 'acct-g', scope: connG3.scope },
    }
    shellEventsG.dispatchEvent(new CustomEvent('nimi:scope-change', {
      detail: { scope: connG3.scope, viewKey: 'acct-g', retained: false, reason: 'connected' },
    }))
    await new Promise(resolve => setTimeout(resolve, 20))
    await ops.put('projects', {
      id: 'acct-g-cross-leak',
      name: '跨账号不可保留草稿',
      intro: '',
      createdAt: 6200,
      updatedAt: 6200,
    })
    // Transient disconnect retains acct-g
    fakeScopeG = null
    fakeSnapG = {
      ...fakeSnapG,
      runtime: { status: 'disconnected', displayName: 'PC-G' },
      view: { viewKey: 'acct-g', scope: null },
    }
    shellEventsG.dispatchEvent(new CustomEvent('nimi:disconnected', { detail: { manual: false, retained: true } }))
    shellEventsG.dispatchEvent(new CustomEvent('nimi:scope-change', {
      detail: { scope: null, viewKey: 'acct-g', retained: true, reason: 'transient-disconnect' },
    }))
    await new Promise(resolve => setTimeout(resolve, 20))
    ok('瞬断后 acct-g 草稿仍暂留内存', (await ops.getAll<Project>('projects')).some(p => p.id === 'acct-g-cross-leak'))

    // Different account viewKey appears with retained=false, reason='session-changed' (even before scope connects!)
    fakeSnapG = {
      webView: null,
      pendingRevocation: false,
      identity: {
        status: 'signed-in',
        user: { displayName: '作者H' },
        viewKey: 'acct-h',
        signal: new AbortController().signal,
      },
      runtime: { status: 'disconnected' },
      busy: 'none',
      issue: null,
      revoked: false,
      view: { viewKey: 'acct-h', scope: null },
    }
    shellEventsG.dispatchEvent(new CustomEvent('nimi:scope-change', {
      detail: { scope: null, viewKey: 'acct-h', retained: false, reason: 'session-changed' },
    }))
    await new Promise(resolve => setTimeout(resolve, 20))
    const projectsAfterCrossViewKey = await ops.getAll<Project>('projects')
    ok('瞬断后跨账号 viewKey 变化（retained=false, reason=session-changed）立即清空旧账号未提交草稿',
      !projectsAfterCrossViewKey.some(p => p.id === 'acct-g-cross-leak')
      && getNimiRuntimeSnapshot().connectionMode === 'guest'
      && getNimiRuntimeSnapshot().uncommittedDraft === false)
    detachG()

    // 11. Realistic @nimiplatform/app-shell@0.28.0 distinct viewKey namespaces (Hosted Web):
    //     identity.viewKey = 'identity-1', view.viewKey = 'web-1-1',
    //     scope1.viewKey = 'connection-1', scope2.viewKey = 'connection-2' (per-connection!),
    //     cross-account: identity.viewKey = 'identity-2', view.viewKey = 'web-2-1', scope3.viewKey = 'connection-3'.
    configureNimiGuestLifecycleForTests({ guestOps: makeFreshMemoryStore(), guestKb: noopKb, guestVec: noopVec, debounceMs: 60_000 })
    const webRuntime1 = makeAccountRuntime('web-1-1')
    const webConn1 = webRuntime1.createScope('connection-1')
    const webShellEvents = new EventTarget()
    let webFakeScope: NimiAppScope | null = webConn1.scope
    let webFakeSnap: NimiAppSessionSnapshot = {
      webView: null,
      pendingRevocation: false,
      identity: {
        status: 'signed-in',
        user: { displayName: '网页作者1' },
        viewKey: 'identity-1',
        signal: new AbortController().signal,
      },
      runtime: { status: 'connected', scope: webConn1.scope, displayName: 'WebPC-1' },
      busy: 'none',
      issue: null,
      revoked: false,
      view: { viewKey: 'web-1-1', scope: webConn1.scope },
    }
    const webFakeShell = {
      ready: true,
      get scope() {
        return webFakeScope
      },
      get snapshot() {
        return webFakeSnap
      },
      listSlotStates: () => [],
      addEventListener: webShellEvents.addEventListener.bind(webShellEvents),
      removeEventListener: webShellEvents.removeEventListener.bind(webShellEvents),
    } as unknown as NimiShellElement

    const detachWeb = attachNimiShellBridge(
      {
        onScopeConnected: handleNimiScopeConnected,
        onScopeDisconnected: handleNimiScopeDisconnected,
        onScopeRevoked: handleNimiScopeRevoked,
      },
      webFakeShell,
    )
    await new Promise(resolve => setTimeout(resolve, 20))
    ok('Hosted Web 连接后 snapshot.viewKey 保持稳定 web-1-1（不被 connection-1 覆盖）',
      getNimiRuntimeSnapshot().connectionMode === 'connected'
      && getNimiRuntimeSnapshot().viewKey === 'web-1-1')

    const webProj: Project = {
      id: 'web-proj-1',
      name: 'Hosted Web 断线重连长篇',
      intro: '三命名空间隔离测试',
      createdAt: 7000,
      updatedAt: 7000,
      genre: '奇幻',
      projectType: 'full',
    }
    const webCh: Chapter = {
      id: 'web-ch-1',
      projectId: webProj.id,
      volumeId: 'web-vol-1',
      order: 1,
      title: '第1章 跨瞬断重连',
      content: '初版已提交内容',
      summary: '',
      wordCount: 7,
      status: '草稿',
      createdAt: 7000,
      updatedAt: 7000,
    }
    await ops.put('projects', webProj)
    await ops.put('chapters', webCh)
    await getActiveNimiManagedStore()!.flush()

    // Edit chapter while debounce is pending (uncommitted draft in memory).
    await ops.put('chapters', {
      ...webCh,
      content: 'Hosted Web 瞬断前未提交正文（connection-1 → connection-2 必须保留并提交）',
      updatedAt: 7100,
    })

    // Hosted Web transient disconnect: scope1 aborted, view retains 'web-1-1', identity remains 'identity-1'.
    webConn1.controller.abort()
    webFakeScope = null
    webFakeSnap = {
      ...webFakeSnap,
      runtime: { status: 'disconnected', displayName: 'WebPC-1' },
      view: { viewKey: 'web-1-1', scope: null },
    }
    webShellEvents.dispatchEvent(new CustomEvent('nimi:disconnected', { detail: { manual: false, retained: true } }))
    webShellEvents.dispatchEvent(new CustomEvent('nimi:scope-change', {
      detail: { scope: null, viewKey: 'web-1-1', retained: true, reason: 'transient-disconnect' },
    }))
    webShellEvents.dispatchEvent(new CustomEvent('nimi:state-change', { detail: { snapshot: webFakeSnap } }))
    await new Promise(resolve => setTimeout(resolve, 20))
    ok('Hosted Web 瞬断（identity-1 + web-1-1）不误判为跨账号切换且保留未提交正文',
      getNimiRuntimeSnapshot().connectionMode === 'disconnected-dirty'
      && getNimiRuntimeSnapshot().viewKey === 'web-1-1'
      && Boolean((await ops.get<Chapter>('chapters', 'web-ch-1'))?.content.includes('connection-1 → connection-2')))

    // Hosted Web reconnects with a BRAND-NEW per-connection scope2.viewKey = 'connection-2' under stable 'web-1-1'!
    const webConn2 = webRuntime1.createScope('connection-2')
    webFakeScope = webConn2.scope
    webFakeSnap = {
      ...webFakeSnap,
      runtime: { status: 'connected', scope: webConn2.scope, displayName: 'WebPC-1' },
      view: { viewKey: 'web-1-1', scope: webConn2.scope },
    }
    webShellEvents.dispatchEvent(new CustomEvent('nimi:scope-change', {
      detail: { scope: webConn2.scope, viewKey: 'web-1-1', retained: false, reason: 'connected' },
    }))
    webShellEvents.dispatchEvent(new CustomEvent('nimi:state-change', { detail: { snapshot: webFakeSnap } }))
    await new Promise(resolve => setTimeout(resolve, 30))

    const chAfterWebReconnect = await ops.get<Chapter>('chapters', 'web-ch-1')
    const snapAfterWebReconnect = getNimiRuntimeSnapshot()
    ok('Hosted Web 同账号重连（connection-1 → connection-2，稳定 viewKey=web-1-1）rebindScope 成功并自动落盘未提交草稿',
      chAfterWebReconnect?.content === 'Hosted Web 瞬断前未提交正文（connection-1 → connection-2 必须保留并提交）'
      && snapAfterWebReconnect.connectionMode === 'connected'
      && snapAfterWebReconnect.viewKey === 'web-1-1'
      && snapAfterWebReconnect.uncommittedDraft === false)

    // Cold reload verifies durable commit via connection-2!
    const verifyWeb1 = createNimiManagedStore(webConn2.scope, { viewKey: 'web-1-1', debounceMs: 0 })
    await verifyWeb1.hydrate()
    ok('Hosted Web 重连自动提交内容可从 Runtime 托管存储冷重载读回',
      (await verifyWeb1.storeOps.get<Chapter>('chapters', 'web-ch-1'))?.content === 'Hosted Web 瞬断前未提交正文（connection-1 → connection-2 必须保留并提交）')
    verifyWeb1.dispose()

    // Explicit syncOrConnectNimiLibrary resolves stable web-1-1 (never overwriting viewKey with connection-2).
    setNimiRuntimeTestHooks({
      async requireRuntime() {
        return { ok: true, scope: webConn2.scope }
      },
    })
    await syncOrConnectNimiLibrary()
    setNimiRuntimeTestHooks(null)
    ok('syncOrConnectNimiLibrary 保持稳定 viewKey=web-1-1',
      getNimiRuntimeSnapshot().viewKey === 'web-1-1')

    // Cross-account rebindScope MUST reject web-2-1 even when connection viewKey differs.
    const webRuntime2 = makeAccountRuntime('web-2-1')
    const webConn3 = webRuntime2.createScope('connection-3')
    let webCrossRebindRejected = false
    try {
      getActiveNimiManagedStore()!.rebindScope(webConn3.scope, 'web-2-1')
    } catch {
      webCrossRebindRejected = true
    }
    ok('Hosted Web rebindScope 严格拒绝跨账号 web-1-1 → web-2-1 重绑', webCrossRebindRejected)

    // Cross-account switch (web-1-1 -> web-2-1, identity-1 -> identity-2) purges Account 1 private state!
    await ops.put('chapters', {
      ...webCh,
      content: '账号1私密未提交草稿绝不可泄露给 web-2-1',
      updatedAt: 7200,
    })
    webConn2.controller.abort()
    webFakeScope = webConn3.scope
    webFakeSnap = {
      webView: null,
      pendingRevocation: false,
      identity: {
        status: 'signed-in',
        user: { displayName: '网页作者2' },
        viewKey: 'identity-2',
        signal: new AbortController().signal,
      },
      runtime: { status: 'connected', scope: webConn3.scope, displayName: 'WebPC-2' },
      busy: 'none',
      issue: null,
      revoked: false,
      view: { viewKey: 'web-2-1', scope: webConn3.scope },
    }
    webShellEvents.dispatchEvent(new CustomEvent('nimi:scope-change', {
      detail: { scope: webConn3.scope, viewKey: 'web-2-1', retained: false, reason: 'connected' },
    }))
    webShellEvents.dispatchEvent(new CustomEvent('nimi:state-change', { detail: { snapshot: webFakeSnap } }))
    await new Promise(resolve => setTimeout(resolve, 30))
    const acct2Chapters = await ops.getAll<Chapter>('chapters')
    ok('Hosted Web 跨账号切换（web-1-1 → web-2-1）清空账号 1 私密数据并切换到 web-2-1',
      acct2Chapters.length === 0 && getNimiRuntimeSnapshot().viewKey === 'web-2-1')

    // Revocation followed by fresh sign-in (identity transitions signed-out -> signed-in, runtime still disconnected, no issue)
    webFakeScope = null
    webFakeSnap = {
      webView: null,
      pendingRevocation: false,
      identity: { status: 'signed-out' },
      runtime: { status: 'disconnected' },
      busy: 'none',
      issue: null,
      revoked: true,
      view: null,
    }
    webShellEvents.dispatchEvent(new CustomEvent('nimi:state-change', { detail: { snapshot: webFakeSnap } }))
    await new Promise(resolve => setTimeout(resolve, 20))
    ok('仅 state-change 也会在没有诊断时撤销访问并清理私密状态',
      getNimiRuntimeSnapshot().connectionMode === 'revoked'
      && getNimiRuntimeSnapshot().scope === null
      && getNimiRuntimeSnapshot().viewKey === null
      && getActiveNimiManagedStore() === null)

    webFakeSnap = {
      webView: null,
      pendingRevocation: false,
      identity: {
        status: 'signed-in',
        user: { displayName: '网页作者3' },
        viewKey: 'identity-3',
        signal: new AbortController().signal,
      },
      runtime: { status: 'disconnected' },
      busy: 'none',
      issue: null,
      revoked: false,
      view: null,
    }
    webShellEvents.dispatchEvent(new CustomEvent('nimi:state-change', { detail: { snapshot: webFakeSnap } }))
    await new Promise(resolve => setTimeout(resolve, 20))
    ok('撤销后重新登录（identity 转为 signed-in 且无撤销告警，即使 runtime 仍 disconnected）解除 revoked 锁定',
      getNimiRuntimeSnapshot().connectionMode === 'guest')
    detachWeb()
  } finally {
    setNimiModeForTests(null)
    resetNimiRuntimeForTests()
    configureNimiGuestLifecycleForTests({ guestOps: makeFreshMemoryStore() })
    resetTaskCenter()
  }

  console.log(`\n———— nimiGuestLifecycle：${pass} 通过 / ${fail} 失败 ————`)
  if (fail > 0) process.exit(1)
}

void run()
