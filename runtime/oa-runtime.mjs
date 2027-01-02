// OA Response V2.1 runtime — file-based degraded persistence engine.
//
// Implements the skill's documented degradation path for hosts without a database
// or transactional storage: versioned JSON snapshots, atomic writes (tmp + fsync +
// rename), an append-only event log with pending/processed status, serialized
// per-case locking with stale-lock recovery, crash recovery, dependency
// invalidation, guarded state transitions, approval version binding, the gate
// contract and task lifecycle rules.
//
// This engine is a helper library; it never talks to the network and never
// executes external documents. It is intentionally dependency-free.

import { createHash, randomBytes } from 'node:crypto'
import { readFileSync, existsSync } from 'node:fs'
import { promises as fsp } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const SCHEMA_VERSION = '2.1'
export const RUNTIME_VERSION = '2.1.1'
export const DEFAULT_ASSET_ROOT = fileURLToPath(new URL('../assets/oa-response/', import.meta.url))

export const STATES = Object.freeze([
  'CREATED', 'INGESTING', 'SOURCE_VERIFIED', 'ANALYZING', 'ANALYSIS_READY', 'STRATEGY_PENDING',
  'DRAFTING', 'VALIDATING', 'REVISION_REQUIRED', 'DELIVERY_READY', 'DELIVERED', 'BLOCKED', 'ARCHIVED',
])

export const TASK_STATUSES = Object.freeze(['PENDING', 'RUNNING', 'SUCCEEDED', 'FAILED', 'BLOCKED', 'STALE'])
export const GATE_STATUSES = Object.freeze(['PASS', 'FAIL', 'BLOCKED', 'WAIVED'])
export const GATE_IDS = Object.freeze(['G1', 'G2', 'G3', 'G4', 'G5', 'G6'])

// Items that gate-contract.md forbids waiving (critical amendment basis, critical
// legal applicability, material evidence authenticity, cross-case isolation,
// final document version consistency).
export const NON_WAIVABLE_ITEMS = Object.freeze([
  'critical_amendment_basis',
  'critical_legal_applicability',
  'material_evidence_authenticity',
  'cross_case_isolation',
  'final_document_version_consistency',
])

// Artifact types that satisfy the mandatory evidence reference of a gate PASS.
const GATE_EVIDENCE_TYPES = Object.freeze({
  G1: ['source_file', 'source_parse'],
  G2: ['evidence_unit', 'evidence_card', 'evidence_cards', 'evidence_snapshot', 'evidence_package'],
})
// Same disclosure levels as oa-roles.mjs OUTPUT_SCHEMAS.engineering_findings.
const ENGINEERING_DISCLOSURE_LEVELS = Object.freeze(['explicit', 'directly_determinable', 'engineering_inference', 'hypothesis', 'external_general_knowledge'])
const nonEmptyStr = (v) => typeof v === 'string' && v.trim().length > 0
const plainObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)

export class OaError extends Error {
  constructor(code, message, details) {
    super(message)
    this.name = 'OaError'
    this.code = code
    this.details = details
  }
}

const CASE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{1,63}$/
const ARTIFACT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/
const VERSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/
const WINDOWS_RESERVED_NAME_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i
const SNAPSHOT_REL_RE = /^snapshots\/state-r\d+\.json$/

// Resolves `rel` under `baseDir` and refuses any path that escapes the case
// directory (path traversal, absolute paths, drive-relative paths).
function resolveInside(baseDir, rel, label) {
  if (typeof rel !== 'string' || !rel) throw new OaError('PATH_ESCAPE', `${label} 路径非法`)
  const base = path.resolve(baseDir)
  const abs = path.resolve(base, rel)
  const relative = path.relative(base, abs)
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new OaError('PATH_ESCAPE', `${label} 越出案件目录，拒绝: ${rel}`)
  }
  return abs
}

const sha256 = (data) => createHash('sha256').update(data).digest('hex')
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const clone = (value) => structuredClone(value)

const SENSITIVE_KEY_RE = /^(content|body|text|raw|exact_quote|quote|secret|password|passwd|token|api[_-]?key|apikey|authorization|cookie|credentials?|private[_-]?key)$/i

function redactValue(value, trail, redacted) {
  if (Array.isArray(value)) return value.map((item, index) => redactValue(item, `${trail}[${index}]`, redacted))
  if (value && typeof value === 'object') {
    const out = {}
    for (const [key, item] of Object.entries(value)) {
      const keyPath = trail ? `${trail}.${key}` : key
      if (SENSITIVE_KEY_RE.test(key)) {
        redacted.push(keyPath)
        out[key] = '[REDACTED]'
      } else {
        out[key] = redactValue(item, keyPath, redacted)
      }
    }
    return out
  }
  return value
}

function redactPayload(payload) {
  if (payload === undefined || payload === null) return { payload: {}, redacted: [] }
  const redacted = []
  const value = redactValue(payload, 'payload', redacted)
  return { payload: value, redacted }
}

async function writeAtomic(file, text, stage, store) {
  await fsp.mkdir(path.dirname(file), { recursive: true })
  const tmp = `${file}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`
  const handle = await fsp.open(tmp, 'wx')
  try {
    await handle.writeFile(text, 'utf8')
    await handle.sync()
  } finally {
    await handle.close()
  }
  store?._stage(stage || 'after-tmp', { file })
  await fsp.rename(tmp, file)
  try {
    const dir = await fsp.open(path.dirname(file), 'r')
    try { await dir.sync() } finally { await dir.close() }
  } catch { /* directory fsync is best-effort on Windows */ }
}

async function appendLine(file, line) {
  await fsp.mkdir(path.dirname(file), { recursive: true })
  const handle = await fsp.open(file, 'a')
  try {
    await handle.writeFile(line + '\n', 'utf8')
    await handle.sync()
  } finally {
    await handle.close()
  }
}

async function readJsonLines(file) {
  let raw
  try { raw = await fsp.readFile(file, 'utf8') } catch (error) { if (error.code === 'ENOENT') return []; throw error }
  const out = []
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue
    try { out.push(JSON.parse(line)) } catch { /* torn tail line is ignored; it was never committed */ }
  }
  return out
}

function bumpVersion(previous, prefix) {
  if (!previous) return `${prefix}-v1`
  const match = /-v(\d+)$/.exec(previous)
  if (!match) return `${prefix}-v1`
  return `${prefix}-v${Number(match[1]) + 1}`
}

function refId(ref) {
  return String(ref).split('@')[0]
}

// "Current" staleness: only the latest version of each artifact (and the latest
// result of each gate) matters. A STALE historical version that has been
// superseded by a new ACTIVE version must not block delivery forever.
function currentStaleArtifactIds(state) {
  const latest = new Map()
  for (const a of state.artifacts || []) latest.set(a.artifact_id, a)
  return [...latest.values()].filter((a) => a.status === 'STALE').map((a) => a.artifact_id)
}
function currentStaleGateIds(state) {
  const latest = new Map()
  for (const g of state.gate_results || []) latest.set(g.gate_id, g)
  return [...latest.values()].filter((g) => g.status === 'STALE').map((g) => g.gate_id)
}

const LAYER_BY_TYPE = {
  source_file: 'source', source_parse: 'source', evidence_unit: 'evidence', evidence_snapshot: 'evidence',
  oa_analysis: 'analysis', objection_matrix: 'analysis', feature_mapping: 'analysis', prior_art_assessment: 'analysis',
  technical_inspiration: 'analysis', legal_baseline: 'analysis', legal_baseline_record: 'analysis', legal_judgment: 'analysis',
  deadline_check: 'analysis', claim_diff: 'analysis', claim_graph: 'analysis', amendment_basis: 'analysis',
  clarity_analysis: 'analysis', support_analysis: 'analysis', engineering_findings: 'analysis', evidence_cards: 'analysis',
  test_gaps: 'analysis', strategy: 'strategy', response_draft: 'draft', claim_clean: 'draft', claim_markup: 'draft',
  review_findings: 'validation', validation_report: 'validation', gate_result: 'validation', delivery: 'delivery', law_diff_report: 'analysis',
}

const ANALYSIS_TYPES = ['objection_matrix', 'feature_mapping', 'legal_baseline_record', 'engineering_findings', 'evidence_cards', 'prior_art_assessment']
const DRAFT_TYPES = ['response_draft', 'claim_clean', 'claim_markup']
const CLAIM_SET_TYPES = ['claim_set']

export class CaseStore {
  constructor(rootDir, options = {}) {
    if (!rootDir || typeof rootDir !== 'string') throw new OaError('BAD_ROOT', 'rootDir 必须是字符串路径')
    this.rootDir = path.resolve(rootDir)
    this.assetRoot = path.resolve(options.assetRoot || DEFAULT_ASSET_ROOT)
    this.clock = options.clock || (() => new Date())
    this.lockTimeoutMs = options.lockTimeoutMs ?? 8000
    this.staleLockMs = options.staleLockMs ?? 30000
    this.maxRetries = options.maxRetries ?? 3
    this.onStage = options.onStage || null
    this._loadContracts()
  }

  _loadContracts() {
    const model = JSON.parse(readFileSync(path.join(this.assetRoot, 'data', 'state-transitions.json'), 'utf8'))
    this.states = new Set(model.states)
    this.transitions = model.transitions
    const schema = JSON.parse(readFileSync(path.join(this.assetRoot, 'schemas', 'event.schema.json'), 'utf8'))
    this.eventTypes = new Set(schema.properties.event_type.enum)
    this.transitionEvents = new Set(this.transitions.map((item) => item.event))
    for (const eventType of this.transitionEvents) {
      if (!this.eventTypes.has(eventType)) throw new OaError('CONTRACT_MISMATCH', `event.schema.json 缺少转换事件 ${eventType}`)
    }
  }

  _stage(name, info = {}) {
    if (this.onStage) this.onStage(name, info)
    if (process.env.OA_RUNTIME_FAULT === name) process.exit(137)
  }

  _now() { return this.clock().toISOString() }

  _caseDir(caseId) {
    if (typeof caseId !== 'string' || !CASE_ID_RE.test(caseId) || caseId.endsWith('.') || WINDOWS_RESERVED_NAME_RE.test(caseId)) {
      throw new OaError('INVALID_CASE_ID', 'case_id 非法：必须匹配 [A-Za-z0-9][A-Za-z0-9._-]{1,63}，且不得为 Windows 保留名或以点结尾')
    }
    return path.join(this.rootDir, 'cases', caseId)
  }

