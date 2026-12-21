import type { NimiAppScope } from '@nimiplatform/app-shell'
import {
  isNimiStorageAlreadyExistsError as sdkIsNimiStorageAlreadyExistsError,
  isNimiStorageConflictError as sdkIsNimiStorageConflictError,
  isNimiStorageNotFoundError as sdkIsNimiStorageNotFoundError,
  type NimiAppRuntimeClient,
  type NimiLocalAppAssetRecord,
} from '@nimiplatform/sdk/app'
import type { StoreOps } from '@/lib/storage/storeOps'
import { STORE_DEFS, STORE_NAMES, keyPathOf } from '@/lib/storage/schemaRegistry'
import { stripSensitiveMeta } from '@/lib/storage/sensitiveMeta'
import type { VecBackend, VecRow } from '@/lib/semantic/store'
import { summarize, refKeyOf } from '@/lib/semantic/store'
import { chunkKey } from '@/lib/semantic/chunk'
import type { KbBackend, KbDoc } from '@/lib/search/knowledgeBase'
import {
  PORTABLE_KB_BODIES_STORE,
  PORTABLE_KB_DOCS_STORE,
  PORTABLE_VEC_STORE,
  base64ToBuffer,
  bufferToBase64,
} from '@/lib/storage/portableVecKb'

const STORAGE_POINTER_PATH = 'library/pointer.json'
const ROOT_MANIFEST_PATH = 'library/manifest.json'
const GLOBAL_SCOPE = '__global__'
const LARGE_RECORD_BYTES = 64 * 1024
const ALWAYS_EXTERNAL_STORES = new Set<string>([
  'backupPayloads',
  'revisionPayloads',
  'kbBodies',
  'snapshots',
])
const GLOBAL_ONLY_STORES = new Set<string>(['projects', 'meta', 'dailyStats', 'worlds'])
const EXTRA_INDEXES: Readonly<Record<string, readonly string[]>> = Object.freeze({
  snapshots: ['projectId', 'chapterId'],
  taskUnits: ['projectId', 'taskId'],
  vecRows: ['projectId', 'refKey', 'kind', 'model'],
  tableRows: ['projectId', 'tabId'],
  cardRecords: ['projectId', 'tabId'],
  chapters: ['projectId', 'volumeId'],
})

const UTF8_ENCODER = new TextEncoder()
const UTF8_DECODER = new TextDecoder('utf-8')

interface NimiAssetRef {
  readonly path: string
  readonly sha256: string
  readonly sizeBytes: number
}

interface StoredShardPayload {
  readonly format: 'yfe.nimi-shard/v1'
  readonly store: string
  readonly scope: string
  readonly inlineRows: readonly Record<string, unknown>[]
  readonly externalRows: readonly { readonly pk: string; readonly ref: NimiAssetRef }[]
}

interface NimiBookManifest {
  readonly format: 'yfe.nimi-book-manifest/v1'
  readonly projectId: string
  readonly revision: number
  readonly updatedAt: number
  readonly stores: Readonly<Record<string, NimiAssetRef>>
}

interface NimiLibraryManifest {
  readonly format: 'yfe.nimi-library-manifest/v1'
  readonly revision: number
  readonly updatedAt: number
  readonly globalStores: Readonly<Record<string, NimiAssetRef>>
  readonly books: Readonly<Record<string, { readonly manifestPath: string; readonly sha256: string; readonly updatedAt: number }>>
}

export interface NimiManagedStoreStatus {
  readonly dirtyCount: number
  readonly committing: boolean
  readonly uncommittedDraft: boolean
  readonly lastCommitError: string | null
  readonly lastCommittedAt: number | null
  readonly conflictMessage: string | null
}

export class NimiStorageConflictError extends Error {
  readonly code = 'NIMI_STORAGE_CONFLICT' as const
  readonly assetPath: string

  constructor(assetPath: string, detail?: string) {
    super(
      detail
        ? `托管书库版本冲突（${assetPath}）：${detail}。本地修改已暂留在内存中，未强制覆盖远端版本。`
        : `托管书库版本冲突（${assetPath}）：远端已有更新的已提交版本。本地修改已暂留，未强制覆盖。`,
    )
    this.name = 'NimiStorageConflictError'
    this.assetPath = assetPath
  }
}

export function isNimiStorageConflictError(error: unknown): error is NimiStorageConflictError {
  return error instanceof NimiStorageConflictError
}

function normalizeRuntimeErrorCode(value: unknown): string {
  return String(value ?? '').trim().toUpperCase().replace(/-/g, '_')
}

function isRuntimeConflictLikeError(error: unknown): boolean {
  if (sdkIsNimiStorageConflictError(error) || sdkIsNimiStorageAlreadyExistsError(error)) {
    return true
  }
  if (!error || typeof error !== 'object') return false
  const rec = error as { reasonCode?: unknown; code?: unknown; message?: unknown; status?: unknown }
  const text = `${String(rec.reasonCode ?? '')} ${String(rec.code ?? '')} ${String(rec.message ?? '')}`
    .toLowerCase()
    .replace(/[-_]/g, ' ')
  if (rec.status === 409 || rec.status === 412) return true
  return (
    text.includes('conflict')
    || text.includes('already exists')
    || text.includes('precondition')
    || text.includes('expectedsha256')
    || text.includes('expected sha256')
    || text.includes('sha256 mismatch')
    || text.includes('etag mismatch')
    || text.includes('version mismatch')
  )
}

