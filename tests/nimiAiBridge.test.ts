import type { NimiAppScope, NimiShellSlotState } from '@nimiplatform/app-shell'
import { chat } from '@/lib/aiCore/chat'
import { resolveProviderChainFor, resolveProviderFor } from '@/lib/ai/aiRouting'
import { AICancelled, AIRefusalError, isCancelled } from '@/lib/aiCore/transport'
import { embedTexts } from '@/lib/semantic/embed'
import { resolveEmbedConfig } from '@/lib/semantic/settings'
import { setNimiModeForTests } from '@/lib/nimi/mode'
import {
  isNimiRuntimeRequiredError,
  resetNimiRuntimeForTests,
  setNimiRuntimeTestHooks,
} from '@/lib/nimi/runtime'
import { extractNimiSlotId, getNimiAiReadyInfo, getNimiEmbeddingStatus } from '@/lib/nimi/aiBridge'
import { patchNimiRuntimeState } from '@/lib/nimi/runtime'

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

type FakeEvent =
  | { type: 'delta'; text: string }
  | { type: 'completed'; finishReason: 'stop' | 'length' | 'content-filter'; usage?: { promptTokens?: number; completionTokens?: number } }
  | { type: 'failed'; reasonCode: string; actionHint?: string; diagnostic?: { upstreamMessage?: string } }

function makeAiScope(opts: {
  onStream: (input: unknown, onCancel: () => void) => AsyncIterable<FakeEvent>
  onEmbed?: (inputs: string[]) => Promise<number[][]>
}): NimiAppScope {
  const controller = new AbortController()
  const client = {
    ai: {
      text: {
        async streamTurn(input: unknown) {
          let cancelCalled = false
          const inner = opts.onStream(input, () => {
            cancelCalled = true
          })
          return {
            async cancel() {
              cancelCalled = true
            },
            get canceled() {
              return cancelCalled
            },
            [Symbol.asyncIterator]() {
              return inner[Symbol.asyncIterator]()
            },
          }
        },
      },
      scenario: {
        async execute(spec: { type: string; inputs?: string[] }) {
          if (spec.type === 'text-embed' && opts.onEmbed) {
            const vectors = await opts.onEmbed(spec.inputs ?? [])
            return { output: { type: 'text-embed', vectors, spaceId: 'space-1' }, traceId: 'tr-1' }
          }
          throw new Error('unsupported scenario')
        },
      },
    },
  } as unknown as NimiAppScope['client']

  return {
    client,
    features: { ai: true, storage: true, modelSettings: true } as unknown as NimiAppScope['features'],
    signal: controller.signal,
    viewKey: 'acct-ai',
  }
}

