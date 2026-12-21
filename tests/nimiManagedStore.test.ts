import crypto from 'node:crypto'
import type { NimiAppScope } from '@nimiplatform/app-shell'
import type { NimiLocalAppAssetRecord } from '@nimiplatform/sdk/app'
import {
  NimiStorageConflictError,
  createNimiManagedStore,
  isNimiStorageConflictError,
} from '@/lib/nimi/managedStoreOps'
import { setStoreOps, setCurrentProject } from '@/lib/db/core'
import { applyCandidate } from '@/lib/revision/candidateApply'
import type { RevisionJob } from '@/lib/revision/jobTypes'
import type { RevisionCandidate } from '@/lib/revision/revisionCandidate'
import { hashOf } from '@/lib/semantic/chunk'
import { auditForeshadow } from '@/lib/outline/foreshadowEngine'
import { chaptersToTxt, bookToMarkdown, buildDocxBody, epubChapterOrder } from '@/lib/storage/exporter'
import { memoryOps, __resetMockStores } from './mock-memory'
import type { Chapter, Project, TableRow, Volume } from '@/lib/types'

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

interface FakeRuntimeBackend {
  readonly scope: NimiAppScope
  readonly controller: AbortController
  readonly storageDocs: Map<string, string>
  readonly assets: Map<string, { bytes: Uint8Array; record: NimiLocalAppAssetRecord }>
  failNextManifestWrite: boolean
  failNextStatError: Error | null
  overwriteRemoteAsset(path: string, json: unknown): Promise<string>
}

function makeNotFoundError(relativePath: string): Error & { reasonCode: string } {
  return Object.assign(new Error(`APP_STORAGE_ENTRY_NOT_FOUND: ${relativePath}`), {
    reasonCode: 'APP_STORAGE_ENTRY_NOT_FOUND',
  })
}

function sha256Of(bytes: Uint8Array): string {
  return `sha256:${crypto.createHash('sha256').update(bytes).digest('hex')}`
}

async function toBytes(body: Uint8Array | Blob | AsyncIterable<Uint8Array>): Promise<Uint8Array> {
  if (body instanceof Uint8Array) return new Uint8Array(body)
  if (typeof Blob !== 'undefined' && body instanceof Blob) {
    return new Uint8Array(await body.arrayBuffer())
  }
  const chunks: Uint8Array[] = []
  let total = 0
  for await (const c of body as AsyncIterable<Uint8Array>) {
    chunks.push(c)
    total += c.byteLength
  }
  const out = new Uint8Array(total)
  let off = 0
  for (const c of chunks) {
    out.set(c, off)
    off += c.byteLength
  }
  return out
}

