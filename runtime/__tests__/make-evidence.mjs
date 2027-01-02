// Generates the Phase C evidence artifacts (sample state, event log, recovery and
// dependency-invalidation evidence) into a target directory.
import { promises as fsp, mkdtempSync, rmSync, readFileSync, writeFileSync, readdirSync, mkdirSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { CaseStore, GATE_IDS } from '../oa-runtime.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const CRASH_CHILD = path.join(HERE, 'crash-child.mjs')
const outDir = path.resolve(process.argv[2] || path.join(HERE, '..', '..', '..', '..', '..', '03_runtime'))
await fsp.mkdir(outDir, { recursive: true })

let seq = 0
const art = (id, type, version = 'v1', extra = {}) => {
  const { content, ...rest } = extra
  return { artifact_id: id, artifact_type: type, version_id: version, created_by: 'oa-runtime-evidence', content: { artifact: id, version, ...(content || { seq: ++seq }) }, ...rest }
}
const ev = (store, caseId, event_type, payload = {}, actor = 'oa-runtime-evidence') => store.applyEvent(caseId, { event_type, actor, payload })
const GATE_REFS = {
  G1: ['src-oa@v1'],
  G2: ['ev-1@v1', 'ec-1@v1'],
  G3: ['lbr-1@v1', 'abm-1@v1'],
  G4: ['eng-1@v1', 'ec-1@v1'],
  G5: ['claim-diff-1@v1', 'claim-graph-1@v1', 'review-1@v1', 'abm-1@v1'],
  G6: ['draft-1@v1'],
}
const gatePass = (gateId, refs = GATE_REFS[gateId]) => ({ gate_id: gateId, status: 'PASS', checked_items: [`${gateId}-item`], findings: [], evidence_refs: refs, unresolved_risks: [], remediation_actions: [], artifact_version: refs[0], timestamp: new Date().toISOString() })

async function buildCase(store, caseId, { toDelivery = false } = {}) {
  await store.createCase({ case_id: caseId, jurisdiction: 'CN', procedure_type: 'invention_oa', application_number: 'CN202610000001.0', legal_baseline_id: 'CN-2026' })
  await store.putArtifact(caseId, art('src-oa', 'source_file', 'v1', { content: { filename: 'oa.pdf', sha256: 'sha256-oa-demo' } }))
  await store.putArtifact(caseId, art('src-ref', 'source_file', 'v1', { content: { filename: 'd1.pdf', sha256: 'sha256-d1-demo' } }))
  await store.putArtifact(caseId, art('ev-1', 'evidence_unit', 'v1', { dependency_refs: ['src-oa'], evidence_id: 'ev-1', verification_status: 'verified', content: { evidence_id: 'ev-1', source: 'd1.pdf', paragraph: '0012', verification_status: 'verified' } }))
  await store.putArtifact(caseId, art('oa-1', 'oa_analysis', 'v1', { dependency_refs: ['src-oa', 'ev-1'] }))
  await ev(store, caseId, 'SOURCE_VERIFIED', { checks: { required_sources_checked: true, critical_files_readable: true } })
  await ev(store, caseId, 'ANALYSIS_STARTED', { checks: { source_snapshot_locked: true } })
  await store.putArtifact(caseId, art('obj-1', 'objection_matrix', 'v1', { dependency_refs: ['oa-1'] }))
  await store.putArtifact(caseId, art('fm-1', 'feature_mapping', 'v1', { dependency_refs: ['oa-1'] }))
  await store.putArtifact(caseId, art('lbr-1', 'legal_baseline_record', 'v1', { content: { jurisdiction: 'CN', procedure: 'invention_oa', legal_instrument: '专利审查指南', version: '2023', effective_date: '2024-01-20', source_verified: true, clauses: ['第二部分第四章'] } }))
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
  await store.approveStrategy(caseId, { approved_by: 'user-a', scope: '接受策略 v1' })
  await ev(store, caseId, 'USER_APPROVED')
  await store.putArtifact(caseId, art('draft-1', 'response_draft', 'v1', { dependency_refs: ['strategy-1', 'claim-1', 'obj-1'] }))
  await ev(store, caseId, 'DRAFT_RENDERED', { drafts: [{ artifact_id: 'draft-1', version_id: 'v1', artifact_type: 'response_draft', status: 'ACTIVE' }] })
  if (toDelivery) {
    for (const id of GATE_IDS) await store.recordGate(caseId, gatePass(id))
    await ev(store, caseId, 'ALL_GATES_PASSED')
    await ev(store, caseId, 'DELIVERY_CREATED', { checks: { delivery_versions_consistent: true }, manifest: { artifacts: [{ artifact_id: 'draft-1', version_id: 'v1' }], versions: { draft: 'v1' } } })
  }
}

// 1) canonical sample case (to DELIVERED) -> sample-case-state.json + event-log.json
const root1 = mkdtempSync(path.join(os.tmpdir(), 'oa-ev-'))
const s1 = new CaseStore(root1)
await buildCase(s1, 'OA-2027-0001', { toDelivery: true })
const sample = await s1.loadCase('OA-2027-0001')
writeFileSync(path.join(outDir, 'sample-case-state.json'), JSON.stringify(sample, null, 2))
writeFileSync(path.join(outDir, 'event-log.json'), JSON.stringify(sample.event_log, null, 2))
const caseDir1 = path.join(root1, 'cases', 'OA-2027-0001')
const audit = readFileSync(path.join(caseDir1, 'audit-log.jsonl'), 'utf8').split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l))
writeFileSync(path.join(outDir, 'audit-log.json'), JSON.stringify(audit, null, 2))