  async _exists(caseDir) {
    try { await fsp.access(path.join(caseDir, 'current.json')); return true } catch { return false }
  }

  // ---------------------------------------------------------------- locking

  async _acquireLock(caseDir) {
    const lockDir = path.join(caseDir, '.lock')
    const deadline = Date.now() + this.lockTimeoutMs
    await fsp.mkdir(caseDir, { recursive: true })
    for (;;) {
      try {
        await fsp.mkdir(lockDir)
        const owner = { pid: process.pid, token: randomBytes(6).toString('hex'), acquired_at: new Date().toISOString() }
        await fsp.writeFile(path.join(lockDir, 'owner.json'), JSON.stringify(owner), 'utf8')
        return async () => { await fsp.rm(lockDir, { recursive: true, force: true }).catch(() => {}) }
      } catch (error) {
        if (error.code !== 'EEXIST') throw error
        let stale = false
        try {
          const owner = JSON.parse(await fsp.readFile(path.join(lockDir, 'owner.json'), 'utf8'))
          const age = Date.now() - Date.parse(owner.acquired_at)
          if (Number.isFinite(age) && age > this.staleLockMs) stale = true
          if (!stale && Number.isInteger(owner.pid)) {
            let alive = true
            try { process.kill(owner.pid, 0) } catch (error) { alive = error.code === 'EPERM' }
            if (!alive) stale = true
          }
        } catch { /* lock owner not yet written; wait */ }
        if (stale) {
          try { await fsp.rename(lockDir, `${lockDir}.stale-${Date.now()}`); continue } catch { /* lost race */ }
        }
        if (Date.now() > deadline) throw new OaError('LOCK_TIMEOUT', '案件正在被其他写入者处理（串行锁等待超时），请稍后重试')
        await sleep(20)
      }
    }
  }

  // ---------------------------------------------------------------- snapshots

  async _readCurrentPointer(caseDir) {
    const raw = await fsp.readFile(path.join(caseDir, 'current.json'), 'utf8')
    return JSON.parse(raw)
  }

  async _loadSnapshotFile(caseDir, snapshotRel, caseId, expectedSha) {
    if (typeof snapshotRel !== 'string' || !SNAPSHOT_REL_RE.test(snapshotRel)) throw new OaError('PATH_ESCAPE', `快照路径非法，拒绝: ${snapshotRel}`)
    const abs = resolveInside(caseDir, snapshotRel, 'snapshot')
    const text = await fsp.readFile(abs, 'utf8')
    const hash = sha256(text)
    if (expectedSha && hash !== expectedSha) throw new OaError('SNAPSHOT_HASH_MISMATCH', `快照哈希不匹配: ${snapshotRel}`)
    const state = JSON.parse(text)
    if (state.case_id !== caseId) throw new OaError('SNAPSHOT_CASE_MISMATCH', `快照 case_id 不匹配: ${snapshotRel}`)
    if (!this.states.has(state.current_state)) throw new OaError('SNAPSHOT_INVALID_STATE', `快照状态非法: ${snapshotRel}`)
    return state
  }

  async _loadValidState(caseDir, caseId, notes = []) {
    let pointer = null
    try {
      pointer = await this._readCurrentPointer(caseDir)
      if (pointer.case_id !== caseId) throw new OaError('POINTER_CASE_MISMATCH', 'current.json 的 case_id 不匹配')
      const state = await this._loadSnapshotFile(caseDir, pointer.snapshot, caseId, pointer.sha256)
      if (state.revision !== pointer.revision) throw new OaError('POINTER_REVISION_MISMATCH', 'current.json 的 revision 与快照不一致')
      return state
    } catch (error) {
      notes.push(`current.json 无效(${error.code || 'PARSE_ERROR'})，尝试最近有效快照`)
    }
    // fallback: scan snapshots by revision descending
    const dir = path.join(caseDir, 'snapshots')
    let files = []
    try { files = await fsp.readdir(dir) } catch { files = [] }
    const candidates = files
      .filter((name) => /^state-r\d+\.json$/.test(name))
      .sort((a, b) => Number(b.slice(8, -5)) - Number(a.slice(8, -5)))
    if (candidates.length === 0) {
      const pointerMissing = !existsSync(path.join(caseDir, 'current.json'))
      if (pointerMissing) throw new OaError('CASE_NOT_FOUND', `案件不存在: ${caseId}`)
      await this._appendRecoveryLog(caseDir, { type: 'state_corrupt_no_snapshot', case_id: caseId, timestamp: this._now() })
      throw new OaError('STATE_CORRUPT_NO_SNAPSHOT', '状态文件损坏且无可用快照；已保留原文件，案件需人工恢复', { caseId })
    }
    for (const name of candidates) {
      try {
        const sidecar = path.join(dir, `${name}.sha256`)
        const expectedSha = existsSync(sidecar) ? (await fsp.readFile(sidecar, 'utf8')).trim() : null
        const state = await this._loadSnapshotFile(caseDir, `snapshots/${name}`, caseId, expectedSha)
        notes.push(`已回退到最近有效快照 snapshots/${name}`)
        // repair pointer atomically so later readers converge
        const text = JSON.stringify(state, null, 2)
        const pointer = { case_id: caseId, schema_version: SCHEMA_VERSION, revision: state.revision, snapshot: `snapshots/${name}`, sha256: sha256(text), updated_at: state.updated_at }
        await writeAtomic(path.join(caseDir, 'current.json'), JSON.stringify(pointer, null, 2), null, this)
        await this._appendRecoveryLog(caseDir, { type: 'snapshot_fallback', case_id: caseId, snapshot: `snapshots/${name}`, revision: state.revision, timestamp: this._now() })
        return state
      } catch { /* try older */ }
    }
    await this._appendRecoveryLog(caseDir, { type: 'state_corrupt_no_snapshot', case_id: caseId, timestamp: this._now() })
    throw new OaError('STATE_CORRUPT_NO_SNAPSHOT', '状态文件损坏且无可用快照；已保留原文件，案件需人工恢复', { caseId })
  }

  async _commitSnapshot(caseDir, state, eventId, stagePrefix = 'snapshot') {
    const rev = String(state.revision).padStart(6, '0')
    const snapshotRel = `snapshots/state-r${rev}.json`
    const snapshotAbs = path.join(caseDir, snapshotRel)
    const text = JSON.stringify(state, null, 2)
    await writeAtomic(snapshotAbs, text, `${stagePrefix}-tmp`, this)
    await writeAtomic(`${snapshotAbs}.sha256`, sha256(text), null, this)
    this._stage(`${stagePrefix}-renamed`, { file: snapshotAbs })
    const pointer = {
      case_id: state.case_id, schema_version: SCHEMA_VERSION, revision: state.revision,
      snapshot: snapshotRel, sha256: sha256(text), updated_at: state.updated_at,
    }
    await writeAtomic(path.join(caseDir, 'current.json'), JSON.stringify(pointer, null, 2), null, this)
    this._stage('after-commit', { eventId })
    if (eventId) {
      const statusFile = path.join(caseDir, 'event-status.json')
      let status = {}
      try { status = JSON.parse(await fsp.readFile(statusFile, 'utf8')) } catch { status = {} }
      status[eventId] = 'processed'
      await writeAtomic(statusFile, JSON.stringify(status, null, 2), null, this)
      this._stage('after-status', { eventId })
    }
  }

  async _readStatus(caseDir) {
    try { return JSON.parse(await fsp.readFile(path.join(caseDir, 'event-status.json'), 'utf8')) } catch { return {} }
  }

  async _appendRecoveryLog(caseDir, record) {
    await appendLine(path.join(caseDir, 'recovery-log.jsonl'), JSON.stringify(record))
  }

  async _appendAudit(caseDir, record) {
    await appendLine(path.join(caseDir, 'audit-log.jsonl'), JSON.stringify(record))
  }

  // ---------------------------------------------------------------- public: case lifecycle

  async createCase(input) {
    if (!input || typeof input !== 'object') throw new OaError('BAD_INPUT', 'createCase 需要对象参数')
    const caseId = input.case_id
    const caseDir = this._caseDir(caseId)
    if (typeof input.jurisdiction !== 'string' || input.jurisdiction.length < 2) throw new OaError('BAD_INPUT', 'jurisdiction 必填（至少 2 字符）')
    await fsp.mkdir(path.join(this.rootDir, 'cases'), { recursive: true })
    const release = await this._acquireLock(caseDir)
    try {
      if (await this._exists(caseDir)) throw new OaError('CASE_EXISTS', `案件已存在: ${caseId}`)
      const now = this._now()
      const state = initialState(input, now)
      const event = this._normalizeEvent(state, caseId, {
        event_type: 'CASE_CREATED', actor: input.actor || 'system', payload: { checks: {} }, timestamp: now,
      })
      const transition = this._validateEvent(state, event)
      const next = clone(state)
      this._applyEventToState(next, event, transition)
      next.revision = 1
      next.active_version = 'v1'
      next.event_seq = 1
      next.updated_at = event.timestamp
      next.event_log.push({ event_id: event.event_id, event_type: event.event_type, timestamp: event.timestamp, actor: event.actor, resulting_version: next.active_version, processing_status: 'processed' })
      await appendLine(path.join(caseDir, 'event-log.jsonl'), JSON.stringify(event))
      await this._commitSnapshot(caseDir, next, event.event_id, 'create')
      await this._appendAudit(caseDir, { action: 'CASE_CREATED', actor: event.actor, timestamp: event.timestamp, case_id: caseId, resulting_version: next.active_version })
      return next
    } finally { await release() }
  }

  async loadCase(caseId, options = {}) {
    const caseDir = this._caseDir(caseId)
    if (!(await this._exists(caseDir))) {
      // maybe current.json is corrupt but snapshots exist
      let hasSnapshots = false
      try { hasSnapshots = (await fsp.readdir(path.join(caseDir, 'snapshots'))).some((n) => /^state-r\d+\.json$/.test(n)) } catch { hasSnapshots = false }
      if (!hasSnapshots) throw new OaError('CASE_NOT_FOUND', `案件不存在: ${caseId}`)
    }
    const notes = []
    const state = await this._loadValidState(caseDir, caseId, notes)
    if (notes.length && options.onNote) options.onNote(notes)
    return state
  }

