import type { NimiAppScope } from '@nimiplatform/app-shell'
import { ops, setCurrentProject, setStoreOps } from '@/lib/db/core'
import { exportProject, importProject } from '@/lib/db/projects'
import { GUEST_STORES } from '@/lib/db/guestData'
import { setKbBackend, type KbBackend } from '@/lib/search/knowledgeBase'
import { setVecBackend, type VecBackend } from '@/lib/semantic/store'
import { abortAllTasks, resetTaskCenter } from '@/lib/ai/aiTaskCenter'
import { keyPathOf } from '@/lib/storage/schemaRegistry'
import type { StoreOps } from '@/lib/storage/storeOps'
import type { Project } from '@/lib/types'
import { isNimiMode } from './mode'
import {
  attachNimiShellBridge,
  getNimiRuntimeSnapshot,
  patchNimiRuntimeState,
  requireNimiRuntimeForAction,
  resolveStableNimiViewKey,
} from './runtime'
import { createNimiManagedStore, type NimiManagedStore } from './managedStoreOps'

export const NIMI_LIBRARY_CHANGED_EVENT = 'yfe:nimi-library-changed'
export const NIMI_SESSION_CLEARED_EVENT = 'yfe:nimi-session-cleared'

let guestOpsBaseline: StoreOps | null = null
let guestKbBaseline: KbBackend | null = null
let guestVecBaseline: VecBackend | null = null
let activeManaged: NimiManagedStore | null = null
let activeScope: NimiAppScope | null = null
let activeViewKey: string | null = null
let lifecycleEpoch = 0
let libraryRevision = 0
let detachShellBridge: (() => void) | null = null
const resolvedImportViewKeys = new Set<string>()
let debounceMsOverride: number | undefined

function dispatchWindowEvent(name: string): void {
  if (name === NIMI_LIBRARY_CHANGED_EVENT) {
    libraryRevision += 1
  }
  if (typeof window === 'undefined') return
  window.dispatchEvent(new Event(name))
}

export function getNimiLibraryRevision(): number {
  return libraryRevision
}

function getGuestOps(): StoreOps {
  if (!guestOpsBaseline) {
    guestOpsBaseline = ops
  }
  return guestOpsBaseline
}

async function inspectGuestDrafts(
  guestStore: StoreOps,
): Promise<{ readonly count: number; readonly names: readonly string[] }> {
  try {
    const projects = await guestStore.getAll<Project>('projects')
    if (!projects.length) return { count: 0, names: [] }
    return {
      count: projects.length,
      names: projects.map(p => p.name || '未命名作品'),
    }
  } catch {
    return { count: 0, names: [] }
  }
}

async function clearGuestStore(guestStore: StoreOps): Promise<void> {
  const extraStores = ['revisionJobs', 'revisionPayloads', 'taskHeads', 'taskUnits']
  const allStores = [...GUEST_STORES, ...extraStores]
  for (const storeName of allStores) {
    try {
      const rows = await guestStore.getAll<Record<string, unknown>>(storeName)
      if (!rows.length) continue
      const kp = keyPathOf(storeName)
      const keys = rows
        .map(row => row[kp])
        .filter((k): k is string | number => typeof k === 'string' || typeof k === 'number')
      if (keys.length > 0) {
        await guestStore.bulkDel(storeName, keys)
      }
    } catch {
      /* Missing optional store in guest IDB is harmless. */
    }
  }
}

function purgePrivateAccountState(mode: 'guest' | 'revoked'): void {
  abortAllTasks()
  resetTaskCenter()
  setCurrentProject('')
  if (activeManaged) {
    activeManaged.dispose()
    activeManaged = null
  }
  activeScope = null
  activeViewKey = null
  resolvedImportViewKeys.clear()
  setKbBackend(guestKbBaseline)
  setVecBackend(guestVecBaseline)
  setStoreOps(getGuestOps())
  patchNimiRuntimeState({
    connectionMode: mode,
    scope: null,
    viewKey: null,
    pcDisplayName: '',
    userDisplayName: '',
    slots: {},
    dirtyCount: 0,
    committing: false,
    uncommittedDraft: false,
    lastCommitError: null,
    lastCommittedAt: null,
    conflictMessage: null,
    pendingGuestImport: null,
  })
  dispatchWindowEvent(NIMI_SESSION_CLEARED_EVENT)
  dispatchWindowEvent(NIMI_LIBRARY_CHANGED_EVENT)
}

