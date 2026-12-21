import { isNimiSlotReady, type NimiAppScope } from '@nimiplatform/app-shell'
import type { NimiJsonObject } from '@nimiplatform/sdk/contracts'
import type { AIProvider, ChatMessage } from '@/lib/aiCore/core'
import { AICancelled, AIRefusalError, stripThink } from '@/lib/aiCore/transport'
import type { DriverResult } from '@/lib/aiCore/protocols/contract'
import { NIMI_ROLE_TO_SLOT, isNimiMode, type NimiTextSlotId } from './mode'
import {
  getNimiRuntimeSnapshot,
  getPassiveNimiScope,
  getPassiveSlotState,
  requireNimiRuntimeForAction,
} from './runtime'

const NIMI_PROVIDER_PREFIX = 'nimi-slot:'
const NIMI_EMBED_MODEL_PREFIX = 'nimi-slot:embedding'
const EMBED_BATCH_SIZE = 32
const EMBED_TEXT_CAP = 4000
const EMBED_TIMEOUT_MS = 30_000

const SLOT_TITLES: Readonly<Record<NimiTextSlotId, string>> = Object.freeze({
  writing: 'Nimi · 正文创作',
  review: 'Nimi · 稿件审校',
  planning: 'Nimi · 大纲与整理',
})

type NimiStreamTurnInput = Parameters<NimiAppScope['client']['ai']['text']['streamTurn']>[0]
type NimiTextMessage = NimiStreamTurnInput['messages'][number]

export function slotIdForTaskRole(role: 'create' | 'review' | 'utility'): NimiTextSlotId {
  return NIMI_ROLE_TO_SLOT[role]
}

export function isNimiSlotProvider(provider: Pick<AIProvider, 'id'> | null | undefined): boolean {
  return typeof provider?.id === 'string' && provider.id.startsWith(NIMI_PROVIDER_PREFIX)
}

export function extractNimiSlotId(provider: Pick<AIProvider, 'id'>): NimiTextSlotId {
  const raw = provider.id.startsWith(NIMI_PROVIDER_PREFIX)
    ? provider.id.slice(NIMI_PROVIDER_PREFIX.length)
    : 'writing'
  if (raw === 'writing' || raw === 'review' || raw === 'planning') return raw
  return 'writing'
}

export function makeNimiSlotProvider(slotId: NimiTextSlotId = 'writing'): AIProvider {
  const state = getPassiveSlotState(slotId)
  const modelName = state?.modelName?.trim() || `nimi:${slotId}`
  return {
    id: `${NIMI_PROVIDER_PREFIX}${slotId}`,
    type: 'openai',
    protocol: 'openai-chat',
    name: SLOT_TITLES[slotId],
    baseUrl: `nimi://${slotId}`,
    apiKey: '',
    model: modelName,
    local: false,
    contextWindow: 128_000,
  }
}