  async listCases() {
    let names = []
    try { names = await fsp.readdir(path.join(this.rootDir, 'cases'), { withFileTypes: true }) } catch { return [] }
    const out = []
    for (const entry of names) {
      if (!entry.isDirectory() || !CASE_ID_RE.test(entry.name)) continue
      try { const state = await this.loadCase(entry.name); out.push({ case_id: state.case_id, current_state: state.current_state, revision: state.revision, active_version: state.active_version, updated_at: state.updated_at }) } catch { out.push({ case_id: entry.name, current_state: 'CORRUPT', revision: null }) }
    }
    return out
  }

  async recoverCase(caseId) {
    const caseDir = this._caseDir(caseId)
    const release = await this._acquireLock(caseDir)
    try {
      const notes = []
      const state = await this._loadValidState(caseDir, caseId, notes)
      // clean leftover tmp files (never touch committed snapshots)
      for (const dir of [caseDir, path.join(caseDir, 'snapshots')]) {
        try {
          for (const name of await fsp.readdir(dir)) {
            if (name.includes('.tmp-')) await fsp.rm(path.join(dir, name), { force: true }).catch(() => {})
          }
        } catch { /* ignore */ }
      }
      const log = await readJsonLines(path.join(caseDir, 'event-log.jsonl'))
      const status = await this._readStatus(caseDir)
      const processedIds = new Set(state.event_log.map((item) => item.event_id))
      let current = state
      let replayed = 0
      let failed = 0
      let statusChanged = false
      for (const ev of log) {
        const currentStatus = status[ev.event_id] || ev.processing_status || 'pending'
        if (processedIds.has(ev.event_id)) {
          if (currentStatus !== 'processed') { status[ev.event_id] = 'processed'; statusChanged = true }
          continue
        }
        if (currentStatus === 'failed') continue
        // pending (or marked processed but missing from state): replay deterministically
        try {
          const normalized = this._normalizeEvent(current, caseId, ev)
          const transition = this._validateEvent(current, normalized)
          const next = clone(current)
          this._applyEventToState(next, normalized, transition)
          next.revision = current.revision + 1
          next.active_version = `v${next.revision}`
          next.event_seq = current.event_seq + 1
          next.updated_at = normalized.timestamp
          next.event_log.push({ event_id: normalized.event_id, event_type: normalized.event_type, timestamp: normalized.timestamp, actor: normalized.actor, resulting_version: next.active_version, processing_status: 'processed' })
          await this._commitSnapshot(caseDir, next, normalized.event_id, 'replay')
          await this._appendRecoveryLog(caseDir, { type: 'event_replayed', case_id: caseId, event_id: normalized.event_id, event_type: normalized.event_type, resulting_version: next.active_version, timestamp: this._now() })
          current = next
          processedIds.add(normalized.event_id)
          status[normalized.event_id] = 'processed'
          statusChanged = true
          replayed += 1
        } catch (error) {
          status[ev.event_id] = 'failed'
          statusChanged = true
          failed += 1
          await this._appendRecoveryLog(caseDir, { type: 'replay_failed', case_id: caseId, event_id: ev.event_id, event_type: ev.event_type, error_code: error.code || 'ERROR', reason: error.message, timestamp: this._now() })
          const risk = { id: `risk-${ev.event_id}`, severity: 'P1', description: `事件 ${ev.event_id} 恢复重放失败: ${error.code || 'ERROR'}`, status: 'open', blocking: true, source: 'recovery', timestamp: this._now() }
          const next = clone(current)
          next.unresolved_risks.push(risk)
          next.revision = current.revision + 1
          next.active_version = `v${next.revision}`
          next.updated_at = this._now()
          await this._commitSnapshot(caseDir, next, null, 'replay-fail')
          current = next
        }
      }
      if (statusChanged) await writeAtomic(path.join(caseDir, 'event-status.json'), JSON.stringify(status, null, 2), null, this)
      if (notes.length) await this._appendRecoveryLog(caseDir, { type: 'recovered', case_id: caseId, notes, timestamp: this._now() })
      return { state: current, replayed, failed, notes }
    } finally { await release() }
  }

  // ---------------------------------------------------------------- events

  _normalizeEvent(state, caseId, input) {
    if (!input || typeof input !== 'object') throw new OaError('BAD_INPUT', '事件必须是对象')
    if (input.case_id !== undefined && input.case_id !== caseId) throw new OaError('CROSS_CASE_REF', '事件 case_id 与目标案件不一致，拒绝')
    const { payload, redacted } = redactPayload(input.payload)
    const seq = (state.event_seq || 0) + 1
    const previous = state.event_log?.length ? state.event_log[state.event_log.length - 1].event_id : null
    return {
      event_id: input.event_id || `evt-${String(seq).padStart(6, '0')}`,
      case_id: caseId,
      event_type: input.event_type,
      timestamp: input.timestamp || this._now(),
      actor: input.actor || 'unknown',
      payload,
      payload_refs: Array.isArray(input.payload_refs) ? input.payload_refs : [],
      previous_event_id: input.previous_event_id ?? previous,
      affected_artifacts: [],
      resulting_version: null,
      processing_status: 'pending',
      ...(redacted.length ? { redacted_fields: redacted } : {}),
    }
  }

  _evalGuard(name, state, event) {
    const p = event.payload || {}
    const checks = { ...(state.checks || {}), ...(p.checks && typeof p.checks === 'object' ? p.checks : {}) }
    const latestGate = (id) => [...(state.gate_results || [])].reverse().find((g) => g.gate_id === id)
    switch (name) {
      case 'case_id_assigned': return { ok: Boolean(state.case_id && CASE_ID_RE.test(state.case_id)), reason: 'case_id 未分配' }
      case 'required_sources_checked': return { ok: checks.required_sources_checked === true, reason: 'required_sources_checked 未确认' }
      case 'critical_files_readable': return { ok: checks.critical_files_readable === true, reason: '关键文件可读性未确认' }
      case 'blocking_finding_exists': {
        const fromState = (state.unresolved_risks || []).some((r) => r.blocking === true && r.status !== 'resolved')
        const fromPayload = Array.isArray(p.unresolved_risks) && p.unresolved_risks.some((r) => r && typeof r === 'object' && (r.blocking === true || ['P0', 'P1'].includes(r.severity)))
        const fromFinding = Boolean(p.finding && ['P0', 'P1'].includes(p.finding.severity))
        return { ok: fromState || fromPayload || fromFinding, reason: '缺少 blocking 发现（P0/P1 或 blocking=true）' }
      }
      case 'blocked_from_state_is_INGESTING': return { ok: state.blocked_from_state === 'INGESTING', reason: `blocked_from_state=${state.blocked_from_state}，不允许恢复到 INGESTING` }
      case 'blocked_from_state_is_ANALYZING': return { ok: state.blocked_from_state === 'ANALYZING', reason: `blocked_from_state=${state.blocked_from_state}，不允许恢复到 ANALYZING` }
      case 'blocking_findings_rechecked': return { ok: p.rechecked === true, reason: '阻塞项尚未重新核验 (payload.rechecked !== true)' }
      case 'source_snapshot_locked': return { ok: checks.source_snapshot_locked === true, reason: 'source_snapshot_locked 未确认' }
      case 'required_analysis_outputs_present': {
        const missing = ['objection_matrix', 'feature_mapping', 'legal_baseline_record', 'engineering_findings', 'evidence_cards']
          .filter((type) => !(state.artifacts || []).some((a) => a.artifact_type === type && a.status === 'ACTIVE'))
        return { ok: checks.required_analysis_outputs_present === true && missing.length === 0, reason: `必需分析产物缺失: ${missing.join(',') || 'flag'}` }
      }
      case 'critical_claims_traceable': return { ok: checks.critical_claims_traceable === true, reason: 'critical_claims_traceable 未确认' }
      case 'strategy_and_risks_present': return { ok: Boolean(state.strategy) && Array.isArray(state.strategy.risks) && state.strategy.risks.length > 0, reason: '策略或残余风险未提交' }
      case 'new_analysis_scope_declared': return { ok: Boolean(p.scope), reason: '未声明新的分析范围 (payload.scope)' }
      case 'approval_matches_strategy_claim_and_evidence_versions': {
        const a = state.approval
        const v = state.versions || {}
        const strategyActive = Boolean(state.strategy && state.strategy.status === 'ACTIVE')
        const ok = Boolean(strategyActive && a && a.status === 'ACTIVE' && a.strategy_version && a.claim_set_version && a.evidence_snapshot_version &&
          a.strategy_version === v.strategy_version && a.claim_set_version === v.claim_set_version && a.evidence_snapshot_version === v.evidence_snapshot_version)
        return { ok, reason: ok ? '' : `策略确认缺失、已失效或与当前 strategy/claim/evidence 版本不一致${strategyActive ? '' : '（策略未处于 ACTIVE）'}` }
      }
      case 'draft_artifacts_versioned': {
        const drafts = state.drafts || []
        return { ok: drafts.length > 0 && drafts.every((d) => Boolean(d.version_id)), reason: '草稿未版本化' }
      }
      case 'finding_has_severity_and_remediation_route': return { ok: Boolean(p.finding && p.finding.severity && p.finding.route), reason: 'finding 缺少 severity 或 route' }
      case 'analysis_dependencies_invalidated': return { ok: checks.analysis_dependencies_invalidated === true || (state.artifacts || []).some((a) => a.status === 'STALE' && (a.layer === 'analysis' || a.layer === 'evidence')), reason: '分析依赖未失效' }
      case 'draft_dependencies_invalidated': return { ok: checks.draft_dependencies_invalidated === true || (state.artifacts || []).some((a) => a.status === 'STALE' && a.layer === 'draft'), reason: '草稿依赖未失效' }
      case 'remediation_recorded': return { ok: Boolean(p.remediation) || checks.remediation_recorded === true, reason: '未记录修复动作' }
      case 'g1_to_g6_passed': {
        const bad = []
        for (const id of GATE_IDS) {
          const g = latestGate(id)
          if (!g) { bad.push(`${id}:missing`); continue }
          if (g.status === 'PASS') {
            if (!g.checked_items?.length || !g.evidence_refs?.length) bad.push(`${id}:incomplete`)
            if ((g.findings || []).some((f) => ['P0', 'P1'].includes(f.severity) && f.status !== 'resolved')) bad.push(`${id}:open-finding`)
            continue
          }
          if (g.status === 'WAIVED') {
            if (g.waiver && g.waiver.authorized_by && g.waiver.reason && g.waiver.residual_risk && !(g.waived_items || []).some((it) => NON_WAIVABLE_ITEMS.includes(it))) continue
            bad.push(`${id}:invalid-waiver`); continue
          }
          bad.push(`${id}:${g.status}`)
        }
        return { ok: bad.length === 0, reason: bad.length ? `闸门未全部通过: ${bad.join(', ')}` : '' }
      }
      case 'no_unresolved_p0_p1': {
        const open = (state.unresolved_risks || []).filter((r) => ['P0', 'P1'].includes(r.severity) && r.status !== 'resolved')
        return { ok: open.length === 0, reason: `存在未解决 P0/P1 风险: ${open.map((r) => r.id).join(',')}` }
      }
      case 'artifact_versions_consistent': {
        const staleArtifacts = currentStaleArtifactIds(state)
        const staleGates = currentStaleGateIds(state)
        const ok = staleArtifacts.length === 0 && staleGates.length === 0 && checks.delivery_versions_consistent !== false
        return { ok, reason: ok ? '' : `交付版本不一致或存在 STALE 产物: artifacts=${staleArtifacts.join(',') || '-'} gates=${staleGates.join(',') || '-'}` }
      }
      case 'delivery_manifest_created': return { ok: Boolean((state.delivery_manifest && state.delivery_manifest.artifacts?.length) || (p.manifest && Array.isArray(p.manifest.artifacts) && p.manifest.artifacts.length > 0)), reason: '交付清单未生成' }
      case 'archive_manifest_created': return { ok: Boolean(state.archive_manifest || p.manifest), reason: '归档清单未生成' }
      default: return { ok: false, reason: `未知守卫: ${name}` }
    }
  }