export async function handleNimiScopeConnected(scope: NimiAppScope, viewKey: string): Promise<void> {
  if (scope.signal.aborted) {
    return
  }
  const effectiveViewKey = viewKey || scope.viewKey
  // Idempotent guard: re-receiving the exact same live scope & viewKey must NEVER
  // dispose activeManaged or discard pending debounced commits!
  if (
    activeManaged
    && activeViewKey === effectiveViewKey
    && activeScope === scope
    && !scope.signal.aborted
    && getNimiRuntimeSnapshot().connectionMode === 'connected'
  ) {
    return
  }

  const epoch = ++lifecycleEpoch
  const guestStore = getGuestOps()
  const switchingAccount = activeViewKey !== null && activeViewKey !== effectiveViewKey

  if (switchingAccount) {
    // Switching from Account A -> Account B: wipe Account A private state first.
    purgePrivateAccountState('guest')
  } else if (activeManaged) {
    const prevStatus = activeManaged.getStatus()
    if (activeViewKey === effectiveViewKey && (prevStatus.uncommittedDraft || prevStatus.dirtyCount > 0)) {
      // Same-identity reconnect with uncommitted in-memory edits:
      // preserve tables, dirty scopes, and CAS metadata by rebinding the new live scope
      // instead of disposing and wiping local edits, then flush against Runtime.
      const managed = activeManaged
      managed.rebindScope(scope, effectiveViewKey)
      activeScope = scope
      activeViewKey = effectiveViewKey
      setStoreOps(managed.storeOps)
      setKbBackend(managed.kbBackend)
      setVecBackend(managed.vecBackend)

      const rebound = managed.getStatus()
      patchNimiRuntimeState({
        connectionMode: 'connected',
        scope,
        viewKey: effectiveViewKey,
        dirtyCount: rebound.dirtyCount,
        committing: rebound.committing,
        uncommittedDraft: rebound.uncommittedDraft,
        lastCommitError: rebound.lastCommitError,
        lastCommittedAt: rebound.lastCommittedAt,
        conflictMessage: rebound.conflictMessage,
      })

      try {
        await managed.flush()
      } catch {
        /* Flush errors (including CAS conflicts) stay recorded in managed status & runtime state. */
      }
      if (epoch !== lifecycleEpoch || scope.signal.aborted || activeManaged !== managed) return

      let pendingImport = null
      if (!resolvedImportViewKeys.has(effectiveViewKey)) {
        const guestSummary = await inspectGuestDrafts(guestStore)
        if (epoch !== lifecycleEpoch || activeManaged !== managed) return
        if (guestSummary.count > 0) {
          pendingImport = {
            viewKey: effectiveViewKey,
            projectCount: guestSummary.count,
            projectNames: guestSummary.names,
          }
        }
      }

      const st = managed.getStatus()
      patchNimiRuntimeState({
        connectionMode: 'connected',
        scope,
        viewKey: effectiveViewKey,
        dirtyCount: st.dirtyCount,
        committing: st.committing,
        uncommittedDraft: st.uncommittedDraft,
        lastCommitError: st.lastCommitError,
        lastCommittedAt: st.lastCommittedAt,
        conflictMessage: st.conflictMessage,
        pendingGuestImport: pendingImport,
      })
      dispatchWindowEvent(NIMI_LIBRARY_CHANGED_EVENT)
      return
    }
    activeManaged.dispose()
    activeManaged = null
    activeScope = null
  }

  const managed = createNimiManagedStore(scope, {
    viewKey: effectiveViewKey,
    ...(debounceMsOverride !== undefined ? { debounceMs: debounceMsOverride } : {}),
    onStatusChange(status) {
      if (activeManaged !== managed) return
      patchNimiRuntimeState({
        dirtyCount: status.dirtyCount,
        committing: status.committing,
        uncommittedDraft: status.uncommittedDraft,
        lastCommitError: status.lastCommitError,
        lastCommittedAt: status.lastCommittedAt,
        conflictMessage: status.conflictMessage,
      })
    },
  })

  try {
    await managed.hydrate()
  } catch (err) {
    managed.dispose()
    if (epoch !== lifecycleEpoch) return
    patchNimiRuntimeState({
      lastCommitError: err instanceof Error ? err.message : String(err),
      connectionMode: 'disconnected-dirty',
    })
    return
  }

  if (epoch !== lifecycleEpoch || scope.signal.aborted) {
    managed.dispose()
    return
  }

  activeManaged = managed
  activeScope = scope
  activeViewKey = effectiveViewKey
  setStoreOps(managed.storeOps)
  setKbBackend(managed.kbBackend)
  setVecBackend(managed.vecBackend)

  let pendingImport = null
  if (!resolvedImportViewKeys.has(effectiveViewKey)) {
    const guestSummary = await inspectGuestDrafts(guestStore)
    if (epoch !== lifecycleEpoch) return
    if (guestSummary.count > 0) {
      pendingImport = {
        viewKey: effectiveViewKey,
        projectCount: guestSummary.count,
        projectNames: guestSummary.names,
      }
    }
  }

  const st = managed.getStatus()
  patchNimiRuntimeState({
    connectionMode: 'connected',
    scope,
    viewKey: effectiveViewKey,
    dirtyCount: st.dirtyCount,
    committing: st.committing,
    uncommittedDraft: st.uncommittedDraft,
    lastCommitError: st.lastCommitError,
    lastCommittedAt: st.lastCommittedAt,
    conflictMessage: st.conflictMessage,
    pendingGuestImport: pendingImport,
  })
  dispatchWindowEvent(NIMI_LIBRARY_CHANGED_EVENT)
}

