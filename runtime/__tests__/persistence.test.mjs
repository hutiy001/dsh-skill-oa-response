// Phase C acceptance tests: runtime capability & state persistence (C-01..C-08).
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync, readdirSync, mkdirSync, statSync } from 'node:fs'
import { promises as fsp } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { CaseStore, OaError, SCHEMA_VERSION, GATE_IDS } from '../oa-runtime.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const CRASH_CHILD = path.join(HERE, 'crash-child.mjs')
const tmpRoots = []
function makeRoot() { const dir = mkdtempSync(path.join(os.tmpdir(), 'oa-c-')); tmpRoots.push(dir); return dir }
test.after(() => { for (const d of tmpRoots) { try { rmSync(d, { recursive: true, force: true }) } catch { /* ignore */ } } })

let artSeq = 0
function art(id, type, version = 'v1', extra = {}) {
  const { content: extraContent, ...rest } = extra
  return { artifact_id: id, artifact_type: type, version_id: version, created_by: 'tester', content: { artifact: id, version, ...(extraContent || { seq: ++artSeq }) }, ...rest }
}
const ev = (store, caseId, event_type, payload = {}, extra = {}) => store.applyEvent(caseId, { event_type, actor: 'tester', payload, ...extra })
const caseDirOf = (root, caseId) => path.join(root, 'cases', caseId)
const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'))
const lines = (file) => readFileSync(file, 'utf8').split(/\r?\n/).filter((l) => l.trim()).map((l) => JSON.parse(l))

async function expectError(promise, code) {
  try { await promise; assert.fail(`expected error ${code}`) } catch (error) {
    if (error?.code !== code) throw new Error(`expected ${code}, got ${error?.code}: ${error?.message}`)
    return error
  }
}

async function buildValidatingCase(store, caseId) {
  await store.createCase({ case_id: caseId, jurisdiction: 'CN', application_number: 'CN202610000001.0' })
  await store.putArtifact(caseId, art('src-oa', 'source_file'))
  await store.putArtifact(caseId, art('src-ref', 'source_file'))
  await store.putArtifact(caseId, art('ev-1', 'evidence_unit', 'v1', { dependency_refs: ['src-oa'], evidence_id: 'ev-1', verification_status: 'verified' }))
  await store.putArtifact(caseId, art('oa-1', 'oa_analysis', 'v1', { dependency_refs: ['src-oa', 'ev-1'] }))
  await ev(store, caseId, 'SOURCE_VERIFIED', { checks: { required_sources_checked: true, critical_files_readable: true } })
  await ev(store, caseId, 'ANALYSIS_STARTED', { checks: { source_snapshot_locked: true } })
  await store.putArtifact(caseId, art('obj-1', 'objection_matrix', 'v1', { dependency_refs: ['oa-1'] }))
  await store.putArtifact(caseId, art('fm-1', 'feature_mapping', 'v1', { dependency_refs: ['oa-1'] }))
  await store.putArtifact(caseId, art('lbr-1', 'legal_baseline_record', 'v1', { content: { jurisdiction: 'CN', procedure: 'invention_oa', legal_instrument: '专利审查指南', version: '2023', effective_date: '2024-01-20', source_verified: true } }))
  await store.putArtifact(caseId, art('eng-1', 'engineering_findings', 'v1', { content: { findings: [{ id: 'EF1', disclosure_level: 'explicit', basis: '原始说明书第 3 段' }] } }))
  await store.putArtifact(caseId, art('ec-1', 'evidence_cards', 'v1', { dependency_refs: ['ev-1'], content: { cards: [{ evidence_id: 'ev-1', source: 'd1.pdf', public_date: '2020-01-01', read_scope: '段落 0012-0015', proves: '公开 A', does_not_prove: '公开 F1' }] } }))
  await store.putArtifact(caseId, art('abm-1', 'amendment_basis_matrix', 'v1', { content: { entries: [{ feature_change: 'F1 限定', before: '包括 A', after: '包括 A，A 为…', original_basis: '原始说明书第 3 段', derivation_chain: '原文直接记载', risk: '低', verification_status: 'verified' }] } }))
  await store.putArtifact(caseId, art('claim-diff-1', 'claim_diff', 'v1', { content: { claims: [{ claim_id: 'C1', before: '包括 A', after: '包括 A，A 为…', changes: ['限定 A'] }] } }))
  await store.putArtifact(caseId, art('claim-graph-1', 'claim_graph', 'v1', { content: { nodes: [{ claim_id: 'C1', type: 'independent' }, { claim_id: 'C2', type: 'dependent' }], edges: [{ from: 'C2', to: 'C1' }] } }))
  await store.putArtifact(caseId, art('review-1', 'review_findings', 'v1', { content: { review_id: 'RV-1', review_independence_mode: 'isolated-subagent', findings: [], recheck_conclusion: 'PASS' } }))
  await store.putArtifact(caseId, art('claim-1', 'claim_set', 'v1', { content: { claims: [{ id: 'C1', text: '一种…' }] } }))
  await store.putArtifact(caseId, art('strategy-1', 'strategy', 'v1', { risks: [{ id: 'r1', severity: 'P2', description: '范围风险' }], dependency_refs: ['obj-1'] }))
  await ev(store, caseId, 'ANALYSIS_COMPLETED', { checks: { required_analysis_outputs_present: true, critical_claims_traceable: true } })
  await ev(store, caseId, 'STRATEGY_SUBMITTED')
  await store.approveStrategy(caseId, { approved_by: 'user-a' })
  await ev(store, caseId, 'USER_APPROVED')
  await store.putArtifact(caseId, art('draft-1', 'response_draft', 'v1', { dependency_refs: ['strategy-1', 'claim-1', 'obj-1'] }))
  await ev(store, caseId, 'DRAFT_RENDERED', { drafts: [{ artifact_id: 'draft-1', version_id: 'v1', artifact_type: 'response_draft', status: 'ACTIVE' }] })
  return caseId
}

