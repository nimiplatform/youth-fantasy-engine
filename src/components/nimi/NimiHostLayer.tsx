import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { AlertTriangle, Cloud, Loader2, ShieldAlert } from 'lucide-react'
import { Button } from '@/components/common/Button'
import { confirmDialog, showToast } from '@/components/dialogs/dialogs'
import { isNimiMode } from '@/lib/nimi/mode'
import {
  getNimiRuntimeSnapshot,
  isPromptedNimiGateError,
  requireNimiRuntimeForAction,
  subscribeNimiRuntime,
} from '@/lib/nimi/runtime'
import {
  NIMI_LIBRARY_CHANGED_EVENT,
  NIMI_SESSION_CLEARED_EVENT,
  deferGuestDraftImport,
  discardGuestDrafts,
  getNimiLibraryRevision,
  importGuestDraftsToNimi,
  reloadCommittedNimiLibrary,
  resolveNimiConflictKeepLocal,
  syncOrConnectNimiLibrary,
} from '@/lib/nimi/guestLifecycle'

let lastSyncedLibraryRevision = 0

interface Props {
  readonly onLibraryChanged: () => void
  readonly onSessionCleared: () => void
}

export default function NimiHostLayer({ onLibraryChanged, onSessionCleared }: Props) {
  const snap = useSyncExternalStore(subscribeNimiRuntime, getNimiRuntimeSnapshot, getNimiRuntimeSnapshot)
  const [busy, setBusy] = useState(false)
  const hostRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!isNimiMode()) return
    const onChanged = () => {
      lastSyncedLibraryRevision = getNimiLibraryRevision()
      onLibraryChanged()
    }
    const onCleared = () => onSessionCleared()
    window.addEventListener(NIMI_LIBRARY_CHANGED_EVENT, onChanged)
    window.addEventListener(NIMI_SESSION_CLEARED_EVENT, onCleared)
    // Catch up if root-level lifecycle hydration completed while App was still booting.
    if (getNimiLibraryRevision() !== lastSyncedLibraryRevision) {
      onChanged()
    }
    return () => {
      window.removeEventListener(NIMI_LIBRARY_CHANGED_EVENT, onChanged)
      window.removeEventListener(NIMI_SESSION_CLEARED_EVENT, onCleared)
    }
  }, [onLibraryChanged, onSessionCleared])

  const pendingImport = snap.active ? snap.pendingGuestImport : null
  const showDisconnectedDirty = snap.active && snap.connectionMode === 'disconnected-dirty'
  const showConflict = snap.active && Boolean(snap.conflictMessage)
  const showRevoked = snap.active && snap.connectionMode === 'revoked'
  const showCommitError = snap.active && !showDisconnectedDirty && !showConflict && Boolean(snap.uncommittedDraft && snap.lastCommitError)
  const hasBanner = Boolean(pendingImport || showDisconnectedDirty || showConflict || showRevoked || showCommitError)

  useEffect(() => {
    const root = document.documentElement
    if (!hasBanner) {
      root.style.setProperty('--nimi-banner-h', '0px')
      return
    }
    const el = hostRef.current
    const syncHeight = () => {
      const h = el ? Math.ceil(el.getBoundingClientRect().height) : 0
      root.style.setProperty('--nimi-banner-h', `${h}px`)
    }
    syncHeight()
    if (!el || typeof ResizeObserver === 'undefined') {
      return () => { root.style.setProperty('--nimi-banner-h', '0px') }
    }
    const ro = new ResizeObserver(syncHeight)
    ro.observe(el)
    return () => {
      ro.disconnect()
      root.style.setProperty('--nimi-banner-h', '0px')
    }
  }, [hasBanner])

  if (!hasBanner) {
    return null
  }

  const handleImportGuest = async () => {
    setBusy(true)
    try {
      const res = await importGuestDraftsToNimi()
      showToast(`已将 ${res.importedCount} 部本地草稿导入到当前 Nimi 书库`, 'success')
    } catch (err) {
      showToast(`导入草稿失败：${err instanceof Error ? err.message : String(err)}`, 'error', 5000)
    } finally {
      setBusy(false)
    }
  }

  const handleDiscardGuest = async () => {
    const ok = await confirmDialog({
      title: '丢弃未登录时的本地草稿',
      message: '确定丢弃未登录期间保存在本浏览器中的本地草稿吗？此操作无法撤销（不影响 Nimi PC 托管书库中已有的作品）。',
      danger: true,
    })
    if (!ok) return
    setBusy(true)
    try {
      await discardGuestDrafts()
      showToast('已清理未登录时的浏览器本地草稿', 'info')
    } finally {
      setBusy(false)
    }
  }

  const handleReconnect = async () => {
    setBusy(true)
    try {
      await requireNimiRuntimeForAction({
        feature: '重新连接 Nimi PC 托管书库',
        action: 'storage',
      })
    } catch (err) {
      if (isPromptedNimiGateError(err)) return
      showToast(err instanceof Error ? err.message : String(err), 'error')
    } finally {
      setBusy(false)
    }
  }

  const handleRetrySync = async () => {
    setBusy(true)
    try {
      await syncOrConnectNimiLibrary()
      showToast('已提交到 Nimi PC 托管书库', 'success')
    } catch (err) {
      if (isPromptedNimiGateError(err)) return
      showToast(err instanceof Error ? err.message : String(err), 'error', 5000)
    } finally {
      setBusy(false)
    }
  }

  const handleReloadRemote = async () => {
    setBusy(true)
    try {
      await reloadCommittedNimiLibrary()
      showToast('已重新载入托管书库最新已提交版本', 'success')
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), 'error')
    } finally {
      setBusy(false)
    }
  }

  const handleResolveKeepLocal = async () => {
    setBusy(true)
    try {
      await resolveNimiConflictKeepLocal()
      showToast('已保留本地修改并提交到托管书库', 'success')
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), 'error', 5000)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div
      ref={hostRef}
      className="relative shrink-0 w-full z-20 space-y-1.5 border-b border-ink-700/70 bg-ink-900/95 px-4 py-2 backdrop-blur"
      data-nimi-host-banners
    >
      <div className="mx-auto max-w-[1120px] space-y-1.5">
      {pendingImport && (
        <div className="rounded-lg border border-amber/40 bg-amber/10 px-3.5 py-2 flex flex-wrap items-center gap-3">
          <Cloud size={15} className="text-amber shrink-0" />
          <div className="min-w-0 flex-1 text-12 text-ink-100 leading-relaxed">
            <div className="font-semibold text-amber">
              检测到未登录时的本地草稿，是否导入到当前 Nimi 书库？
            </div>
            <div className="text-11 text-ink-300 truncate">
              共 {pendingImport.projectCount} 部本地作品：{pendingImport.projectNames.join('、')}（未确认前不会自动合并）
            </div>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <Button variant="primary" size="xs" disabled={busy} onClick={() => { void handleImportGuest() }} className="gap-1">
              {busy && <Loader2 size={11} className="animate-spin" />}
              <span>导入到当前书库</span>
            </Button>
            <Button variant="secondary" size="xs" disabled={busy} onClick={() => { void handleDiscardGuest() }}>
              丢弃草稿
            </Button>
            <Button variant="secondary" size="xs" disabled={busy} onClick={() => deferGuestDraftImport()}>
              暂不处理
            </Button>
          </div>
        </div>
      )}

      {(showDisconnectedDirty || showCommitError) && (
        <div className="rounded-lg border border-danger/45 bg-danger/10 px-3.5 py-2 flex flex-wrap items-center gap-3">
          <AlertTriangle size={15} className="text-danger shrink-0" />
          <div className="min-w-0 flex-1 text-12 text-ink-100">
            <div className="font-semibold text-danger">存在未提交草稿（尚未保存到 Nimi PC 托管书库）</div>
            <div className="text-11 text-ink-300">
              {snap.lastCommitError || '连接中断期间的修改仅暂留在当前页面中，请重新连接后核对或导出本地备份。'}
            </div>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <Button variant="primary" size="xs" disabled={busy} onClick={() => { void (showDisconnectedDirty ? handleReconnect() : handleRetrySync()) }}>
              {showDisconnectedDirty ? '重新连接 Nimi PC' : '重试提交'}
            </Button>
          </div>
        </div>
      )}

      {showConflict && (
        <div className="rounded-lg border border-danger/45 bg-danger/10 px-3.5 py-2 flex flex-wrap items-center gap-3">
          <ShieldAlert size={15} className="text-danger shrink-0" />
          <div className="min-w-0 flex-1 text-12 text-ink-100">
            <div className="font-semibold text-danger">托管书库版本冲突</div>
            <div className="text-11 text-ink-300">{snap.conflictMessage}</div>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <Button variant="secondary" size="xs" disabled={busy} onClick={() => { void handleReloadRemote() }}>
              载入远端已提交版
            </Button>
            <Button variant="primary" size="xs" disabled={busy} onClick={() => { void handleResolveKeepLocal() }}>
              保留本地并提交
            </Button>
          </div>
        </div>
      )}

      {showRevoked && (
        <div className="rounded-lg border border-amber/40 bg-amber/10 px-3.5 py-2 flex flex-wrap items-center gap-3">
          <ShieldAlert size={15} className="text-amber shrink-0" />
          <div className="min-w-0 flex-1 text-12 text-ink-100">
            <div className="font-semibold text-amber">Nimi PC 连接授权已撤销</div>
            <div className="text-11 text-ink-300">已中止运行中的 AI 任务并清空内存中的私密书库缓存，当前处于浏览器本地草稿模式。</div>
          </div>
          <Button variant="primary" size="xs" disabled={busy} onClick={() => { void handleReconnect() }}>
            重新连接 Nimi PC
          </Button>
        </div>
      )}
      </div>
    </div>
  )
}