  _validateEvent(state, event) {
    if (!this.eventTypes.has(event.event_type)) throw new OaError('UNKNOWN_EVENT', `未知事件类型: ${event.event_type}`)
    const candidates = this.transitions.filter((t) => t.event === event.event_type)
    const fromCandidates = candidates.filter((t) => t.from === state.current_state)
    if (candidates.length > 0 && fromCandidates.length === 0) {
      throw new OaError('INVALID_TRANSITION', `当前状态 ${state.current_state} 不允许事件 ${event.event_type}`, { from: state.current_state, event: event.event_type, allowed_from: candidates.map((t) => t.from) })
    }
    let transition = null
    if (fromCandidates.length > 0) {
      const attempts = fromCandidates.map((t) => ({
        t,
        failed: t.guards.map((g) => ({ guard: g, ...this._evalGuard(g, state, event) })).filter((r) => !r.ok),
      }))
      const passing = attempts.find((a) => a.failed.length === 0)
      if (passing) transition = passing.t
      else {
        const detail = attempts.map((a) => `${a.t.from}->${a.t.to}: ${a.failed.map((f) => `${f.guard}(${f.reason})`).join('; ')}`).join(' | ')
        throw new OaError('GUARD_FAILED', `转换 ${event.event_type} 守卫未通过: ${detail}`, { event: event.event_type, failed: attempts.map((a) => ({ transition: `${a.t.from}->${a.t.to}`, failed: a.failed })) })
      }
    }
    return transition || null
  }

  _invalidationRoots(state, event) {
    const p = event.payload || {}
    const type = event.event_type
    const roots = new Set()
    const addTypes = (types) => { for (const a of state.artifacts || []) if (a.status === 'ACTIVE' && types.includes(a.artifact_type)) roots.add(a.artifact_id) }
    const addIds = (ids) => { for (const id of ids || []) if (id) roots.add(id) }
    switch (type) {
      case 'SOURCE_REPLACED':
      case 'SOURCE_REMOVED': {
        addTypes(['source_parse'])
        const sourceId = p.source_file_id || (p.source && p.source.source_file_id) || null
        if (sourceId) {
          addIds([sourceId])
          for (const a of state.artifacts || []) if (a.status === 'ACTIVE' && a.artifact_type === 'source_file' && (a.artifact_id === sourceId || a.source_file_id === sourceId)) roots.add(a.artifact_id)
        }
        break
      }
      case 'OA_UPDATED': addTypes(['oa_analysis', 'objection_matrix']); addIds([p.artifact_id]); break
      case 'REFERENCE_UPDATED': addTypes(['feature_mapping', 'prior_art_assessment', 'technical_inspiration']); addIds([p.artifact_id]); break
      case 'CLAIM_AMENDED': addTypes(['claim_diff', 'claim_graph', 'amendment_basis', 'clarity_analysis', 'support_analysis']); addIds([p.artifact_id]); break
      case 'LAW_BASELINE_UPDATED': addTypes(['legal_baseline_record', 'legal_judgment', 'deadline_check', 'legal_baseline']); addIds([p.artifact_id]); break
      case 'EVIDENCE_REVOKED': addTypes(['evidence_unit']); addIds([...(p.evidence_ids || []), p.artifact_id]); break
      case 'STRATEGY_CHANGED': addTypes(['strategy', 'response_draft', 'claim_clean', 'claim_markup', 'validation_report', 'gate_result']); addIds([p.artifact_id]); break
      default: break
    }
    // only ACTIVE artifacts can be roots
    return roots
  }

  _propagateInvalidation(state, roots, reason, skip = null) {
    const invalidated = new Set()
    const active = (state.artifacts || []).filter((a) => a.status === 'ACTIVE')
    const isSkipped = (a) => Boolean(skip && a.artifact_id === skip.artifact_id && a.version_id === skip.version_id)
    for (const a of active) if (roots.has(a.artifact_id) && !isSkipped(a)) invalidated.add(a.artifact_id)
    if (skip) invalidated.add(skip.artifact_id)
    let changed = true
    while (changed) {
      changed = false
      for (const a of active) {
        if (invalidated.has(a.artifact_id) || isSkipped(a)) continue
        const deps = [...(a.dependency_refs || []), ...(a.input_refs || [])].map(refId)
        if (deps.some((d) => invalidated.has(d))) { invalidated.add(a.artifact_id); changed = true }
      }
    }
    if (invalidated.size === 0) return { invalidated: [], gates_stale: [], tasks_stale: [] }
    const now = this._now()
    for (const a of state.artifacts) {
      if (a.status === 'ACTIVE' && invalidated.has(a.artifact_id) && !isSkipped(a)) {
        a.status = 'STALE'; a.stale_since = now; a.stale_reason = reason
      }
    }
    const gatesStale = []
    for (const g of state.gate_results || []) {
      if (g.status === 'STALE') continue
      const refs = [...(g.refs || []), g.artifact_version].filter(Boolean).map(refId)
      if (refs.some((r) => invalidated.has(r))) { g.previous_status = g.status; g.status = 'STALE'; g.stale_reason = reason; gatesStale.push(g.gate_id) }
    }
    const tasksStale = []
    for (const t of state.tasks || []) {
      if (['SUCCEEDED', 'RUNNING', 'PENDING'].includes(t.status)) {
        const refs = [...(t.dependency_refs || []), ...(t.output_refs || [])].map(refId)
        if (refs.some((r) => invalidated.has(r))) { t.status = 'STALE'; t.invalidated_by = [...new Set([...(t.invalidated_by || []), ...invalidated])]; tasksStale.push(t.task_id) }
      }
    }
    // strategy view: if strategy artifact stale, mark state.strategy stale flag
    if (state.strategy && invalidated.has(state.strategy.artifact_id)) state.strategy = { ...state.strategy, status: 'STALE' }
    return { invalidated: [...invalidated], gates_stale: gatesStale, tasks_stale: tasksStale }
  }

  _refreshApproval(state) {
    const a = state.approval
    if (!a || a.status !== 'ACTIVE') return false
    const v = state.versions || {}
    const mismatched = []
    if (a.strategy_version !== v.strategy_version) mismatched.push('strategy_version')
    if (a.claim_set_version !== v.claim_set_version) mismatched.push('claim_set_version')
    if (a.evidence_snapshot_version !== v.evidence_snapshot_version) mismatched.push('evidence_snapshot_version')
    if (mismatched.length === 0) return false
    const invalidated = { ...a, status: 'INVALIDATED', invalidated_at: this._now(), invalidated_reason: mismatched, current_versions: { ...v } }
    state.user_decisions.push({ decision: 'APPROVAL_INVALIDATED', ...invalidated })
    state.approval = invalidated
    return true
  }