function gatePass(gateId, refs = ['draft-1@v1']) {
  return { gate_id: gateId, status: 'PASS', checked_items: [`${gateId}-item`], findings: [], evidence_refs: refs, unresolved_risks: [], remediation_actions: [], artifact_version: refs[0], timestamp: new Date().toISOString() }
}

const GATE_REFS = {
  G1: ['src-oa@v1'],
  G2: ['ev-1@v1', 'ec-1@v1'],
  G3: ['lbr-1@v1', 'abm-1@v1'],
  G4: ['eng-1@v1', 'ec-1@v1'],
  G5: ['claim-diff-1@v1', 'claim-graph-1@v1', 'review-1@v1', 'abm-1@v1'],
  G6: ['draft-1@v1'],
}

async function recordAllGates(store, caseId, refs = ['draft-1@v1']) {
  for (const id of GATE_IDS) await store.recordGate(caseId, gatePass(id, [...new Set([...refs, ...GATE_REFS[id]])]))
}

// ------------------------------------------------------------------ C-01
test('C-01 状态写入：案件状态落盘且字段完整、重载一致', async () => {
  const root = makeRoot()
  const store = new CaseStore(root)
  const state = await store.createCase({ case_id: 'C01-2027-0001', jurisdiction: 'CN', application_number: 'CN202610000001.0' })
  assert.equal(state.current_state, 'INGESTING')
  assert.equal(state.schema_version, SCHEMA_VERSION)
  assert.equal(state.active_version, 'v1')
  assert.equal(state.revision, 1)
  const dir = caseDirOf(root, 'C01-2027-0001')
  const pointer = readJson(path.join(dir, 'current.json'))
  assert.equal(pointer.case_id, 'C01-2027-0001')
  assert.equal(pointer.snapshot, 'snapshots/state-r000001.json')
  assert.equal(pointer.sha256.length, 64)
  const snapshot = readJson(path.join(dir, pointer.snapshot))
  for (const key of ['case_id', 'schema_version', 'jurisdiction', 'procedure_type', 'current_state', 'blocked_from_state', 'active_version', 'revision', 'legal_baseline_id', 'source_files', 'evidence_registry', 'analysis_results', 'strategy', 'drafts', 'gate_results', 'unresolved_risks', 'user_decisions', 'event_log', 'artifacts', 'tasks', 'approval', 'versions', 'checks', 'law_diff_reports', 'delivery_manifest', 'archive_manifest']) {
    assert.ok(key in snapshot, `缺少状态字段 ${key}`)
  }
  const reloaded = await new CaseStore(root).loadCase('C01-2027-0001')
  assert.deepEqual(reloaded, state)
  assert.equal(readJson(path.join(dir, 'event-status.json')).length, undefined) // object, not array
  assert.equal(lines(path.join(dir, 'event-log.jsonl')).length, 1)
  assert.equal(lines(path.join(dir, 'audit-log.jsonl'))[0].action, 'CASE_CREATED')
})

// ------------------------------------------------------------------ C-02
test('C-02 跨会话恢复：新实例读取到相同状态/事件序号/版本/未解决事项', async () => {
  const root = makeRoot()
  const store = new CaseStore(root)
  await buildValidatingCase(store, 'C02-2027-0002')
  await store.recordGate('C02-2027-0002', gatePass('G1', ['src-oa@v1']))
  const before = await store.loadCase('C02-2027-0002')
  assert.equal(before.current_state, 'VALIDATING')
  assert.equal(before.event_seq, before.event_log.length)
  assert.equal(before.versions.strategy_version, 'v1')
  assert.ok(before.unresolved_risks.length === 0)
  // simulate a brand-new process
  const fresh = new CaseStore(root)
  const after = await fresh.loadCase('C02-2027-0002')
  assert.deepEqual(after, before)
  assert.equal(after.revision, before.revision)
  assert.equal(after.active_version, before.active_version)
  assert.equal(after.event_seq, before.event_seq)
  assert.equal(after.gate_results.length, 1)
  assert.equal(after.artifacts.filter((a) => a.status === 'ACTIVE').length, before.artifacts.filter((a) => a.status === 'ACTIVE').length)
  // further writes in the new session continue the sequence
  const next = await ev(fresh, 'C02-2027-0002', 'GATE_FAILED', { finding: { id: 'f-1', severity: 'P1', description: 'G2 引用基础缺失', route: 'analysis.patent' } })
  assert.equal(next.state.current_state, 'REVISION_REQUIRED')
  assert.equal(next.state.event_seq, before.event_seq + 1)
  assert.equal(next.state.event_log.at(-1).event_id, `evt-${String(before.event_seq + 1).padStart(6, '0')}`)
})

