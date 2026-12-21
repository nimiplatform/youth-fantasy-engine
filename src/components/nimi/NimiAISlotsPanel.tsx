import { useSyncExternalStore } from 'react'
import { isNimiSlotReady } from '@nimiplatform/app-shell'
import { Cpu, SlidersHorizontal } from 'lucide-react'
import { Button } from '@/components/common/Button'
import { NIMI_DECLARED_SLOTS, type NimiSlotId } from '@/lib/nimi/mode'
import {
  getNimiRuntimeSnapshot,
  isPromptedNimiGateError,
  openNimiCenter,
  requireNimiRuntimeForAction,
  subscribeNimiRuntime,
} from '@/lib/nimi/runtime'

function SlotPill({ slotId }: { readonly slotId: NimiSlotId }) {
  if (slotId === 'writing') return <nimi-model-pill slot-id="writing" />
  if (slotId === 'review') return <nimi-model-pill slot-id="review" />
  if (slotId === 'planning') return <nimi-model-pill slot-id="planning" />
  return <nimi-model-pill slot-id="embedding" />
}

export default function NimiAISlotsPanel() {
  const snap = useSyncExternalStore(subscribeNimiRuntime, getNimiRuntimeSnapshot, getNimiRuntimeSnapshot)
  const connected = snap.connectionMode === 'connected'

  const handleOpenModels = () => {
    if (connected) {
      openNimiCenter({ section: 'models', slotId: 'writing' })
      return
    }
    void requireNimiRuntimeForAction({
      feature: '配置 AI 模型槽位',
      action: 'models',
      slotId: 'writing',
    }).catch((err) => {
      if (isPromptedNimiGateError(err)) return
    })
  }

  return (
    <section className="rounded-xl border border-ink-700/70 bg-ink-900/70 p-4 space-y-4" data-nimi-ai-slots>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1">
          <div className="flex items-center gap-2 text-14 font-semibold text-ink-50">
            <Cpu size={15} className="text-amber" />
            <span>Nimi AI 模型槽位</span>
          </div>
          <p className="text-12 text-ink-400">
            在 Nimi 形态下无需在本应用内填写第三方 API Key。点击下方任意槽位胶囊即可在 Nimi 中心切换本地或云端模型；正文创作、审校与整理按确定性槽位直接调用，不自动切换备用链。
          </p>
        </div>
        <Button variant="secondary" size="sm" onClick={handleOpenModels} className="gap-1.5 shrink-0">
          <SlidersHorizontal size={13} />
          <span>{connected ? '在 Nimi 中心管理模型' : '连接 Nimi PC 并配置模型'}</span>
        </Button>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
        {NIMI_DECLARED_SLOTS.map((slot) => {
          const state = snap.slots[slot.slotId]
          const ready = isNimiSlotReady(state)
          const configuredUnready = Boolean(!ready && state && state.source !== 'unset')
          return (
            <div
              key={slot.slotId}
              className="rounded-lg border border-ink-700/70 bg-ink-850/60 p-3 flex flex-col justify-between gap-2.5"
            >
              <div className="space-y-1">
                <div className="flex items-center gap-2">
                  <span className="text-13 font-medium text-ink-100">{slot.title}</span>
                  <span
                    className={`rounded px-1.5 py-0.5 text-10 ${
                      slot.required
                        ? 'bg-amber/15 text-amber border border-amber/30'
                        : 'bg-ink-800 text-ink-400 border border-ink-700'
                    }`}
                  >
                    {slot.required ? '核心槽位' : '可选'}
                  </span>
                  {connected && (
                    <span className={`ml-auto text-10 ${ready ? 'text-success' : configuredUnready ? 'text-amber' : 'text-ink-500'}`}>
                      {ready ? '已配置' : configuredUnready ? '暂不可用' : '未配置'}
                    </span>
                  )}
                </div>
                <p className="text-11 text-ink-400 leading-relaxed">{slot.description}</p>
              </div>
              <div className="flex items-center justify-between gap-2 pt-1 border-t border-ink-700/50">
                <span className="text-10 text-ink-500 font-mono">{slot.capability}</span>
                <SlotPill slotId={slot.slotId} />
              </div>
            </div>
          )
        })}
      </div>
    </section>
  )
}