function isAssetNotFoundError(error: unknown): boolean {
  if (sdkIsNimiStorageNotFoundError(error)) {
    return true
  }
  if (!error || typeof error !== 'object') return false
  const rec = error as {
    reasonCode?: unknown
    code?: unknown
    status?: unknown
    grpcCode?: unknown
    message?: unknown
  }
  if (rec.status === 404 || rec.grpcCode === 5) return true
  const rc = normalizeRuntimeErrorCode(rec.reasonCode)
  const code = normalizeRuntimeErrorCode(rec.code)
  const notFoundCodes = new Set([
    'APP_STORAGE_ENTRY_NOT_FOUND',
    'STORAGE_ENTRY_NOT_FOUND',
    'ENTRY_NOT_FOUND',
    'NOT_FOUND',
    'ENOENT',
  ])
  if (notFoundCodes.has(rc) || notFoundCodes.has(code)) {
    return true
  }
  const msgNorm = String(rec.message ?? '').trim().toUpperCase().replace(/[-_]/g, ' ')
  return (
    msgNorm === 'NOT FOUND'
    || /\bAPP STORAGE ENTRY NOT FOUND\b/.test(msgNorm)
    || /\bSTORAGE ENTRY NOT FOUND\b/.test(msgNorm)
    || /\bENTRY NOT FOUND\b/.test(msgNorm)
  )
}

async function statAssetOrNull(
  client: NimiAppRuntimeClient,
  relativePath: string,
): Promise<NimiLocalAppAssetRecord | null> {
  try {
    return await client.storage.assets.stat(relativePath)
  } catch (err) {
    if (isAssetNotFoundError(err)) return null
    throw err
  }
}

function toHex(bytes: Uint8Array): string {
  let out = ''
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i]!.toString(16).padStart(2, '0')
  }
  return out
}

async function computeSha256Hex(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength)
  copy.set(bytes)
  const digest = await globalThis.crypto.subtle.digest('SHA-256', copy.buffer)
  return toHex(new Uint8Array(digest))
}

async function readAssetBytes(
  client: NimiAppRuntimeClient,
  relativePath: string,
): Promise<{ readonly asset: NimiLocalAppAssetRecord; readonly bytes: Uint8Array }> {
  const result = await client.storage.assets.read({ relativePath })
  const chunks: Uint8Array[] = []
  let total = 0
  for await (const chunk of result.body) {
    chunks.push(chunk)
    total += chunk.byteLength
  }
  const merged = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }
  return { asset: result.asset, bytes: merged }
}

function decodeJsonObject<T>(bytes: Uint8Array): T {
  const text = UTF8_DECODER.decode(bytes)
  return JSON.parse(text) as T
}

function encodeJsonBytes(value: unknown): Uint8Array {
  return UTF8_ENCODER.encode(JSON.stringify(value))
}

function cloneRecord<T>(value: T): T {
  if (typeof structuredClone === 'function') return structuredClone(value)
  return JSON.parse(JSON.stringify(value)) as T
}

function primaryKeyOf(store: string, rec: Record<string, unknown>): string {
  const field = keyPathOf(store)
  const raw = rec[field]
  return raw == null ? '' : String(raw)
}

function indexesForStore(store: string): readonly string[] {
  const base = STORE_DEFS[store]?.indexes ?? []
  const extra = EXTRA_INDEXES[store] ?? []
  if (extra.length === 0) return base
  const seen = new Set<string>(base)
  const out = [...base]
  for (const idx of extra) {
    if (!seen.has(idx)) {
      seen.add(idx)
      out.push(idx)
    }
  }
  return out
}

function indexValueKey(value: unknown): string | null {
  if (value === undefined || value === null) return null
  if (typeof value === 'string') return `s:${value}`
  if (typeof value === 'number' || typeof value === 'boolean') return `p:${String(value)}`
  return `j:${JSON.stringify(value)}`
}

async function safeBookSegment(projectId: string): Promise<string> {
  if (/^[A-Za-z0-9][A-Za-z0-9._-]{0,56}$/.test(projectId)) {
    return `b-${projectId}`
  }
  const hex = await computeSha256Hex(UTF8_ENCODER.encode(projectId))
  return `bh-${hex.slice(0, 32)}`
}

function writeConditionalAsset(
  client: NimiAppRuntimeClient,
  relativePath: string,
  bytes: Uint8Array,
  expectedSha256: string | null,
): Promise<NimiLocalAppAssetRecord> {
  if (expectedSha256) {
    // Platform contract forbids combining expectedSha256 with overwrite: true.
    return client.storage.assets.write({
      relativePath,
      body: bytes,
      mediaType: 'application/json',
      expectedSha256,
    })
  }
  return client.storage.assets.write({
    relativePath,
    body: bytes,
    mediaType: 'application/json',
    overwrite: false,
  })
}