// ------------------------------------------------------------------ C-03
test('C-03 异常中断恢复：中断不半写入、不丢事件、不重复应用', async () => {
  const root = makeRoot()
  const store = new CaseStore(root)
  const caseId = 'C03-2027-0003'
  await store.createCase({ case_id: caseId, jurisdiction: 'CN' })
  const dir = caseDirOf(root, caseId)
  const before = await store.loadCase(caseId)

  // (a) crash after event-log append, before snapshot commit
  const eventA = { event_id: 'evt-crash-a', event_type: 'SOURCE_ADDED', actor: 'crasher', payload: { source: { source_file_id: 'src-a', filename: 'a.pdf' } } }
  let r = spawnSync(process.execPath, [CRASH_CHILD, root, caseId, JSON.stringify(eventA)], { env: { ...process.env, OA_RUNTIME_FAULT: 'after-log-append' }, encoding: 'utf8' })
  assert.equal(r.status, 137, `child should be killed at after-log-append, got ${r.status} ${r.stderr}`)
  let onDisk = await store.loadCase(caseId)
  assert.equal(onDisk.revision, before.revision)
  assert.equal(onDisk.source_files.length, 0)
  const log = lines(path.join(dir, 'event-log.jsonl'))
  assert.equal(log.at(-1).event_id, 'evt-crash-a')
  assert.equal(log.at(-1).processing_status, 'pending')
  let recovered = await store.recoverCase(caseId)
  assert.equal(recovered.replayed, 1)
  assert.equal(recovered.failed, 0)
  assert.equal(recovered.state.revision, before.revision + 1)
  assert.equal(recovered.state.source_files.length, 1)
  assert.equal(recovered.state.source_files[0].source_file_id, 'src-a')
  assert.equal(readJson(path.join(dir, 'event-status.json'))['evt-crash-a'], 'processed')
  assert.equal(recovered.state.event_log.filter((e) => e.event_id === 'evt-crash-a').length, 1)
  // idempotent recovery
  const again = await store.recoverCase(caseId)
  assert.equal(again.replayed, 0)
  assert.equal(again.state.revision, recovered.state.revision)
  // duplicate delivery of the same event id must be rejected as unknown? It is re-applied only if transition valid; explicit duplicate is still a new event id space — but re-running recover never replays processed ids.
  assert.equal(recovered.state.event_log.filter((e) => e.event_id === 'evt-crash-a').length, 1)

  // (b) crash after snapshot commit, before event-status write
  const eventB = { event_id: 'evt-crash-b', event_type: 'SOURCE_ADDED', actor: 'crasher', payload: { source: { source_file_id: 'src-b', filename: 'b.pdf' } } }
  r = spawnSync(process.execPath, [CRASH_CHILD, root, caseId, JSON.stringify(eventB)], { env: { ...process.env, OA_RUNTIME_FAULT: 'after-commit' }, encoding: 'utf8' })
  assert.equal(r.status, 137)
  const mid = await store.loadCase(caseId)
  assert.equal(mid.source_files.length, 2)
  assert.equal(mid.event_log.at(-1).event_id, 'evt-crash-b')
  assert.equal(readJson(path.join(dir, 'event-status.json'))['evt-crash-b'] ?? 'pending', 'pending')
  const revBefore = mid.revision
  recovered = await store.recoverCase(caseId)
  assert.equal(recovered.replayed, 0)
  assert.equal(recovered.state.revision, revBefore)
  assert.equal(recovered.state.event_log.filter((e) => e.event_id === 'evt-crash-b').length, 1)
  assert.equal(readJson(path.join(dir, 'event-status.json'))['evt-crash-b'], 'processed')

  // (c) crash during snapshot tmp write (tmp exists, rename not done)
  const eventC = { event_id: 'evt-crash-c', event_type: 'SOURCE_ADDED', actor: 'crasher', payload: { source: { source_file_id: 'src-c', filename: 'c.pdf' } } }
  r = spawnSync(process.execPath, [CRASH_CHILD, root, caseId, JSON.stringify(eventC)], { env: { ...process.env, OA_RUNTIME_FAULT: 'event-tmp' }, encoding: 'utf8' })
  assert.equal(r.status, 137)
  const snapFiles = readdirSync(path.join(dir, 'snapshots'))
  assert.ok(snapFiles.some((n) => n.includes('.tmp-')), 'tmp snapshot should be left behind')
  const midC = await store.loadCase(caseId)
  assert.equal(midC.source_files.length, 2)
  recovered = await store.recoverCase(caseId)
  assert.equal(recovered.replayed, 1)
  assert.equal(recovered.state.source_files.length, 3)
  assert.ok(!readdirSync(path.join(dir, 'snapshots')).some((n) => n.includes('.tmp-')), 'tmp files cleaned after recovery')

  // (d) torn tail line in event-log (partial JSON write)
  const logFile = path.join(dir, 'event-log.jsonl')
  writeFileSync(logFile, readFileSync(logFile, 'utf8') + '{"event_id":"evt-torn","event_type":"SOURCE_ADD')
  const afterTorn = await store.loadCase(caseId)
  assert.equal(afterTorn.revision, recovered.state.revision)
  const recTorn = await store.recoverCase(caseId)
  assert.equal(recTorn.replayed, 0)
  assert.equal(recTorn.state.revision, recovered.state.revision)

  // (e) corrupt current.json -> falls back to latest valid snapshot and repairs pointer
  writeFileSync(path.join(dir, 'current.json'), '{"case_id": "C03-2027-0003", "snapshot": ')
  const notes = []
  const fb = await store.loadCase(caseId, { onNote: (n) => notes.push(...n) })
  assert.equal(fb.revision, recovered.state.revision)
  assert.ok(notes.some((n) => n.includes('回退')))
  const pointer = readJson(path.join(dir, 'current.json'))
  assert.equal(pointer.revision, fb.revision)
  assert.ok(lines(path.join(dir, 'recovery-log.jsonl')).some((e) => e.type === 'snapshot_fallback'))

  // (f) corrupt latest snapshot (tampered content) -> falls back to previous snapshot revision
  const latest = readJson(path.join(dir, 'current.json'))
  const latestAbs = path.join(dir, latest.snapshot)
  writeFileSync(latestAbs, readFileSync(latestAbs, 'utf8').replace('"src-c"', '"src-tampered"'))
  const fb2 = await store.loadCase(caseId)
  assert.ok(fb2.revision < fb.revision, 'should fall back to an older snapshot when latest is tampered')
  assert.ok(!fb2.source_files.some((s) => s.source_file_id === 'src-tampered'))
})