export function handleNimiScopeDisconnected(info: { readonly manual: boolean; readonly retained: boolean }): void {
  lifecycleEpoch += 1
  if (!info.retained) {
    purgePrivateAccountState('guest')
    return
  }
  const hasUncommitted = Boolean(activeManaged?.getStatus().uncommittedDraft)
  if (hasUncommitted) {
    patchNimiRuntimeState({
      scope: null,
      connectionMode: 'disconnected-dirty',
      uncommittedDraft: true,
      lastCommitError: '当前有未提交的本地修改暂留在内存中，恢复连接后会自动继续提交；也可先导出本地备份。',
    })
  } else {
    patchNimiRuntimeState({
      scope: null,
      connectionMode: 'guest',
    })
  }
}

export function handleNimiScopeRevoked(): void {
  lifecycleEpoch += 1
  purgePrivateAccountState('revoked')
}

/**
 * 显式一次性导入未登录期间的浏览器本地草稿到当前 Nimi 托管书库。
 * 严格遵循「绝不静默合并」原则：仅在用户点击确认横幅按钮时执行，
 * 且只有在 Runtime 原子提交成功后才清理浏览器本地草稿。
 */
export async function importGuestDraftsToNimi(): Promise<{ readonly importedCount: number }> {
  const managed = activeManaged
  const viewKey = activeViewKey
  if (!managed || !viewKey) {
    throw new Error('当前未连接到 Nimi PC 托管书库，无法导入本地草稿。')
  }
  const guestStore = getGuestOps()
  const guestProjects = await guestStore.getAll<Project>('projects')
  if (guestProjects.length === 0) {
    resolvedImportViewKeys.add(viewKey)
    patchNimiRuntimeState({ pendingGuestImport: null })
    return { importedCount: 0 }
  }

  // Export every guest project from guestStore (including KB from guest KB backend).
  setKbBackend(guestKbBaseline)
  const bundles = []
  try {
    for (const proj of guestProjects) {
      const bundle = await exportProject(
        proj.id,
        { includeSnapshots: true, includeKnowledgeBase: true },
        guestStore,
      )
      bundles.push(bundle)
    }
  } finally {
    setKbBackend(managed.kbBackend)
  }

  // Import each bundle into the active Nimi managed library with fresh IDs.
  for (const bundle of bundles) {
    await importProject(bundle)
  }

  // Commit atomically to Nimi Runtime before touching guest drafts.
  await managed.flush()

  // Durable commit verified -> clean up browser guest drafts.
  await clearGuestStore(guestStore)
  resolvedImportViewKeys.add(viewKey)
  patchNimiRuntimeState({ pendingGuestImport: null })
  dispatchWindowEvent(NIMI_LIBRARY_CHANGED_EVENT)
  return { importedCount: bundles.length }
}

/**
 * 用户明确选择丢弃未登录期间的浏览器本地草稿。
 */
export async function discardGuestDrafts(): Promise<void> {
  const guestStore = getGuestOps()
  await clearGuestStore(guestStore)
  if (activeViewKey) {
    resolvedImportViewKeys.add(activeViewKey)
  }
  patchNimiRuntimeState({ pendingGuestImport: null })
}