  _applyEventToState(next, event, transition) {
    const p = event.payload || {}
    const type = event.event_type
    if (p.checks && typeof p.checks === 'object') Object.assign(next.checks, p.checks)
    if (transition) {
      if (transition.to === 'BLOCKED') next.blocked_from_state = next.current_state
      else if (next.current_state === 'BLOCKED') next.blocked_from_state = null
      next.current_state = transition.to
    }
    // source registry
    if (type === 'SOURCE_ADDED' || type === 'SOURCE_REPLACED') {
      const src = p.source
      if (src && src.source_file_id) {
        const existing = (next.source_files || []).find((s) => s.source_file_id === src.source_file_id)
        const record = { ...src, received_at: event.timestamp, status: type === 'SOURCE_REPLACED' ? 'REPLACED' : 'ADDED' }
        if (existing) Object.assign(existing, record, { supersedes_id: existing.version_id })
        else next.source_files.push(record)
      }
    }
    if (type === 'SOURCE_REMOVED' && p.source_file_id) {
      const existing = (next.source_files || []).find((s) => s.source_file_id === p.source_file_id)
      if (existing) existing.status = 'REMOVED'
    }
    // version bumps
    if (type === 'CLAIM_AMENDED') {
      next.versions.claim_set_version = p.claim_set_version || bumpVersion(next.versions.claim_set_version, 'claim_set')
    }
    if (type === 'STRATEGY_CHANGED') {
      next.versions.strategy_version = p.strategy_version || bumpVersion(next.versions.strategy_version, 'strategy')
      if (p.strategy && typeof p.strategy === 'object') next.strategy = { ...p.strategy, status: 'ACTIVE' }
    }
    if (['SOURCE_ADDED', 'SOURCE_REPLACED', 'SOURCE_REMOVED', 'EVIDENCE_REVOKED'].includes(type)) {
      next.versions.evidence_snapshot_version = p.evidence_snapshot_version || bumpVersion(next.versions.evidence_snapshot_version, 'evidence')
    }
    if (type === 'LAW_BASELINE_UPDATED') {
      const from = next.legal_baseline_id
      next.legal_baseline_id = p.legal_baseline_id ?? next.legal_baseline_id
      next.law_diff_reports = next.law_diff_reports || []
      next.law_diff_reports.push({ from, to: next.legal_baseline_id, changed_at: event.timestamp, event_id: event.event_id, summary: p.diff_summary || null })
    }
    if (type === 'GATE_FAILED' && p.finding) {
      next.unresolved_risks = next.unresolved_risks || []
      next.unresolved_risks.push({
        id: p.finding.id || `finding-${event.event_id}`, severity: p.finding.severity || 'P2',
        description: p.finding.description || 'gate finding', status: 'open',
        blocking: ['P0', 'P1'].includes(p.finding.severity), gate_id: p.gate_id || null, timestamp: event.timestamp,
      })
    }
    if (type === 'EVIDENCE_REVOKED') {
      next.unresolved_risks = next.unresolved_risks || []
      next.unresolved_risks.push({ id: `evidence-revoked-${event.event_id}`, severity: 'P1', description: `证据已撤回: ${(p.evidence_ids || []).join(',') || p.artifact_id || 'unknown'}`, status: 'open', blocking: true, timestamp: event.timestamp })
    }
    if (type === 'DRAFT_RENDERED' && Array.isArray(p.drafts)) next.drafts = p.drafts
    if (type === 'DELIVERY_CREATED' && p.manifest) next.delivery_manifest = p.manifest
    if (type === 'CASE_ARCHIVED' && p.manifest) next.archive_manifest = p.manifest
    if (Array.isArray(p.unresolved_risks)) {
      next.unresolved_risks = next.unresolved_risks || []
      for (const r of p.unresolved_risks) {
        if (r && typeof r === 'object') next.unresolved_risks.push({ status: 'open', ...r, blocking: r.blocking === true || ['P0', 'P1'].includes(r.severity) })
      }
    }
    // invalidation
    const roots = this._invalidationRoots(next, event)
    const invalidation = roots.size ? this._propagateInvalidation(next, roots, `${type}:${event.event_id}`) : { invalidated: [], gates_stale: [], tasks_stale: [] }
    if (type === 'LAW_BASELINE_UPDATED' && next.law_diff_reports?.length) {
      next.law_diff_reports[next.law_diff_reports.length - 1].affected_artifacts = invalidation.invalidated
    }
    const approvalInvalidated = this._refreshApproval(next)
    event.affected_artifacts = invalidation.invalidated
    event.resulting_version = `v${next.revision + 1}`
    return { invalidation, approvalInvalidated }
  }

  async applyEvent(caseId, input, options = {}) {
    const caseDir = this._caseDir(caseId)
    if (!(await this._exists(caseDir))) throw new OaError('CASE_NOT_FOUND', `案件不存在: ${caseId}`)
    const release = await this._acquireLock(caseDir)
    try {
      const state = await this._loadValidState(caseDir, caseId)
      if (options.expectedRevision !== undefined && state.revision !== options.expectedRevision) {
        await this._appendAudit(caseDir, { action: 'EVENT_REJECTED', actor: (input && input.actor) || 'unknown', timestamp: this._now(), case_id: caseId, event_type: (input && input.event_type) || null, error_code: 'REVISION_CONFLICT', expected_revision: options.expectedRevision, actual_revision: state.revision })
        throw new OaError('REVISION_CONFLICT', `版本冲突: 期望 revision=${options.expectedRevision}，当前 ${state.revision}`, { expected: options.expectedRevision, actual: state.revision })
      }
      const event = this._normalizeEvent(state, caseId, input)
      const logFile = path.join(caseDir, 'event-log.jsonl')
      let transition
      try {
        transition = this._validateEvent(state, event)
      } catch (error) {
        const failedEvent = { ...event, processing_status: 'failed', error_code: error.code || 'ERROR', failure_reason: error.message }
        await appendLine(logFile, JSON.stringify(failedEvent))
        await this._appendAudit(caseDir, { action: 'EVENT_REJECTED', actor: event.actor, timestamp: event.timestamp, case_id: caseId, event_id: event.event_id, event_type: event.event_type, error_code: error.code || 'ERROR', reason: error.message, from_state: state.current_state })
        throw error
      }
      // write-ahead: pending event is durable before state mutation
      await appendLine(logFile, JSON.stringify(event))
      this._stage('after-log-append', { eventId: event.event_id })
      const next = clone(state)
      this._applyEventToState(next, event, transition)
      next.revision = state.revision + 1
      next.active_version = `v${next.revision}`
      next.event_seq = state.event_seq + 1
      next.updated_at = event.timestamp
      next.event_log.push({ event_id: event.event_id, event_type: event.event_type, timestamp: event.timestamp, actor: event.actor, resulting_version: next.active_version, processing_status: 'processed' })
      event.resulting_version = next.active_version
      event.processing_status = 'processed'
      await this._commitSnapshot(caseDir, next, event.event_id, 'event')
      await this._appendAudit(caseDir, { action: 'EVENT_APPLIED', actor: event.actor, timestamp: event.timestamp, case_id: caseId, event_id: event.event_id, event_type: event.event_type, resulting_version: next.active_version, affected_artifacts: event.affected_artifacts, redacted_fields: event.redacted_fields || [] })
      return { state: next, event }
    } finally { await release() }
  }

  // ---------------------------------------------------------------- artifacts

  async putArtifact(caseId, artifact, options = {}) {
    const caseDir = this._caseDir(caseId)
    if (!(await this._exists(caseDir))) throw new OaError('CASE_NOT_FOUND', `案件不存在: ${caseId}`)
    if (!artifact || typeof artifact !== 'object') throw new OaError('BAD_INPUT', 'artifact 必须是对象')
    if (artifact.case_id !== undefined && artifact.case_id !== caseId) throw new OaError('CROSS_CASE_REF', 'artifact.case_id 与目标案件不一致，拒绝')
    if (!ARTIFACT_ID_RE.test(String(artifact.artifact_id || ''))) throw new OaError('BAD_INPUT', 'artifact_id 非法')
    if (!artifact.artifact_type) throw new OaError('BAD_INPUT', 'artifact_type 必填')
    if (!VERSION_ID_RE.test(String(artifact.version_id || ''))) throw new OaError('BAD_INPUT', 'version_id 非法')
    if (!artifact.created_by) throw new OaError('BAD_INPUT', 'created_by 必填')
    const refs = [...(artifact.input_refs || []), ...(artifact.dependency_refs || [])]
    for (const ref of refs) {
      const text = String(ref)
      if (text.includes('/') || text.includes('\\') || text.startsWith('..')) throw new OaError('CROSS_CASE_REF', `引用非法（疑似跨案路径）: ${text}`)
      const prefix = text.includes(':') ? text.split(':')[0] : null
      if (prefix && prefix !== caseId) throw new OaError('CROSS_CASE_REF', `引用指向其他案件: ${text}`)
    }
    const release = await this._acquireLock(caseDir)
    try {
      const state = await this._loadValidState(caseDir, caseId)
      if (state.current_state === 'ARCHIVED') throw new OaError('CASE_ARCHIVED', '案件已归档，拒绝写入')
      const id = artifact.artifact_id
      const versionId = artifact.version_id
      const contentText = JSON.stringify(artifact.content ?? null, null, 2)
      const hash = sha256(contentText)
      const existingSameVersion = state.artifacts.find((a) => a.artifact_id === id && a.version_id === versionId)
      if (existingSameVersion) {
        if (existingSameVersion.sha256 !== hash) throw new OaError('VERSION_CONFLICT', `同一 artifact 版本已存在且内容不同，禁止覆盖: ${id}@${versionId}`)
        return { ...existingSameVersion, idempotent: true }
      }
      const contentRel = `artifacts/${id}/${versionId}.json`
      const contentAbs = path.join(caseDir, contentRel)
      await writeAtomic(contentAbs, contentText, 'artifact-tmp', this)
      const now = this._now()
      const layer = artifact.layer || LAYER_BY_TYPE[artifact.artifact_type] || 'analysis'
      for (const a of state.artifacts) {
        if (a.artifact_id === id && a.status === 'ACTIVE') { a.status = 'SUPERSEDED'; a.superseded_by = versionId; a.superseded_at = now }
      }
      const meta = {
        artifact_id: id, artifact_type: artifact.artifact_type, version_id: versionId, layer, status: 'ACTIVE',
        created_at: now, created_by: artifact.created_by, input_refs: artifact.input_refs || [], dependency_refs: artifact.dependency_refs || [],
        sha256: hash, content_ref: contentRel, case_id: caseId,
        ...(artifact.risks ? { risks: artifact.risks } : {}),
        ...(artifact.source_file_id ? { source_file_id: artifact.source_file_id } : {}),
        ...(artifact.evidence_id ? { evidence_id: artifact.evidence_id } : {}),
        ...(artifact.claims ? { claims: artifact.claims } : {}),
      }
      state.artifacts.push(meta)
      // new version invalidates existing descendants of this artifact id
      const invalidation = this._propagateInvalidation(state, new Set([id]), `NEW_VERSION:${id}@${versionId}`, { artifact_id: id, version_id: versionId })
      // views
      if (artifact.artifact_type === 'strategy') {
        state.strategy = { artifact_id: id, version_id: versionId, risks: artifact.risks || [], status: 'ACTIVE' }
        state.versions.strategy_version = versionId
      }
      if (CLAIM_SET_TYPES.includes(artifact.artifact_type)) state.versions.claim_set_version = versionId
      if (artifact.artifact_type === 'evidence_snapshot' || artifact.artifact_type === 'evidence_unit') state.versions.evidence_snapshot_version = versionId
      if (ANALYSIS_TYPES.includes(artifact.artifact_type)) state.analysis_results.push({ artifact_id: id, artifact_type: artifact.artifact_type, version_id: versionId, status: 'ACTIVE' })
      if (artifact.artifact_type === 'evidence_unit') {
        state.evidence_registry.push({ evidence_id: artifact.evidence_id || id, artifact_id: id, version_id: versionId, verification_status: artifact.verification_status || artifact.content?.verification_status || 'pending', status: 'ACTIVE' })
      }
      if (DRAFT_TYPES.includes(artifact.artifact_type)) {
        for (const d of state.drafts) if (d.artifact_id === id && d.status === 'ACTIVE') d.status = 'SUPERSEDED'
        state.drafts.push({ artifact_id: id, version_id: versionId, artifact_type: artifact.artifact_type, status: 'ACTIVE' })
      }
      const approvalInvalidated = this._refreshApproval(state)
      state.revision += 1
      state.active_version = `v${state.revision}`
      state.updated_at = now
      await this._commitSnapshot(caseDir, state, null, 'artifact')
      await this._appendAudit(caseDir, { action: 'ARTIFACT_WRITTEN', actor: artifact.created_by, timestamp: now, case_id: caseId, artifact_id: id, artifact_type: artifact.artifact_type, version_id: versionId, sha256: hash, invalidated: invalidation.invalidated, approval_invalidated: approvalInvalidated })
      return { ...meta, invalidated: invalidation.invalidated, approval_invalidated: approvalInvalidated }
    } finally { await release() }
  }