// ------------------------------------------------------------------ C-04
test('C-04 版本化保存：旧版可追溯不被覆盖，同版本冲突拒绝', async () => {
  const root = makeRoot()
  const store = new CaseStore(root)
  const caseId = 'C04-2027-0004'
  await store.createCase({ case_id: caseId, jurisdiction: 'CN' })
  const v1 = await store.putArtifact(caseId, art('claim-1', 'claim_set', 'v1', { content: { claims: [{ id: 'C1', text: '原始' }] } }))
  const oldFile = path.join(caseDirOf(root, caseId), v1.content_ref)
  const oldText = readFileSync(oldFile, 'utf8')
  const v2 = await store.putArtifact(caseId, art('claim-1', 'claim_set', 'v2', { content: { claims: [{ id: 'C1', text: '修改后' }] } }))
  assert.notEqual(v1.sha256, v2.sha256)
  assert.equal(readFileSync(oldFile, 'utf8'), oldText, 'v1 内容文件不得被覆盖')
  const state = await store.loadCase(caseId)
  const metaV1 = state.artifacts.find((a) => a.artifact_id === 'claim-1' && a.version_id === 'v1')
  const metaV2 = state.artifacts.find((a) => a.artifact_id === 'claim-1' && a.version_id === 'v2')
  assert.equal(metaV1.status, 'SUPERSEDED')
  assert.equal(metaV1.superseded_by, 'v2')
  assert.equal(metaV2.status, 'ACTIVE')
  assert.equal(state.versions.claim_set_version, 'v2')
  const oldRead = await store.getArtifact(caseId, 'claim-1', 'v1')
  assert.equal(oldRead.content.claims[0].text, '原始')
  const activeRead = await store.getArtifact(caseId, 'claim-1')
  assert.equal(activeRead.content.claims[0].text, '修改后')
  // same version + different content -> conflict
  await expectError(store.putArtifact(caseId, art('claim-1', 'claim_set', 'v2', { content: { claims: [{ id: 'C1', text: '篡改' }] } })), 'VERSION_CONFLICT')
  // same version + same content -> idempotent
  const idem = await store.putArtifact(caseId, art('claim-1', 'claim_set', 'v2', { content: { claims: [{ id: 'C1', text: '修改后' }] } }))
  assert.equal(idem.idempotent, true)
  // every revision keeps its own snapshot file
  const snaps = readdirSync(path.join(caseDirOf(root, caseId), 'snapshots')).filter((n) => /^state-r\d+\.json$/.test(n))
  assert.ok(snaps.length >= 3)
  for (const s of snaps) assert.ok(statSync(path.join(caseDirOf(root, caseId), 'snapshots', s)).size > 0)
})

