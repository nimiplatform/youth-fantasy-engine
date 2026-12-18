import { useRef, useState, useSyncExternalStore } from 'react'
import { Download, Loader2, RefreshCw, Upload } from 'lucide-react'
import { Button } from '@/components/common/Button'
import { confirmDialog, showToast } from '@/components/dialogs/dialogs'
import { exportGuestData, importGuestData } from '@/lib/db/guestData'
import {
  getNimiRuntimeSnapshot,
  isPromptedNimiGateError,
  subscribeNimiRuntime,
} from '@/lib/nimi/runtime'
import {
  reloadCommittedNimiLibrary,
  resolveNimiConflictKeepLocal,
  syncOrConnectNimiLibrary,
} from '@/lib/nimi/guestLifecycle'

export default function NimiDataBar() {
  const snap = useSyncExternalStore(subscribeNimiRuntime, getNimiRuntimeSnapshot, getNimiRuntimeSnapshot)
  const [busy, setBusy] = useState(false)
  const fileRef = useRef<HTMLInputElement>(null)

  const connected = snap.connectionMode === 'connected'

  const handleSyncOrConnect = async () => {
    setBusy(true)
    try {
      await syncOrConnectNimiLibrary()
      showToast('已同步到 Nimi PC 托管书库', 'success')
    } catch (err) {
      if (isPromptedNimiGateError(err)) return
      showToast(err instanceof Error ? err.message : String(err), 'error', 5000)
    } finally {
      setBusy(false)
    }
  }

  const handleExport = async () => {
    setBusy(true)
    try {
      const res = await exportGuestData()
      if (!res.ok) {
        showToast(res.error || '导出备份失败', 'error')
      } else {
        showToast(`已导出备份：${res.fileName ?? 'JSON'}`, 'success')
      }
    } finally {
      setBusy(false)
    }
  }

  const handleImportFile = async (file: File) => {
    const ok = await confirmDialog({
      title: '导入整库备份',
      message: connected
        ? '导入整库备份会用所选文件替换当前托管书库中的记录。确定继续吗？'
        : '导入整库备份会替换当前浏览器本地草库中的记录。确定继续吗？',
      danger: true,
    })
    if (!ok) return
    setBusy(true)
    try {
      const text = await file.text()
      const res = await importGuestData(text)
      if (!res.ok) {
        showToast(res.error || '导入失败', 'error', 5000)
        return
      }
      if (connected) {
        try {
          await syncOrConnectNimiLibrary()
        } catch (err) {
          showToast(
            `备份未能提交到 Nimi PC 托管书库，未刷新页面：${err instanceof Error ? err.message : String(err)}`,
            'error',
            6000,
          )
          return
        }
      }
      showToast('整库备份已导入，正在刷新工作台…', 'success')
      window.location.reload()
    } finally {
      setBusy(false)
    }
  }

  const handleReloadCommitted = async () => {
    setBusy(true)
    try {
      await reloadCommittedNimiLibrary()
      showToast('已重新载入远端已提交版本', 'success')
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), 'error')
    } finally {
      setBusy(false)
    }
  }

  const handleKeepLocalConflict = async () => {
    setBusy(true)
    try {
      await resolveNimiConflictKeepLocal()
      showToast('已保留本地修改并重新提交到托管书库', 'success')
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), 'error', 5000)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="space-y-1.5" data-nimi-data-bar>
      <div className="flex gap-1">
        <Button
          variant="secondary"
          size="xs"
          disabled={busy}
          onClick={() => { void handleExport() }}
          className="flex-1 gap-1"
          title="导出完整 JSON 备份到本地文件"
        >
          <Download size={11} />
          <span>导出备份</span>
        </Button>
        <Button
          variant="secondary"
          size="xs"
          disabled={busy}
          onClick={() => fileRef.current?.click()}
          className="flex-1 gap-1"
          title="从 JSON 备份文件导入"
        >
          <Upload size={11} />
          <span>导入备份</span>
        </Button>
        <input
          ref={fileRef}
          type="file"
          accept=".json,application/json"
          className="hidden"
          onChange={(e) => {
            const file = e.target.files?.[0]
            e.target.value = ''
            if (file) void handleImportFile(file)
          }}
        />
      </div>

      <Button
        variant="secondary"
        size="xs"
        disabled={busy}
        onClick={() => { void handleSyncOrConnect() }}
        className="w-full !justify-center gap-1"
      >
        {busy || snap.committing ? (
          <Loader2 size={11} className="animate-spin" />
        ) : (
          <RefreshCw size={11} />
        )}
        <span>同步到 Nimi PC</span>
      </Button>

      {connected && snap.conflictMessage && (
        <div className="flex gap-1" data-nimi-conflict-actions>
          <Button variant="secondary" size="xs" disabled={busy} onClick={() => { void handleReloadCommitted() }} className="flex-1">
            载入远端版
          </Button>
          <Button variant="primary" size="xs" disabled={busy} onClick={() => { void handleKeepLocalConflict() }} className="flex-1">
            保留本地提交
          </Button>
        </div>
      )}
    </div>
  )
}
