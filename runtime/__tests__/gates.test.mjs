// Phase E acceptance tests: quality gates G1-G6 (E-01..E-06) and risk closure (E-07).
// Run: node --test runtime/__tests__/gates.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { CaseStore, GATE_IDS } from '../oa-runtime.mjs'

const tmpRoots = []
function makeRoot() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'oa-e-'))
  tmpRoots.push(dir)
  return dir
}
test.after(() => {
  for (const dir of tmpRoots) {
    try { rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

let seq = 0
const art = (id, type, version = 'v1', extra = {}) => {
  const { content, ...rest } = extra
  return { artifact_id: id, artifact_type: type, version_id: version, created_by: 'tester', content: content ?? { artifact: id, version, seq: ++seq }, ...rest }
}
const ev = (store, caseId, event_type, payload = {}) => store.applyEvent(caseId, { event_type, actor: 'tester', payload })

async function expectError(promise, code, rule) {
  try {
    await promise
    assert.fail(`expected error ${code}${rule ? ` (${rule})` : ''}`)
  } catch (error) {
    if (error?.code !== code) throw new Error(`expected ${code}, got ${error?.code}: ${error?.message}`)
    if (rule && error.details?.rule !== rule) throw new Error(`expected rule ${rule}, got ${error.details?.rule}: ${error.message}`)
    return error
  }
}

const GATE_REFS = {
  G1: ['src-oa@v1'],
  G2: ['ev-1@v1', 'ec-1@v1'],
  G3: ['lbr-1@v1', 'abm-1@v1'],
  G4: ['eng-1@v1', 'ec-1@v1'],
  G5: ['claim-diff-1@v1', 'claim-graph-1@v1', 'review-1@v1', 'abm-1@v1'],
  G6: ['draft-1@v1'],
}
const gatePass = (gateId, refs = GATE_REFS[gateId], over = {}) => ({
  gate_id: gateId,
  status: 'PASS',
  checked_items: [`${gateId}-item`],
  findings: [],
  evidence_refs: refs,
  unresolved_risks: [],
  remediation_actions: [],
  artifact_version: refs[0],
  timestamp: new Date().toISOString(),
  ...over,
})
async function recordAllGates(store, caseId) {
  for (const id of GATE_IDS) await store.recordGate(caseId, gatePass(id))
}

const legalBaseline = () => ({ jurisdiction: 'CN', procedure: 'invention_oa', legal_instrument: '专利审查指南', version: '2023', effective_date: '2024-01-20', source_verified: true, clauses: ['第二部分第四章'] })
const engFindings = () => ({ findings: [{ id: 'EF1', disclosure_level: 'explicit', basis: '原始说明书第 3 段' }] })
const evidenceCards = () => ({ cards: [{ evidence_id: 'ev-1', source: 'd1.pdf', public_date: '2020-01-01', read_scope: '段落 0012-0015', proves: '公开 A', does_not_prove: '公开 F1' }] })
const amendmentBasis = (status = 'verified') => ({ entries: [{ feature_change: 'F1 限定', before: '包括 A', after: '包括 A，A 为…', original_basis: '原始说明书第 3 段', derivation_chain: '原文直接记载', risk: '低', verification_status: status }] })
const claimDiff = () => ({ claims: [{ claim_id: 'C1', before: '包括 A', after: '包括 A，A 为…', changes: ['限定 A'] }] })
const claimGraph = () => ({ nodes: [{ claim_id: 'C1', type: 'independent' }, { claim_id: 'C2', type: 'dependent' }], edges: [{ from: 'C2', to: 'C1' }] })
const reviewFindings = (over = {}) => ({ review_id: 'RV-1', review_independence_mode: 'isolated-subagent', findings: [], recheck_conclusion: 'PASS', ...over })

// Builds a case in VALIDATING with a complete, internally consistent artifact set.
async function buildGateCase(store, caseId) {
  await store.createCase({ case_id: caseId, jurisdiction: 'CN', application_number: 'CN202610000001.0' })
  await store.putArtifact(caseId, art('src-oa', 'source_file', 'v1', { content: { filename: 'oa.pdf', sha256: 'sha-oa' } }))
  await store.putArtifact(caseId, art('claim-1', 'claim_set', 'v1', { content: { claims: [{ id: 'C1', text: '一种装置，包括 A。' }] } }))
  await store.putArtifact(caseId, art('ev-1', 'evidence_unit', 'v1', { dependency_refs: ['src-oa'], evidence_id: 'ev-1', verification_status: 'verified', content: { evidence_id: 'ev-1', source: 'd1.pdf', paragraph: '0012', verification_status: 'verified' } }))
  await ev(store, caseId, 'SOURCE_VERIFIED', { checks: { required_sources_checked: true, critical_files_readable: true } })
  await ev(store, caseId, 'ANALYSIS_STARTED', { checks: { source_snapshot_locked: true } })
  await store.putArtifact(caseId, art('obj-1', 'objection_matrix', 'v1', { dependency_refs: ['src-oa', 'ev-1'] }))
  await store.putArtifact(caseId, art('fm-1', 'feature_mapping', 'v1', { dependency_refs: ['src-oa'] }))
  await store.putArtifact(caseId, art('lbr-1', 'legal_baseline_record', 'v1', { content: legalBaseline() }))
  await store.putArtifact(caseId, art('eng-1', 'engineering_findings', 'v1', { content: engFindings() }))
  await store.putArtifact(caseId, art('ec-1', 'evidence_cards', 'v1', { dependency_refs: ['ev-1'], content: evidenceCards() }))
  await store.putArtifact(caseId, art('abm-1', 'amendment_basis_matrix', 'v1', { content: amendmentBasis() }))
  await store.putArtifact(caseId, art('claim-diff-1', 'claim_diff', 'v1', { content: claimDiff() }))
  await store.putArtifact(caseId, art('claim-graph-1', 'claim_graph', 'v1', { content: claimGraph() }))
  await store.putArtifact(caseId, art('review-1', 'review_findings', 'v1', { content: reviewFindings() }))
  await store.putArtifact(caseId, art('strategy-1', 'strategy', 'v1', { risks: [{ id: 'r1', severity: 'P2', description: '范围风险' }], dependency_refs: ['obj-1'] }))
  await ev(store, caseId, 'ANALYSIS_COMPLETED', { checks: { required_analysis_outputs_present: true, critical_claims_traceable: true } })
  await ev(store, caseId, 'STRATEGY_SUBMITTED')
  await store.approveStrategy(caseId, { approved_by: 'user-a', strategy_version: 'v1', claim_set_version: 'v1', evidence_snapshot_version: 'v1' })
  await ev(store, caseId, 'USER_APPROVED')
  await store.putArtifact(caseId, art('draft-1', 'response_draft', 'v1', { dependency_refs: ['strategy-1', 'claim-1', 'obj-1'] }))
  await ev(store, caseId, 'DRAFT_RENDERED', { drafts: [{ artifact_id: 'draft-1', version_id: 'v1', artifact_type: 'response_draft', status: 'ACTIVE' }] })
  return caseId
}

test('E-01 G1 文件完整性与解析质量：关键文件可读、源文件 ACTIVE 才可 PASS，缺失/不可读阻断', async () => {
  const store = new CaseStore(makeRoot())
  const c = 'E01-2027-0001'
  await buildGateCase(store, c)
  let st = await store.recordGate(c, gatePass('G1'))
  assert.equal(st.gate_results.at(-1).status, 'PASS')
  assert.deepEqual(st.gate_results.at(-1).evidence_refs, ['src-oa@v1'])

  // negative: no source/parse artifact referenced
  await expectError(store.recordGate(c, gatePass('G1', ['draft-1@v1'])), 'GATE_RULE', 'source_ref_missing')
  // negative: superseded source version is not ACTIVE evidence
  await store.putArtifact(c, art('src-oa', 'source_file', 'v2', { content: { filename: 'oa-v2.pdf', sha256: 'sha-oa-v2' } }))
  await expectError(store.recordGate(c, gatePass('G1', ['src-oa@v1'])), 'GATE_RULE', 'inactive_ref')
  st = await store.recordGate(c, gatePass('G1', ['src-oa@v2']))
  assert.equal(st.gate_results.at(-1).status, 'PASS')

  // negative: critical files not confirmed readable -> G1 PASS rejected, cannot enter analysis
  const c2 = 'E01-2027-0001B'
  await store.createCase({ case_id: c2, jurisdiction: 'CN' })
  await store.putArtifact(c2, art('src-oa', 'source_file', 'v1', { content: { filename: 'oa.pdf', sha256: 'sha-oa' } }))
  await expectError(store.recordGate(c2, gatePass('G1', ['src-oa@v1'])), 'GATE_RULE', 'critical_files_readable')
  await expectError(ev(store, c2, 'SOURCE_VERIFIED', { checks: { required_sources_checked: true, critical_files_readable: false } }), 'GUARD_FAILED')
  await expectError(ev(store, c2, 'ANALYSIS_STARTED', { checks: { source_snapshot_locked: true } }), 'INVALID_TRANSITION')
  // missing/unreadable critical source -> BLOCKED with a P1 risk; G1 PASS still rejected
  const blocked = await ev(store, c2, 'SOURCE_BLOCKED', { unresolved_risks: [{ id: 'risk-src', severity: 'P1', description: '关键源文件缺失/不可读' }] })
  assert.equal(blocked.state.current_state, 'BLOCKED')
  assert.ok(blocked.state.unresolved_risks.some((r) => r.blocking && r.severity === 'P1'))
  await expectError(store.recordGate(c2, gatePass('G1', ['src-oa@v1'])), 'GATE_RULE', 'open_blocking_risk')
})

test('E-02 G2 事实与证据：证据须 ACTIVE 且已核验，未核验/撤回/来源不明不得 PASS', async () => {
  const store = new CaseStore(makeRoot())
  const c = 'E02-2027-0002'
  await buildGateCase(store, c)
  let st = await store.recordGate(c, gatePass('G2'))
  assert.equal(st.gate_results.at(-1).status, 'PASS')
  // negative: no evidence artifact referenced
  await expectError(store.recordGate(c, gatePass('G2', ['draft-1@v1'])), 'GATE_RULE', 'evidence_ref_missing')

  // negative: evidence unit not verified
  const c2 = 'E02-2027-0002B'
  await store.createCase({ case_id: c2, jurisdiction: 'CN' })
  await store.putArtifact(c2, art('ev-pending', 'evidence_unit', 'v1', { evidence_id: 'ev-pending', verification_status: 'pending', content: { evidence_id: 'ev-pending', source: 'd1.pdf', paragraph: '0012' } }))
  await expectError(store.recordGate(c2, gatePass('G2', ['ev-pending@v1'])), 'GATE_RULE', 'evidence_unverified')
  // negative: evidence marked revoked inside its content
  await store.putArtifact(c2, art('ev-rev', 'evidence_unit', 'v1', { evidence_id: 'ev-rev', verification_status: 'verified', content: { evidence_id: 'ev-rev', source: 'd1.pdf', revoked: true, verification_status: 'verified' } }))
  await expectError(store.recordGate(c2, gatePass('G2', ['ev-rev@v1'])), 'GATE_RULE', 'evidence_revoked')

  // negative: evidence revoked by event -> evidence STALE + blocking risk; G2 PASS rejected
  const c3 = 'E02-2027-0002C'
  await buildGateCase(store, c3)
  const revoked = await ev(store, c3, 'EVIDENCE_REVOKED', { evidence_ids: ['ev-1'] })
  assert.equal(revoked.state.artifacts.find((a) => a.artifact_id === 'ev-1').status, 'STALE')
  assert.ok(revoked.state.unresolved_risks.some((r) => r.blocking && r.severity === 'P1'))
  await expectError(store.recordGate(c3, gatePass('G2', ['ev-1@v1', 'ec-1@v1'])), 'GATE_RULE', 'inactive_ref')
  // resolving the risk does not revive revoked evidence: G2 still rejected
  const risk = revoked.state.unresolved_risks.find((r) => r.description.includes('证据已撤回'))
  const resolved = await store.resolveRisk(c3, risk.id, { resolved_by: 'user-a', resolution: '已移除对该证据的引用', recheck_evidence: '复核记录 R-1' })
  assert.equal(resolved.unresolved_risks.find((r) => r.id === risk.id).status, 'resolved')
  await expectError(store.recordGate(c3, gatePass('G2', ['ev-1@v1', 'ec-1@v1'])), 'GATE_RULE', 'inactive_ref')
})

test('E-03 G3 法律合规：法律基准须已核验且信息完整，修改依据须逐条 verified', async () => {
  const store = new CaseStore(makeRoot())
  const c = 'E03-2027-0003'
  await buildGateCase(store, c)
  let st = await store.recordGate(c, gatePass('G3'))
  assert.equal(st.gate_results.at(-1).status, 'PASS')
  // negative: legal_baseline_record not referenced
  await expectError(store.recordGate(c, gatePass('G3', ['abm-1@v1'])), 'GATE_RULE', 'legal_baseline_ref_missing')

  // negative: legal baseline not source-verified
  const c2 = 'E03-2027-0003B'
  await store.createCase({ case_id: c2, jurisdiction: 'CN' })
  await store.putArtifact(c2, art('lbr-bad', 'legal_baseline_record', 'v1', { content: { ...legalBaseline(), source_verified: false } }))
  await expectError(store.recordGate(c2, gatePass('G3', ['lbr-bad@v1'])), 'GATE_RULE', 'legal_baseline_unverified')
  // negative: missing effective_date
  await store.putArtifact(c2, art('lbr-bad', 'legal_baseline_record', 'v2', { content: { jurisdiction: 'CN', procedure: 'invention_oa', legal_instrument: '专利审查指南', version: '2023', source_verified: true } }))
  await expectError(store.recordGate(c2, gatePass('G3', ['lbr-bad@v2'])), 'GATE_RULE', 'legal_baseline_incomplete')
  // negative: no legal baseline at all
  const c3 = 'E03-2027-0003C'
  await store.createCase({ case_id: c3, jurisdiction: 'CN' })
  await store.putArtifact(c3, art('abm-1', 'amendment_basis_matrix', 'v1', { content: amendmentBasis() }))
  await expectError(store.recordGate(c3, gatePass('G3', ['abm-1@v1'])), 'GATE_RULE', 'legal_baseline_missing')

  // negative: one amendment basis entry not verified -> G3 rejected
  await store.putArtifact(c, art('abm-bad', 'amendment_basis_matrix', 'v1', { content: amendmentBasis('pending') }))
  await expectError(store.recordGate(c, gatePass('G3')), 'GATE_RULE', 'amendment_basis_unverified')
  await store.putArtifact(c, art('abm-bad', 'amendment_basis_matrix', 'v2', { content: amendmentBasis('verified') }))
  st = await store.recordGate(c, gatePass('G3'))
  assert.equal(st.gate_results.at(-1).status, 'PASS')
})

test('E-04 G4 技术正确性：设计目的/推断不得写成已验证效果，外推整机须有验证依据', async () => {
  const store = new CaseStore(makeRoot())
  const c = 'E04-2027-0004'
  await buildGateCase(store, c)
  let st = await store.recordGate(c, gatePass('G4'))
  assert.equal(st.gate_results.at(-1).status, 'PASS')
  // negative: engineering findings not referenced
  await expectError(store.recordGate(c, gatePass('G4', ['ec-1@v1'])), 'GATE_RULE', 'engineering_ref_missing')

  // negative: design purpose written as verified effect without test data
  await store.putArtifact(c, art('eng-1', 'engineering_findings', 'v2', { content: { findings: [{ id: 'EF1', disclosure_level: 'explicit', basis: '设计目的：提高散热效率', claimed_effect_verified: true }] } }))
  await expectError(store.recordGate(c, gatePass('G4', ['eng-1@v2', 'ec-1@v1'])), 'GATE_RULE', 'effect_without_data')
  // negative: hypothesis claiming verified effect (even with a test_data label)
  await store.putArtifact(c, art('eng-1', 'engineering_findings', 'v3', { content: { findings: [{ id: 'EF1', disclosure_level: 'hypothesis', basis: '可能降低结露', verified_effect: true, test_data: '未测试' }] } }))
  await expectError(store.recordGate(c, gatePass('G4', ['eng-1@v3', 'ec-1@v1'])), 'GATE_RULE', 'effect_without_data')
  // negative: component rating extrapolated to system without system validation
  await store.putArtifact(c, art('eng-1', 'engineering_findings', 'v4', { content: { findings: [{ id: 'EF1', disclosure_level: 'external_general_knowledge', basis: 'TEC 规格书 Qmax', extrapolated_to_system: true }] } }))
  await expectError(store.recordGate(c, gatePass('G4', ['eng-1@v4', 'ec-1@v1'])), 'GATE_RULE', 'extrapolation_without_data')
  // negative: invalid disclosure level (e.g. 'verified_effect')
  await store.putArtifact(c, art('eng-1', 'engineering_findings', 'v5', { content: { findings: [{ id: 'EF1', disclosure_level: 'verified_effect', basis: 'x' }] } }))
  await expectError(store.recordGate(c, gatePass('G4', ['eng-1@v5', 'ec-1@v1'])), 'GATE_RULE', 'disclosure_level_invalid')
  // positive: verified effect backed by real test data
  await store.putArtifact(c, art('eng-1', 'engineering_findings', 'v6', { content: { findings: [{ id: 'EF1', disclosure_level: 'explicit', basis: '整机热测试报告 T-01', claimed_effect_verified: true, test_data: 'T-01 实测：满载温升 12K' }] } }))
  st = await store.recordGate(c, gatePass('G4', ['eng-1@v6', 'ec-1@v1']))
  assert.equal(st.gate_results.at(-1).status, 'PASS')
})

test('E-05 G5 权利要求与独立红队：Claim Diff/Graph/修改依据/独立审查全部合格才 PASS', async () => {
  const store = new CaseStore(makeRoot())
  const c = 'E05-2027-0005'
  await buildGateCase(store, c)
  let st = await store.recordGate(c, gatePass('G5'))
  assert.equal(st.gate_results.at(-1).status, 'PASS')
  // negative: refs miss required claim artifacts
  await expectError(store.recordGate(c, gatePass('G5', ['claim-diff-1@v1', 'abm-1@v1', 'review-1@v1'])), 'GATE_RULE', 'claim_graph_ref_missing')
  // negative: dangling claim graph edge
  await store.putArtifact(c, art('claim-graph-bad', 'claim_graph', 'v1', { content: { nodes: [{ claim_id: 'C1', type: 'independent' }], edges: [{ from: 'C1', to: 'C9' }] } }))
  await expectError(store.recordGate(c, gatePass('G5')), 'GATE_RULE', 'claim_graph_dangling')
  // negative: cycle in claim graph
  await store.putArtifact(c, art('claim-graph-bad', 'claim_graph', 'v2', { content: { nodes: [{ claim_id: 'C1', type: 'independent' }, { claim_id: 'C2', type: 'dependent' }], edges: [{ from: 'C2', to: 'C1' }, { from: 'C1', to: 'C2' }] } }))
  await expectError(store.recordGate(c, gatePass('G5')), 'GATE_RULE', 'claim_graph_cycle')
  await store.putArtifact(c, art('claim-graph-bad', 'claim_graph', 'v3', { content: claimGraph() }))
  // negative: open P1 finding in independent review
  await store.putArtifact(c, art('review-1', 'review_findings', 'v2', { content: reviewFindings({ findings: [{ id: 'RF1', severity: 'P1', status: 'open', description: '修改超范围' }] }) }))
  await expectError(store.recordGate(c, gatePass('G5', ['claim-diff-1@v1', 'claim-graph-1@v1', 'review-1@v2', 'abm-1@v1'])), 'GATE_RULE', 'review_open_p0_p1')
  // positive: the same P1 finding is resolved with recheck
  await store.putArtifact(c, art('review-1', 'review_findings', 'v3', { content: reviewFindings({ findings: [{ id: 'RF1', severity: 'P1', status: 'resolved', description: '修改超范围（已删除）', recheck: '复核确认已删除' }] }) }))
  st = await store.recordGate(c, gatePass('G5', ['claim-diff-1@v1', 'claim-graph-1@v1', 'review-1@v3', 'abm-1@v1']))
  assert.equal(st.gate_results.at(-1).status, 'PASS')

  // negative: missing independent review artifact
  const c3 = 'E05-2027-0005C'
  await store.createCase({ case_id: c3, jurisdiction: 'CN' })
  await store.putArtifact(c3, art('claim-diff-1', 'claim_diff', 'v1', { content: claimDiff() }))
  await store.putArtifact(c3, art('claim-graph-1', 'claim_graph', 'v1', { content: claimGraph() }))
  await store.putArtifact(c3, art('abm-1', 'amendment_basis_matrix', 'v1', { content: amendmentBasis() }))
  await expectError(store.recordGate(c3, gatePass('G5', ['claim-diff-1@v1', 'claim-graph-1@v1', 'abm-1@v1'])), 'GATE_RULE', 'independent_review_missing')
})

test('E-06 G6 文书交付与绕过防护：缺闸门/旧版文书/未确认策略均被阻断，六道 PASS 后按序交付', async () => {
  const store = new CaseStore(makeRoot())
  const c = 'E06-2027-0006'
  await buildGateCase(store, c)
  // negative: gates incomplete -> ALL_GATES_PASSED blocked, nothing auto-filled
  await store.recordGate(c, gatePass('G1'))
  await expectError(ev(store, c, 'ALL_GATES_PASSED'), 'GUARD_FAILED')
  let st = await store.loadCase(c)
  assert.equal(st.current_state, 'VALIDATING')
  assert.equal(st.gate_results.length, 1)

  // negative: a STALE gate blocks G6 PASS
  for (const id of ['G2', 'G3', 'G4', 'G5']) await store.recordGate(c, gatePass(id))
  await store.putArtifact(c, art('eng-1', 'engineering_findings', 'v2', { content: engFindings() }))
  st = await store.loadCase(c)
  assert.equal(st.gate_results.find((g) => g.gate_id === 'G4').status, 'STALE')
  await expectError(store.recordGate(c, gatePass('G6')), 'GATE_RULE', 'stale_gate')
  await store.recordGate(c, gatePass('G4', ['eng-1@v2', 'ec-1@v1']))

  // negative: G6 PASS referencing a superseded draft version
  await store.putArtifact(c, art('draft-1', 'response_draft', 'v2', { dependency_refs: ['strategy-1', 'claim-1', 'obj-1'] }))
  await expectError(store.recordGate(c, gatePass('G6', ['draft-1@v1'])), 'GATE_RULE', 'inactive_ref')
  // negative: another ACTIVE draft exists that the gate does not reference -> version mismatch
  await store.putArtifact(c, art('draft-2', 'response_draft', 'v1', { dependency_refs: ['strategy-1', 'claim-1', 'obj-1'] }))
  await expectError(store.recordGate(c, gatePass('G6', ['draft-1@v2'])), 'GATE_RULE', 'draft_version_mismatch')
  st = await store.recordGate(c, gatePass('G6', ['draft-1@v2', 'draft-2@v1']))
  assert.equal(st.gate_results.at(-1).status, 'PASS')

  // six gates PASS + valid approval -> DELIVERY_READY; delivery requires a manifest
  await ev(store, c, 'ALL_GATES_PASSED')
  st = await store.loadCase(c)
  assert.equal(st.current_state, 'DELIVERY_READY')
  await expectError(ev(store, c, 'DELIVERY_CREATED', { artifacts: [] }), 'GUARD_FAILED')
  await expectError(ev(store, c, 'DELIVERY_CREATED'), 'GUARD_FAILED')
  st = await store.loadCase(c)
  assert.equal(st.current_state, 'DELIVERY_READY')
  const delivered = await ev(store, c, 'DELIVERY_CREATED', { artifacts: ['draft-1@v2'], manifest: { artifacts: ['draft-1@v2'], generated_at: new Date().toISOString() } })
  assert.equal(delivered.state.current_state, 'DELIVERED')

  // negative: strategy approval invalidated by an amendment -> ALL_GATES_PASSED blocked
  const c2 = 'E06-2027-0006B'
  await buildGateCase(store, c2)
  await recordAllGates(store, c2)
  const amended = await ev(store, c2, 'CLAIM_AMENDED', { claim_set_version: 'v2', changed_claims: ['C1'] })
  assert.equal(amended.state.approval.status, 'INVALIDATED')
  assert.ok(amended.state.artifacts.some((a) => a.artifact_id === 'claim-diff-1' && a.status === 'STALE'))
  assert.equal(amended.state.gate_results.find((g) => g.gate_id === 'G5').status, 'STALE')
  await expectError(ev(store, c2, 'ALL_GATES_PASSED'), 'GUARD_FAILED')
  st = await store.loadCase(c2)
  assert.equal(st.current_state, 'VALIDATING')

  // negative: user asking to skip a gate does not produce a PASS
  const c3 = 'E06-2027-0006C'
  await buildGateCase(store, c3)
  await expectError(store.recordGate(c3, gatePass('G2', [], { checked_items: ['G2-item'], evidence_refs: [], artifact_version: 'draft-1@v1' })), 'GATE_RULE')
  await expectError(store.recordGate(c3, gatePass('G3', [], { user_skip_requested: true, artifact_version: 'draft-1@v1' })), 'GATE_RULE')
  // negative: WAIVED cannot cover a non-waivable item
  await expectError(store.recordGate(c3, gatePass('G6', ['draft-1@v1'], { status: 'WAIVED', waived_items: ['final_document_version_consistency'], waiver: { authorized_by: 'user-a', reason: '想跳过', residual_risk: '无' } })), 'WAIVER_NOT_ALLOWED')
  // negative: BLOCKED is not auto-converted by ALL_GATES_PASSED
  await store.recordGate(c3, gatePass('G1'))
  await store.recordGate(c3, gatePass('G2', GATE_REFS.G2, { status: 'BLOCKED' }))
  await expectError(ev(store, c3, 'ALL_GATES_PASSED'), 'GUARD_FAILED')
  st = await store.loadCase(c3)
  assert.equal(st.gate_results.at(-1).gate_id, 'G2')
  assert.equal(st.gate_results.at(-1).status, 'BLOCKED')
})

test('E-07 风险闭环：GATE_FAILED P1 进入修订，风险未复核/未解决时不得放行，解决后可交付', async () => {
  const store = new CaseStore(makeRoot())
  const c = 'E07-2027-0007'
  await buildGateCase(store, c)
  await recordAllGates(store, c)
  await store.recordGate(c, {
    ...gatePass('G5'),
    status: 'FAIL',
    findings: [{ id: 'RF1', severity: 'P1', status: 'open', description: '独立审查发现修改超范围' }],
    remediation_actions: ['删除超范围特征，重新生成 Claim Diff'],
  })
  // recording a FAIL gate does not move the state by itself; GATE_FAILED carries the finding + remediation route
  const failed = await ev(store, c, 'GATE_FAILED', { gate_id: 'G5', finding: { id: 'risk-rf1', severity: 'P1', description: '修改超范围待复核', route: 'revise_draft' } })
  assert.equal(failed.state.current_state, 'REVISION_REQUIRED')
  assert.ok(failed.state.unresolved_risks.some((r) => r.id === 'risk-rf1' && r.status === 'open' && r.blocking))

  // negative: cannot go straight to ALL_GATES_PASSED from REVISION_REQUIRED
  await expectError(ev(store, c, 'ALL_GATES_PASSED'), 'INVALID_TRANSITION')
  // negative: REVISION_READY without recorded remediation
  await expectError(ev(store, c, 'REVISION_READY'), 'GUARD_FAILED')
  const ready = await ev(store, c, 'REVISION_READY', { remediation: '已删除超范围特征并重新生成 Claim Diff' })
  assert.equal(ready.state.current_state, 'VALIDATING')

  // negative: gate FAIL leaves an open P1 risk -> ALL_GATES_PASSED blocked
  await expectError(ev(store, c, 'ALL_GATES_PASSED'), 'GUARD_FAILED')
  // negative: resolving a blocking risk without recheck evidence
  await expectError(store.resolveRisk(c, 'risk-rf1', { resolved_by: 'user-a', resolution: '已修复' }), 'RECHECK_REQUIRED')
  await expectError(store.resolveRisk(c, 'risk-rf1', { resolved_by: 'user-a', resolution: '已修复', recheck_evidence: '   ' }), 'RECHECK_REQUIRED')
  // positive: resolved with recheck evidence
  let st = await store.resolveRisk(c, 'risk-rf1', { resolved_by: 'user-a', resolution: '已删除超范围特征', recheck_evidence: '复核记录 R-2：Claim Diff 已更新，无新增超范围' })
  const risk = st.unresolved_risks.find((r) => r.id === 'risk-rf1')
  assert.equal(risk.status, 'resolved')
  assert.equal(risk.recheck_evidence, '复核记录 R-2：Claim Diff 已更新，无新增超范围')
  // negative: double resolve
  await expectError(store.resolveRisk(c, 'risk-rf1', { resolved_by: 'user-a', resolution: '再次修复', recheck_evidence: 'R-3' }), 'RISK_ALREADY_RESOLVED')
  // negative: unknown risk / bad input
  await expectError(store.resolveRisk(c, 'no-such-risk', { resolved_by: 'user-a', resolution: 'x', recheck_evidence: 'y' }), 'RISK_NOT_FOUND')
  await expectError(store.resolveRisk(c, 'risk-rf1', null), 'BAD_INPUT')

  // re-review gate G5 (explicit new PASS after remediation), then ALL_GATES_PASSED succeeds
  await store.recordGate(c, gatePass('G5'))
  await ev(store, c, 'ALL_GATES_PASSED')
  st = await store.loadCase(c)
  assert.equal(st.current_state, 'DELIVERY_READY')
  // negative: DELIVERY_CREATED without manifest is blocked
  await expectError(ev(store, c, 'DELIVERY_CREATED'), 'GUARD_FAILED')
  const delivered = await ev(store, c, 'DELIVERY_CREATED', { artifacts: ['draft-1@v1'], manifest: { artifacts: ['draft-1@v1'], generated_at: new Date().toISOString() } })
  assert.equal(delivered.state.current_state, 'DELIVERED')
})

// E-08 版本变更后的重新确认（GC-07 / DEF-G-01 回归）：G6 自身历史 STALE 可重跑恢复，
// 但其他闸门仍 STALE 时 G6 必须继续拒绝。
test('E-08 版本变更重新确认：G6 自身历史 STALE 不阻塞重跑，其他闸门 STALE 仍拒绝', async () => {
  const store = new CaseStore(makeRoot())
  const c = 'E08-2027-0001'
  await buildGateCase(store, c)
  // G4 额外引用 strategy-1，使策略版本变更时 G4 也失效
  await store.recordGate(c, gatePass('G4', ['eng-1@v1', 'ec-1@v1', 'strategy-1@v1']))
  for (const id of ['G1', 'G2', 'G3', 'G5', 'G6']) await store.recordGate(c, gatePass(id))
  await ev(store, c, 'ALL_GATES_PASSED')
  await ev(store, c, 'DELIVERY_CREATED', { manifest: { artifacts: [{ artifact_id: 'draft-1', version_id: 'v1' }] } })
  // OA 更新：obj-1、strategy-1、draft-1 失效 → G4、G6 STALE
  const r = await ev(store, c, 'OA_UPDATED', { artifact_id: 'obj-1' })
  for (const id of ['obj-1', 'strategy-1', 'draft-1']) assert.ok(r.event.affected_artifacts.includes(id), `${id} 应失效`)
  let st = await store.loadCase(c)
  assert.equal(st.gate_results.find((g) => g.gate_id === 'G4').status, 'STALE')
  assert.equal(st.gate_results.find((g) => g.gate_id === 'G6').status, 'STALE')
  // 重新产出新版本并重新确认
  await store.putArtifact(c, art('obj-1', 'objection_matrix', 'v2', { dependency_refs: ['src-oa', 'ev-1'] }))
  await store.putArtifact(c, art('strategy-1', 'strategy', 'v2', { risks: [{ id: 'r1', severity: 'P2', description: '范围风险 v2' }], dependency_refs: ['obj-1'] }))
  await store.putArtifact(c, art('draft-1', 'response_draft', 'v2', { dependency_refs: ['strategy-1', 'claim-1', 'obj-1'] }))
  await store.approveStrategy(c, { approved_by: 'user-a', strategy_version: 'v2', claim_set_version: 'v1', evidence_snapshot_version: 'v1' })
  // negative: 其他闸门 G4 仍 STALE 时 G6 必须拒绝
  await expectError(store.recordGate(c, gatePass('G6', ['draft-1@v2'])), 'GATE_RULE', 'stale_gate')
  // G4 以新版本重新 PASS 后，G6 自身的历史 STALE 不再阻塞重跑
  await store.recordGate(c, gatePass('G4', ['eng-1@v1', 'ec-1@v1', 'strategy-1@v2']))
  await store.recordGate(c, gatePass('G6', ['draft-1@v2']))
  st = await store.loadCase(c)
  const latestG4 = [...st.gate_results].reverse().find((g) => g.gate_id === 'G4')
  const latestG6 = [...st.gate_results].reverse().find((g) => g.gate_id === 'G6')
  assert.equal(latestG4.status, 'PASS')
  assert.equal(latestG6.status, 'PASS')
})