// ------------------------------------------------------------------ C-05
test('C-05 依赖失效：替换来源/法律基准/证据后下游 STALE 且旧结果不可用', async () => {
  const root = makeRoot()
  const store = new CaseStore(root)
  const caseId = 'C05-2027-0005'
  await buildValidatingCase(store, caseId)
  await recordAllGates(store, caseId)
  await store.saveTask(caseId, { task_id: 'task-deliver', task_type: 'delivery.package', status: 'PENDING', input_refs: ['draft-1@v1'], dependency_refs: ['draft-1'], output_refs: [] })

  // --- replace the OA source file
  const res = await ev(store, caseId, 'SOURCE_REPLACED', {
    source: { source_file_id: 'src-oa', filename: 'oa-replaced.pdf' },
    evidence_snapshot_version: 'v2',
  })
  const st = res.state
  const statusOf = (id) => st.artifacts.find((a) => a.artifact_id === id && a.version_id === 'v1').status
  for (const id of ['ev-1', 'oa-1', 'obj-1', 'fm-1', 'ec-1', 'strategy-1', 'draft-1']) {
    assert.equal(statusOf(id), 'STALE', `${id} 应失效`)
  }
  assert.equal(statusOf('src-ref'), 'ACTIVE', '无关来源不应失效')
  assert.equal(statusOf('eng-1'), 'ACTIVE', '无依赖关系的分析不应失效')
  assert.equal(st.strategy.status, 'STALE')
  assert.ok(st.gate_results.every((g) => g.status === 'STALE'), '引用失效产物的闸门应 STALE')
  assert.equal(st.tasks.find((t) => t.task_id === 'task-deliver').status, 'STALE')
  assert.equal(st.approval.status, 'INVALIDATED')
  assert.ok(res.event.affected_artifacts.includes('draft-1'))
  // stale artifacts are not "ACTIVE": getArtifact default returns nothing usable
  const active = st.artifacts.filter((a) => a.artifact_id === 'draft-1' && a.status === 'ACTIVE')
  assert.equal(active.length, 0)
  // old results must not be used for success
  await expectError(store.updateTask(caseId, 'task-deliver', { status: 'SUCCEEDED', output_refs: ['draft-1'] }), 'TASK_CANNOT_SUCCEED')
  // approval guard blocks drafting until re-approved
  await expectError(ev(store, caseId, 'USER_APPROVED'), 'INVALID_TRANSITION')
  // new version supersedes and invalidates descendants
  await store.putArtifact(caseId, art('obj-1', 'objection_matrix', 'v2', { dependency_refs: ['oa-1'] }))
  const afterNew = await store.loadCase(caseId)
  assert.equal(afterNew.artifacts.find((a) => a.artifact_id === 'obj-1' && a.version_id === 'v2').status, 'ACTIVE')

  // --- law baseline update invalidates only legal analysis and its descendants
  const root2 = makeRoot()
  const s2 = new CaseStore(root2)
  const c2 = 'C05-2027-0005B'
  await s2.createCase({ case_id: c2, jurisdiction: 'CN', legal_baseline_id: 'CN-2026' })
  await s2.putArtifact(c2, art('lbr-1', 'legal_baseline_record'))
  await s2.putArtifact(c2, art('judg-1', 'legal_judgment', 'v1', { dependency_refs: ['lbr-1'] }))
  await s2.putArtifact(c2, art('eng-1', 'engineering_findings'))
  const law = await ev(s2, c2, 'LAW_BASELINE_UPDATED', { legal_baseline_id: 'CN-2027', diff_summary: '审查指南更新' })
  const ls = law.state
  assert.equal(ls.legal_baseline_id, 'CN-2027')
  assert.equal(ls.law_diff_reports.length, 1)
  assert.deepEqual(ls.law_diff_reports[0].affected_artifacts.sort(), ['judg-1', 'lbr-1'])
  assert.equal(ls.artifacts.find((a) => a.artifact_id === 'eng-1').status, 'ACTIVE')

  // --- evidence revoked invalidates evidence layer and downstream
  const root3 = makeRoot()
  const s3 = new CaseStore(root3)
  const c3 = 'C05-2027-0005C'
  await s3.createCase({ case_id: c3, jurisdiction: 'CN' })
  await s3.putArtifact(c3, art('ev-1', 'evidence_unit'))
  await s3.putArtifact(c3, art('draft-1', 'response_draft', 'v1', { dependency_refs: ['ev-1'] }))
  const revoked = await ev(s3, c3, 'EVIDENCE_REVOKED', { evidence_ids: ['ev-1'] })
  assert.equal(revoked.state.artifacts.find((a) => a.artifact_id === 'ev-1').status, 'STALE')
  assert.equal(revoked.state.artifacts.find((a) => a.artifact_id === 'draft-1').status, 'STALE')
  assert.ok(revoked.state.unresolved_risks.some((r) => r.blocking && r.severity === 'P1'))

  // --- claim amended bumps claim set version and invalidates approval
  const root4 = makeRoot()
  const s4 = new CaseStore(root4)
  const c4 = 'C05-2027-0005D'
  await buildValidatingCase(s4, c4)
  const before = await s4.loadCase(c4)
  assert.equal(before.approval.status, 'ACTIVE')
  const amended = await ev(s4, c4, 'CLAIM_AMENDED', { claim_set_version: 'v2' })
  assert.equal(amended.state.versions.claim_set_version, 'v2')
  assert.equal(amended.state.approval.status, 'INVALIDATED')
})