export interface NimiManagedStore {
  readonly storeOps: StoreOps
  readonly kbBackend: KbBackend
  readonly vecBackend: VecBackend
  hydrate(): Promise<void>
  flush(): Promise<void>
  rebindScope(nextScope: NimiAppScope, nextViewKey?: string): void
  reloadCommitted(): Promise<void>
  resolveConflictKeepLocal(): Promise<void>
  getStatus(): NimiManagedStoreStatus
  subscribeStatus(listener: (status: NimiManagedStoreStatus) => void): () => void
  dispose(): void
}

export interface CreateNimiManagedStoreOptions {
  readonly viewKey?: string
  readonly debounceMs?: number
  readonly largeRecordThresholdBytes?: number
  readonly onStatusChange?: (status: NimiManagedStoreStatus) => void
}

type StoredVecRow = Omit<VecRow, 'vec'> & { vecB64: string }
type StoredKbBody = { id: string; text: string }

function vecToStored(row: VecRow): StoredVecRow {
  const { vec, ...rest } = row
  return { ...rest, vecB64: bufferToBase64(vec) }
}

function vecFromStored(row: StoredVecRow): VecRow {
  const { vecB64, ...rest } = row
  return { ...rest, vec: base64ToBuffer(vecB64 ?? '') }
}