// 2) crash recovery evidence
const root2 = mkdtempSync(path.join(os.tmpdir(), 'oa-ev-'))
const s2 = new CaseStore(root2)
const c2 = 'OA-2027-0002'
await s2.createCase({ case_id: c2, jurisdiction: 'CN' })
const dir2 = path.join(root2, 'cases', c2)
const recovery = { generated_at: new Date().toISOString(), runtime: 'oa-runtime.mjs 2.1.1', runs: [] }
const runFault = async (fault, eventId, sourceId) => {
  const before = await s2.loadCase(c2)
  const event = { event_id: eventId, event_type: 'SOURCE_ADDED', actor: 'fault-runner', payload: { source: { source_file_id: sourceId, filename: `${sourceId}.pdf` } } }
  const r = spawnSync(process.execPath, [CRASH_CHILD, root2, c2, JSON.stringify(event)], { env: { ...process.env, OA_RUNTIME_FAULT: fault }, encoding: 'utf8' })
  const afterCrash = await s2.loadCase(c2)
  const tmpFiles = readdirSync(path.join(dir2, 'snapshots')).filter((n) => n.includes('.tmp-'))
  const statusBefore = JSON.parse(readFileSync(path.join(dir2, 'event-status.json'), 'utf8'))[eventId] ?? 'pending'
  const rec = await s2.recoverCase(c2)
  recovery.runs.push({
    fault, event_id: eventId, child_exit: r.status,
    state_revision_before_crash: before.revision, revision_after_crash: afterCrash.revision,
    source_files_after_crash: afterCrash.source_files.length, tmp_files_left: tmpFiles,
    event_status_before_recovery: statusBefore,
    replayed: rec.replayed, failed: rec.failed, revision_after_recovery: rec.state.revision,
    source_files_after_recovery: rec.state.source_files.length,
    event_occurrences_in_state: rec.state.event_log.filter((e) => e.event_id === eventId).length,
    event_status_after_recovery: JSON.parse(readFileSync(path.join(dir2, 'event-status.json'), 'utf8'))[eventId],
    tmp_files_after_recovery: readdirSync(path.join(dir2, 'snapshots')).filter((n) => n.includes('.tmp-')),
  })
}
await runFault('after-log-append', 'evt-crash-a', 'src-a')
await runFault('after-commit', 'evt-crash-b', 'src-b')
await runFault('event-tmp', 'evt-crash-c', 'src-c')
// corrupt pointer fallback
writeFileSync(path.join(dir2, 'current.json'), '{"case_id": "OA-2027-0002", "snapshot": ')
const notes = []
const fb = await s2.loadCase(c2, { onNote: (n) => notes.push(...n) })
recovery.pointer_fallback = { revision_after: fb.revision, notes }
writeFileSync(path.join(outDir, 'recovery-evidence.json'), JSON.stringify(recovery, null, 2))