export function getNimiAiReadyInfo(slotId: NimiTextSlotId = 'writing'): { readonly ready: boolean; readonly label: string } {
  const snap = getNimiRuntimeSnapshot()
  if (!snap.active) return { ready: false, label: '' }
  const slot = getPassiveSlotState(slotId)
  if (snap.connectionMode === 'connected' && isNimiSlotReady(slot) && slot?.modelName) {
    return { ready: true, label: `Nimi · ${slot.modelName}` }
  }
  if (snap.connectionMode === 'connected') {
    return { ready: true, label: 'Nimi · 选择槽位模型' }
  }
  return { ready: true, label: '连接 Nimi PC 使用 AI' }
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

function featureLabelForCall(intent: string | undefined, slotId: NimiTextSlotId): string {
  const trimmed = intent?.trim()
  if (trimmed) return `AI 功能（${trimmed}）`
  if (slotId === 'review') return 'AI 稿件审校'
  if (slotId === 'planning') return 'AI 大纲与设定整理'
  return 'AI 正文创作'
}

function toNimiMessages(messages: readonly ChatMessage[]): NimiTextMessage[] {
  const out: NimiTextMessage[] = []
  for (const msg of messages) {
    const text = String(msg.content ?? '')
    if (!text.trim()) continue
    const role: NimiTextMessage['role'] =
      msg.role === 'system' || msg.role === 'assistant' ? msg.role : 'user'
    out.push({ role, text })
  }
  if (out.length === 0) {
    out.push({ role: 'user', text: '请继续。' })
  }
  return out.slice(0, 128)
}

export interface NimiChatCallOptions {
  readonly signal?: AbortSignal
  readonly onToken?: (delta: string) => void
  readonly temperature?: number
  readonly extraOptions?: Record<string, number>
  readonly outputTokens?: number
  readonly think?: boolean
  readonly wireFormat?: 'none' | 'json-object' | 'json-schema'
  readonly jsonSchema?: Record<string, unknown>
  readonly intent?: string
}

/**
 * 经由 Nimi Runtime `scope.client.ai.text.streamTurn` 执行单次确定性槽位生成：
 * - 无第三方 API Key / 无自动重试 / 无备用链切换；
 * - 未连接或槽位未配置时自动调用 `requireNimiRuntime`，带上下文唤起 Nimi 中心；
 * - 完整保留 `AbortSignal` 取消语义，流中断或失败时明确报错且绝不覆盖正文。
 */
export async function chatViaNimiSlot(
  provider: AIProvider,
  messages: ChatMessage[],
  opts: NimiChatCallOptions,
): Promise<DriverResult> {
  if (opts.signal?.aborted) {
    throw new AICancelled()
  }
  const slotId = extractNimiSlotId(provider)
  const scope = await requireNimiRuntimeForAction({
    feature: featureLabelForCall(opts.intent, slotId),
    action: 'ai',
    slotId,
    signal: opts.signal,
  })
  if (opts.signal?.aborted) {
    throw new AICancelled()
  }

  const extra = opts.extraOptions ?? {}
  const responseFormat: NimiStreamTurnInput['responseFormat'] =
    opts.wireFormat === 'json-schema' && opts.jsonSchema
      ? { type: 'json-schema', schema: opts.jsonSchema as NimiJsonObject }
      : opts.wireFormat === 'json-object'
        ? { type: 'json-object' }
        : undefined

  const input: NimiStreamTurnInput = {
    selection: { slotId },
    messages: toNimiMessages(messages),
    ...(opts.temperature !== undefined && Number.isFinite(opts.temperature)
      ? { temperature: clamp(opts.temperature, 0, 2) }
      : {}),
    ...(opts.outputTokens !== undefined && Number.isFinite(opts.outputTokens) && opts.outputTokens > 0
      ? { maxTokens: Math.round(opts.outputTokens) }
      : {}),
    ...(responseFormat ? { responseFormat } : {}),
    ...(opts.think === false ? { reasoning: { activation: 'disabled' as const } } : {}),
    ...(typeof extra.top_p === 'number' && Number.isFinite(extra.top_p)
      ? { topP: clamp(extra.top_p, 0, 1) }
      : {}),
    ...(typeof extra.top_k === 'number' && Number.isFinite(extra.top_k) && extra.top_k > 0
      ? { topK: Math.round(extra.top_k) }
      : {}),
    ...(typeof extra.presence_penalty === 'number' && Number.isFinite(extra.presence_penalty)
      ? { presencePenalty: clamp(extra.presence_penalty, -2, 2) }
      : {}),
    ...(typeof extra.frequency_penalty === 'number' && Number.isFinite(extra.frequency_penalty)
      ? { frequencyPenalty: clamp(extra.frequency_penalty, -2, 2) }
      : {}),
  }

  const stream = await scope.client.ai.text.streamTurn(input)
  let canceledBySignal = false
  if (opts.signal?.aborted) {
    canceledBySignal = true
    void stream.cancel().catch(() => undefined)
    throw new AICancelled()
  }
  const onAbort = () => {
    canceledBySignal = true
    void stream.cancel().catch(() => undefined)
  }
  opts.signal?.addEventListener('abort', onAbort, { once: true })

  let rawText = ''
  let completed = false
  let finishReason: string | undefined
  let promptTokens: number | undefined
  let completionTokens: number | undefined

  try {
    for await (const event of stream) {
      if (canceledBySignal || opts.signal?.aborted) {
        throw new AICancelled()
      }
      if (event.type === 'delta') {
        if (event.text) {
          rawText += event.text
          opts.onToken?.(event.text)
        }
        continue
      }
      if (event.type === 'completed') {
        completed = true
        finishReason = event.finishReason
        if (event.usage) {
          if (typeof event.usage.promptTokens === 'number') promptTokens = event.usage.promptTokens
          if (typeof event.usage.completionTokens === 'number') completionTokens = event.usage.completionTokens
        }
        if (event.finishReason === 'content-filter' && !rawText.trim()) {
          throw new AIRefusalError('content-filter', '模型因内容安全策略拒绝了本次生成，正文未做修改。')
        }
        continue
      }
      if (event.type === 'failed') {
        const detail = event.diagnostic?.upstreamMessage || event.actionHint || event.reasonCode || 'AI 生成失败'
        if (/content[_-]?filter|refusal|safety/i.test(`${event.reasonCode} ${detail}`)) {
          throw new AIRefusalError('content-filter', detail)
        }
        throw new Error(`Nimi AI 生成失败（${detail}）。正文未被覆盖，请确认模型状态后重试。`)
      }
    }
  } catch (err) {
    if (canceledBySignal || opts.signal?.aborted || err instanceof AICancelled) {
      throw new AICancelled()
    }
    throw err
  } finally {
    opts.signal?.removeEventListener('abort', onAbort)
  }

  if (canceledBySignal || opts.signal?.aborted) {
    throw new AICancelled()
  }
  if (!completed) {
    throw new Error('Nimi AI 流式连接意外中断，未收到完整回复；已放弃半截结果，正文未被覆盖。')
  }

  return {
    content: stripThink(rawText),
    loadMs: 0,
    usage: {
      ...(promptTokens !== undefined ? { promptTokens } : {}),
      ...(completionTokens !== undefined ? { completionTokens } : {}),
      ...(finishReason ? { finishReason: finishReason === 'content-filter' ? 'content_filter' : finishReason } : {}),
      attempts: 1,
    },
  }
}

export function isNimiEmbedConfig(cfg: { readonly baseUrl?: string; readonly model?: string } | null | undefined): boolean {
  return Boolean(cfg && (cfg.baseUrl === 'nimi://embedding' || cfg.model?.startsWith(NIMI_EMBED_MODEL_PREFIX)))
}

export function getNimiEmbedConfig(): {
  readonly type: 'openai'
  readonly baseUrl: string
  readonly model: string
} | null {
  if (!isNimiMode()) return null
  const scope = getPassiveNimiScope()
  const slot = getPassiveSlotState('embedding')
  if (!scope || !isNimiSlotReady(slot) || !slot?.modelName) return null
  return {
    type: 'openai',
    baseUrl: 'nimi://embedding',
    model: `${NIMI_EMBED_MODEL_PREFIX}:${slot.modelName}`,
  }
}

export function getNimiEmbeddingStatus(): { readonly ready: boolean; readonly reason: string; readonly label: string } {
  const scope = getPassiveNimiScope()
  const slot = getPassiveSlotState('embedding')
  if (!scope) {
    return { ready: false, reason: '未连接 Nimi PC（检索将自动使用关键词召回）', label: '' }
  }
  if (!isNimiSlotReady(slot) || !slot?.modelName) {
    return {
      ready: false,
      reason: slot && slot.source !== 'unset'
        ? 'Nimi 语义召回槽位（embedding）暂未就绪，当前使用关键词召回'
        : '未配置 Nimi 语义召回槽位（embedding），当前使用关键词召回',
      label: '',
    }
  }
  return { ready: true, reason: '', label: `Nimi · ${slot.modelName}` }
}

export async function embedViaNimiSlot(
  texts: readonly string[],
  signal?: AbortSignal,
): Promise<{ readonly ok: boolean; readonly vectors?: number[][]; readonly dim?: number; readonly error?: string }> {
  const list = (texts ?? []).map(t => String(t ?? '').slice(0, EMBED_TEXT_CAP))
  if (list.length === 0) return { ok: false, error: '没有需要嵌入的文本' }
  const scope = getPassiveNimiScope()
  if (!scope) {
    return { ok: false, error: '未连接 Nimi PC，语义检索已回退为关键词召回' }
  }
  const slot = getPassiveSlotState('embedding')
  if (!isNimiSlotReady(slot)) {
    return { ok: false, error: 'Nimi 语义召回槽位（embedding）暂未就绪，已回退为关键词召回' }
  }
  const all: number[][] = []
  let dim = 0
  for (let i = 0; i < list.length; i += EMBED_BATCH_SIZE) {
    if (signal?.aborted) return { ok: false, error: '已取消' }
    const batch = list.slice(i, i + EMBED_BATCH_SIZE)
    try {
      const res = await scope.client.ai.scenario.execute(
        {
          type: 'text-embed',
          inputs: batch,
          purpose: 'retrieval-document',
        },
        {
          signal,
          timeoutMs: EMBED_TIMEOUT_MS,
          selection: { slotId: 'embedding' },
        },
      )
      if (res.output.type !== 'text-embed') {
        return { ok: false, error: 'Nimi 嵌入接口返回了非向量结果' }
      }
      const vecs = res.output.vectors
      if (vecs.length !== batch.length) {
        return { ok: false, error: `嵌入结果条数不符：请求 ${batch.length} 条、返回 ${vecs.length} 条` }
      }
      for (const v of vecs) {
        if (!Array.isArray(v) || v.length === 0) {
          return { ok: false, error: '嵌入向量为空' }
        }
        if (dim === 0) dim = v.length
        else if (v.length !== dim) return { ok: false, error: `嵌入向量维度不一致（${dim} → ${v.length}）` }
        all.push([...v])
      }
    } catch (err) {
      if (signal?.aborted) return { ok: false, error: '已取消' }
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  }
  return { ok: true, vectors: all, dim }
}