export function createNimiManagedStore(
  initialScope: NimiAppScope,
  options: CreateNimiManagedStoreOptions = {},
): NimiManagedStore {
  const debounceMs = options.debounceMs ?? 300
  const largeRecordThreshold = options.largeRecordThresholdBytes ?? LARGE_RECORD_BYTES
  const boundViewKey = options.viewKey || initialScope.viewKey
  let currentScope = initialScope

  const stores = new Map<string, Map<string, Record<string, unknown>>>()
  const secondaryIndexes = new Map<string, Map<string, Map<string, Set<string>>>>()
  const uploadedBlobShas = new Set<string>()
  const bookManifestShas = new Map<string, string>()
  const bookManifestRevs = new Map<string, number>()
  const bookManifestPaths = new Map<string, string>()
  const dirtyScopes = new Set<string>()
  const statusListeners = new Set<(status: NimiManagedStoreStatus) => void>()

  let rootManifestSha256: string | null = null
  let rootManifestRevision = 0
  let dirtyCount = 0
  let committing = false
  let uncommittedDraft = false
  let lastCommitError: string | null = null
  let lastCommittedAt: number | null = null
  let conflictMessage: string | null = null
  let disposed = false
  let debounceTimer: ReturnType<typeof setTimeout> | null = null
  let inFlightFlush: Promise<void> | null = null
  let inFlightScope: NimiAppScope | null = null
  let flushAgainRequested = false

  const initEmptyTables = () => {
    stores.clear()
    secondaryIndexes.clear()
    for (const name of STORE_NAMES) {
      stores.set(name, new Map())
      const idxMap = new Map<string, Map<string, Set<string>>>()
      for (const field of indexesForStore(name)) {
        idxMap.set(field, new Map())
      }
      secondaryIndexes.set(name, idxMap)
    }
  }

  initEmptyTables()

  const currentStatus = (): NimiManagedStoreStatus => ({
    dirtyCount,
    committing,
    uncommittedDraft,
    lastCommitError,
    lastCommittedAt,
    conflictMessage,
  })

  const notifyStatus = () => {
    const st = currentStatus()
    options.onStatusChange?.(st)
    for (const fn of statusListeners) {
      try {
        fn(st)
      } catch {
        /* Status listeners cannot disrupt store operations. */
      }
    }
  }

  const assertWritable = (targetScope: NimiAppScope = currentScope) => {
    if (disposed) {
      throw new Error('Nimi 托管书库会话已关闭，本次写入已阻止。')
    }
    if (targetScope.signal.aborted) {
      throw new Error('与 Nimi PC 的连接已断开，本次写入尚未保存到托管书库。')
    }
  }

  const ensureStore = (name: string): Map<string, Record<string, unknown>> => {
    let table = stores.get(name)
    if (!table) {
      table = new Map()
      stores.set(name, table)
    }
    if (!secondaryIndexes.has(name)) {
      const idxMap = new Map<string, Map<string, Set<string>>>()
      for (const field of indexesForStore(name)) {
        idxMap.set(field, new Map())
      }
      secondaryIndexes.set(name, idxMap)
    }
    return table
  }

  const removeFromIndexes = (store: string, pk: string, oldRec: Record<string, unknown>) => {
    const idxMap = secondaryIndexes.get(store)
    if (!idxMap) return
    for (const [field, buckets] of idxMap.entries()) {
      const key = indexValueKey(oldRec[field])
      if (key === null) continue
      const set = buckets.get(key)
      if (!set) continue
      set.delete(pk)
      if (set.size === 0) buckets.delete(key)
    }
  }

  const addToIndexes = (store: string, pk: string, rec: Record<string, unknown>) => {
    const idxMap = secondaryIndexes.get(store)
    if (!idxMap) return
    for (const [field, buckets] of idxMap.entries()) {
      const key = indexValueKey(rec[field])
      if (key === null) continue
      let set = buckets.get(key)
      if (!set) {
        set = new Set()
        buckets.set(key, set)
      }
      set.add(pk)
    }
  }

  const deriveRecordScope = (store: string, pk: string, rec: Record<string, unknown>): string => {
    if (GLOBAL_ONLY_STORES.has(store)) return GLOBAL_SCOPE
    const directPid = rec.projectId
    if (typeof directPid === 'string' && directPid.trim()) return directPid.trim()
    if (store === 'formData' || store === 'settingsKV') {
      const sep = pk.indexOf('::')
      if (sep > 0) {
        const prefix = pk.slice(0, sep)
        if (prefix && prefix !== 'customOption') return prefix
      }
    }
    if (store === 'backupPayloads') {
      const owner = stores.get('backups')?.get(pk)
      if (owner && typeof owner.projectId === 'string' && owner.projectId) return owner.projectId
    }
    if (store === 'revisionPayloads') {
      const owner = stores.get('revisionJobs')?.get(pk)
      if (owner && typeof owner.projectId === 'string' && owner.projectId) return owner.projectId
    }
    if (store === 'kbBodies') {
      const owner = stores.get(PORTABLE_KB_DOCS_STORE)?.get(pk)
      if (owner && typeof owner.projectId === 'string' && owner.projectId) return owner.projectId
    }
    return GLOBAL_SCOPE
  }

  const applyPutInMemory = (store: string, value: unknown): string | null => {
    if (!value || typeof value !== 'object') return null
    const rec = cloneRecord(value as Record<string, unknown>)
    const pk = primaryKeyOf(store, rec)
    if (!pk) return null
    const table = ensureStore(store)
    const prev = table.get(pk)
    if (prev) {
      removeFromIndexes(store, pk, prev)
      const prevScope = deriveRecordScope(store, pk, prev)
      dirtyScopes.add(prevScope)
    }
    table.set(pk, rec)
    addToIndexes(store, pk, rec)
    const nextScope = deriveRecordScope(store, pk, rec)
    dirtyScopes.add(nextScope)
    if (store === 'projects') dirtyScopes.add(GLOBAL_SCOPE)
    return nextScope
  }

  const applyDelInMemory = (store: string, key: string | number): string | null => {
    const pk = String(key)
    const table = ensureStore(store)
    const prev = table.get(pk)
    if (!prev) return null
    removeFromIndexes(store, pk, prev)
    table.delete(pk)
    const prevScope = deriveRecordScope(store, pk, prev)
    dirtyScopes.add(prevScope)
    if (store === 'projects') {
      dirtyScopes.add(GLOBAL_SCOPE)
      dirtyScopes.add(pk)
    }
    return prevScope
  }

  const scheduleCommit = () => {
    if (disposed) return
    if (debounceTimer !== null) clearTimeout(debounceTimer)
    if (debounceMs <= 0) {
      debounceTimer = null
      void flush().catch(() => {
        /* Error is already captured in status and surfaced honestly. */
      })
      return
    }
    debounceTimer = setTimeout(() => {
      debounceTimer = null
      void flush().catch(() => {
        /* Error is already captured in status and surfaced honestly. */
      })
    }, debounceMs)
  }

  const markDirty = (delta: number) => {
    dirtyCount += Math.max(1, delta)
    uncommittedDraft = true
    lastCommitError = null
    notifyStatus()
  }

  const uploadBlob = async (bytes: Uint8Array, client: NimiAppRuntimeClient): Promise<NimiAssetRef> => {
    const hex = await computeSha256Hex(bytes)
    const sha256 = `sha256:${hex}`
    const blobPath = `blobs/${hex}.json`
    if (uploadedBlobShas.has(sha256)) {
      return { path: blobPath, sha256, sizeBytes: bytes.byteLength }
    }
    const record = await client.storage.assets.write({
      relativePath: blobPath,
      body: bytes,
      mediaType: 'application/json',
      overwrite: true,
    })
    uploadedBlobShas.add(record.sha256 || sha256)
    return {
      path: record.relativePath,
      sha256: record.sha256 || sha256,
      sizeBytes: record.sizeBytes || bytes.byteLength,
    }
  }

  const collectScopeRows = (targetScope: string): Map<string, Record<string, unknown>[]> => {
    const grouped = new Map<string, Record<string, unknown>[]>()
    for (const [storeName, table] of stores.entries()) {
      const rows: Record<string, unknown>[] = []
      for (const [pk, rec] of table.entries()) {
        if (deriveRecordScope(storeName, pk, rec) === targetScope) {
          rows.push(rec)
        }
      }
      if (storeName === 'meta' && targetScope === GLOBAL_SCOPE && rows.length > 0) {
        const cleaned = stripSensitiveMeta({ meta: rows }).stores.meta as Record<string, unknown>[]
        if (cleaned.length > 0) grouped.set(storeName, cleaned)
        continue
      }
      if (rows.length > 0) {
        grouped.set(storeName, rows)
      }
    }
    return grouped
  }

  const buildStoreShardsForScope = async (
    targetScope: string,
    client: NimiAppRuntimeClient,
  ): Promise<Record<string, NimiAssetRef>> => {
    const grouped = collectScopeRows(targetScope)
    const shardRefs: Record<string, NimiAssetRef> = {}
    for (const [storeName, rows] of grouped.entries()) {
      const inlineRows: Record<string, unknown>[] = []
      const externalRows: { readonly pk: string; readonly ref: NimiAssetRef }[] = []
      for (const rec of rows) {
        const bytes = encodeJsonBytes(rec)
        const pk = primaryKeyOf(storeName, rec)
        if (ALWAYS_EXTERNAL_STORES.has(storeName) || bytes.byteLength > largeRecordThreshold) {
          const ref = await uploadBlob(bytes, client)
          externalRows.push({ pk, ref })
        } else {
          inlineRows.push(rec)
        }
      }
      const shard: StoredShardPayload = {
        format: 'yfe.nimi-shard/v1',
        store: storeName,
        scope: targetScope,
        inlineRows,
        externalRows,
      }
      shardRefs[storeName] = await uploadBlob(encodeJsonBytes(shard), client)
    }
    return shardRefs
  }

  const executeFlushPass = async (): Promise<void> => {
    const flushScope = currentScope
    assertWritable(flushScope)
    if (dirtyScopes.size === 0 && !uncommittedDraft) return

    const scopesToCommit = new Set(dirtyScopes)
    const countSnapshot = dirtyCount
    committing = true
    lastCommitError = null
    notifyStatus()

    try {
      const now = Date.now()
      const activeProjectIds = new Set<string>(stores.get('projects')?.keys() ?? [])
      const nextBookEntries: Record<string, { readonly manifestPath: string; readonly sha256: string; readonly updatedAt: number }> = {}

      for (const [pid, sha] of bookManifestShas.entries()) {
        const manifestPath = bookManifestPaths.get(pid)
        if (manifestPath && (activeProjectIds.has(pid) || hasAnyBookRows(pid))) {
          nextBookEntries[pid] = { manifestPath, sha256: sha, updatedAt: now }
        }
      }

      const dirtyBookIds = [...scopesToCommit].filter(s => s !== GLOBAL_SCOPE)
      for (const pid of dirtyBookIds) {
        assertWritable(flushScope)
        const shards = await buildStoreShardsForScope(pid, flushScope.client)
        const hasData = Object.keys(shards).length > 0 || activeProjectIds.has(pid)
        if (!hasData) {
          delete nextBookEntries[pid]
          bookManifestShas.delete(pid)
          bookManifestRevs.delete(pid)
          bookManifestPaths.delete(pid)
          continue
        }
        const seg = await safeBookSegment(pid)
        const manifestPath = bookManifestPaths.get(pid) ?? `books/${seg}/manifest.json`
        const nextRev = (bookManifestRevs.get(pid) ?? 0) + 1
        const bookManifest: NimiBookManifest = {
          format: 'yfe.nimi-book-manifest/v1',
          projectId: pid,
          revision: nextRev,
          updatedAt: now,
          stores: shards,
        }
        const expectedBookSha = bookManifestShas.get(pid) ?? null
        let record: NimiLocalAppAssetRecord
        try {
          record = await writeConditionalAsset(
            flushScope.client,
            manifestPath,
            encodeJsonBytes(bookManifest),
            expectedBookSha,
          )
        } catch (err) {
          if (isRuntimeConflictLikeError(err)) {
            throw new NimiStorageConflictError(manifestPath, err instanceof Error ? err.message : undefined)
          }
          throw err
        }
        bookManifestPaths.set(pid, manifestPath)
        bookManifestShas.set(pid, record.sha256)
        bookManifestRevs.set(pid, nextRev)
        nextBookEntries[pid] = { manifestPath, sha256: record.sha256, updatedAt: now }
      }

      assertWritable(flushScope)
      const globalShards = await buildStoreShardsForScope(GLOBAL_SCOPE, flushScope.client)
      const nextRootRev = rootManifestRevision + 1
      const rootManifest: NimiLibraryManifest = {
        format: 'yfe.nimi-library-manifest/v1',
        revision: nextRootRev,
        updatedAt: now,
        globalStores: globalShards,
        books: nextBookEntries,
      }
      let rootRecord: NimiLocalAppAssetRecord
      try {
        rootRecord = await writeConditionalAsset(
          flushScope.client,
          ROOT_MANIFEST_PATH,
          encodeJsonBytes(rootManifest),
          rootManifestSha256,
        )
      } catch (err) {
        if (isRuntimeConflictLikeError(err)) {
          throw new NimiStorageConflictError(ROOT_MANIFEST_PATH, err instanceof Error ? err.message : undefined)
        }
        throw err
      }

      rootManifestSha256 = rootRecord.sha256
      rootManifestRevision = nextRootRev

      // Best-effort lightweight pointer JSON (always < 2 KiB, strictly inside storage quota).
      try {
        await flushScope.client.storage.writeJson(STORAGE_POINTER_PATH, {
          format: 'yfe.nimi-library-pointer/v1',
          manifestPath: ROOT_MANIFEST_PATH,
          manifestSha256: rootRecord.sha256,
          revision: nextRootRev,
          projectCount: activeProjectIds.size,
          updatedAt: now,
        })
      } catch {
        /* Root manifest in assets is already atomically published and authoritative. */
      }

      for (const sc of scopesToCommit) {
        if (dirtyCount === countSnapshot) {
          dirtyScopes.delete(sc)
        }
      }
      if (dirtyCount === countSnapshot) {
        dirtyCount = 0
        uncommittedDraft = false
      } else {
        dirtyCount = Math.max(0, dirtyCount - countSnapshot)
        uncommittedDraft = dirtyCount > 0 || dirtyScopes.size > 0
      }
      conflictMessage = null
      lastCommitError = null
      lastCommittedAt = now
    } catch (err) {
      uncommittedDraft = true
      const msg = err instanceof Error ? err.message : String(err)
      lastCommitError = msg
      if (isNimiStorageConflictError(err)) {
        conflictMessage = msg
      }
      throw err
    } finally {
      committing = false
      notifyStatus()
    }
  }

  const hasAnyBookRows = (pid: string): boolean => {
    for (const [storeName, table] of stores.entries()) {
      if (GLOBAL_ONLY_STORES.has(storeName)) continue
      for (const [pk, rec] of table.entries()) {
        if (deriveRecordScope(storeName, pk, rec) === pid) return true
      }
    }
    return false
  }

  const flush = async (): Promise<void> => {
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer)
      debounceTimer = null
    }
    if (inFlightFlush) {
      flushAgainRequested = true
      const prevScope = inFlightScope
      try {
        await inFlightFlush
      } catch (err) {
        if (prevScope === currentScope) throw err
      }
      if (dirtyScopes.size > 0 || uncommittedDraft) {
        return flush()
      }
      return
    }
    const run = (async () => {
      do {
        flushAgainRequested = false
        inFlightScope = currentScope
        await executeFlushPass()
      } while (flushAgainRequested && !disposed && (dirtyScopes.size > 0 || uncommittedDraft))
    })()
    inFlightFlush = run
    try {
      await run
    } finally {
      if (inFlightFlush === run) {
        inFlightFlush = null
        inFlightScope = null
      }
    }
  }

  const rebindScope = (nextScope: NimiAppScope, nextViewKey?: string): void => {
    if (disposed) {
      throw new Error('Nimi 托管书库会话已关闭，无法重绑连接。')
    }
    const candidateViewKey = nextViewKey || nextScope.viewKey
    if (candidateViewKey !== boundViewKey) {
      throw new Error('Nimi 托管书库禁止跨账号重绑连接。')
    }
    if (nextScope.signal.aborted) {
      throw new Error('新的 Nimi PC 连接已断开，无法重绑。')
    }
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer)
      debounceTimer = null
    }
    currentScope = nextScope
    if (!conflictMessage) {
      lastCommitError = null
    }
    notifyStatus()
  }

  const loadShardIntoMemory = async (ref: NimiAssetRef, client: NimiAppRuntimeClient): Promise<void> => {
    uploadedBlobShas.add(ref.sha256)
    const { bytes } = await readAssetBytes(client, ref.path)
    const shard = decodeJsonObject<StoredShardPayload>(bytes)
    const storeName = shard.store
    const table = ensureStore(storeName)
    for (const row of shard.inlineRows ?? []) {
      const pk = primaryKeyOf(storeName, row)
      if (!pk) continue
      const cloned = cloneRecord(row)
      table.set(pk, cloned)
      addToIndexes(storeName, pk, cloned)
    }
    for (const ext of shard.externalRows ?? []) {
      uploadedBlobShas.add(ext.ref.sha256)
      const extData = await readAssetBytes(client, ext.ref.path)
      const row = decodeJsonObject<Record<string, unknown>>(extData.bytes)
      const pk = primaryKeyOf(storeName, row) || ext.pk
      if (!pk) continue
      table.set(pk, row)
      addToIndexes(storeName, pk, row)
    }
  }

  const hydrate = async (): Promise<void> => {
    const hydrateScope = currentScope
    assertWritable(hydrateScope)
    const stat = await statAssetOrNull(hydrateScope.client, ROOT_MANIFEST_PATH)
    initEmptyTables()
    uploadedBlobShas.clear()
    bookManifestShas.clear()
    bookManifestRevs.clear()
    bookManifestPaths.clear()
    dirtyScopes.clear()
    dirtyCount = 0
    uncommittedDraft = false
    lastCommitError = null
    conflictMessage = null

    if (!stat) {
      rootManifestSha256 = null
      rootManifestRevision = 0
      notifyStatus()
      return
    }

    const rootData = await readAssetBytes(hydrateScope.client, ROOT_MANIFEST_PATH)
    const rootManifest = decodeJsonObject<NimiLibraryManifest>(rootData.bytes)
    rootManifestSha256 = rootData.asset.sha256 || stat.sha256
    rootManifestRevision = rootManifest.revision ?? 0

    for (const ref of Object.values(rootManifest.globalStores ?? {})) {
      await loadShardIntoMemory(ref, hydrateScope.client)
    }

    for (const [pid, entry] of Object.entries(rootManifest.books ?? {})) {
      const bookStat = await statAssetOrNull(hydrateScope.client, entry.manifestPath)
      if (!bookStat) continue
      const bookData = await readAssetBytes(hydrateScope.client, entry.manifestPath)
      const bookManifest = decodeJsonObject<NimiBookManifest>(bookData.bytes)
      bookManifestPaths.set(pid, entry.manifestPath)
      bookManifestShas.set(pid, bookData.asset.sha256 || bookStat.sha256)
      bookManifestRevs.set(pid, bookManifest.revision ?? 0)
      for (const ref of Object.values(bookManifest.stores ?? {})) {
        await loadShardIntoMemory(ref, hydrateScope.client)
      }
    }

    lastCommittedAt = rootManifest.updatedAt ?? Date.now()
    notifyStatus()
  }

  const resolveConflictKeepLocal = async (): Promise<void> => {
    const resolveScope = currentScope
    assertWritable(resolveScope)
    const stat = await statAssetOrNull(resolveScope.client, ROOT_MANIFEST_PATH)
    if (stat) {
      const rootData = await readAssetBytes(resolveScope.client, ROOT_MANIFEST_PATH)
      const remoteRoot = decodeJsonObject<NimiLibraryManifest>(rootData.bytes)
      rootManifestSha256 = rootData.asset.sha256 || stat.sha256
      rootManifestRevision = Math.max(rootManifestRevision, remoteRoot.revision ?? 0)
      for (const [pid, entry] of Object.entries(remoteRoot.books ?? {})) {
        const bStat = await statAssetOrNull(resolveScope.client, entry.manifestPath)
        if (bStat) {
          bookManifestPaths.set(pid, entry.manifestPath)
          bookManifestShas.set(pid, bStat.sha256)
          dirtyScopes.add(pid)
        }
      }
    } else {
      rootManifestSha256 = null
    }
    dirtyScopes.add(GLOBAL_SCOPE)
    conflictMessage = null
    await flush()
  }

  const storeOps: StoreOps = {
    async getAll<T>(store: string): Promise<T[]> {
      const table = ensureStore(store)
      const out: T[] = []
      for (const rec of table.values()) {
        out.push(cloneRecord(rec) as unknown as T)
      }
      return out
    },

    async get<T>(store: string, key: string): Promise<T | undefined> {
      const rec = ensureStore(store).get(String(key))
      return rec === undefined ? undefined : (cloneRecord(rec) as unknown as T)
    },

    async put(store: string, value: unknown): Promise<void> {
      assertWritable()
      const affected = applyPutInMemory(store, value)
      if (!affected) return
      markDirty(1)
      scheduleCommit()
    },

    async del(store: string, key: string): Promise<void> {
      assertWritable()
      const affected = applyDelInMemory(store, key)
      if (!affected) return
      markDirty(1)
      scheduleCommit()
    },

    async getAllByIndex<T>(store: string, indexName: string, value: unknown): Promise<T[]> {
      const table = ensureStore(store)
      const idxBuckets = secondaryIndexes.get(store)?.get(indexName)
      if (idxBuckets) {
        const key = indexValueKey(value)
        if (key === null) return []
        const pks = idxBuckets.get(key)
        if (!pks || pks.size === 0) return []
        const out: T[] = []
        for (const pk of pks) {
          const rec = table.get(pk)
          if (rec) out.push(cloneRecord(rec) as unknown as T)
        }
        return out
      }
      const out: T[] = []
      for (const rec of table.values()) {
        if (rec[indexName] === value) {
          out.push(cloneRecord(rec) as unknown as T)
        }
      }
      return out
    },

    async bulkPut(store: string, values: unknown[]): Promise<void> {
      if (values.length === 0) return
      assertWritable()
      let changed = 0
      for (const val of values) {
        if (applyPutInMemory(store, val)) changed += 1
      }
      if (changed === 0) return
      markDirty(changed)
      scheduleCommit()
    },

    async bulkDel(store: string, keys: (string | number)[]): Promise<void> {
      if (keys.length === 0) return
      assertWritable()
      let changed = 0
      for (const key of keys) {
        if (applyDelInMemory(store, key)) changed += 1
      }
      if (changed === 0) return
      markDirty(changed)
      scheduleCommit()
    },

    async putStrict(store: string, value: unknown): Promise<void> {
      assertWritable()
      const affected = applyPutInMemory(store, value)
      if (!affected) return
      markDirty(1)
      await flush()
    },
  }

  const kbBackend: KbBackend = {
    async list(projectId: string): Promise<KbDoc[]> {
      return storeOps.getAllByIndex<KbDoc>(PORTABLE_KB_DOCS_STORE, 'projectId', projectId)
    },
    async put(doc: KbDoc): Promise<void> {
      await storeOps.putStrict!(PORTABLE_KB_DOCS_STORE, doc)
    },
    async del(id: string): Promise<void> {
      assertWritable()
      applyDelInMemory(PORTABLE_KB_DOCS_STORE, id)
      markDirty(1)
      await flush()
    },
    async getBody(id: string): Promise<string> {
      const row = await storeOps.get<StoredKbBody>(PORTABLE_KB_BODIES_STORE, id)
      return row?.text ?? ''
    },
    async putBody(id: string, text: string): Promise<void> {
      await storeOps.putStrict!(PORTABLE_KB_BODIES_STORE, { id, text })
    },
    async delBody(id: string): Promise<void> {
      assertWritable()
      applyDelInMemory(PORTABLE_KB_BODIES_STORE, id)
      markDirty(1)
      await flush()
    },
    async putDocAndBody(doc: KbDoc, text: string): Promise<void> {
      assertWritable()
      applyPutInMemory(PORTABLE_KB_DOCS_STORE, doc)
      applyPutInMemory(PORTABLE_KB_BODIES_STORE, { id: doc.id, text })
      markDirty(2)
      await flush()
    },
    async deleteDocAndBody(id: string): Promise<void> {
      assertWritable()
      applyDelInMemory(PORTABLE_KB_DOCS_STORE, id)
      applyDelInMemory(PORTABLE_KB_BODIES_STORE, id)
      markDirty(2)
      await flush()
    },
    async restoreDocIfAbsent(doc: KbDoc): Promise<void> {
      const existing = await storeOps.get<KbDoc>(PORTABLE_KB_DOCS_STORE, doc.id)
      if (existing) return
      await storeOps.putStrict!(PORTABLE_KB_DOCS_STORE, doc)
    },
    async clearProject(projectId: string): Promise<void> {
      assertWritable()
      const docs = await storeOps.getAllByIndex<KbDoc>(PORTABLE_KB_DOCS_STORE, 'projectId', projectId)
      if (docs.length === 0) return
      for (const d of docs) {
        applyDelInMemory(PORTABLE_KB_DOCS_STORE, d.id)
        applyDelInMemory(PORTABLE_KB_BODIES_STORE, d.id)
      }
      markDirty(docs.length * 2)
      await flush()
    },
  }

  const vecBackend: VecBackend = {
    async load(projectId: string): Promise<VecRow[]> {
      const rows = await storeOps.getAllByIndex<StoredVecRow>(PORTABLE_VEC_STORE, 'projectId', projectId)
      return rows.map(vecFromStored)
    },
    async bulkPut(rows: VecRow[]): Promise<void> {
      if (rows.length === 0) return
      await storeOps.bulkPut(PORTABLE_VEC_STORE, rows.map(vecToStored))
    },
    async delByRef(projectId: string, refId: string): Promise<void> {
      const hit = await storeOps.getAllByIndex<StoredVecRow>(PORTABLE_VEC_STORE, 'refKey', `${projectId}::${refId}`)
      if (hit.length > 0) {
        await storeOps.bulkDel(PORTABLE_VEC_STORE, hit.map(r => r.id))
      }
    },
    async clearProject(projectId: string): Promise<void> {
      const hit = await storeOps.getAllByIndex<StoredVecRow>(PORTABLE_VEC_STORE, 'projectId', projectId)
      if (hit.length > 0) {
        await storeOps.bulkDel(PORTABLE_VEC_STORE, hit.map(r => r.id))
      }
    },
    async stats(projectId: string) {
      return summarize(await vecBackend.load(projectId))
    },
    async index(projectId: string) {
      const rows = await storeOps.getAllByIndex<StoredVecRow>(PORTABLE_VEC_STORE, 'projectId', projectId)
      const hashes = new Map<string, string>()
      const refs = new Set<string>()
      for (const r of rows) {
        hashes.set(chunkKey(r.kind, r.refId, r.chunkIdx), r.hash)
        refs.add(refKeyOf(r.kind, r.refId))
      }
      return { hashes, refs }
    },
  }

  const dispose = () => {
    disposed = true
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer)
      debounceTimer = null
    }
    initEmptyTables()
    uploadedBlobShas.clear()
    bookManifestShas.clear()
    bookManifestRevs.clear()
    bookManifestPaths.clear()
    dirtyScopes.clear()
    rootManifestSha256 = null
    rootManifestRevision = 0
    dirtyCount = 0
    committing = false
    uncommittedDraft = false
    lastCommitError = null
    conflictMessage = null
    notifyStatus()
    statusListeners.clear()
  }

  return {
    storeOps,
    kbBackend,
    vecBackend,
    hydrate,
    flush,
    rebindScope,
    reloadCommitted: hydrate,
    resolveConflictKeepLocal,
    getStatus: currentStatus,
    subscribeStatus(listener) {
      statusListeners.add(listener)
      return () => {
        statusListeners.delete(listener)
      }
    },
    dispose,
  }
}