  async getArtifact(caseId, artifactId, versionId) {
    const caseDir = this._caseDir(caseId)
    const state = await this.loadCase(caseId)
    const candidates = state.artifacts.filter((a) => a.artifact_id === artifactId && (!versionId || a.version_id === versionId))
    const meta = versionId ? candidates[0] : [...candidates].reverse().find((a) => a.status === 'ACTIVE')
    if (!meta) throw new OaError('ARTIFACT_NOT_FOUND', `产物不存在: ${artifactId}${versionId ? '@' + versionId : ''}`)
    const content = JSON.parse(await fsp.readFile(resolveInside(caseDir, meta.content_ref, 'content_ref'), 'utf8'))
    return { meta, content }
  }

  // ---------------------------------------------------------------- approval

  async approveStrategy(caseId, approval) {
    const caseDir = this._caseDir(caseId)
    if (!(await this._exists(caseDir))) throw new OaError('CASE_NOT_FOUND', `案件不存在: ${caseId}`)
    if (!approval || !approval.approved_by) throw new OaError('BAD_INPUT', 'approval.approved_by 必填')
    const release = await this._acquireLock(caseDir)
    try {
      const state = await this._loadValidState(caseDir, caseId)
      if (state.current_state === 'ARCHIVED') throw new OaError('CASE_ARCHIVED', '案件已归档，拒绝写入')
      if (!state.strategy || state.strategy.status !== 'ACTIVE') throw new OaError('APPROVAL_STRATEGY_STALE', '当前策略不存在或已 STALE，须先重新提交策略再确认')
      const v = state.versions || {}
      const bind = {
        strategy_version: approval.strategy_version ?? v.strategy_version,
        claim_set_version: approval.claim_set_version ?? v.claim_set_version,
        evidence_snapshot_version: approval.evidence_snapshot_version ?? v.evidence_snapshot_version,
      }
      for (const key of ['strategy_version', 'claim_set_version', 'evidence_snapshot_version']) {
        if (!bind[key]) throw new OaError('APPROVAL_VERSION_MISSING', `确认绑定缺少 ${key}`)
        if (bind[key] !== v[key]) throw new OaError('APPROVAL_VERSION_MISMATCH', `确认绑定的 ${key}=${bind[key]} 与当前活动版本 ${v[key]} 不一致，拒绝记录`, { key, bound: bind[key], current: v[key] })
      }
      const now = this._now()
      const next = clone(state)
      next.approval = {
        status: 'ACTIVE', approved_by: approval.approved_by, approved_at: approval.approved_at || now,
        scope: approval.scope || null, ...bind, case_id: caseId,
      }
      next.user_decisions.push({ decision: 'APPROVAL_RECORDED', ...next.approval })
      next.revision += 1
      next.active_version = `v${next.revision}`
      next.updated_at = now
      await this._commitSnapshot(caseDir, next, null, 'approval')
      await this._appendAudit(caseDir, { action: 'APPROVAL_RECORDED', actor: approval.approved_by, timestamp: now, case_id: caseId, ...bind, scope: approval.scope || null })
      return next
    } finally { await release() }
  }

  // ---------------------------------------------------------------- gates

  _gateRefs(state, refs) {
    const out = []
    for (const ref of refs || []) {
      const text = String(ref)
      const at = text.indexOf('@')
      const id = at >= 0 ? text.slice(0, at) : text
      const version = at >= 0 ? text.slice(at + 1) : null
      const candidates = (state.artifacts || []).filter((a) => a.artifact_id === id && (!version || a.version_id === version))
      const meta = (version ? candidates[0] : [...candidates].reverse().find((a) => a.status === 'ACTIVE')) || candidates.at(-1) || null
      out.push({ ref: text, id, version, meta })
    }
    return out
  }

  async _readArtifactContent(caseDir, meta) {
    if (!meta || !meta.content_ref) return null
    try { return JSON.parse(await fsp.readFile(resolveInside(caseDir, meta.content_ref, 'content_ref'), 'utf8')) } catch { return null }
  }