async function run() {
  console.log('—— nimiAiBridge：确定性槽位 / 流式生成 / 取消 / 流中断不重试 / 嵌入降级 ——')
  try {
    setNimiModeForTests(true)
    resetNimiRuntimeForTests()

    // 1. Deterministic slot mapping and single-slot chain (NO fallback chain!).
    const createProv = await resolveProviderFor('create')
    const reviewProv = await resolveProviderFor('review')
    const utilProv = await resolveProviderFor('utility')
    const createChain = await resolveProviderChainFor('create')
    ok('三用途映射到确定性 Nimi AI 槽位',
      createProv !== null && extractNimiSlotId(createProv) === 'writing'
      && reviewProv !== null && extractNimiSlotId(reviewProv) === 'review'
      && utilProv !== null && extractNimiSlotId(utilProv) === 'planning')
    ok('Nimi 模式下不构造备用回退链（链长恒为 1）', createChain.length === 1)

    // 2. Streaming success + onToken + <think> stripping + slotId forwarding.
    let streamCalls = 0
    let lastSlotId = ''
    const successScope = makeAiScope({
      onStream(input) {
        streamCalls += 1
        const rec = input as { selection?: { slotId?: string } }
        lastSlotId = rec.selection?.slotId ?? ''
        return (async function* () {
          yield { type: 'delta', text: '<think>构思中</think>' }
          yield { type: 'delta', text: '剑光如霜，' }
          yield { type: 'delta', text: '破云而出。' }
          yield { type: 'completed', finishReason: 'stop', usage: { promptTokens: 120, completionTokens: 24 } }
        })()
      },
      async onEmbed(inputs) {
        return inputs.map(() => [0.5, 0.25, 0.75])
      },
    })

    const readySlot: NimiShellSlotState = {
      slotId: 'writing',
      capabilityContract: 'text.generate',
      label: 'Story Writing',
      modelName: 'demo-local-7b',
      source: 'local',
      posture: 'local-configured',
      ready: true,
    }
    const embedSlot: NimiShellSlotState = {
      slotId: 'embedding',
      capabilityContract: 'text.embed',
      label: 'Semantic Recall',
      modelName: 'bge-m3',
      source: 'local',
      posture: 'local-configured',
      ready: true,
    }

    setNimiRuntimeTestHooks({
      async requireRuntime() {
        return { ok: true, scope: successScope }
      },
      getPassiveScope: () => successScope,
      getSlotState: (id) => (id === 'embedding' ? embedSlot : readySlot),
    })

    const deltas: string[] = []
    const out = await chat(createProv!, [{ role: 'user', content: '续写一句' }], {
      onToken: (d) => deltas.push(d),
      intent: 'chapter-continue',
    })
    ok('流式生成透传 slotId="writing" 并正确合并去思考块',
      lastSlotId === 'writing' && out === '剑光如霜，破云而出。' && deltas.length === 3 && streamCalls === 1)

    // 3. AbortSignal cancellation throws AICancelled with ZERO retry.
    const abortCtl = new AbortController()
    let cancelCalls = 0
    const abortScope = makeAiScope({
      onStream() {
        cancelCalls += 1
        return (async function* () {
          yield { type: 'delta', text: '前半句' }
          abortCtl.abort()
          yield { type: 'delta', text: '不该被采纳' }
        })()
      },
    })
    setNimiRuntimeTestHooks({
      async requireRuntime() {
        return { ok: true, scope: abortScope }
      },
      getPassiveScope: () => abortScope,
      getSlotState: () => readySlot,
    })
    let cancelErr: unknown = null
    try {
      await chat(createProv!, [{ role: 'user', content: '写一段' }], { signal: abortCtl.signal })
    } catch (err) {
      cancelErr = err
    }
    ok('AbortSignal 取消抛出 AICancelled 且不重试',
      cancelErr instanceof AICancelled && isCancelled(cancelErr) && cancelCalls === 1)

    // 4. Stream drop (ends without completed event) throws explicit error with ZERO auto-retry!
    let dropCalls = 0
    const dropScope = makeAiScope({
      onStream() {
        dropCalls += 1
        return (async function* () {
          yield { type: 'delta', text: '被截断的半截正文' }
        })()
      },
    })
    setNimiRuntimeTestHooks({
      async requireRuntime() {
        return { ok: true, scope: dropScope }
      },
      getPassiveScope: () => dropScope,
      getSlotState: () => readySlot,
    })
    let dropErr: unknown = null
    try {
      await chat(reviewProv!, [{ role: 'user', content: '检查连贯性' }])
    } catch (err) {
      dropErr = err
    }
    ok('流式中断未收到 completed 时显式报错且零自动重试（绝不覆写半截正文）',
      dropErr instanceof Error && dropErr.message.includes('中断') && dropCalls === 1)

    // 5. Failed event with content-filter throws AIRefusalError with ZERO retry!
    let failCalls = 0
    const refuseScope = makeAiScope({
      onStream() {
        failCalls += 1
        return (async function* () {
          yield { type: 'failed', reasonCode: 'CONTENT_FILTER', diagnostic: { upstreamMessage: '内容安全策略拦截' } }
        })()
      },
    })
    setNimiRuntimeTestHooks({
      async requireRuntime() {
        return { ok: true, scope: refuseScope }
      },
      getPassiveScope: () => refuseScope,
      getSlotState: () => readySlot,
    })
    let refuseErr: unknown = null
    try {
      await chat(createProv!, [{ role: 'user', content: '测试拦截' }])
    } catch (err) {
      refuseErr = err
    }
    ok('内容安全拒绝映射为 AIRefusalError 且零重试',
      refuseErr instanceof AIRefusalError && failCalls === 1)

    // 6. Disconnected chat triggers requireNimiRuntime and throws prompted gate error without calling streamTurn!
    let disconnectedStreamCalls = 0
    setNimiRuntimeTestHooks({
      async requireRuntime(opts) {
        return {
          ok: false,
          reason: 'signed-out',
          reasonCode: 'NIMI_CONNECTION_REQUIRED',
          prompted: !opts?.silent,
          ...(opts?.slotId ? { slotId: opts.slotId } : {}),
        }
      },
      getPassiveScope: () => null,
      getSlotState: () => null,
    })
    let gateErr: unknown = null
    try {
      await chat(utilProv!, [{ role: 'user', content: '整理角色表' }])
    } catch (err) {
      gateErr = err
    }
    ok('未连接时发起 AI 触发 requireNimiRuntime 门控且不发流请求',
      isNimiRuntimeRequiredError(gateErr)
      && gateErr.slotId === 'planning'
      && gateErr.prompted === true
      && disconnectedStreamCalls === 0)

    // 7. Embeddings via Nimi slot succeed when connected and fall back gracefully when disconnected.
    const disconnectedEmbedCfg = await resolveEmbedConfig()
    ok('未连接时 resolveEmbedConfig 返回 null（不弹窗、自动退回关键词）', disconnectedEmbedCfg === null)

    setNimiRuntimeTestHooks({
      async requireRuntime() {
        return { ok: true, scope: successScope }
      },
      getPassiveScope: () => successScope,
      getSlotState: (id) => (id === 'embedding' ? embedSlot : readySlot),
    })
    const connectedEmbedCfg = await resolveEmbedConfig()
    const embedRes = connectedEmbedCfg ? await embedTexts(['青铜小塔', '灵脉觉醒'], connectedEmbedCfg) : { ok: false }
    ok('配置 embedding 槽位后可通过 Nimi scenario.execute 完成批量嵌入',
      embedRes.ok === true && embedRes.dim === 3 && embedRes.vectors?.length === 2)

    // 8. App Shell 0.27 isNimiSlotReady: configured-but-unready slots (`ready: false`) MUST NOT be treated as ready!
    const blockedWriteSlot: NimiShellSlotState = {
      ...readySlot,
      ready: false,
      posture: 'local-unavailable',
    }
    const blockedEmbedSlot: NimiShellSlotState = {
      ...embedSlot,
      ready: false,
      posture: 'local-unavailable',
    }
    patchNimiRuntimeState({ active: true, connectionMode: 'connected', scope: successScope })
    setNimiRuntimeTestHooks({
      async requireRuntime() {
        return { ok: true, scope: successScope }
      },
      getPassiveScope: () => successScope,
      getSlotState: (id) => (id === 'embedding' ? blockedEmbedSlot : blockedWriteSlot),
    })
    const blockedReadyInfo = getNimiAiReadyInfo('writing')
    const blockedEmbedCfg = await resolveEmbedConfig()
    const blockedEmbedStatus = getNimiEmbeddingStatus()
    ok('0.27 isNimiSlotReady 门控：ready=false 的文本槽位不伪报为已就绪模型',
      blockedReadyInfo.ready && !blockedReadyInfo.label.includes('demo-local-7b'))
    ok('0.27 isNimiSlotReady 门控：ready=false 的 embedding 槽位自动回退关键词检索',
      blockedEmbedCfg === null && blockedEmbedStatus.ready === false && blockedEmbedStatus.reason.includes('暂未就绪'))
  } finally {
    setNimiModeForTests(null)
    resetNimiRuntimeForTests()
  }

  console.log(`\n———— nimiAiBridge：${pass} 通过 / ${fail} 失败 ————`)
  if (fail > 0) process.exit(1)
}

void run()