function createFakeRuntimeBackend(viewKey = 'acct-test'): FakeRuntimeBackend {
  const controller = new AbortController()
  const storageDocs = new Map<string, string>()
  const assets = new Map<string, { bytes: Uint8Array; record: NimiLocalAppAssetRecord }>()
  let failNextManifestWrite = false
  let failNextStatError: Error | null = null

  const writeAsset = async (input: {
    relativePath: string
    body: Uint8Array | Blob | AsyncIterable<Uint8Array>
    mediaType?: string
    overwrite?: boolean
    expectedSha256?: string
  }): Promise<NimiLocalAppAssetRecord> => {
    if (controller.signal.aborted) {
      throw new Error('Runtime connection aborted')
    }
    if (input.expectedSha256 && input.overwrite) {
      throw new Error('SDK_LOCAL_APP_ASSET_INPUT_INVALID: expectedSha256 cannot be combined with overwrite: true')
    }
    if (failNextManifestWrite && input.relativePath.endsWith('manifest.json')) {
      failNextManifestWrite = false
      throw new Error('NETWORK_DISCONNECTED_MID_WRITE')
    }
    const existing = assets.get(input.relativePath)
    if (input.expectedSha256) {
      if (!existing || existing.record.sha256 !== input.expectedSha256) {
        throw new Error(`SDK_LOCAL_APP_ASSET_CONFLICT: expectedSha256 mismatch on ${input.relativePath}`)
      }
    } else if (input.overwrite === false && existing) {
      throw new Error(`SDK_LOCAL_APP_ASSET_CONFLICT: asset already exists at ${input.relativePath}`)
    }
    const bytes = await toBytes(input.body)
    const now = new Date().toISOString()
    const record: NimiLocalAppAssetRecord = {
      relativePath: input.relativePath,
      mediaType: input.mediaType ?? 'application/json',
      sizeBytes: bytes.byteLength,
      sha256: sha256Of(bytes),
      createdAt: existing?.record.createdAt ?? now,
      updatedAt: now,
    }
    assets.set(input.relativePath, { bytes, record })
    return record
  }

  const client = {
    storage: {
      async readJson(relativePath: string) {
        const raw = storageDocs.get(relativePath)
        if (raw === undefined) throw makeNotFoundError(relativePath)
        return JSON.parse(raw)
      },
      async writeJson(relativePath: string, value: unknown) {
        if (controller.signal.aborted) throw new Error('Runtime connection aborted')
        const raw = JSON.stringify(value)
        const bytes = Buffer.byteLength(raw, 'utf8')
        if (bytes > 256 * 1024) {
          throw new Error(`SDK_LOCAL_APP_STORAGE_DOC_TOO_LARGE: ${bytes} bytes`)
        }
        storageDocs.set(relativePath, raw)
        let total = 0
        for (const v of storageDocs.values()) total += Buffer.byteLength(v, 'utf8')
        if (total > 16 * 1024 * 1024) {
          throw new Error(`SDK_LOCAL_APP_STORAGE_QUOTA_EXCEEDED: ${total} bytes`)
        }
      },
      async removeJson(relativePath: string) {
        storageDocs.delete(relativePath)
      },
      assets: {
        async stat(relativePath: string) {
          if (failNextStatError) {
            const err = failNextStatError
            failNextStatError = null
            throw err
          }
          const entry = assets.get(relativePath)
          if (!entry) throw makeNotFoundError(relativePath)
          return entry.record
        },
        async list(input?: { prefix?: string }) {
          const prefix = input?.prefix ?? ''
          const list = [...assets.values()]
            .map(entry => entry.record)
            .filter(r => !prefix || r.relativePath.startsWith(prefix))
          return { assets: list, nextCursor: undefined }
        },
        write: writeAsset,
        async read(input: { relativePath: string }) {
          const entry = assets.get(input.relativePath)
          if (!entry) throw makeNotFoundError(input.relativePath)
          const bytes = entry.bytes
          return {
            asset: entry.record,
            range: { offset: 0, length: bytes.byteLength, totalSize: bytes.byteLength },
            body: (async function* () {
              yield new Uint8Array(bytes)
            })(),
          }
        },
        async remove(relativePath: string) {
          assets.delete(relativePath)
        },
      },
    },
  } as unknown as NimiAppScope['client']

  const scope: NimiAppScope = {
    client,
    features: {
      ai: true,
      storage: true,
      modelSettings: true,
      localAgents: false,
      agentManagement: false,
      realmData: false,
      appActivity: false,
      remoteTunnel: false,
    } as unknown as NimiAppScope['features'],
    signal: controller.signal,
    viewKey,
  }

  return {
    scope,
    controller,
    storageDocs,
    assets,
    get failNextManifestWrite() {
      return failNextManifestWrite
    },
    set failNextManifestWrite(v: boolean) {
      failNextManifestWrite = v
    },
    get failNextStatError() {
      return failNextStatError
    },
    set failNextStatError(err: Error | null) {
      failNextStatError = err
    },
    async overwriteRemoteAsset(relativePath: string, json: unknown): Promise<string> {
      const bytes = new TextEncoder().encode(JSON.stringify(json))
      const rec = await writeAsset({ relativePath, body: bytes, overwrite: true })
      return rec.sha256
    },
  }
}