// ------------------------------------------------------------------ C-06
test('C-06 状态机守卫：非法跳转、未确认起草、BLOCKED 恢复与闸门约束', async () => {
  const root = makeRoot()
  const store = new CaseStore(root)
  const c = 'C06-2027-0006'
  await store.createCase({ case_id: c, jurisdiction: 'CN' })
  await expectError(ev(store, c, 'USER_APPROVED'), 'INVALID_TRANSITION')
  await expectError(ev(store, c, 'DELIVERY_CREATED', { checks: { delivery_versions_consistent: true }, manifest: { artifacts: [{ artifact_id: 'draft-1', version_id: 'v1' }] } }), 'INVALID_TRANSITION')
  await expectError(ev(store, c, 'SOURCE_VERIFIED'), 'GUARD_FAILED')
  await expectError(ev(store, c, 'SOURCE_BLOCKED', {}), 'GUARD_FAILED')
  const blocked = await ev(store, c, 'SOURCE_BLOCKED', { unresolved_risks: [{ id: 'risk-1', severity: 'P1', description: '关键源文件缺失' }] })
  assert.equal(blocked.state.current_state, 'BLOCKED')
  assert.equal(blocked.state.blocked_from_state, 'INGESTING')
  await expectError(ev(store, c, 'CASE_RESUMED', { rechecked: false }), 'GUARD_FAILED')
  await expectError(ev(store, c, 'DELIVERY_CREATED', { manifest: { artifacts: [{ artifact_id: 'draft-1', version_id: 'v1' }] } }), 'INVALID_TRANSITION')
  const resumed = await ev(store, c, 'CASE_RESUMED', { rechecked: true })
  assert.equal(resumed.state.current_state, 'INGESTING')
  assert.equal(resumed.state.blocked_from_state, null)
  await ev(store, c, 'SOURCE_VERIFIED', { checks: { required_sources_checked: true, critical_files_readable: true } })
  await ev(store, c, 'ANALYSIS_STARTED', { checks: { source_snapshot_locked: true } })
  const b2 = await ev(store, c, 'ANALYSIS_BLOCKED', { unresolved_risks: [{ id: 'risk-2', severity: 'P1', description: '法律基准缺失' }] })
  assert.equal(b2.state.blocked_from_state, 'ANALYZING')
  const r2 = await ev(store, c, 'CASE_RESUMED', { rechecked: true })
  assert.equal(r2.state.current_state, 'ANALYZING')
  await expectError(ev(store, c, 'CASE_RESUMED', { rechecked: true }), 'INVALID_TRANSITION')
  await expectError(ev(store, c, 'ALL_GATES_PASSED'), 'INVALID_TRANSITION')
  await expectError(ev(store, c, 'ANALYSIS_COMPLETED', { checks: { required_analysis_outputs_present: true } }), 'GUARD_FAILED')

  // --- strategy confirmation binding (fresh full flow)
  const c2 = 'C06-2027-0006B'
  await buildValidatingCase(store, c2)
  // delivered guard checks on a fresh case
  const c3 = 'C06-2027-0006C'
  await buildValidatingCase(store, c3)
  await expectError(ev(store, c3, 'ALL_GATES_PASSED'), 'GUARD_FAILED')
  // gate rules
  await expectError(store.recordGate(c3, { ...gatePass('G1'), evidence_refs: [] }), 'GATE_RULE')
  await expectError(store.recordGate(c3, { ...gatePass('G1'), checked_items: [] }), 'GATE_RULE')
  await expectError(store.recordGate(c3, { ...gatePass('G1'), findings: [{ id: 'f', severity: 'P1', status: 'open', description: 'x' }] }), 'GATE_RULE')
  await expectError(store.recordGate(c3, { ...gatePass('G1'), status: 'FAIL', remediation_actions: [] }), 'GATE_RULE')
  await expectError(store.recordGate(c3, { ...gatePass('G1'), status: 'WAIVED', waiver: { authorized_by: 'u', reason: 'r', residual_risk: 'x' }, waived_items: ['critical_amendment_basis'] }), 'WAIVER_NOT_ALLOWED')
  await expectError(store.recordGate(c3, { ...gatePass('G1'), status: 'WAIVED', waiver: { authorized_by: '', reason: 'r', residual_risk: 'x' } }), 'GATE_RULE')
  const waived = await store.recordGate(c3, { ...gatePass('G1'), status: 'WAIVED', waiver: { authorized_by: 'user-a', reason: '非强制项', residual_risk: '低' }, waived_items: ['format_style'], checked_items: ['format_style'] })
  assert.equal(waived.gate_results.at(-1).status, 'WAIVED')
  await expectError(ev(store, c3, 'GATE_FAILED', { finding: { id: 'f', severity: 'P1' } }), 'GUARD_FAILED')
  const failed = await ev(store, c3, 'GATE_FAILED', { gate_id: 'G2', finding: { id: 'f-1', severity: 'P1', description: '引用基础缺失', route: 'analysis.patent' } })
  assert.equal(failed.state.current_state, 'REVISION_REQUIRED')
  await expectError(ev(store, c3, 'ANALYSIS_REVISION', {}), 'GUARD_FAILED')
  await store.putArtifact(c3, art('oa-1', 'oa_analysis', 'v2', { dependency_refs: ['src-oa', 'ev-1'] }))
  const rev = await ev(store, c3, 'ANALYSIS_REVISION', { scope: '重新分析创造性' })
  assert.equal(rev.state.current_state, 'ANALYZING')
  // DRAFT_REVISION requires a stale draft and recorded remediation
  const c4 = 'C06-2027-0006D'
  await buildValidatingCase(store, c4)
  await ev(store, c4, 'GATE_FAILED', { finding: { id: 'f-2', severity: 'P2', description: '格式', route: 'draft' } })
  await expectError(ev(store, c4, 'DRAFT_REVISION', {}), 'GUARD_FAILED')
  await store.putArtifact(c4, art('mk-1', 'claim_markup', 'v1', { dependency_refs: ['draft-1'] }))
  await store.putArtifact(c4, art('draft-1', 'response_draft', 'v2', { dependency_refs: ['strategy-1', 'claim-1', 'obj-1'] }))
  const drev = await ev(store, c4, 'DRAFT_REVISION', {})
  assert.equal(drev.state.current_state, 'DRAFTING')
  await ev(store, c4, 'DRAFT_RENDERED', { drafts: [{ artifact_id: 'draft-1', version_id: 'v2', artifact_type: 'response_draft', status: 'ACTIVE' }] })
  await ev(store, c4, 'GATE_FAILED', { finding: { id: 'f-3', severity: 'P2', description: '格式', route: 'draft' } })
  await expectError(ev(store, c4, 'REVISION_READY', {}), 'GUARD_FAILED')
  const rdy = await ev(store, c4, 'REVISION_READY', { remediation: '已修复格式问题' })
  assert.equal(rdy.state.current_state, 'VALIDATING')

  // --- clean full delivery path
  const c5 = 'C06-2027-0006E'
  await buildValidatingCase(store, c5)
  await recordAllGates(store, c5)
  const ready = await ev(store, c5, 'ALL_GATES_PASSED')
  assert.equal(ready.state.current_state, 'DELIVERY_READY')
  await expectError(ev(store, c5, 'DELIVERY_CREATED', { manifest: { artifacts: [] } }), 'GUARD_FAILED')
  const delivered = await ev(store, c5, 'DELIVERY_CREATED', { checks: { delivery_versions_consistent: true }, manifest: { artifacts: [{ artifact_id: 'draft-1', version_id: 'v1' }], versions: { draft: 'v1' } } })
  assert.equal(delivered.state.current_state, 'DELIVERED')
  assert.equal(delivered.state.delivery_manifest.artifacts.length, 1)
  await expectError(ev(store, c5, 'CASE_ARCHIVED', {}), 'GUARD_FAILED')
  const archived = await ev(store, c5, 'CASE_ARCHIVED', { manifest: { archived_at: 'now', artifacts: ['draft-1@v1'] } })
  assert.equal(archived.state.current_state, 'ARCHIVED')
  await expectError(store.putArtifact(c5, art('late-1', 'response_draft')), 'CASE_ARCHIVED')
  // DELIVERED + new version allowed, old delivered artifact untouched
  const c6 = 'C06-2027-0006F'
  await buildValidatingCase(store, c6)
  await recordAllGates(store, c6)
  await ev(store, c6, 'ALL_GATES_PASSED')
  await ev(store, c6, 'DELIVERY_CREATED', { checks: { delivery_versions_consistent: true }, manifest: { artifacts: [{ artifact_id: 'draft-1', version_id: 'v1' }] } })
  const v2 = await store.putArtifact(c6, art('draft-1', 'response_draft', 'v2', { dependency_refs: ['strategy-1', 'claim-1', 'obj-1'] }))
  assert.equal(v2.status, 'ACTIVE')
  const st6 = await store.loadCase(c6)
  assert.equal(st6.current_state, 'DELIVERED')
  assert.deepEqual(st6.delivery_manifest.artifacts, [{ artifact_id: 'draft-1', version_id: 'v1' }])
  const old = await store.getArtifact(c6, 'draft-1', 'v1')
  assert.equal(old.content.version, 'v1')
})