  // Gate-specific substance checks. Shape rules live in recordGate; this method
  // blocks a PASS whose referenced artifacts do not actually support the gate
  // (unreadable source, revoked/unverified evidence, unverified legal baseline
  // or amendment basis, effect-without-data engineering claims, broken claim
  // graph / open P0-P1 independent review findings, stale or mismatched versions).
  async _validateGateSubstance(caseDir, state, gate) {
    if (gate.status !== 'PASS') return
    const fail = (rule, message) => { throw new OaError('GATE_RULE', `${gate.gate_id} PASS 被拒绝: ${message}`, { gate_id: gate.gate_id, rule }) }
    const refs = this._gateRefs(state, gate.evidence_refs)
    const resolved = refs.filter((r) => r.meta)
    for (const r of resolved) if (r.meta.status !== 'ACTIVE') fail('inactive_ref', `证据引用 ${r.ref} 指向非 ACTIVE 产物 (${r.meta.status})`)
    const activeArtifacts = (state.artifacts || []).filter((a) => a.status === 'ACTIVE')
    const readActive = async (type) => {
      const out = []
      for (const meta of activeArtifacts.filter((a) => a.artifact_type === type)) out.push({ meta, content: await this._readArtifactContent(caseDir, meta) })
      return out
    }
    const refTypes = new Set(resolved.map((r) => r.meta.artifact_type))
    const openRisks = (state.unresolved_risks || []).filter((r) => r && r.status !== 'resolved' && (r.blocking === true || ['P0', 'P1'].includes(r.severity)))
    if (openRisks.length) fail('open_blocking_risk', `存在未解决的 P0/P1 风险: ${openRisks.map((r) => r.id || r.description).join(',')}`)
    const checkAmendmentBasis = async () => {
      for (const abm of await readActive('amendment_basis_matrix')) {
        const entries = abm.content?.entries
        if (!Array.isArray(entries) || entries.length === 0) fail('amendment_basis_incomplete', `修改依据矩阵 ${abm.meta.artifact_id} 无 entries`)
        entries.forEach((e, i) => {
          if (!plainObj(e) || !nonEmptyStr(e.original_basis) || !nonEmptyStr(e.derivation_chain)) fail('amendment_basis_incomplete', `修改依据矩阵 ${abm.meta.artifact_id} entries[${i}] 缺少 original_basis/derivation_chain`)
          if (e.verification_status !== 'verified') fail('amendment_basis_unverified', `修改依据矩阵 ${abm.meta.artifact_id} entries[${i}] verification_status=${e.verification_status} 未核验`)
        })
      }
    }
    switch (gate.gate_id) {
      case 'G1': {
        if (state.checks?.critical_files_readable !== true) fail('critical_files_readable', '关键文件可读性未确认 (checks.critical_files_readable !== true)')
        if (!GATE_EVIDENCE_TYPES.G1.some((t) => refTypes.has(t))) fail('source_ref_missing', 'evidence_refs 必须包含 ACTIVE 的原始文件/解析产物 (source_file/source_parse)')
        break
      }
      case 'G2': {
        if (!GATE_EVIDENCE_TYPES.G2.some((t) => refTypes.has(t))) fail('evidence_ref_missing', 'evidence_refs 必须包含 ACTIVE 的证据产物 (evidence_unit/evidence_cards/evidence_snapshot)')
        for (const r of resolved.filter((x) => GATE_EVIDENCE_TYPES.G2.includes(x.meta.artifact_type))) {
          const content = await this._readArtifactContent(caseDir, r.meta)
          if (content && content.revoked === true) fail('evidence_revoked', `证据 ${r.ref} 已撤回`)
          if (content && content.verification_status && content.verification_status !== 'verified') fail('evidence_unverified', `证据 ${r.ref} verification_status=${content.verification_status}，未核验`)
          if (r.meta.artifact_type === 'evidence_unit') {
            const reg = (state.evidence_registry || []).find((e) => e.artifact_id === r.id && e.version_id === r.meta.version_id)
            if (!reg || reg.verification_status !== 'verified') fail('evidence_unverified', `证据 ${r.ref} 未核验 (verification_status=${reg ? reg.verification_status : 'missing'})`)
          }
        }
        break
      }
      case 'G3': {
        const baselines = await readActive('legal_baseline_record')
        if (baselines.length === 0) fail('legal_baseline_missing', '缺少 ACTIVE 的 legal_baseline_record')
        for (const b of baselines) {
          if (!plainObj(b.content) || b.content.source_verified !== true) fail('legal_baseline_unverified', `法律基准 ${b.meta.artifact_id} source_verified !== true`)
          for (const k of ['jurisdiction', 'procedure', 'legal_instrument', 'version', 'effective_date']) if (!nonEmptyStr(b.content?.[k])) fail('legal_baseline_incomplete', `法律基准 ${b.meta.artifact_id} 缺少 ${k}`)
        }
        if (!refTypes.has('legal_baseline_record')) fail('legal_baseline_ref_missing', 'evidence_refs 必须引用 ACTIVE 的 legal_baseline_record')
        await checkAmendmentBasis()
        break
      }
      case 'G4': {
        const engs = await readActive('engineering_findings')
        if (engs.length === 0) fail('engineering_missing', '缺少 ACTIVE 的 engineering_findings')
        if (!refTypes.has('engineering_findings')) fail('engineering_ref_missing', 'evidence_refs 必须引用 ACTIVE 的 engineering_findings')
        for (const eng of engs) {
          const findings = eng.content?.findings
          if (!Array.isArray(findings) || findings.length === 0) fail('engineering_incomplete', `engineering_findings ${eng.meta.artifact_id} 无 findings`)
          findings.forEach((f, i) => {
            if (!plainObj(f) || !nonEmptyStr(f.id) || !nonEmptyStr(f.basis)) fail('engineering_incomplete', `engineering_findings ${eng.meta.artifact_id} findings[${i}] 缺少 id/basis`)
            if (!ENGINEERING_DISCLOSURE_LEVELS.includes(f.disclosure_level)) fail('disclosure_level_invalid', `findings[${i}] disclosure_level=${f.disclosure_level} 非法`)
            const claimsVerified = f.claimed_effect_verified === true || f.verified_effect === true
            const hasData = nonEmptyStr(f.test_data) || nonEmptyStr(f.experimental_basis) || nonEmptyStr(f.test_report) || (Array.isArray(f.test_data) && f.test_data.length > 0)
            if (claimsVerified && !hasData) fail('effect_without_data', `findings[${i}] 把设计目的/推断写成已验证效果但无试验数据 (test_data/experimental_basis)`)
            if (['engineering_inference', 'hypothesis'].includes(f.disclosure_level) && claimsVerified) fail('effect_without_data', `findings[${i}] disclosure_level=${f.disclosure_level} 却声称已验证效果`)
            if (f.extrapolated_to_system === true && !nonEmptyStr(f.system_validation) && !nonEmptyStr(f.system_test_data)) fail('extrapolation_without_data', `findings[${i}] 将元件参数外推到整机但无整机验证依据`)
          })
        }
        break
      }
      case 'G5': {
        const diffs = await readActive('claim_diff')
        const graphs = await readActive('claim_graph')
        if (diffs.length === 0) fail('claim_diff_missing', '缺少 ACTIVE 的 claim_diff')
        if (graphs.length === 0) fail('claim_graph_missing', '缺少 ACTIVE 的 claim_graph')
        if (!refTypes.has('claim_diff')) fail('claim_diff_ref_missing', 'evidence_refs 必须引用 ACTIVE 的 claim_diff')
        if (!refTypes.has('claim_graph')) fail('claim_graph_ref_missing', 'evidence_refs 必须引用 ACTIVE 的 claim_graph')
        for (const d of diffs) {
          const claims = d.content?.claims
          if (!Array.isArray(claims) || claims.length === 0) fail('claim_diff_incomplete', `claim_diff ${d.meta.artifact_id} 无 claims`)
          claims.forEach((x, i) => {
            if (!plainObj(x) || !nonEmptyStr(x.claim_id) || !nonEmptyStr(x.before) || !nonEmptyStr(x.after) || !Array.isArray(x.changes)) fail('claim_diff_incomplete', `claim_diff ${d.meta.artifact_id} claims[${i}] 字段不完整`)
          })
        }
        for (const g of graphs) {
          const nodes = g.content?.nodes
          const edges = Array.isArray(g.content?.edges) ? g.content.edges : []
          if (!Array.isArray(nodes) || nodes.length === 0) fail('claim_graph_incomplete', `claim_graph ${g.meta.artifact_id} 无 nodes`)
          const ids = new Set(nodes.filter((n) => plainObj(n) && nonEmptyStr(n.claim_id)).map((n) => n.claim_id))
          if (ids.size !== nodes.length) fail('claim_graph_incomplete', `claim_graph ${g.meta.artifact_id} 存在重复或缺失 claim_id`)
          const adj = new Map()
          for (const e of edges) {
            if (!plainObj(e) || !ids.has(e.from) || !ids.has(e.to)) fail('claim_graph_dangling', `claim_graph ${g.meta.artifact_id} 引用断裂: ${e && e.from}->${e && e.to}`)
            if (!adj.has(e.from)) adj.set(e.from, [])
            adj.get(e.from).push(e.to)
          }
          const colour = new Map()
          const hasCycle = (n) => {
            colour.set(n, 1)
            for (const m of adj.get(n) || []) {
              if (colour.get(m) === 1) return true
              if (!colour.get(m) && hasCycle(m)) return true
            }
            colour.set(n, 2)
            return false
          }
          for (const n of ids) if (!colour.get(n) && hasCycle(n)) fail('claim_graph_cycle', `claim_graph ${g.meta.artifact_id} 存在循环引用`)
        }
        await checkAmendmentBasis()
        const reviews = await readActive('review_findings')
        if (reviews.length === 0) fail('independent_review_missing', '缺少 ACTIVE 的 review_findings（独立审查）')
        if (!refTypes.has('review_findings')) fail('review_ref_missing', 'evidence_refs 必须引用 ACTIVE 的 review_findings')
        for (const rv of reviews) {
          const c = rv.content || {}
          if (!nonEmptyStr(c.review_id)) fail('review_incomplete', `review_findings ${rv.meta.artifact_id} 缺少 review_id`)
          if (!['isolated-subagent', 'staged-single-agent'].includes(c.review_independence_mode)) fail('review_mode_invalid', `review_findings ${rv.meta.artifact_id} review_independence_mode 非法`)
          const open = (Array.isArray(c.findings) ? c.findings : []).filter((f) => plainObj(f) && ['P0', 'P1'].includes(f.severity) && f.status !== 'resolved')
          if (open.length) fail('review_open_p0_p1', `review_findings ${rv.meta.artifact_id} 存在未处置 P0/P1: ${open.map((f) => f.id || '?').join(',')}`)
        }
        break
      }
      case 'G6': {
        const staleArtifacts = currentStaleArtifactIds(state)
        if (staleArtifacts.length) fail('stale_artifact', `存在 STALE 产物: ${staleArtifacts.join(',')}`)
        // 正在重新记录的 G6 会取代其自身先前的 STALE 结果（版本变更后的重新确认路径），
        // 因此这里只检查其他闸门是否仍 STALE；G1-G5 必须先以新版本重新 PASS。
        const staleGates = currentStaleGateIds(state).filter((id) => id !== gate.gate_id)
        if (staleGates.length) fail('stale_gate', `存在 STALE 闸门: ${staleGates.join(',')}`)
        const staleTasks = (state.tasks || []).filter((t) => t.status === 'STALE').map((t) => t.task_id)
        if (staleTasks.length) fail('stale_task', `存在 STALE 任务: ${staleTasks.join(',')}`)
        const drafts = (state.drafts || []).filter((d) => d.status === 'ACTIVE')
        if (drafts.length === 0 || drafts.some((d) => !d.version_id)) fail('draft_missing', '缺少 ACTIVE 且已版本化的草稿')
        for (const d of drafts) {
          if (!resolved.some((r) => r.meta && r.meta.artifact_id === d.artifact_id && r.meta.version_id === d.version_id)) fail('draft_version_mismatch', `evidence_refs 未引用当前 ACTIVE 草稿 ${d.artifact_id}@${d.version_id}`)
        }
        for (const r of resolved.filter((x) => DRAFT_TYPES.includes(x.meta.artifact_type))) {
          const active = drafts.find((d) => d.artifact_id === r.meta.artifact_id)
          if (!active || active.version_id !== r.meta.version_id) fail('draft_version_mismatch', `引用了旧版草稿 ${r.ref}，当前 ACTIVE 版本为 ${active ? active.version_id : '无'}`)
        }
        const a = state.approval
        const v = state.versions || {}
        const approvalOk = a && a.status === 'ACTIVE' && a.strategy_version === v.strategy_version && a.claim_set_version === v.claim_set_version && a.evidence_snapshot_version === v.evidence_snapshot_version
        if (!approvalOk) fail('approval_inactive', '策略确认缺失、已失效或与当前版本不一致')
        break
      }
    }
  }

  async recordGate(caseId, gate, options = {}) {
    const caseDir = this._caseDir(caseId)
    if (!(await this._exists(caseDir))) throw new OaError('CASE_NOT_FOUND', `案件不存在: ${caseId}`)
    if (!gate || typeof gate !== 'object') throw new OaError('BAD_INPUT', 'gate 必须是对象')
    if (!GATE_IDS.includes(gate.gate_id)) throw new OaError('BAD_GATE', `gate_id 非法: ${gate.gate_id}`)
    if (!GATE_STATUSES.includes(gate.status)) throw new OaError('BAD_GATE', `status 非法: ${gate.status}`)
    for (const key of ['checked_items', 'findings', 'evidence_refs', 'unresolved_risks', 'remediation_actions']) {
      if (!Array.isArray(gate[key])) throw new OaError('BAD_GATE', `gate 字段 ${key} 必须是数组`)
    }
    if (!gate.artifact_version) throw new OaError('BAD_GATE', 'artifact_version 必填')
    const timestamp = gate.timestamp || this._now()
    if (gate.status === 'PASS') {
      if (gate.checked_items.length === 0) throw new OaError('GATE_RULE', 'PASS 必须包含 checked_items')
      if (gate.evidence_refs.length === 0) throw new OaError('GATE_RULE', 'PASS 必须包含 evidence_refs')
      const open = (gate.findings || []).filter((f) => ['P0', 'P1'].includes(f.severity) && f.status !== 'resolved')
      if (open.length) throw new OaError('GATE_RULE', '存在未解决 P0/P1 finding，不得 PASS')
    }
    if (gate.status === 'FAIL' && gate.remediation_actions.length === 0) throw new OaError('GATE_RULE', 'FAIL 必须列出 remediation_actions')
    if (gate.status === 'WAIVED') {
      const w = gate.waiver
      if (!w || !w.authorized_by || !w.reason || !w.residual_risk) throw new OaError('GATE_RULE', 'WAIVED 必须记录授权人、理由和残余风险')
      const waivedItems = [...(gate.waived_items || []), ...(gate.checked_items || [])]
      if (waivedItems.some((item) => NON_WAIVABLE_ITEMS.includes(item))) throw new OaError('WAIVER_NOT_ALLOWED', '不可豁免项被尝试豁免，拒绝')
    }
    const release = await this._acquireLock(caseDir)
    try {
      const state = await this._loadValidState(caseDir, caseId)
      if (state.current_state === 'ARCHIVED') throw new OaError('CASE_ARCHIVED', '案件已归档，拒绝写入')
      await this._validateGateSubstance(caseDir, state, gate)
      const now = this._now()
      const record = {
        ...gate, timestamp,
        refs: [...new Set([gate.artifact_version, ...(gate.evidence_refs || [])].filter(Boolean))],
        recorded_at: now, recorded_by: options.recorded_by || gate.reviewer || 'system',
      }
      const next = clone(state)
      next.gate_results.push(record)
      for (const r of gate.unresolved_risks || []) {
        if (typeof r === 'object' && r) next.unresolved_risks.push({ status: 'open', blocking: ['P0', 'P1'].includes(r.severity), ...r })
      }
      next.revision += 1
      next.active_version = `v${next.revision}`
      next.updated_at = now
      await this._commitSnapshot(caseDir, next, null, 'gate')
      await this._appendAudit(caseDir, { action: 'GATE_RECORDED', actor: record.recorded_by, timestamp: now, case_id: caseId, gate_id: gate.gate_id, status: gate.status, artifact_version: gate.artifact_version })
      return next
    } finally { await release() }
  }

