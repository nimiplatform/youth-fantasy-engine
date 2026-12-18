import crypto from 'node:crypto'
import type { NimiAppScope, NimiAppSessionSnapshot, NimiShellElement } from '@nimiplatform/app-shell'
import type { NimiLocalAppAssetRecord } from '@nimiplatform/sdk/app'
import { ops, setCurrentProject } from '@/lib/db/core'
import { setNimiModeForTests } from '@/lib/nimi/mode'
import {
  attachNimiShellBridge,
  getNimiRuntimeSnapshot,
  resetNimiRuntimeForTests,
} from '@/lib/nimi/runtime'
import {
  configureNimiGuestLifecycleForTests,
  discardGuestDrafts,
  handleNimiScopeConnected,
  handleNimiScopeDisconnected,
  handleNimiScopeRevoked,
  importGuestDraftsToNimi,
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

function makeIsolatedScope(viewKey: string): NimiAppScope {
  const controller = new AbortController()
  const docs = new Map<string, string>()
  const assets = new Map<string, { bytes: Uint8Array; record: NimiLocalAppAssetRecord }>()

  const makeNotFound = (p: string) => Object.assign(new Error(`APP_STORAGE_ENTRY_NOT_FOUND: ${p}`), {
    reasonCode: 'APP_STORAGE_ENTRY_NOT_FOUND',
  })

  const client = {
    storage: {
      async readJson(p: string) {
        const raw = docs.get(p)
        if (raw === undefined) throw makeNotFound(p)
        return JSON.parse(raw)
      },
      async writeJson(p: string, v: unknown) {
        docs.set(p, JSON.stringify(v))
      },
      async removeJson(p: string) {
        docs.delete(p)
      },
      assets: {
        async stat(p: string) {
          const entry = assets.get(p)
          if (!entry) throw makeNotFound(p)
          return entry.record
        },
        async list() {
          return { assets: [...assets.values()].map(v => v.record), nextCursor: undefined }
        },
        async write(input: { relativePath: string; body: Uint8Array; mediaType?: string; overwrite?: boolean; expectedSha256?: string }) {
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
          assets.delete(p)
        },
      },
    },
  } as unknown as NimiAppScope['client']

  return {
    client,
    features: { ai: true, storage: true, modelSettings: true } as unknown as NimiAppScope['features'],
    signal: controller.signal,
    viewKey,
  }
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
      identity: {
        status: 'signed-in',
        user: { displayName: '作者C' },
        viewKey: 'acct-c',
        signal: new AbortController().signal,
      },
      runtime: { status: 'connected', scope: scopeC, displayName: 'MyPC' },
      busy: 'none',
      issue: null,
      pendingRevocation: false,
      webView: { viewKey: 'acct-c', scope: scopeC },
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
    // (1) snapshot.webView retains viewKey with scope: null,
    // (2) nimi:disconnected({ manual: false, retained: true }),
    // (3) IMMEDIATELY nimi:scope-change({ scope: null, viewKey: 'acct-c' }).
    fakeScope = null
    fakeSnap = {
      ...fakeSnap,
      runtime: { status: 'disconnected', displayName: 'MyPC' },
      webView: { viewKey: 'acct-c', scope: null },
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

    // Subsequent true sign-out (webView cleared -> null, scope-change viewKey: null) DOES purge private state cleanly!
    fakeSnap = {
      identity: { status: 'signed-out' },
      runtime: { status: 'disconnected' },
      busy: 'none',
      issue: null,
      pendingRevocation: false,
      webView: null,
    }
    shellEvents.dispatchEvent(new CustomEvent('nimi:scope-change', { detail: { scope: null, viewKey: null } }))
    await new Promise(resolve => setTimeout(resolve, 20))
    const projectsAfterSignOut = await ops.getAll<Project>('projects')
    ok('瞬断后若用户真正退出登录（webView=null）则正常清理私密状态',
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
    // Wait for the original 50ms debounced flush to commit to Runtime.
    await new Promise(resolve => setTimeout(resolve, 90))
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