async function run() {
  console.log('—— nimiManagedStore：托管 StoreOps / >256KiB 章节 / >16MiB 资产 / expectedSha256 冲突 / 断线回执 ——')
  const backend = createFakeRuntimeBackend('acct-author-1')
  const managed = createNimiManagedStore(backend.scope, { debounceMs: 0 })

  // 0a. Brand-new user: assets.stat() throws APP_STORAGE_ENTRY_NOT_FOUND -> hydrate() succeeds cleanly!
  await managed.hydrate()
  ok('全新用户 assets.stat 抛 APP_STORAGE_ENTRY_NOT_FOUND 时 hydrate 正常初始化空库',
    (await managed.storeOps.getAll('projects')).length === 0)

  // 0a2. Real Electron Runtime hyphenated BridgeError (`not-found`) on cold boot -> hydrate() succeeds cleanly!
  const bridgeNotFound = Object.assign(new Error('not-found'), {
    name: 'BridgeError',
    code: 'not-found',
    reasonCode: 'not-found',
  })
  backend.failNextStatError = bridgeNotFound
  await managed.hydrate()
  ok('实机 Electron Runtime 连字符 BridgeError(not-found) 时 hydrate 正常初始化空库且零告警',
    (await managed.storeOps.getAll('projects')).length === 0
    && !managed.getStatus().uncommittedDraft
    && managed.getStatus().lastCommitError === null)

  // 0b. Genuine storage/network error on assets.stat() MUST fail closed (never treated as empty library!).
  backend.failNextStatError = Object.assign(new Error('RUNTIME_TRANSPORT_UNAVAILABLE'), { reasonCode: 'RUNTIME_UNAVAILABLE' })
  let statFailClosed = false
  try {
    await managed.hydrate()
  } catch {
    statFailClosed = true
  }
  ok('非 NOT_FOUND 的真实存储错误在 hydrate 时明确拒绝（绝不伪装空库）', statFailClosed)
  await managed.hydrate()

  const project: Project = {
    id: 'proj-epic-1',
    name: '星辰长歌',
    intro: '跨卷长篇测试',
    createdAt: 1000,
    updatedAt: 2000,
    genre: '东方修真',
    projectType: 'full',
  }
  const vol1: Volume = { id: 'vol-1', projectId: project.id, order: 1, title: '第一卷·风起', description: '', createdAt: 1000 }
  const vol2: Volume = { id: 'vol-2', projectId: project.id, order: 2, title: '第二卷·潮落', description: '', createdAt: 1001 }
  const hugeContent = `第一章开篇正文。\n${'沧海月明珠有泪，蓝田日暖玉生烟。'.repeat(7000)}`
  const hugeBytes = Buffer.byteLength(hugeContent, 'utf8')
  ok('构造超大章节 > 256 KiB', hugeBytes > 300 * 1024, `bytes=${hugeBytes}`)

  const ch1: Chapter = {
    id: 'ch-1',
    projectId: project.id,
    volumeId: vol1.id,
    order: 1,
    title: '第1章 渊起',
    content: hugeContent,
    summary: '主角觉醒',
    wordCount: hugeContent.length,
    status: '草稿',
    createdAt: 1000,
    updatedAt: 2000,
  }
  const ch2: Chapter = {
    id: 'ch-2',
    projectId: project.id,
    volumeId: vol2.id,
    order: 1,
    title: '第2章 回收伏笔',
    content: '青铜小塔亮起幽光，旧日埋笔终于回应。',
    summary: '回收卷一伏笔',
    wordCount: 20,
    status: '完稿',
    createdAt: 1001,
    updatedAt: 2001,
  }
  const foreshadowRow: TableRow = {
    id: 'fs-1',
    projectId: project.id,
    tabId: 'foreshadow',
    order: 1,
    data: {
      编号: 'FS-01',
      伏笔内容: '青铜小塔残纹',
      埋设章节: '第1章',
      预计回收章节: '第2章',
      状态: '埋设中',
      重要程度: '主线',
    },
  }

  await managed.storeOps.put('projects', project)
  await managed.storeOps.bulkPut('volumes', [vol1, vol2])
  await managed.storeOps.bulkPut('chapters', [ch1, ch2])
  await managed.storeOps.put('tableRows', foreshadowRow)
  await managed.storeOps.put('snapshots', {
    id: 'snap-1',
    projectId: project.id,
    chapterId: ch1.id,
    label: '初稿里程碑',
    content: hugeContent.slice(0, 1024),
    wordCount: 1024,
    createdAt: 2000,
    kind: 'manual',
  })
  await managed.storeOps.put('meta', {
    key: 'aiProviders',
    value: [{ id: 'old', apiKey: 'sk-should-never-upload', model: 'legacy' }],
  })
  const hugeKbBody = '世界观资料条目。'.repeat(15000)
  await managed.kbBackend.putDocAndBody!(
    {
      id: 'kb-1',
      projectId: project.id,
      title: '上古编年史',
      sourceType: 'txt',
      chars: hugeKbBody.length,
      chunkCount: 1,
      importedAt: 2000,
      enabled: true,
    },
    hugeKbBody,
  )
  await managed.vecBackend.bulkPut([
    {
      id: `${project.id}::chapter::ch-1::0`,
      projectId: project.id,
      refKey: `${project.id}::ch-1`,
      kind: 'chapter',
      refId: 'ch-1',
      chunkIdx: 0,
      text: '青铜小塔',
      title: '第1章 渊起',
      hash: 'h1',
      vec: new Float32Array([0.1, 0.2, 0.3, 0.4]).buffer,
      dim: 4,
      model: 'nimi-slot:embedding:demo',
      secret: false,
      updatedAt: 2000,
    },
  ])
  await managed.flush()

  // Verify storage JSON stayed tiny (< 4 KiB) while large chapters/KB live in assets!
  const pointerRaw = backend.storageDocs.get('library/pointer.json') ?? ''
  ok('scope.client.storage 指针 JSON 远小于 256 KiB', pointerRaw.length > 0 && pointerRaw.length < 4096)
  ok('已写入根清单与单书清单资产',
    backend.assets.has('library/manifest.json') && backend.assets.has('books/b-proj-epic-1/manifest.json'))

  // Verify sensitive meta key (`aiProviders` with apiKey) was stripped before persisting to assets!
  let leakedSecret = false
  for (const entry of backend.assets.values()) {
    const text = new TextDecoder().decode(entry.bytes)
    if (text.includes('sk-should-never-upload')) leakedSecret = true
  }
  ok('敏感 apiKey 不会持久化进 Nimi 托管资产', !leakedSecret)

  // 2. Re-hydrate a brand-new NimiManagedStore instance and verify full round-trip + indexes + foreshadow + exporters!
  const rehydrated = createNimiManagedStore(backend.scope, { debounceMs: 0 })
  await rehydrated.hydrate()
  setStoreOps(rehydrated.storeOps)
  setCurrentProject(project.id)

  const readCh1 = await rehydrated.storeOps.get<Chapter>('chapters', ch1.id)
  ok('> 256 KiB 章节经 assets 完整无损往返', readCh1?.content === hugeContent)
  const snapsByChapter = await rehydrated.storeOps.getAllByIndex<{ id: string }>('snapshots', 'chapterId', ch1.id)
  ok('二级索引 snapshots.chapterId 命中', snapsByChapter.length === 1 && snapsByChapter[0]!.id === 'snap-1')
  const readKbBody = await rehydrated.kbBackend.getBody('kb-1')
  ok('> 256 KiB 知识库正文完整往返', readKbBody === hugeKbBody)
  const readVecs = await rehydrated.vecBackend.load(project.id)
  ok('语义向量 Float32 往返无损', readVecs.length === 1 && new Float32Array(readVecs[0]!.vec).length === 4)

  // Cross-volume foreshadowing & local TXT / MD / DOCX / EPUB export builders!
  const fsAudit = await auditForeshadow()
  ok('跨卷伏笔引擎在托管存储上正常运行', fsAudit.board.length === 1 && fsAudit.board[0]!.code === 'FS-01')

  const loadedVols = await rehydrated.storeOps.getAllByIndex<Volume>('volumes', 'projectId', project.id)
  const loadedChs = await rehydrated.storeOps.getAllByIndex<Chapter>('chapters', 'projectId', project.id)
  const txt = chaptersToTxt(loadedChs, loadedVols)
  const md = bookToMarkdown(project.name, loadedVols, loadedChs)
  const docxBody = buildDocxBody(project.name, loadedVols, loadedChs)
  const epubChs = epubChapterOrder(loadedVols, loadedChs)
  ok('TXT / MD / DOCX / EPUB 本地导出管线全部可用',
    txt.includes('第1章 渊起')
    && md.includes('# 星辰长歌')
    && docxBody.length > 0
    && epubChs.length === 2)

  // 3. expectedSha256 conditional replace conflict & recovery!
  const remoteBookManifestPath = 'books/b-proj-epic-1/manifest.json'
  const remoteBookBytes = backend.assets.get(remoteBookManifestPath)!.bytes
  const remoteBookJson = JSON.parse(new TextDecoder().decode(remoteBookBytes)) as Record<string, unknown>
  await backend.overwriteRemoteAsset(remoteBookManifestPath, {
    ...remoteBookJson,
    revision: 99,
    updatedAt: Date.now() + 5000,
  })

  await rehydrated.storeOps.put('chapters', { ...ch2, content: '本地并发修改正文' })
  let conflictErr: unknown = null
  try {
    await rehydrated.flush()
  } catch (err) {
    conflictErr = err
  }
  ok('远端清单变更时触发 expectedSha256 冲突且不静默覆盖',
    isNimiStorageConflictError(conflictErr)
    && conflictErr instanceof NimiStorageConflictError
    && rehydrated.getStatus().uncommittedDraft === true
    && Boolean(rehydrated.getStatus().conflictMessage))

  // Keep-local recovery refreshes remote sha256s and commits cleanly via conditional replace!
  await rehydrated.resolveConflictKeepLocal()
  ok('冲突恢复（保留本地并重提）成功后清除未提交状态',
    rehydrated.getStatus().uncommittedDraft === false && rehydrated.getStatus().conflictMessage === null)

  // 4. Disconnect mid-write safety & candidateApply commit-intent / read-back / receipt verification!
  const baseBody = '本地并发修改正文'
  const nextBody = '候选修订新正文（断线测试）'
  const job: RevisionJob = {
    id: 'job-1',
    projectId: project.id,
    kind: 'chapter-rewrite',
    scope: { chapterId: ch2.id },
    params: {},
    status: 'awaiting-review',
    stepCount: 1,
    currentStep: 1,
    steps: [{ id: 's1', name: '生成候选', status: 'done' }],
    baseline: { bodyDigest: hashOf(baseBody), createdAt: 3000 },
    createdAt: 3000,
    updatedAt: 3000,
  }
  const candidate: RevisionCandidate = {
    id: 'cand-1',
    jobId: job.id,
    projectId: project.id,
    chapterId: ch2.id,
    text: nextBody,
    beforeText: baseBody,
    summary: '断线安全验证',
    bytes: Buffer.byteLength(nextBody, 'utf8'),
    status: 'pending',
    generation: 1,
    createdAt: 3000,
    updatedAt: 3000,
  }

  backend.failNextManifestWrite = true
  let persistThrew = false
  try {
    const outcome = await applyCandidate(job, candidate, {
      readBody: async () => (await rehydrated.storeOps.get<Chapter>('chapters', ch2.id))?.content ?? '',
      writeBody: async (text: string) => {
        const cur = await rehydrated.storeOps.get<Chapter>('chapters', ch2.id)
        if (!cur) throw new Error('missing chapter')
        await rehydrated.storeOps.put('chapters', { ...cur, content: text, updatedAt: Date.now() })
        return text
      },
      readBack: async () => (await rehydrated.storeOps.get<Chapter>('chapters', ch2.id))?.content,
      persist: async (updated: RevisionCandidate) => {
        await rehydrated.storeOps.putStrict!('revisionPayloads', { id: updated.id, candidate: updated })
      },
    })
    if (!outcome.ok) persistThrew = true
  } catch {
    persistThrew = true
  }
  ok('断线导致清单提交失败时 candidateApply 明确失败且不伪报已保存',
    persistThrew && rehydrated.getStatus().uncommittedDraft === true && Boolean(rehydrated.getStatus().lastCommitError))

  // On reconnect into a fresh store, verify ONLY actually committed content is present!
  const afterReconnect = createNimiManagedStore(backend.scope, { debounceMs: 0 })
  await afterReconnect.hydrate()
  const committedCh2 = await afterReconnect.storeOps.get<Chapter>('chapters', ch2.id)
  ok('重连后只认实际原子提交成功的正文（未提交候选不会伪装落盘）',
    committedCh2?.content === '本地并发修改正文')

  // 5. > 16 MiB total committed assets scale test (storage JSON pointer stays < 4 KiB while assets exceed 16 MiB!).
  const bigBackend = createFakeRuntimeBackend('acct-scale')
  const bigManaged = createNimiManagedStore(bigBackend.scope, { debounceMs: 0 })
  await bigManaged.hydrate()
  const bigProj: Project = {
    id: 'proj-scale',
    name: '千万字长篇压测',
    intro: '',
    createdAt: 1000,
    updatedAt: 1000,
    genre: '东方修真',
    projectType: 'full',
  }
  const bigVol: Volume = { id: 'sv-1', projectId: bigProj.id, order: 1, title: '第一卷', description: '', createdAt: 1000 }
  await bigManaged.storeOps.put('projects', bigProj)
  await bigManaged.storeOps.put('volumes', bigVol)
  const chunkBase = '星河万里长卷正文。'.repeat(18_000) // ~486 KiB per chapter
  const scaleChapters: Chapter[] = []
  for (let idx = 0; idx < 36; idx += 1) {
    const content = `第${idx + 1}章标记-${idx}::${chunkBase}`
    scaleChapters.push({
      id: `sc-${idx}`,
      projectId: bigProj.id,
      volumeId: bigVol.id,
      order: idx + 1,
      title: `第${idx + 1}章`,
      content,
      summary: '',
      wordCount: content.length,
      status: '完稿',
      createdAt: 1000 + idx,
      updatedAt: 1000 + idx,
    })
  }
  await bigManaged.storeOps.bulkPut('chapters', scaleChapters)
  await bigManaged.flush()
  let totalAssetBytes = 0
  for (const entry of bigBackend.assets.values()) totalAssetBytes += entry.bytes.byteLength
  const scalePointerBytes = Buffer.byteLength(bigBackend.storageDocs.get('library/pointer.json') ?? '', 'utf8')
  const bigVerify = createNimiManagedStore(bigBackend.scope, { debounceMs: 0 })
  await bigVerify.hydrate()
  const recoveredLast = await bigVerify.storeOps.get<Chapter>('chapters', 'sc-35')
  ok('> 16 MiB 书库经 assets 原子提交且 storage 指针 < 4 KiB 并完整恢复',
    totalAssetBytes > 16 * 1024 * 1024
    && scalePointerBytes > 0
    && scalePointerBytes < 4096
    && Boolean(recoveredLast?.content.startsWith('第36章标记-35::')),
    `assetMiB=${(totalAssetBytes / 1024 / 1024).toFixed(2)}, pointerBytes=${scalePointerBytes}`)
  bigManaged.dispose()
  bigVerify.dispose()

  // 7. Real Electron Runtime & SDK carrier-neutral storage error predicates.
  for (const [label, errObj] of [
    ['already-exists', Object.assign(new Error('already-exists'), { name: 'BridgeError', code: 'already-exists', reasonCode: 'already-exists' })],
    ['precondition-failed', Object.assign(new Error('precondition-failed'), { name: 'BridgeError', code: 'precondition-failed', reasonCode: 'precondition-failed' })],
    ['APP_STORAGE_CONTENT_CONFLICT', Object.assign(new Error('content conflict'), { reasonCode: 'APP_STORAGE_CONTENT_CONFLICT' })],
    ['RUNTIME_GRPC_ABORTED', Object.assign(new Error('aborted'), { code: 'RUNTIME_GRPC_ABORTED', grpcCode: 10 })],
  ] as const) {
    const conflictBackend = createFakeRuntimeBackend(`acct-conflict-${label}`)
    const origWrite = conflictBackend.scope.client.storage.assets.write.bind(conflictBackend.scope.client.storage.assets)
    ;(conflictBackend.scope.client.storage.assets as { write: typeof origWrite }).write = async (input) => {
      if (input.relativePath.endsWith('manifest.json')) {
        throw errObj
      }
      return origWrite(input)
    }
    const cStore = createNimiManagedStore(conflictBackend.scope, { debounceMs: 0 })
    await cStore.hydrate()
    await cStore.storeOps.put('projects', { ...project, id: `p-${label}` })
    let caughtConflict = false
    try {
      await cStore.flush()
    } catch (err) {
      caughtConflict = isNimiStorageConflictError(err)
    }
    ok(`托管存储冲突错误 ${label} 映射为 NimiStorageConflictError`, caughtConflict)
    cStore.dispose()
  }

  // Carrier-neutral SDK not-found predicate (`ELECTRON_STANDARD_STORAGE_JSON_NOT_FOUND`).
  backend.failNextStatError = Object.assign(new Error('missing'), { reasonCode: 'ELECTRON_STANDARD_STORAGE_JSON_NOT_FOUND' })
  await managed.hydrate()
  ok('SDK 载体无关未找到错误 ELECTRON_STANDARD_STORAGE_JSON_NOT_FOUND 正常初始化空库',
    (await managed.storeOps.getAll('projects')).length === 0)

  // 8. Stable viewKey binding in rebindScope:
  //    Hosted Web per-connection scope.viewKey changes (connection-1 -> connection-2) under the SAME stable
  //    logical viewKey ('web-1-1') MUST succeed, while cross-account ('web-2-1') MUST fail closed!
  const webStoreBackend1 = createFakeRuntimeBackend('connection-1')
  const webManaged = createNimiManagedStore(webStoreBackend1.scope, { viewKey: 'web-1-1', debounceMs: 60_000 })
  await webManaged.hydrate()
  await webManaged.storeOps.put('projects', { ...project, id: 'p-web-rebind', name: '稳定视图重绑书' })
  webStoreBackend1.controller.abort()

  const webScope2Controller = new AbortController()
  const webScope2: NimiAppScope = {
    client: {
      storage: {
        ...webStoreBackend1.scope.client.storage,
        async writeJson(p: string, v: unknown) {
          webStoreBackend1.storageDocs.set(p, JSON.stringify(v))
        },
        assets: {
          ...webStoreBackend1.scope.client.storage.assets,
          async write(input: { relativePath: string; body: Uint8Array | Blob | AsyncIterable<Uint8Array>; mediaType?: string; overwrite?: boolean; expectedSha256?: string }) {
            const bytes = await toBytes(input.body)
            const now = new Date().toISOString()
            const existing = webStoreBackend1.assets.get(input.relativePath)
            const record: NimiLocalAppAssetRecord = {
              relativePath: input.relativePath,
              mediaType: input.mediaType ?? 'application/json',
              sizeBytes: bytes.byteLength,
              sha256: sha256Of(bytes),
              createdAt: existing?.record.createdAt ?? now,
              updatedAt: now,
            }
            webStoreBackend1.assets.set(input.relativePath, { bytes, record })
            return record
          },
        },
      },
    } as unknown as NimiAppScope['client'],
    features: webStoreBackend1.scope.features,
    signal: webScope2Controller.signal,
    viewKey: 'connection-2',
  }
  webManaged.rebindScope(webScope2, 'web-1-1')
  await webManaged.flush()
  ok('rebindScope 允许同稳定 viewKey（web-1-1）下切换连接 scope（connection-1 → connection-2）并正常提交',
    webManaged.getStatus().uncommittedDraft === false && webStoreBackend1.assets.has('library/manifest.json'))

  const webCrossBackend = createFakeRuntimeBackend('connection-3')
  let rejectedCrossViewKey = false
  try {
    webManaged.rebindScope(webCrossBackend.scope, 'web-2-1')
  } catch {
    rejectedCrossViewKey = true
  }
  let rejectedMissingStableKey = false
  try {
    webManaged.rebindScope(webCrossBackend.scope)
  } catch {
    rejectedMissingStableKey = true
  }
  ok('rebindScope 严格拒绝不同稳定 viewKey（web-1-1 → web-2-1）与未匹配 connection-3',
    rejectedCrossViewKey && rejectedMissingStableKey)
  webManaged.dispose()

  rehydrated.dispose()
  afterReconnect.dispose()
  managed.dispose()
  __resetMockStores()
  setStoreOps(memoryOps)

  console.log(`\n———— nimiManagedStore：${pass} 通过 / ${fail} 失败 ————`)
  if (fail > 0) process.exit(1)
}

void run()