/**
 * 本次暂不导入（保留浏览器本地草稿不删、不合并，仅隐藏提示条）。
 */
export function deferGuestDraftImport(): void {
  if (activeViewKey) {
    resolvedImportViewKeys.add(activeViewKey)
  }
  patchNimiRuntimeState({ pendingGuestImport: null })
}

/**
 * 用户主动点击「同步 / 保存到 Nimi PC」：
 * - 未连接时调用 `requireNimiRuntime` 带上下文唤起 Nimi 中心；
 * - 已连接时立即执行原子提交 flush。
 */
export async function syncOrConnectNimiLibrary(): Promise<{ readonly synced: boolean }> {
  if (activeManaged && activeScope && !activeScope.signal.aborted) {
    await activeManaged.flush()
    return { synced: true }
  }
  const scope = await requireNimiRuntimeForAction({
    feature: '同步与保存作品到 Nimi PC 托管书库',
    action: 'storage',
  })
  const stableViewKey = resolveStableNimiViewKey(scope) ?? scope.viewKey
  if (!activeManaged || activeViewKey !== stableViewKey || activeScope !== scope) {
    await handleNimiScopeConnected(scope, stableViewKey)
  }
  const current = getActiveNimiManagedStore()
  if (current) {
    await current.flush()
  }
  return { synced: true }
}

export async function reloadCommittedNimiLibrary(): Promise<void> {
  if (!activeManaged) return
  await activeManaged.reloadCommitted()
  dispatchWindowEvent(NIMI_LIBRARY_CHANGED_EVENT)
}

export async function resolveNimiConflictKeepLocal(): Promise<void> {
  if (!activeManaged) return
  await activeManaged.resolveConflictKeepLocal()
  dispatchWindowEvent(NIMI_LIBRARY_CHANGED_EVENT)
}

export function getActiveNimiManagedStore(): NimiManagedStore | null {
  return activeManaged
}

/**
 * 启动 Nimi 宿主生命周期（被动挂载，绝不在启动期自动弹出登录框）。
 */
export function startNimiGuestLifecycle(): () => void {
  if (!isNimiMode()) return () => {}
  getGuestOps()
  if (detachShellBridge) return detachShellBridge
  const detach = attachNimiShellBridge({
    onScopeConnected: handleNimiScopeConnected,
    onScopeDisconnected: handleNimiScopeDisconnected,
    onScopeRevoked: handleNimiScopeRevoked,
  })
  const flushPendingOnHide = () => {
    const managed = activeManaged
    if (managed && managed.getStatus().uncommittedDraft) {
      void managed.flush().catch(() => undefined)
    }
  }
  const onVisibilityChange = () => {
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
      flushPendingOnHide()
    }
  }
  if (typeof window !== 'undefined') {
    window.addEventListener('pagehide', flushPendingOnHide)
  }
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', onVisibilityChange)
  }
  detachShellBridge = () => {
    if (typeof window !== 'undefined') {
      window.removeEventListener('pagehide', flushPendingOnHide)
    }
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
    detach()
    detachShellBridge = null
  }
  return detachShellBridge
}

export function configureNimiGuestLifecycleForTests(opts: {
  readonly guestOps?: StoreOps | null
  readonly guestKb?: KbBackend | null
  readonly guestVec?: VecBackend | null
  readonly debounceMs?: number
}): void {
  if (activeManaged) {
    activeManaged.dispose()
    activeManaged = null
  }
  activeScope = null
  activeViewKey = null
  libraryRevision = 0
  resolvedImportViewKeys.clear()
  lifecycleEpoch += 1
  guestOpsBaseline = opts.guestOps ?? null
  guestKbBaseline = opts.guestKb ?? null
  guestVecBaseline = opts.guestVec ?? null
  debounceMsOverride = opts.debounceMs
  if (opts.guestOps) {
    setStoreOps(opts.guestOps)
  }
  setKbBackend(guestKbBaseline)
  setVecBackend(guestVecBaseline)
  const snap = getNimiRuntimeSnapshot()
  if (snap.pendingGuestImport !== null || snap.connectionMode !== 'guest') {
    patchNimiRuntimeState({
      connectionMode: 'guest',
      scope: null,
      viewKey: null,
      pendingGuestImport: null,
      dirtyCount: 0,
      committing: false,
      uncommittedDraft: false,
      lastCommitError: null,
      conflictMessage: null,
    })
  }
}