  // Resolves an open risk/finding after re-verification. A blocking (P0/P1) risk
  // requires explicit recheck evidence; without this method a P1 gate failure or
  // revoked evidence would leave the case permanently unable to deliver.
  async resolveRisk(caseId, riskId, resolution = {}) {
    const caseDir = this._caseDir(caseId)
    if (!(await this._exists(caseDir))) throw new OaError('CASE_NOT_FOUND', `案件不存在: ${caseId}`)
    if (!nonEmptyStr(riskId)) throw new OaError('BAD_INPUT', 'riskId 必填')
    if (!plainObj(resolution) || !nonEmptyStr(resolution.resolved_by) || !nonEmptyStr(resolution.resolution)) throw new OaError('BAD_INPUT', 'resolveRisk 需要 resolved_by 与 resolution')
    const release = await this._acquireLock(caseDir)
    try {
      const state = await this._loadValidState(caseDir, caseId)
      if (state.current_state === 'ARCHIVED') throw new OaError('CASE_ARCHIVED', '案件已归档，拒绝写入')
      const risk = (state.unresolved_risks || []).find((r) => r && r.id === riskId)
      if (!risk) throw new OaError('RISK_NOT_FOUND', `风险不存在: ${riskId}`)
      if (risk.status === 'resolved') throw new OaError('RISK_ALREADY_RESOLVED', `风险已解决: ${riskId}`)
      const blocking = risk.blocking === true || ['P0', 'P1'].includes(risk.severity)
      if (blocking && !nonEmptyStr(resolution.recheck_evidence)) throw new OaError('RECHECK_REQUIRED', 'P0/P1 风险必须提供 recheck_evidence（重新核验依据）')
      const next = clone(state)
      const target = next.unresolved_risks.find((r) => r && r.id === riskId)
      target.status = 'resolved'
      target.resolved_at = this._now()
      target.resolved_by = resolution.resolved_by
      target.resolution = resolution.resolution
      target.recheck_evidence = resolution.recheck_evidence || null
      next.revision += 1
      next.active_version = `v${next.revision}`
      next.updated_at = target.resolved_at
      await this._commitSnapshot(caseDir, next, null, 'risk')
      await this._appendAudit(caseDir, { action: 'RISK_RESOLVED', actor: resolution.resolved_by, timestamp: target.resolved_at, case_id: caseId, risk_id: riskId, blocking, resolution: resolution.resolution })
      return next
    } finally { await release() }
  }

  // ---------------------------------------------------------------- tasks

  async saveTask(caseId, task) {
    const caseDir = this._caseDir(caseId)
    if (!(await this._exists(caseDir))) throw new OaError('CASE_NOT_FOUND', `案件不存在: ${caseId}`)
    if (!task || typeof task !== 'object') throw new OaError('BAD_INPUT', 'task 必须是对象')
    if (task.case_id !== undefined && task.case_id !== caseId) throw new OaError('CROSS_CASE_REF', 'task.case_id 与目标案件不一致')
    if (!ARTIFACT_ID_RE.test(String(task.task_id || ''))) throw new OaError('BAD_INPUT', 'task_id 非法')
    if (!task.task_type) throw new OaError('BAD_INPUT', 'task_type 必填')
    if (!TASK_STATUSES.includes(task.status)) throw new OaError('BAD_INPUT', `task.status 非法: ${task.status}`)
    if (!Array.isArray(task.input_refs) || !Array.isArray(task.dependency_refs)) throw new OaError('BAD_INPUT', 'input_refs/dependency_refs 必须是数组')
    const release = await this._acquireLock(caseDir)
    try {
      const state = await this._loadValidState(caseDir, caseId)
      if (state.current_state === 'ARCHIVED') throw new OaError('CASE_ARCHIVED', '案件已归档，拒绝写入')
      const now = this._now()
      const record = { ...task, case_id: caseId, output_refs: task.output_refs || [], attempts: task.attempts ?? 0, created_at: now }
      const idx = state.tasks.findIndex((t) => t.task_id === task.task_id)
      const next = clone(state)
      if (idx >= 0) next.tasks[idx] = { ...next.tasks[idx], ...record }
      else next.tasks.push(record)
      next.revision += 1
      next.active_version = `v${next.revision}`
      next.updated_at = now
      await this._commitSnapshot(caseDir, next, null, 'task')
      return next.tasks[idx >= 0 ? idx : next.tasks.length - 1]
    } finally { await release() }
  }

  _taskDependencyProblems(state, task) {
    const problems = []
    for (const ref of [...(task.dependency_refs || []), ...(task.input_refs || [])].map(refId)) {
      const artifacts = (state.artifacts || []).filter((a) => a.artifact_id === ref)
      if (artifacts.length && !artifacts.some((a) => a.status === 'ACTIVE')) problems.push(`DEPENDENCY_STALE:${ref}`)
      const depTask = (state.tasks || []).find((t) => t.task_id === ref)
      if (depTask && ['FAILED', 'BLOCKED', 'STALE'].includes(depTask.status)) problems.push(`DEPENDENCY_NOT_READY:${ref}:${depTask.status}`)
    }
    return problems
  }

  async updateTask(caseId, taskId, patch) {
    const caseDir = this._caseDir(caseId)
    if (!(await this._exists(caseDir))) throw new OaError('CASE_NOT_FOUND', `案件不存在: ${caseId}`)
    if (!patch || typeof patch !== 'object') throw new OaError('BAD_INPUT', 'patch 必须是对象')
    if (patch.status !== undefined && !TASK_STATUSES.includes(patch.status)) throw new OaError('BAD_INPUT', `task.status 非法: ${patch.status}`)
    const release = await this._acquireLock(caseDir)
    try {
      const state = await this._loadValidState(caseDir, caseId)
      if (state.current_state === 'ARCHIVED') throw new OaError('CASE_ARCHIVED', '案件已归档，拒绝写入')
      const idx = state.tasks.findIndex((t) => t.task_id === taskId)
      if (idx < 0) throw new OaError('TASK_NOT_FOUND', `任务不存在: ${taskId}`)
      const current = state.tasks[idx]
      const merged = { ...current, ...patch }
      if (merged.status === 'SUCCEEDED') {
        const problems = this._taskDependencyProblems(state, merged)
        if (merged.schema_error) problems.push(`SCHEMA_ERROR:${merged.schema_error}`)
        const outputs = (merged.output_refs || []).map(refId)
        if (outputs.length === 0) problems.push('OUTPUT_REQUIRED')
        for (const out of outputs) {
          const art = (state.artifacts || []).find((a) => a.artifact_id === out && a.status === 'ACTIVE')
          if (!art) problems.push(`OUTPUT_NOT_ACTIVE:${out}`)
        }
        if (problems.length) {
          throw new OaError('TASK_CANNOT_SUCCEED', `任务 ${taskId} 不得标记 SUCCEEDED: ${problems.join('; ')}`, { problems })
        }
      }
      const now = this._now()
      const next = clone(state)
      next.tasks[idx] = { ...merged, finished_at: ['SUCCEEDED', 'FAILED', 'BLOCKED'].includes(merged.status) ? now : merged.finished_at }
      next.revision += 1
      next.active_version = `v${next.revision}`
      next.updated_at = now
      await this._commitSnapshot(caseDir, next, null, 'task')
      await this._appendAudit(caseDir, { action: 'TASK_UPDATED', actor: patch.executor || merged.executor || 'system', timestamp: now, case_id: caseId, task_id: taskId, status: merged.status, error_code: merged.error_code || null })
      return next.tasks[idx]
    } finally { await release() }
  }

  async retryTask(caseId, taskId) {
    const caseDir = this._caseDir(caseId)
    const release = await this._acquireLock(caseDir)
    try {
      const state = await this._loadValidState(caseDir, caseId)
      const idx = state.tasks.findIndex((t) => t.task_id === taskId)
      if (idx < 0) throw new OaError('TASK_NOT_FOUND', `任务不存在: ${taskId}`)
      const task = state.tasks[idx]
      if (task.status !== 'FAILED') throw new OaError('TASK_NOT_RETRYABLE', `仅 FAILED 任务可重试，当前 ${task.status}`)
      if (task.retryable !== true) throw new OaError('TASK_RETRY_FORBIDDEN', '非临时性错误（权限/缺文件/证据缺失等）不得重试，必须 BLOCKED 并等待人工处理')
      const attempts = task.attempts ?? 0
      if (attempts >= this.maxRetries) throw new OaError('RETRY_EXHAUSTED', `已达最大重试次数 ${this.maxRetries}`)
      const now = this._now()
      const next = clone(state)
      next.tasks[idx] = { ...task, status: 'PENDING', attempts: attempts + 1, last_error_code: task.error_code || null, error_code: undefined, schema_error: undefined, retryable: undefined, findings: [], started_at: now, finished_at: undefined }
      next.revision += 1
      next.active_version = `v${next.revision}`
      next.updated_at = now
      await this._commitSnapshot(caseDir, next, null, 'task')
      await this._appendAudit(caseDir, { action: 'TASK_RETRIED', actor: 'system', timestamp: now, case_id: caseId, task_id: taskId, attempt: attempts + 1 })
      return next.tasks[idx]
    } finally { await release() }
  }
}

function initialState(input, now) {
  return {
    case_id: input.case_id,
    schema_version: SCHEMA_VERSION,
    jurisdiction: input.jurisdiction,
    procedure_type: input.procedure_type || 'invention_oa',
    application_number: input.application_number ?? null,
    current_state: 'CREATED',
    blocked_from_state: null,
    active_version: 'v0',
    revision: 0,
    legal_baseline_id: input.legal_baseline_id ?? null,
    source_files: [],
    evidence_registry: [],
    analysis_results: [],
    strategy: null,
    drafts: [],
    gate_results: [],
    unresolved_risks: [],
    user_decisions: [],
    event_log: [],
    artifacts: [],
    tasks: [],
    approval: null,
    versions: { strategy_version: null, claim_set_version: null, evidence_snapshot_version: null },
    checks: {},
    law_diff_reports: [],
    delivery_manifest: null,
    archive_manifest: null,
    event_seq: 0,
    created_at: now,
    updated_at: now,
  }
}
