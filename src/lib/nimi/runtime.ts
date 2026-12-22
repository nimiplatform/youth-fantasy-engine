import {
  getNimiShell,
  waitForNimiShell,
  requireNimiRuntime,
  NIMI_CONNECTION_REQUIRED_REASON_CODE,
  type NimiAppScope,
  type NimiAppSessionSnapshot,
  type NimiCenterTarget,
  type NimiConnectionRequiredReasonCode,
  type NimiRequireRuntimeAction,
  type NimiRequireRuntimeBlockedResult,
  type NimiRequireRuntimeOptions,
  type NimiRequireRuntimeReason,
  type NimiRequireRuntimeResult,
  type NimiScopeChangeReason,
  type NimiShellElement,
  type NimiShellSlotState,
} from '@nimiplatform/app-shell'
import { isNimiMode, type NimiSlotId } from './mode'

export type NimiConnectionMode =
  | 'guest'
  | 'connecting'
  | 'connected'
  | 'disconnected-dirty'
  | 'revoked'

export interface PendingGuestImport {
  readonly viewKey: string
  readonly projectCount: number
  readonly projectNames: readonly string[]
}

export interface NimiRuntimeSnapshot {
  readonly active: boolean
  readonly connectionMode: NimiConnectionMode
  readonly viewKey: string | null
  readonly pcDisplayName: string
  readonly userDisplayName: string
  readonly scope: NimiAppScope | null
  readonly slots: Readonly<Record<string, NimiShellSlotState>>
  readonly dirtyCount: number
  readonly committing: boolean
  readonly uncommittedDraft: boolean
  readonly lastCommitError: string | null
  readonly lastCommittedAt: number | null
  readonly conflictMessage: string | null
  readonly pendingGuestImport: PendingGuestImport | null
}

export class NimiRuntimeRequiredError extends Error {
  readonly reason: NimiRequireRuntimeReason
  readonly reasonCode: NimiConnectionRequiredReasonCode
  readonly prompted: boolean
  readonly slotId?: string
  readonly feature?: string

  constructor(result: NimiRequireRuntimeBlockedResult, feature?: string) {
    const base = result.reason === 'slot-unconfigured'
      ? `请先在 Nimi 中心为「${result.slotId ?? 'AI'}」槽位选择模型`
      : result.reason === 'slot-blocked'
        ? `当前槽位「${result.slotId ?? 'AI'}」模型暂不可用，请在 Nimi 中心切换`
        : result.reason === 'revoked'
          ? 'Nimi PC 授权已撤销，请重新连接 Nimi PC'
          : '请先连接 Nimi PC 以使用该功能'
    super(feature ? `${feature}：${base}` : base)
    this.name = 'NimiRuntimeRequiredError'
    this.reason = result.reason
    this.reasonCode = result.reasonCode || NIMI_CONNECTION_REQUIRED_REASON_CODE
    this.prompted = result.prompted
    this.slotId = result.slotId
    this.feature = feature
  }
}

export function isNimiRuntimeRequiredError(error: unknown): error is NimiRuntimeRequiredError {
  return error instanceof NimiRuntimeRequiredError
}

export function isPromptedNimiGateError(error: unknown): boolean {
  return error instanceof NimiRuntimeRequiredError && error.prompted
}

export interface NimiRuntimeTestHooks {
  readonly requireRuntime?: (options?: NimiRequireRuntimeOptions) => Promise<NimiRequireRuntimeResult>
  readonly getPassiveScope?: () => NimiAppScope | null
  readonly getSlotState?: (slotId: string) => NimiShellSlotState | null
  readonly openCenter?: (target?: NimiCenterTarget) => void
}

let testHooks: NimiRuntimeTestHooks | null = null

export function setNimiRuntimeTestHooks(hooks: NimiRuntimeTestHooks | null): void {
  testHooks = hooks
}

function makeInitialSnapshot(): NimiRuntimeSnapshot {
  return {
    active: isNimiMode(),
    connectionMode: 'guest',
    viewKey: null,
    pcDisplayName: '',
    userDisplayName: '',
    scope: null,
    slots: {},
    dirtyCount: 0,
    committing: false,
    uncommittedDraft: false,
    lastCommitError: null,
    lastCommittedAt: null,
    conflictMessage: null,
    pendingGuestImport: null,
  }
}