// 3) dependency invalidation evidence
const root3 = mkdtempSync(path.join(os.tmpdir(), 'oa-ev-'))
const s3 = new CaseStore(root3)
const c3 = 'OA-2027-0003'
await buildCase(s3, c3)
for (const id of GATE_IDS) await s3.recordGate(c3, gatePass(id))
await s3.saveTask(c3, { task_id: 'task-deliver', task_type: 'delivery.package', status: 'PENDING', input_refs: ['draft-1@v1'], dependency_refs: ['draft-1'], output_refs: [] })
const before = await s3.loadCase(c3)
const res = await ev(s3, c3, 'SOURCE_REPLACED', { source: { source_file_id: 'src-oa', filename: 'oa-replaced.pdf' }, evidence_snapshot_version: 'v2' })
const after = res.state
const inv = {
  generated_at: new Date().toISOString(),
  case_id: c3,
  triggering_event: res.event,
  before: {
    current_state: before.current_state, revision: before.revision,
    artifacts: before.artifacts.map((a) => ({ artifact_id: a.artifact_id, version_id: a.version_id, artifact_type: a.artifact_type, layer: a.layer, status: a.status })),
    gates: before.gate_results.map((g) => ({ gate_id: g.gate_id, status: g.status })),
    tasks: before.tasks.map((t) => ({ task_id: t.task_id, status: t.status })),
    approval: before.approval,
  },
  after: {
    current_state: after.current_state, revision: after.revision,
    artifacts: after.artifacts.map((a) => ({ artifact_id: a.artifact_id, version_id: a.version_id, artifact_type: a.artifact_type, layer: a.layer, status: a.status, stale_reason: a.stale_reason || null })),
    gates: after.gate_results.map((g) => ({ gate_id: g.gate_id, status: g.status, previous_status: g.previous_status || null, stale_reason: g.stale_reason || null })),
    tasks: after.tasks.map((t) => ({ task_id: t.task_id, status: t.status, invalidated_by: t.invalidated_by || [] })),
    approval: after.approval,
    strategy_status: after.strategy?.status || null,
  },
  affected_artifacts: res.event.affected_artifacts,
}
writeFileSync(path.join(outDir, 'dependency-invalidation.json'), JSON.stringify(inv, null, 2))

console.log('evidence written to', outDir)
console.log('recovery runs:', JSON.stringify(recovery.runs.map((r) => ({ fault: r.fault, exit: r.child_exit, after_crash: r.revision_after_crash, tmp: r.tmp_files_left.length, replayed: r.replayed, after_recovery: r.revision_after_recovery, occ: r.event_occurrences_in_state }))))
console.log('pointer fallback:', JSON.stringify(recovery.pointer_fallback))
console.log('invalidated:', res.event.affected_artifacts.join(','))
console.log('gates stale:', inv.after.gates.map((g) => `${g.gate_id}:${g.status}`).join(' '))
console.log('tasks:', inv.after.tasks.map((t) => `${t.task_id}:${t.status}`).join(' '))
console.log('approval:', inv.after.approval.status, 'strategy:', inv.after.strategy_status)
for (const r of [root1, root2, root3]) { try { rmSync(r, { recursive: true, force: true }) } catch { /* ignore */ } }