// ------------------------------------------------------------------ C-07
test('C-07 并发写入：串行锁 + 乐观版本检查，不丢更新不损坏文件', async () => {
  const root = makeRoot()
  const store = new CaseStore(root)
  const c = 'C07-2027-0007'
  await store.createCase({ case_id: c, jurisdiction: 'CN' })
  const results = await Promise.allSettled(Array.from({ length: 5 }, (_, i) => store.applyEvent(c, { event_type: 'SOURCE_ADDED', actor: 'tester', payload: { source: { source_file_id: `src-${i}`, filename: `${i}.pdf` } } }, { expectedRevision: 1 })))
  const ok = results.filter((r) => r.status === 'fulfilled')
  const failed = results.filter((r) => r.status === 'rejected')
  assert.equal(ok.length, 1, 'exactly one writer with expectedRevision=1 must succeed')
  assert.equal(failed.length, 4)
  for (const f of failed) assert.equal(f.reason.code, 'REVISION_CONFLICT')
  const st = await store.loadCase(c)
  assert.equal(st.revision, 2)
  assert.equal(st.source_files.length, 1)
  assert.equal(st.event_log.length, 2)
  // audit records the conflicts
  const audit = lines(path.join(caseDirOf(root, c), 'audit-log.jsonl'))
  assert.equal(audit.filter((a) => a.error_code === 'REVISION_CONFLICT').length, 4)
  // concurrent artifact writes are serialized and all applied
  const [a, b] = await Promise.all([
    store.putArtifact(c, art('x-1', 'analysis_note')),
    store.putArtifact(c, art('x-2', 'analysis_note')),
  ])
  assert.equal(a.status, 'ACTIVE'); assert.equal(b.status, 'ACTIVE')
  const st2 = await store.loadCase(c)
  assert.equal(st2.revision, 4)
  assert.equal(st2.artifacts.length, 2)
  // stale lock (owner older than staleLockMs) is recovered
  const lockDir = path.join(caseDirOf(root, c), '.lock')
  mkdirSync(lockDir, { recursive: true })
  writeFileSync(path.join(lockDir, 'owner.json'), JSON.stringify({ pid: 999999, token: 'dead', acquired_at: new Date(Date.now() - 3600_000).toISOString() }))
  const after = await ev(store, c, 'SOURCE_ADDED', { source: { source_file_id: 'src-after-stale', filename: 's.pdf' } })
  assert.equal(after.state.revision, 5)
  assert.ok(readdirSync(caseDirOf(root, c)).some((n) => n.startsWith('.lock.stale-')))
  assert.ok(!existsSync(lockDir), 'lock released after commit')
})