let snapshot: NimiRuntimeSnapshot = makeInitialSnapshot()
let activeBridgeShell: NimiShellElement | null = null
const listeners = new Set<() => void>()

function emitSnapshot(): void {
  for (const fn of listeners) {
    try {
      fn()
    } catch {
      /* Listener failures must not break runtime state updates. */
    }
  }
}

export function getNimiRuntimeSnapshot(): NimiRuntimeSnapshot {
  const active = isNimiMode()
  if (snapshot.active !== active) {
    snapshot = { ...snapshot, active }
  }
  return snapshot
}

export function subscribeNimiRuntime(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function patchNimiRuntimeState(patch: Partial<NimiRuntimeSnapshot>): void {
  snapshot = { ...snapshot, active: isNimiMode(), ...patch }
  emitSnapshot()
}

export function resetNimiRuntimeForTests(): void {
  testHooks = null
  activeBridgeShell = null
  snapshot = makeInitialSnapshot()
  emitSnapshot()
}

export function resolveStableNimiViewKey(scope: NimiAppScope): string {
  const shell = activeBridgeShell ?? (typeof document !== 'undefined' ? getNimiShell() : null)
  if (!shell) return scope.viewKey
  const { view, revoked } = shell.snapshot
  if (revoked || view?.scope !== scope) throw new DOMException('Nimi session changed', 'AbortError')
  return view.viewKey
}

function readShellSlots(shell: NimiShellElement): Readonly<Record<string, NimiShellSlotState>> {
  const map: Record<string, NimiShellSlotState> = {}
  for (const state of shell.listSlotStates()) {
    map[state.slotId] = state
  }
  return map
}

function isExplicitSignedOutSnapshot(sessionSnap: NimiAppSessionSnapshot): boolean {
  return (
    sessionSnap.identity.status === 'signed-out'
    && sessionSnap.runtime.status === 'disconnected'
    && sessionSnap.runtime.reason === 'signed-out'
  )
}

function deriveModeFromSnapshot(
  sessionSnap: NimiAppSessionSnapshot,
  scope: NimiAppScope | null,
  hasDirty: boolean,
): NimiConnectionMode {
  if (scope) return 'connected'
  if (sessionSnap.runtime.status === 'connecting' || sessionSnap.runtime.status === 'recovering') {
    return 'connecting'
  }
  if (hasDirty) return 'disconnected-dirty'
  return 'guest'
}

/**
 * 被动读取当前已连接的 Nimi Runtime scope（绝不弹窗、绝不主动触发登录）。
 */
export function getPassiveNimiScope(): NimiAppScope | null {
  if (testHooks?.getPassiveScope) return testHooks.getPassiveScope()
  if (snapshot.scope && !snapshot.scope.signal.aborted) return snapshot.scope
  if (typeof document === 'undefined') return null
  const shell = getNimiShell()
  const scope = shell?.snapshot.view?.scope
  return scope && !scope.signal.aborted ? scope : null
}

/**
 * 被动读取指定 AI 槽位状态（绝不弹窗）。
 */
export function getPassiveSlotState(slotId: string): NimiShellSlotState | null {
  if (testHooks?.getSlotState) return testHooks.getSlotState(slotId)
  if (snapshot.slots[slotId]) return snapshot.slots[slotId]
  if (typeof document === 'undefined') return null
  return getNimiShell()?.getSlotState(slotId) ?? null
}

/**
 * 主动动作门控：仅在用户发起 AI 调用、显式同步/保存到 Nimi PC 或配置模型时调用。
 * 未连接或槽位未配置时，由 `@nimiplatform/app-shell` 带上下文唤起 Nimi 中心，
 * 并抛出 `NimiRuntimeRequiredError`（`prompted: true`），界面不再叠弹冗余红错。
 */
export async function requireNimiRuntimeForAction(options: {
  readonly feature: string
  readonly action: NimiRequireRuntimeAction
  readonly slotId?: NimiSlotId
  readonly silent?: boolean
  readonly signal?: AbortSignal
}): Promise<NimiAppScope> {
  const runner = testHooks?.requireRuntime ?? requireNimiRuntime
  const result = await runner({
    feature: options.feature,
    action: options.action,
    ...(options.slotId ? { slotId: options.slotId } : {}),
    ...(options.silent !== undefined ? { silent: options.silent } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
  })
  if (result.ok) {
    const stableViewKey = resolveStableNimiViewKey(result.scope)
    if (snapshot.scope !== result.scope || snapshot.viewKey !== stableViewKey) {
      patchNimiRuntimeState({
        scope: result.scope,
        viewKey: stableViewKey,
        connectionMode: 'connected',
      })
    }
    return result.scope
  }
  throw new NimiRuntimeRequiredError(result, options.feature)
}

export function openNimiCenter(target?: NimiCenterTarget): boolean {
  if (testHooks?.openCenter) {
    testHooks.openCenter(target)
    return true
  }
  if (typeof document === 'undefined') return false
  const shell = getNimiShell()
  if (!shell) return false
  shell.openCenter(target)
  return true
}

export interface NimiShellLifecycleHandlers {
  readonly onScopeConnected: (scope: NimiAppScope, viewKey: string) => void | Promise<void>
  readonly onScopeDisconnected: (info: { readonly manual: boolean; readonly retained: boolean }) => void | Promise<void>
  readonly onScopeRevoked: (reasonCode?: string) => void | Promise<void>
}

/**
 * 被动挂载到 `<nimi-shell>` 事件流：启动期间零自动弹窗。
 */
export function attachNimiShellBridge(
  handlers: NimiShellLifecycleHandlers,
  shellOverride?: NimiShellElement,
): () => void {
  if (!isNimiMode() || (!shellOverride && typeof document === 'undefined')) return () => {}
  let disposed = false
  let attachedShell: NimiShellElement | null = null
  let lastNotifiedScope: NimiAppScope | null = null
  let lastNotifiedViewKey: string | null = null
  let lastIdentityViewKey: string | null = null
  let retainedDisconnected = false
  let revoked = false

  const revoke = (reasonCode?: string) => {
    if (revoked) return
    revoked = true
    lastNotifiedScope = null
    lastNotifiedViewKey = null
    lastIdentityViewKey = null
    retainedDisconnected = false
    patchNimiRuntimeState({
      scope: null,
      viewKey: null,
      pcDisplayName: '',
      userDisplayName: '',
      slots: {},
      connectionMode: 'revoked',
      pendingGuestImport: null,
    })
    void handlers.onScopeRevoked(reasonCode)
  }

  const syncFromShell = (shell: NimiShellElement) => {
    if (disposed) return
    const sess = shell.snapshot
    if (sess.revoked) {
      revoke(sess.issue?.reasonCode)
      return
    }
    revoked = false
    const scope = sess.view?.scope && !sess.view.scope.signal.aborted ? sess.view.scope : null
    const explicitSignedOut = isExplicitSignedOutSnapshot(sess)
    const manualDisconnect =
      sess.runtime.status === 'disconnected' && sess.runtime.reason === 'manual-disconnect'
    if (explicitSignedOut) {
      const hadActive = lastNotifiedScope !== null || lastNotifiedViewKey !== null
      const wasRevoked = snapshot.connectionMode === 'revoked'
      revoked = false
      retainedDisconnected = false
      lastNotifiedScope = null
      lastNotifiedViewKey = null
      lastIdentityViewKey = null
      if (hadActive || wasRevoked) {
        void handlers.onScopeDisconnected({ manual: true, retained: false })
      }
      patchNimiRuntimeState({
        active: true,
        connectionMode: 'guest',
        viewKey: null,
        pcDisplayName: '',
        userDisplayName: '',
        scope: null,
        slots: readShellSlots(shell),
        pendingGuestImport: null,
      })
      return
    }

    const identityViewKey = sess.identity.status === 'signed-in' ? sess.identity.viewKey : null
    const identitySwitched =
      lastIdentityViewKey !== null
      && identityViewKey !== null
      && identityViewKey !== lastIdentityViewKey
    const activeOrRetainedViewKey = sess.view?.viewKey ?? null
    const viewKeySwitched =
      lastNotifiedViewKey !== null
      && activeOrRetainedViewKey !== null
      && activeOrRetainedViewKey !== lastNotifiedViewKey

    if (!scope && (viewKeySwitched || (identitySwitched && lastNotifiedViewKey !== null))) {
      lastNotifiedScope = null
      lastNotifiedViewKey = null
      retainedDisconnected = false
      void handlers.onScopeDisconnected({ manual: false, retained: false })
    } else if (!scope && manualDisconnect && (lastNotifiedScope !== null || lastNotifiedViewKey !== null)) {
      lastNotifiedScope = null
      lastNotifiedViewKey = null
      retainedDisconnected = false
      void handlers.onScopeDisconnected({ manual: true, retained: false })
    }

    lastIdentityViewKey = identityViewKey

    const pcDisplayName = sess.runtime.displayName ?? ''
    const userDisplayName = sess.identity.status === 'signed-in' ? (sess.identity.user?.displayName ?? '') : ''
    const slots = readShellSlots(shell)
    const connectionMode = deriveModeFromSnapshot(sess, scope, snapshot.uncommittedDraft)
    patchNimiRuntimeState({
      active: true,
      connectionMode,
      viewKey: activeOrRetainedViewKey,
      pcDisplayName,
      userDisplayName,
      scope,
      slots,
    })
    const stableViewKey = activeOrRetainedViewKey
    if (scope && stableViewKey && (scope !== lastNotifiedScope || stableViewKey !== lastNotifiedViewKey)) {
      retainedDisconnected = false
      revoked = false
      lastNotifiedScope = scope
      lastNotifiedViewKey = stableViewKey
      void handlers.onScopeConnected(scope, stableViewKey)
    }
  }

  const onReady = () => {
    if (attachedShell) syncFromShell(attachedShell)
  }

  const onStateChange = () => {
    if (attachedShell) syncFromShell(attachedShell)
  }

  const onScopeChange = (
    ev: CustomEvent<{
      readonly scope: NimiAppScope | null
      readonly viewKey: string | null
      readonly retained?: boolean
      readonly reason?: NimiScopeChangeReason
    }>,
  ) => {
    if (disposed) return
    const nextScope = ev.detail.scope && !ev.detail.scope.signal.aborted ? ev.detail.scope : null
    const { viewKey: nextViewKey, reason } = ev.detail
    if (attachedShell?.snapshot.revoked || reason === 'revoked') {
      revoke(attachedShell?.snapshot.issue?.reasonCode)
      return
    }

    if (nextScope && nextViewKey) {
      const stableViewKey = nextViewKey
      retainedDisconnected = false
      revoked = false
      if (attachedShell) {
        const sess = attachedShell.snapshot
        lastIdentityViewKey = sess.identity.status === 'signed-in' ? sess.identity.viewKey : null
        patchNimiRuntimeState({
          scope: nextScope,
          viewKey: stableViewKey,
          slots: readShellSlots(attachedShell),
          connectionMode: 'connected',
        })
      }
      if (nextScope !== lastNotifiedScope || stableViewKey !== lastNotifiedViewKey) {
        lastNotifiedScope = nextScope
        lastNotifiedViewKey = stableViewKey
        void handlers.onScopeConnected(nextScope, stableViewKey)
      }
      return
    }

    if (reason === 'signed-out') {
      const hadActive = lastNotifiedScope !== null || lastNotifiedViewKey !== null
      const wasRevoked = snapshot.connectionMode === 'revoked'
      revoked = false
      retainedDisconnected = false
      lastNotifiedScope = null
      lastNotifiedViewKey = null
      lastIdentityViewKey = null
      if (hadActive || wasRevoked) {
        void handlers.onScopeDisconnected({ manual: true, retained: false })
      }
      patchNimiRuntimeState({
        scope: null,
        viewKey: null,
        pcDisplayName: '',
        userDisplayName: '',
        slots: attachedShell ? readShellSlots(attachedShell) : {},
        connectionMode: 'guest',
        pendingGuestImport: null,
      })
      return
    }

    if (reason === 'manual-disconnect') {
      const hadActive = lastNotifiedScope !== null || lastNotifiedViewKey !== null
      revoked = false
      retainedDisconnected = false
      lastNotifiedScope = null
      lastNotifiedViewKey = null
      if (hadActive) {
        void handlers.onScopeDisconnected({ manual: true, retained: false })
      }
      patchNimiRuntimeState({
        scope: null,
        viewKey: null,
        slots: attachedShell ? readShellSlots(attachedShell) : {},
        connectionMode: 'guest',
      })
      return
    }

    const sameViewKey = Boolean(
      nextViewKey && (lastNotifiedViewKey === null || nextViewKey === lastNotifiedViewKey),
    )
    const explicitRetained = typeof ev.detail.retained === 'boolean' ? ev.detail.retained : undefined
    const isTransientRetained =
      reason !== 'session-changed'
      && sameViewKey
      && (explicitRetained !== undefined
        ? explicitRetained
        : Boolean(
            (nextViewKey && attachedShell?.snapshot.view?.viewKey === nextViewKey)
            || (retainedDisconnected && Boolean(nextViewKey)),
          ))

    if (isTransientRetained) {
        if (attachedShell) {
        patchNimiRuntimeState({
          scope: null,
          viewKey: nextViewKey,
          slots: readShellSlots(attachedShell),
          connectionMode: snapshot.uncommittedDraft ? 'disconnected-dirty' : 'guest',
        })
      }
      if (lastNotifiedScope !== null) {
        lastNotifiedScope = null
        retainedDisconnected = true
        void handlers.onScopeDisconnected({ manual: false, retained: true })
      }
      return
    }

    const hadActive = lastNotifiedScope !== null || lastNotifiedViewKey !== null
    lastNotifiedScope = null
    lastNotifiedViewKey = null
    retainedDisconnected = false
    if (hadActive) {
      void handlers.onScopeDisconnected({ manual: false, retained: false })
    }
    if (attachedShell) {
      patchNimiRuntimeState({
        scope: null,
        viewKey: null,
        slots: readShellSlots(attachedShell),
        connectionMode: revoked ? 'revoked' : 'guest',
      })
    }
  }

  const onSlotChange = (ev: CustomEvent<{ readonly slotId: string; readonly slot: NimiShellSlotState }>) => {
    if (disposed || revoked) return
    patchNimiRuntimeState({
      slots: { ...snapshot.slots, [ev.detail.slotId]: ev.detail.slot },
    })
  }

  const onDisconnected = (ev: CustomEvent<{ readonly manual: boolean; readonly retained: boolean }>) => {
    if (disposed) return
    if (attachedShell?.snapshot.revoked) {
      revoke(attachedShell.snapshot.issue?.reasonCode)
      return
    }
    const hadActive = lastNotifiedScope !== null || lastNotifiedViewKey !== null
    const wasRevoked = snapshot.connectionMode === 'revoked'
    const prevMode = snapshot.connectionMode
    lastNotifiedScope = null
    retainedDisconnected = ev.detail.retained
    if (!ev.detail.retained) {
      lastNotifiedViewKey = null
      revoked = false
    }
    patchNimiRuntimeState({
      scope: null,
      ...(ev.detail.retained ? {} : { viewKey: null }),
      connectionMode: ev.detail.retained && snapshot.uncommittedDraft ? 'disconnected-dirty' : 'guest',
    })
    if (ev.detail.retained || hadActive || wasRevoked || prevMode !== 'guest') {
      void handlers.onScopeDisconnected(ev.detail)
    }
  }

  const onRevoked = (ev: CustomEvent<{ readonly reasonCode?: string }>) => {
    if (!disposed) revoke(ev.detail.reasonCode)
  }

  const bindShell = (shell: NimiShellElement) => {
    if (disposed) return
    attachedShell = shell
    activeBridgeShell = shell
    shell.addEventListener('nimi:ready', onReady)
    shell.addEventListener('nimi:state-change', onStateChange)
    shell.addEventListener('nimi:scope-change', onScopeChange)
    shell.addEventListener('nimi:slot-change', onSlotChange)
    shell.addEventListener('nimi:disconnected', onDisconnected)
    shell.addEventListener('nimi:revoked', onRevoked)
    syncFromShell(shell)
  }

  if (shellOverride) {
    bindShell(shellOverride)
  } else {
    const existing = getNimiShell()
    if (existing && existing.ready) {
      bindShell(existing)
    } else {
      void waitForNimiShell({ timeoutMs: 10_000 })
        .then((shell) => {
          if (!disposed) bindShell(shell)
        })
        .catch(() => {
          /* Missing shell keeps workbench cleanly in guest-preview mode. */
        })
    }
  }

  return () => {
    disposed = true
    if (attachedShell) {
      if (activeBridgeShell === attachedShell) activeBridgeShell = null
      attachedShell.removeEventListener('nimi:ready', onReady)
      attachedShell.removeEventListener('nimi:state-change', onStateChange)
      attachedShell.removeEventListener('nimi:scope-change', onScopeChange)
      attachedShell.removeEventListener('nimi:slot-change', onSlotChange)
      attachedShell.removeEventListener('nimi:disconnected', onDisconnected)
      attachedShell.removeEventListener('nimi:revoked', onRevoked)
      attachedShell = null
    }
  }
}