// ------------------------------------------------------------------ C-08
test('C-08 日志审计：追加事件、actor/时间/版本/失败原因，敏感内容不落盘', async () => {
  const root = makeRoot()
  const store = new CaseStore(root)
  const c = 'C08-2027-0008'
  await store.createCase({ case_id: c, jurisdiction: 'CN' })
  const secretPayload = {
    source: { source_file_id: 'src-sec', filename: 'secret.pdf', sha256: 'abc123' },
    token: 'TOPSECRET-TOKEN', nested: { password: 'p@ssw0rd', text: '机密正文内容', content: '机密内容二' },
  }
  await ev(store, c, 'SOURCE_ADDED', secretPayload, { actor: 'agent-ingest' })
  const rejected = await expectError(ev(store, c, 'USER_APPROVED', {}, { actor: 'agent-draft' }), 'INVALID_TRANSITION')
  assert.equal(rejected.code, 'INVALID_TRANSITION')
  const dir = caseDirOf(root, c)
  const eventLogText = readFileSync(path.join(dir, 'event-log.jsonl'), 'utf8')
  const auditText = readFileSync(path.join(dir, 'audit-log.jsonl'), 'utf8')
  for (const secret of ['TOPSECRET-TOKEN', 'p@ssw0rd', '机密正文内容', '机密内容二']) {
    assert.ok(!eventLogText.includes(secret), `event-log 不得包含敏感内容 ${secret}`)
    assert.ok(!auditText.includes(secret), `audit-log 不得包含敏感内容 ${secret}`)
  }
  const log = lines(path.join(dir, 'event-log.jsonl'))
  const added = log.find((e) => e.event_type === 'SOURCE_ADDED')
  assert.equal(added.actor, 'agent-ingest')
  assert.ok(added.timestamp)
  assert.equal(added.payload.token, '[REDACTED]')
  assert.equal(added.payload.nested.password, '[REDACTED]')
  assert.equal(added.payload.nested.text, '[REDACTED]')
  assert.equal(added.payload.source.source_file_id, 'src-sec')
  assert.ok(added.redacted_fields.includes('payload.token'))
  assert.ok(added.redacted_fields.includes('payload.nested.password'))
  const audit = lines(path.join(dir, 'audit-log.jsonl'))
  const applied = audit.find((a) => a.action === 'EVENT_APPLIED' && a.event_type === 'SOURCE_ADDED')
  assert.equal(applied.actor, 'agent-ingest')
  assert.equal(applied.case_id, c)
  assert.equal(applied.resulting_version, 'v2')
  assert.ok(applied.event_id)
  assert.ok(applied.timestamp)
  const rej = audit.find((a) => a.action === 'EVENT_REJECTED' && a.event_type === 'USER_APPROVED')
  assert.equal(rej.error_code, 'INVALID_TRANSITION')
  assert.equal(rej.actor, 'agent-draft')
  assert.ok(rej.reason.length > 0)
  assert.equal(rej.from_state, 'INGESTING')
  // failed task records error_code; retry only for retryable transient failures
  await store.saveTask(c, { task_id: 't-1', task_type: 'source.ingest', status: 'PENDING', input_refs: [], dependency_refs: [], output_refs: [] })
  await store.updateTask(c, 't-1', { status: 'FAILED', error_code: 'EPERM', retryable: false, error_message: 'permission denied' })
  await expectError(store.retryTask(c, 't-1'), 'TASK_RETRY_FORBIDDEN')
  await store.saveTask(c, { task_id: 't-2', task_type: 'source.ingest', status: 'PENDING', input_refs: [], dependency_refs: [], output_refs: [] })
  await store.updateTask(c, 't-2', { status: 'FAILED', error_code: 'ETIMEDOUT', retryable: true, error_message: 'timeout' })
  for (let i = 0; i < 3; i++) {
    const retried = await store.retryTask(c, 't-2')
    assert.equal(retried.status, 'PENDING')
    assert.equal(retried.attempts, i + 1)
    await store.updateTask(c, 't-2', { status: 'FAILED', error_code: 'ETIMEDOUT', retryable: true })
  }
  await expectError(store.retryTask(c, 't-2'), 'RETRY_EXHAUSTED')
  const audit2 = lines(path.join(dir, 'audit-log.jsonl'))
  assert.ok(audit2.some((a) => a.action === 'TASK_UPDATED' && a.task_id === 't-1' && a.error_code === 'EPERM'))
  assert.equal(audit2.filter((a) => a.action === 'TASK_RETRIED').length, 3)
  // task lifecycle: cannot SUCCEED without active output; cannot succeed with stale dependency
  await store.saveTask(c, { task_id: 't-3', task_type: 'draft.prepare', status: 'PENDING', input_refs: ['draft-1@v1'], dependency_refs: ['draft-1'], output_refs: [] })
  await expectError(store.updateTask(c, 't-3', { status: 'SUCCEEDED' }), 'TASK_CANNOT_SUCCEED')
  await expectError(store.updateTask(c, 't-3', { status: 'SUCCEEDED', output_refs: ['draft-1'] }), 'TASK_CANNOT_SUCCEED')
  const draft = await store.putArtifact(c, art('draft-1', 'response_draft', 'v1'))
  const done = await store.updateTask(c, 't-3', { status: 'SUCCEEDED', output_refs: ['draft-1'], executor: 'agent-draft' })
  assert.equal(done.status, 'SUCCEEDED')
  assert.equal(done.output_refs[0], 'draft-1')
})
