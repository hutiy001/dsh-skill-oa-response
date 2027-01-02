// Phase D acceptance tests: logical roles & task orchestration (D-02..D-06).
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { CaseStore, OaError } from '../oa-runtime.mjs'
import { ROLE_CONTRACTS, ROLE_IDS, startRoleTask, completeRoleTask, blockRoleTask, failRoleTask, validateOutputContent } from '../oa-roles.mjs'

const tmpRoots = []
function makeRoot() { const dir = mkdtempSync(path.join(os.tmpdir(), 'oa-d-')); tmpRoots.push(dir); return dir }
test.after(() => { for (const d of tmpRoots) { try { rmSync(d, { recursive: true, force: true }) } catch { /* ignore */ } } })

const ev = (store, caseId, event_type, payload = {}) => store.applyEvent(caseId, { event_type, actor: 'tester', payload })

async function expectError(promise, code) {
  try { await promise; assert.fail(`expected error ${code}`) } catch (error) {
    if (error?.code !== code) throw new Error(`expected ${code}, got ${error?.code}: ${error?.message}`)
    return error
  }
}

let seq = 0
const art = (id, type, version = 'v1', extra = {}) => ({ artifact_id: id, artifact_type: type, version_id: version, created_by: 'tester', content: { artifact: id, version, seq: ++seq }, ...extra })

async function buildCase(store, caseId) {
  await store.createCase({ case_id: caseId, jurisdiction: 'CN', application_number: 'CN202610000001.0' })
  await store.putArtifact(caseId, art('src-oa', 'source_file', 'v1', { content: { filename: 'oa.pdf', sha256: 'sha-oa' } }))
  await store.putArtifact(caseId, art('claim-1', 'claim_set', 'v1', { content: { claims: [{ id: 'C1', text: '一种装置，包括 A。' }] } }))
  await store.putArtifact(caseId, art('ev-1', 'evidence_unit', 'v1', { dependency_refs: ['src-oa'], evidence_id: 'ev-1', content: { evidence_id: 'ev-1', source: 'd1.pdf', paragraph: '0012' } }))
  await ev(store, caseId, 'SOURCE_VERIFIED', { checks: { required_sources_checked: true, critical_files_readable: true } })
  await ev(store, caseId, 'ANALYSIS_STARTED', { checks: { source_snapshot_locked: true } })
}

// Builds a case in STRATEGY_PENDING with a strategy artifact and then approves it.
async function buildApprovedCase(store, caseId) {
  await buildCase(store, caseId)
  await store.putArtifact(caseId, art('obj-1', 'objection_matrix', 'v1', { dependency_refs: ['src-oa', 'ev-1'] }))
  await store.putArtifact(caseId, art('fm-1', 'feature_mapping', 'v1', { dependency_refs: ['src-oa'] }))
  await store.putArtifact(caseId, art('lbr-1', 'legal_baseline_record'))
  await store.putArtifact(caseId, art('eng-1', 'engineering_findings'))
  await store.putArtifact(caseId, art('ec-1', 'evidence_cards', 'v1', { dependency_refs: ['ev-1'] }))
  await store.putArtifact(caseId, art('strategy-1', 'strategy', 'v1', { risks: [{ id: 'r1', severity: 'P2', description: '范围风险' }], dependency_refs: ['obj-1'] }))
  await ev(store, caseId, 'ANALYSIS_COMPLETED', { checks: { required_analysis_outputs_present: true, critical_claims_traceable: true } })
  await ev(store, caseId, 'STRATEGY_SUBMITTED')
  await store.approveStrategy(caseId, { approved_by: 'user-a', strategy_version: 'v1', claim_set_version: 'v1', evidence_snapshot_version: 'v1' })
  await ev(store, caseId, 'USER_APPROVED')
  return caseId
}

// ---------------------------------------------------------------- fixtures
const objectionMatrix = (over = {}) => ({
  analysis_version: 'a1',
  objections: [{ objection_id: 'O1', claim_ids: ['C1'], feature_ids: ['F1'], evidence_ids: ['ev-1'], reasoning: 'D1 未公开特征 F1', conclusion: '区别特征为 F1' }],
  ...over,
})
const featureMapping = () => ({ mappings: [{ feature_id: 'F1', claim_id: 'C1', disclosure: 'D1 段落 0012 未公开' }] })
const priorArt = () => ({ closest_prior_art: 'D1', distinguishing_features: ['F1'], technical_problem: '提高散热效率', teaching: 'D1 未给出技术启示', motivation: '无组合动机' })
const legalBaseline = () => ({ jurisdiction: 'CN', procedure: 'invention_oa', legal_instrument: '专利审查指南', version: '2023', effective_date: '2024-01-20', source_verified: true, clauses: ['第二部分第四章'] })
const amendmentBasis = () => ({ entries: [{ feature_change: 'F1 限定', before: '包括 A', after: '包括 A，A 为…', original_basis: '原始说明书第 3 段', derivation_chain: '原文直接记载', risk: '低', verification_status: 'verified' }] })
const claimDiff = () => ({ claims: [{ claim_id: 'C1', before: '包括 A', after: '包括 A，A 为…', changes: ['限定 A'] }] })
const claimGraph = () => ({ nodes: [{ claim_id: 'C1', type: 'independent' }, { claim_id: 'C2', type: 'dependent' }], edges: [{ from: 'C2', to: 'C1' }] })
const engFindings = () => ({ findings: [{ id: 'EF1', disclosure_level: 'explicit', basis: '原始说明书第 3 段' }] })
const evidenceCards = () => ({ cards: [{ evidence_id: 'ev-1', source: 'd1.pdf', public_date: '2020-01-01', read_scope: '段落 0012-0015', proves: '公开 A', does_not_prove: '公开 F1' }] })
const testGaps = () => ({ gaps: [{ description: '缺少整机散热实验数据', needed_action: '补充实验或删除效果断言' }] })
const draftBindings = () => ({ strategy_version: 'v1', claim_set_version: 'v1', evidence_snapshot_version: 'v1' })
const responseDraft = (bindings = draftBindings()) => ({ bindings, sections: [{ heading: '一、修改说明', text: '对权利要求 1 作限定。' }, { heading: '二、意见陈述', text: 'D1 未公开 F1。' }] })
const claimClean = (bindings = draftBindings()) => ({ bindings, claims: [{ claim_id: 'C1', text: '一种装置，包括 A，A 为…' }] })
const claimMarkup = (bindings = draftBindings()) => ({ bindings, claims: [{ claim_id: 'C1', changes: [{ op: 'insert', text: '，A 为…' }] }] })
const reviewFindings = (over = {}) => ({
  review_id: 'RV-1', reviewed_artifact_versions: { 'draft-1': 'v1', 'claim-1': 'v1' }, review_independence_mode: 'isolated-subagent',
  unresolved_risks: [], recheck_conclusion: 'PASS_WITH_RISKS',
  findings: [{ id: 'RF1', severity: 'P2', description: 'G4 关于散热效果的断言超出原始公开范围', evidence: '原始说明书第 3 段无散热数据', impact: '可能被审查员质疑', recommendation: '删除效果断言' }],
  ...over,
})

// ---------------------------------------------------------------- D-02
test('D-02 角色输出契约：五个逻辑角色各自必需输出、Schema 校验与输入类型约束', async () => {
  assert.deepEqual([...ROLE_IDS].sort(), ['drafting_agent', 'engineering_evidence_analyst', 'independent_reviewer', 'legal_claim_analyst', 'patent_analyst'])
  const store = new CaseStore(makeRoot())
  const c = 'D02-2027-0001'
  await buildCase(store, c)

  // --- Patent Analyst
  let r = await startRoleTask(store, c, { task_id: 'task-patent', role: 'patent_analyst', input_refs: ['src-oa', 'claim-1', 'ev-1'], executor: 'patent-analyst-subagent', execution_mode: 'isolated-subagent' })
  assert.equal(r.ok, true); assert.equal(r.task.status, 'RUNNING')
  assert.equal(r.task.input_bundle.length, 3)
  assert.ok(r.task.input_bundle.every((b) => b.version_id === 'v1' && /^[0-9a-f]{64}$/.test(b.sha256)))
  // missing required outputs -> SCHEMA_ERROR, nothing written
  await expectError(completeRoleTask(store, c, 'task-patent', { outputs: [{ artifact_id: 'obj-x', artifact_type: 'objection_matrix', version_id: 'v1', content: objectionMatrix(), dependency_refs: ['src-oa'] }] }), 'ROLE_OUTPUT_INVALID')
  let st = await store.loadCase(c)
  assert.equal(st.tasks.find((t) => t.task_id === 'task-patent').status, 'FAILED')
  assert.equal(st.tasks.find((t) => t.task_id === 'task-patent').error_code, 'SCHEMA_ERROR')
  assert.ok(!st.artifacts.some((a) => a.artifact_id === 'obj-x'))
  // restart & complete with valid outputs
  r = await startRoleTask(store, c, { task_id: 'task-patent', role: 'patent_analyst', input_refs: ['src-oa', 'claim-1', 'ev-1'], executor: 'patent-analyst-subagent', execution_mode: 'isolated-subagent' })
  assert.equal(r.ok, true)
  const done = await completeRoleTask(store, c, 'task-patent', { outputs: [
    { artifact_id: 'obj-1', artifact_type: 'objection_matrix', version_id: 'v1', content: objectionMatrix(), dependency_refs: ['src-oa', 'ev-1'] },
    { artifact_id: 'fm-1', artifact_type: 'feature_mapping', version_id: 'v1', content: featureMapping(), dependency_refs: ['src-oa'] },
    { artifact_id: 'paa-1', artifact_type: 'prior_art_assessment', version_id: 'v1', content: priorArt(), dependency_refs: ['ev-1'] },
  ] })
  assert.equal(done.task.status, 'SUCCEEDED')
  assert.deepEqual(done.task.output_refs.sort(), ['fm-1@v1', 'obj-1@v1', 'paa-1@v1'])
  st = await store.loadCase(c)
  for (const id of ['obj-1', 'fm-1', 'paa-1']) assert.equal(st.artifacts.find((a) => a.artifact_id === id).status, 'ACTIVE')
  // wrong input type for a role -> BLOCKED (contract violation), not silently accepted
  const wrong = await startRoleTask(store, c, { task_id: 'task-patent-wrong', role: 'patent_analyst', input_refs: ['strategy-1'], execution_mode: 'isolated-subagent' })
  assert.equal(wrong.ok, false); assert.equal(wrong.error_code, 'INPUT_MISSING') // strategy-1 does not exist yet -> missing
  await store.putArtifact(c, art('draft-x', 'response_draft'))
  const wrong2 = await startRoleTask(store, c, { task_id: 'task-patent-wrong2', role: 'patent_analyst', input_refs: ['draft-x'], execution_mode: 'isolated-subagent' })
  assert.equal(wrong2.ok, false); assert.equal(wrong2.error_code, 'INPUT_TYPE_MISMATCH'); assert.equal(wrong2.task.status, 'BLOCKED')

  // --- Legal & Claim Analyst
  r = await startRoleTask(store, c, { task_id: 'task-legal', role: 'legal_claim_analyst', input_refs: ['src-oa', 'claim-1', 'ev-1'], executor: 'legal-claim-analyst-subagent', execution_mode: 'isolated-subagent' })
  assert.equal(r.ok, true)
  // claim graph with a cycle -> SCHEMA_ERROR
  await expectError(completeRoleTask(store, c, 'task-legal', { outputs: [
    { artifact_id: 'lbr-1', artifact_type: 'legal_baseline_record', version_id: 'v1', content: legalBaseline() },
    { artifact_id: 'abm-1', artifact_type: 'amendment_basis_matrix', version_id: 'v1', content: amendmentBasis() },
    { artifact_id: 'cd-1', artifact_type: 'claim_diff', version_id: 'v1', content: claimDiff() },
    { artifact_id: 'cg-1', artifact_type: 'claim_graph', version_id: 'v1', content: { nodes: [{ claim_id: 'C1', type: 'dependent' }, { claim_id: 'C2', type: 'dependent' }], edges: [{ from: 'C1', to: 'C2' }, { from: 'C2', to: 'C1' }] } },
  ] }), 'ROLE_OUTPUT_INVALID')
  r = await startRoleTask(store, c, { task_id: 'task-legal', role: 'legal_claim_analyst', input_refs: ['src-oa', 'claim-1', 'ev-1'], executor: 'legal-claim-analyst-subagent', execution_mode: 'isolated-subagent' })
  const legalDone = await completeRoleTask(store, c, 'task-legal', { outputs: [
    { artifact_id: 'lbr-1', artifact_type: 'legal_baseline_record', version_id: 'v1', content: legalBaseline(), dependency_refs: ['src-oa'] },
    { artifact_id: 'abm-1', artifact_type: 'amendment_basis_matrix', version_id: 'v1', content: amendmentBasis(), dependency_refs: ['claim-1'] },
    { artifact_id: 'cd-1', artifact_type: 'claim_diff', version_id: 'v1', content: claimDiff(), dependency_refs: ['claim-1'] },
    { artifact_id: 'cg-1', artifact_type: 'claim_graph', version_id: 'v1', content: claimGraph(), dependency_refs: ['claim-1'] },
  ] })
  assert.equal(legalDone.task.status, 'SUCCEEDED')

  // --- Engineering & Evidence Analyst
  r = await startRoleTask(store, c, { task_id: 'task-eng', role: 'engineering_evidence_analyst', input_refs: ['src-oa', 'ev-1', 'claim-1'], executor: 'eng-evidence-subagent', execution_mode: 'isolated-subagent' })
  assert.equal(r.ok, true)
  // disclosure level not in allowed enum (e.g. treating design purpose as verified effect) -> SCHEMA_ERROR
  await expectError(completeRoleTask(store, c, 'task-eng', { outputs: [
    { artifact_id: 'eng-1', artifact_type: 'engineering_findings', version_id: 'v1', content: { findings: [{ id: 'EF1', disclosure_level: 'verified_effect', basis: '设计目的' }] } },
    { artifact_id: 'ec-1', artifact_type: 'evidence_cards', version_id: 'v1', content: evidenceCards() },
    { artifact_id: 'tg-1', artifact_type: 'test_gaps', version_id: 'v1', content: testGaps() },
  ] }), 'ROLE_OUTPUT_INVALID')
  r = await startRoleTask(store, c, { task_id: 'task-eng', role: 'engineering_evidence_analyst', input_refs: ['src-oa', 'ev-1', 'claim-1'], executor: 'eng-evidence-subagent', execution_mode: 'isolated-subagent' })
  const engDone = await completeRoleTask(store, c, 'task-eng', { outputs: [
    { artifact_id: 'eng-1', artifact_type: 'engineering_findings', version_id: 'v1', content: engFindings(), dependency_refs: ['src-oa'] },
    { artifact_id: 'ec-1', artifact_type: 'evidence_cards', version_id: 'v1', content: evidenceCards(), dependency_refs: ['ev-1'] },
    { artifact_id: 'tg-1', artifact_type: 'test_gaps', version_id: 'v1', content: testGaps(), dependency_refs: ['src-oa'] },
  ] })
  assert.equal(engDone.task.status, 'SUCCEEDED')

  // role cannot smuggle a strategy artifact
  r = await startRoleTask(store, c, { task_id: 'task-smuggle', role: 'engineering_evidence_analyst', input_refs: ['src-oa', 'ev-1', 'claim-1'], execution_mode: 'isolated-subagent' })
  await expectError(completeRoleTask(store, c, 'task-smuggle', { outputs: [
    { artifact_id: 'eng-2', artifact_type: 'engineering_findings', version_id: 'v1', content: engFindings() },
    { artifact_id: 'ec-2', artifact_type: 'evidence_cards', version_id: 'v1', content: evidenceCards() },
    { artifact_id: 'tg-2', artifact_type: 'test_gaps', version_id: 'v1', content: testGaps() },
    { artifact_id: 'strategy-x', artifact_type: 'strategy', version_id: 'v1', content: { risks: [] } },
  ] }), 'ROLE_CANNOT_WRITE_STRATEGY')
  assert.ok(!(await store.loadCase(c)).artifacts.some((a) => a.artifact_id === 'strategy-x'))
})

// ---------------------------------------------------------------- D-03
test('D-03 编排失败处理：上游失败/Schema 错误/依赖过期不得 SUCCEEDED；临时错误有限重试；权限/缺文件/缺证据 BLOCKED 不重试', async () => {
  const store = new CaseStore(makeRoot())
  const c = 'D03-2027-0002'
  await buildCase(store, c)

  // (a) missing input file -> BLOCKED, no retry
  let r = await startRoleTask(store, c, { task_id: 'task-missing', role: 'patent_analyst', input_refs: ['src-oa', 'src-does-not-exist'], execution_mode: 'isolated-subagent' })
  assert.equal(r.ok, false); assert.equal(r.error_code, 'INPUT_MISSING'); assert.equal(r.task.status, 'BLOCKED'); assert.equal(r.task.retryable, false)
  assert.ok(r.task.required_inputs.some((x) => x.includes('src-does-not-exist')))
  await expectError(store.retryTask(c, 'task-missing'), 'TASK_NOT_RETRYABLE')

  // (b) permission / evidence missing -> BLOCKED, no retry
  r = await startRoleTask(store, c, { task_id: 'task-perm', role: 'patent_analyst', input_refs: ['src-oa', 'claim-1', 'ev-1'], execution_mode: 'isolated-subagent' })
  assert.equal(r.ok, true)
  const blocked = await blockRoleTask(store, c, 'task-perm', { error_code: 'PERMISSION_DENIED', reason: '无权读取对比文件原件', required_inputs: ['对比文件原件读取授权'] })
  assert.equal(blocked.status, 'BLOCKED'); assert.equal(blocked.retryable, false); assert.equal(blocked.error_code, 'PERMISSION_DENIED')
  await expectError(store.retryTask(c, 'task-perm'), 'TASK_NOT_RETRYABLE')

  // (c) transient error -> FAILED retryable -> limited retries -> RETRY_EXHAUSTED
  r = await startRoleTask(store, c, { task_id: 'task-transient', role: 'patent_analyst', input_refs: ['src-oa', 'claim-1', 'ev-1'], execution_mode: 'isolated-subagent' })
  assert.equal(r.ok, true)
  let failed = await failRoleTask(store, c, 'task-transient', { error_code: 'TOOL_TIMEOUT', reason: '解析工具超时', retryable: true })
  assert.equal(failed.status, 'FAILED'); assert.equal(failed.retryable, true)
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const retried = await store.retryTask(c, 'task-transient')
    assert.equal(retried.status, 'PENDING'); assert.equal(retried.attempts, attempt)
    if (attempt < 3) await failRoleTask(store, c, 'task-transient', { error_code: 'TOOL_TIMEOUT', reason: '解析工具超时', retryable: true })
  }
  await failRoleTask(store, c, 'task-transient', { error_code: 'TOOL_TIMEOUT', reason: '解析工具超时', retryable: true })
  await expectError(store.retryTask(c, 'task-transient'), 'RETRY_EXHAUSTED')
  // non-retryable failure cannot be retried
  r = await startRoleTask(store, c, { task_id: 'task-fatal', role: 'patent_analyst', input_refs: ['src-oa', 'claim-1', 'ev-1'], execution_mode: 'isolated-subagent' })
  await failRoleTask(store, c, 'task-fatal', { error_code: 'EVIDENCE_MISSING', reason: '关键证据缺失', retryable: false })
  await expectError(store.retryTask(c, 'task-fatal'), 'TASK_RETRY_FORBIDDEN')

  // (d) upstream failed -> downstream cannot SUCCEEDED
  r = await startRoleTask(store, c, { task_id: 'task-downstream', role: 'legal_claim_analyst', input_refs: ['src-oa', 'claim-1', 'ev-1'], dependency_refs: ['task-fatal'], execution_mode: 'isolated-subagent' })
  assert.equal(r.ok, true)
  const errD = await expectError(completeRoleTask(store, c, 'task-downstream', { outputs: [
    { artifact_id: 'lbr-d', artifact_type: 'legal_baseline_record', version_id: 'v1', content: legalBaseline() },
    { artifact_id: 'abm-d', artifact_type: 'amendment_basis_matrix', version_id: 'v1', content: amendmentBasis() },
    { artifact_id: 'cd-d', artifact_type: 'claim_diff', version_id: 'v1', content: claimDiff() },
    { artifact_id: 'cg-d', artifact_type: 'claim_graph', version_id: 'v1', content: claimGraph() },
  ] }), 'DEPENDENCY_NOT_READY')
  let st = await store.loadCase(c)
  const down = st.tasks.find((t) => t.task_id === 'task-downstream')
  assert.equal(down.status, 'FAILED'); assert.equal(down.error_code, 'DEPENDENCY_NOT_READY'); assert.equal(down.retryable, false)
  assert.ok(!st.artifacts.some((a) => a.artifact_id === 'lbr-d'), '下游输出不得落盘')

  // (e) schema error on upstream -> task FAILED, no output -> downstream blocked by dependency
  r = await startRoleTask(store, c, { task_id: 'task-up', role: 'patent_analyst', input_refs: ['src-oa', 'claim-1', 'ev-1'], execution_mode: 'isolated-subagent' })
  assert.equal(r.ok, true)
  await expectError(completeRoleTask(store, c, 'task-up', { outputs: [
    { artifact_id: 'obj-bad', artifact_type: 'objection_matrix', version_id: 'v1', content: { objections: [] } },
    { artifact_id: 'fm-bad', artifact_type: 'feature_mapping', version_id: 'v1', content: featureMapping() },
    { artifact_id: 'paa-bad', artifact_type: 'prior_art_assessment', version_id: 'v1', content: priorArt() },
  ] }), 'ROLE_OUTPUT_INVALID')
  st = await store.loadCase(c)
  assert.equal(st.tasks.find((t) => t.task_id === 'task-up').status, 'FAILED')
  assert.ok(!st.artifacts.some((a) => a.artifact_id === 'obj-bad'))
  await expectError(store.updateTask(c, 'task-up', { status: 'SUCCEEDED', output_refs: ['obj-bad@v1'] }), 'TASK_CANNOT_SUCCEED')

  // (f) dependency version becomes stale while downstream is RUNNING -> downstream becomes STALE, cannot SUCCEEDED
  r = await startRoleTask(store, c, { task_id: 'task-up2', role: 'patent_analyst', input_refs: ['src-oa', 'claim-1', 'ev-1'], execution_mode: 'isolated-subagent' })
  assert.equal(r.ok, true)
  const up2 = await completeRoleTask(store, c, 'task-up2', { outputs: [
    { artifact_id: 'obj-2', artifact_type: 'objection_matrix', version_id: 'v1', content: objectionMatrix(), dependency_refs: ['src-oa', 'ev-1'] },
    { artifact_id: 'fm-2', artifact_type: 'feature_mapping', version_id: 'v1', content: featureMapping(), dependency_refs: ['src-oa'] },
    { artifact_id: 'paa-2', artifact_type: 'prior_art_assessment', version_id: 'v1', content: priorArt(), dependency_refs: ['ev-1'] },
  ] })
  assert.equal(up2.task.status, 'SUCCEEDED')
  r = await startRoleTask(store, c, { task_id: 'task-down2', role: 'legal_claim_analyst', input_refs: ['src-oa', 'claim-1'], dependency_refs: ['obj-2'], execution_mode: 'isolated-subagent' })
  assert.equal(r.ok, true)
  // source replaced -> obj-2 (depends on src-oa) STALE; downstream task references obj-2 -> STALE
  await ev(store, c, 'SOURCE_REPLACED', { source: { source_file_id: 'src-oa', filename: 'oa-v2.pdf' }, evidence_snapshot_version: 'v2' })
  st = await store.loadCase(c)
  assert.equal(st.artifacts.find((a) => a.artifact_id === 'obj-2').status, 'STALE')
  assert.equal(st.tasks.find((t) => t.task_id === 'task-down2').status, 'STALE')
  await expectError(completeRoleTask(store, c, 'task-down2', { outputs: [
    { artifact_id: 'lbr-s', artifact_type: 'legal_baseline_record', version_id: 'v1', content: legalBaseline() },
    { artifact_id: 'abm-s', artifact_type: 'amendment_basis_matrix', version_id: 'v1', content: amendmentBasis() },
    { artifact_id: 'cd-s', artifact_type: 'claim_diff', version_id: 'v1', content: claimDiff() },
    { artifact_id: 'cg-s', artifact_type: 'claim_graph', version_id: 'v1', content: claimGraph() },
  ] }), 'TASK_NOT_RUNNING')
  // starting a new downstream task against the STALE artifact is refused as INPUT_MISSING (not ACTIVE)
  r = await startRoleTask(store, c, { task_id: 'task-down3', role: 'drafting_agent', input_refs: ['obj-2'], execution_mode: 'isolated-subagent' })
  assert.equal(r.ok, false); assert.equal(r.error_code, 'INPUT_MISSING')
  assert.ok(r.task.required_inputs.some((x) => x.includes('obj-2')))
})

// ---------------------------------------------------------------- D-04
test('D-04 起草代理：仅按已确认策略与版本起草，bindings 必须与确认一致', async () => {
  const store = new CaseStore(makeRoot())
  const c = 'D04-2027-0003'
  await buildCase(store, c)
  // no approval yet -> drafting task BLOCKED
  let r = await startRoleTask(store, c, { task_id: 'task-draft', role: 'drafting_agent', input_refs: ['strategy-1', 'claim-1', 'obj-1'], execution_mode: 'isolated-subagent' })
  assert.equal(r.ok, false); assert.equal(r.error_code, 'INPUT_MISSING') // artifacts not yet present in this minimal case
  // build approved case
  const c2 = 'D04-2027-0003B'
  await buildApprovedCase(store, c2)
  let st = await store.loadCase(c2)
  assert.equal(st.current_state, 'DRAFTING')
  assert.equal(st.approval.status, 'ACTIVE')
  assert.deepEqual({ strategy_version: st.approval.strategy_version, claim_set_version: st.approval.claim_set_version, evidence_snapshot_version: st.approval.evidence_snapshot_version }, { strategy_version: 'v1', claim_set_version: 'v1', evidence_snapshot_version: 'v1' })
  r = await startRoleTask(store, c2, { task_id: 'task-draft', role: 'drafting_agent', input_refs: ['strategy-1', 'claim-1', 'obj-1', 'fm-1', 'lbr-1', 'eng-1', 'ec-1'], executor: 'drafting-subagent', execution_mode: 'isolated-subagent' })
  assert.equal(r.ok, true); assert.equal(r.task.status, 'RUNNING')
  // wrong strategy binding -> APPROVAL_MISMATCH, no draft written
  const badBindings = { strategy_version: 'v2', claim_set_version: 'v1', evidence_snapshot_version: 'v1' }
  await expectError(completeRoleTask(store, c2, 'task-draft', { outputs: [
    { artifact_id: 'draft-1', artifact_type: 'response_draft', version_id: 'v1', content: responseDraft(badBindings), dependency_refs: ['strategy-1', 'claim-1'] },
    { artifact_id: 'cc-1', artifact_type: 'claim_clean', version_id: 'v1', content: claimClean(badBindings), dependency_refs: ['claim-1'] },
    { artifact_id: 'cm-1', artifact_type: 'claim_markup', version_id: 'v1', content: claimMarkup(badBindings), dependency_refs: ['claim-1'] },
  ] }), 'APPROVAL_MISMATCH')
  st = await store.loadCase(c2)
  assert.equal(st.tasks.find((t) => t.task_id === 'task-draft').status, 'FAILED')
  assert.equal(st.tasks.find((t) => t.task_id === 'task-draft').error_code, 'APPROVAL_MISMATCH')
  assert.ok(!st.artifacts.some((a) => a.artifact_id === 'draft-1'))
  // valid drafting
  r = await startRoleTask(store, c2, { task_id: 'task-draft', role: 'drafting_agent', input_refs: ['strategy-1', 'claim-1', 'obj-1', 'fm-1', 'lbr-1', 'eng-1', 'ec-1'], executor: 'drafting-subagent', execution_mode: 'isolated-subagent' })
  assert.equal(r.ok, true)
  const done = await completeRoleTask(store, c2, 'task-draft', { outputs: [
    { artifact_id: 'draft-1', artifact_type: 'response_draft', version_id: 'v1', content: responseDraft(), dependency_refs: ['strategy-1', 'claim-1', 'obj-1'] },
    { artifact_id: 'cc-1', artifact_type: 'claim_clean', version_id: 'v1', content: claimClean(), dependency_refs: ['claim-1', 'strategy-1'] },
    { artifact_id: 'cm-1', artifact_type: 'claim_markup', version_id: 'v1', content: claimMarkup(), dependency_refs: ['claim-1', 'strategy-1'] },
  ] })
  assert.equal(done.task.status, 'SUCCEEDED')
  st = await store.loadCase(c2)
  for (const id of ['draft-1', 'cc-1', 'cm-1']) assert.equal(st.artifacts.find((a) => a.artifact_id === id).status, 'ACTIVE')
  assert.equal(st.artifacts.find((a) => a.artifact_id === 'draft-1').layer, 'draft')
})

// ---------------------------------------------------------------- D-05
test('D-05 独立审查：必须回读原始材料、输出实质审查意见；不得只复述起草者摘要', async () => {
  const store = new CaseStore(makeRoot())
  const c = 'D05-2027-0004'
  await buildApprovedCase(store, c)
  let r = await startRoleTask(store, c, { task_id: 'task-draft', role: 'drafting_agent', input_refs: ['strategy-1', 'claim-1', 'obj-1'], execution_mode: 'isolated-subagent' })
  assert.equal(r.ok, true)
  await completeRoleTask(store, c, 'task-draft', { outputs: [
    { artifact_id: 'draft-1', artifact_type: 'response_draft', version_id: 'v1', content: responseDraft(), dependency_refs: ['strategy-1', 'claim-1'] },
    { artifact_id: 'cc-1', artifact_type: 'claim_clean', version_id: 'v1', content: claimClean(), dependency_refs: ['claim-1'] },
    { artifact_id: 'cm-1', artifact_type: 'claim_markup', version_id: 'v1', content: claimMarkup(), dependency_refs: ['claim-1'] },
  ] })
  // (a) reviewer started with only the drafter's summary/draft -> BLOCKED (needs original source)
  r = await startRoleTask(store, c, { task_id: 'task-review-bad', role: 'independent_reviewer', input_refs: ['draft-1', 'strategy-1'], execution_mode: 'isolated-subagent' })
  assert.equal(r.ok, false); assert.equal(r.error_code, 'REVIEW_NEEDS_ORIGINAL_SOURCE'); assert.equal(r.task.status, 'BLOCKED')
  // (b) reviewer with original source + draft
  r = await startRoleTask(store, c, { task_id: 'task-review', role: 'independent_reviewer', input_refs: ['src-oa', 'claim-1', 'draft-1', 'strategy-1'], executor: 'reviewer-subagent', execution_mode: 'isolated-subagent' })
  assert.equal(r.ok, true)
  assert.ok(r.task.input_bundle.some((b) => b.artifact_type === 'source_file' && b.artifact_id === 'src-oa'))
  // (c) review artifact does not declare the original source it re-read -> REVIEW_NOT_INDEPENDENT
  await expectError(completeRoleTask(store, c, 'task-review', { outputs: [
    { artifact_id: 'review-1', artifact_type: 'review_findings', version_id: 'v1', content: reviewFindings(), dependency_refs: ['draft-1'] },
  ] }), 'REVIEW_NOT_INDEPENDENT')
  // (d) restart; generic "通过" findings -> SCHEMA_ERROR
  r = await startRoleTask(store, c, { task_id: 'task-review', role: 'independent_reviewer', input_refs: ['src-oa', 'claim-1', 'draft-1', 'strategy-1'], executor: 'reviewer-subagent', execution_mode: 'isolated-subagent' })
  assert.equal(r.ok, true)
  await expectError(completeRoleTask(store, c, 'task-review', { outputs: [
    { artifact_id: 'review-1', artifact_type: 'review_findings', version_id: 'v1', content: reviewFindings({ findings: [{ id: 'RF1', severity: 'P3', description: '通过', evidence: '无', impact: '无', recommendation: '无' }] }), dependency_refs: ['src-oa', 'draft-1'] },
  ] }), 'ROLE_OUTPUT_INVALID')
  // (e) mode mismatch (claims isolated-subagent but task ran staged-single-agent) -> SCHEMA_ERROR
  r = await startRoleTask(store, c, { task_id: 'task-review2', role: 'independent_reviewer', input_refs: ['src-oa', 'claim-1', 'draft-1', 'strategy-1'], executor: 'reviewer-subagent', execution_mode: 'staged-single-agent' })
  assert.equal(r.ok, true)
  await expectError(completeRoleTask(store, c, 'task-review2', { outputs: [
    { artifact_id: 'review-2', artifact_type: 'review_findings', version_id: 'v1', content: reviewFindings(), dependency_refs: ['src-oa', 'draft-1'] },
  ] }), 'ROLE_OUTPUT_INVALID')
  // (f) valid review
  r = await startRoleTask(store, c, { task_id: 'task-review', role: 'independent_reviewer', input_refs: ['src-oa', 'claim-1', 'draft-1', 'strategy-1'], executor: 'reviewer-subagent', execution_mode: 'isolated-subagent' })
  assert.equal(r.ok, true)
  const done = await completeRoleTask(store, c, 'task-review', { outputs: [
    { artifact_id: 'review-1', artifact_type: 'review_findings', version_id: 'v1', content: reviewFindings(), dependency_refs: ['src-oa', 'claim-1', 'draft-1'] },
  ] })
  assert.equal(done.task.status, 'SUCCEEDED')
  const st = await store.loadCase(c)
  const rv = st.artifacts.find((a) => a.artifact_id === 'review-1')
  assert.equal(rv.status, 'ACTIVE'); assert.equal(rv.layer, 'validation')
})

// ---------------------------------------------------------------- D-06
test('D-06 策略确认绑定三版本：任一变化旧确认失效、起草被阻断；重确认后恢复', async () => {
  const store = new CaseStore(makeRoot())
  const c = 'D06-2027-0005'
  await buildCase(store, c)
  await store.putArtifact(c, art('obj-1', 'objection_matrix', 'v1', { dependency_refs: ['src-oa', 'ev-1'] }))
  await store.putArtifact(c, art('fm-1', 'feature_mapping', 'v1', { dependency_refs: ['src-oa'] }))
  await store.putArtifact(c, art('lbr-1', 'legal_baseline_record'))
  await store.putArtifact(c, art('eng-1', 'engineering_findings'))
  await store.putArtifact(c, art('ec-1', 'evidence_cards', 'v1', { dependency_refs: ['ev-1'] }))
  await store.putArtifact(c, art('strategy-1', 'strategy', 'v1', { risks: [{ id: 'r1', severity: 'P2', description: '范围风险' }], dependency_refs: ['obj-1'] }))
  await ev(store, c, 'ANALYSIS_COMPLETED', { checks: { required_analysis_outputs_present: true, critical_claims_traceable: true } })
  await ev(store, c, 'STRATEGY_SUBMITTED')
  // a case whose active versions are not all materialized yet cannot be approved
  const store2 = new CaseStore(makeRoot())
  const c2 = 'D06-2027-0005M'
  await store2.createCase({ case_id: c2, jurisdiction: 'CN' })
  await store2.putArtifact(c2, art('strategy-m', 'strategy', 'v1', { risks: [{ id: 'r1', severity: 'P2', description: '范围风险' }] }))
  await expectError(store2.approveStrategy(c2, { approved_by: 'user-a' }), 'APPROVAL_VERSION_MISSING')
  // omitting a version falls back to the current active version (never silently binds a different one)
  const apFallback = await store.approveStrategy(c, { approved_by: 'user-a' })
  assert.equal(apFallback.approval.status, 'ACTIVE')
  assert.equal(apFallback.approval.strategy_version, 'v1'); assert.equal(apFallback.approval.claim_set_version, 'v1'); assert.equal(apFallback.approval.evidence_snapshot_version, 'v1')
  // mismatched version -> rejected
  await expectError(store.approveStrategy(c, { approved_by: 'user-a', strategy_version: 'v1', claim_set_version: 'v2', evidence_snapshot_version: 'v1' }), 'APPROVAL_VERSION_MISMATCH')
  // valid approval
  const ap = await store.approveStrategy(c, { approved_by: 'user-a', strategy_version: 'v1', claim_set_version: 'v1', evidence_snapshot_version: 'v1', scope: '接受策略 v1' })
  assert.equal(ap.approval.status, 'ACTIVE')
  assert.equal(ap.approval.strategy_version, 'v1'); assert.equal(ap.approval.claim_set_version, 'v1'); assert.equal(ap.approval.evidence_snapshot_version, 'v1')
  await ev(store, c, 'USER_APPROVED')
  let st = await store.loadCase(c)
  assert.equal(st.current_state, 'DRAFTING')

  // (1) strategy_version changes -> approval INVALIDATED
  await store.putArtifact(c, art('strategy-1', 'strategy', 'v2', { risks: [{ id: 'r1', severity: 'P2', description: '范围风险 v2' }], dependency_refs: ['obj-1'] }))
  st = await store.loadCase(c)
  assert.equal(st.approval.status, 'INVALIDATED')
  assert.ok(st.approval.invalidated_reason.includes('strategy_version'))
  let r = await startRoleTask(store, c, { task_id: 'task-draft', role: 'drafting_agent', input_refs: ['strategy-1', 'claim-1', 'obj-1'], execution_mode: 'isolated-subagent' })
  assert.equal(r.ok, false); assert.equal(r.error_code, 'APPROVAL_REQUIRED'); assert.equal(r.task.status, 'BLOCKED')
  // re-approve current versions
  let ap2 = await store.approveStrategy(c, { approved_by: 'user-a', strategy_version: 'v2', claim_set_version: 'v1', evidence_snapshot_version: 'v1', scope: '确认策略 v2' })
  assert.equal(ap2.approval.status, 'ACTIVE')

  // (2) claim_set_version changes -> approval INVALIDATED
  await store.putArtifact(c, art('claim-1', 'claim_set', 'v2', { content: { claims: [{ id: 'C1', text: '一种装置，包括 A，A 为…' }] } }))
  st = await store.loadCase(c)
  assert.equal(st.versions.claim_set_version, 'v2')
  assert.equal(st.approval.status, 'INVALIDATED')
  assert.ok(st.approval.invalidated_reason.includes('claim_set_version'))
  r = await startRoleTask(store, c, { task_id: 'task-draft2', role: 'drafting_agent', input_refs: ['strategy-1', 'claim-1', 'obj-1'], execution_mode: 'isolated-subagent' })
  assert.equal(r.ok, false); assert.equal(r.error_code, 'APPROVAL_REQUIRED')
  ap2 = await store.approveStrategy(c, { approved_by: 'user-a', strategy_version: 'v2', claim_set_version: 'v2', evidence_snapshot_version: 'v1', scope: '确认权项 v2' })
  assert.equal(ap2.approval.status, 'ACTIVE')

  // (3) evidence_snapshot_version changes -> approval INVALIDATED; analysis derived from the old snapshot goes STALE
  await store.putArtifact(c, art('ev-1', 'evidence_unit', 'v2', { dependency_refs: ['src-oa'], evidence_id: 'ev-1', content: { evidence_id: 'ev-1', source: 'd1.pdf', paragraph: '0012-0015' } }))
  st = await store.loadCase(c)
  assert.equal(st.versions.evidence_snapshot_version, 'v2')
  assert.equal(st.approval.status, 'INVALIDATED')
  assert.ok(st.approval.invalidated_reason.includes('evidence_snapshot_version'))
  // derived analysis is STALE -> the drafting task is blocked on stale input (INPUT_MISSING)
  assert.ok(st.artifacts.some((a) => a.artifact_id === 'obj-1' && a.status === 'STALE'), 'objection_matrix derived from ev-1 v1 must be STALE')
  r = await startRoleTask(store, c, { task_id: 'task-draft3', role: 'drafting_agent', input_refs: ['strategy-1', 'claim-1', 'obj-1'], execution_mode: 'isolated-subagent' })
  assert.equal(r.ok, false); assert.equal(r.task.status, 'BLOCKED'); assert.equal(r.error_code, 'INPUT_MISSING')
  // re-derive the stale analysis from the new snapshot; approval is still INVALIDATED -> APPROVAL_REQUIRED
  await store.putArtifact(c, art('obj-1', 'objection_matrix', 'v2', { dependency_refs: ['src-oa', 'ev-1'] }))
  await store.putArtifact(c, art('strategy-1', 'strategy', 'v3', { risks: [{ id: 'r1', severity: 'P2', description: '范围风险 v3' }], dependency_refs: ['obj-1'] }))
  r = await startRoleTask(store, c, { task_id: 'task-draft3b', role: 'drafting_agent', input_refs: ['strategy-1', 'claim-1', 'obj-1'], execution_mode: 'isolated-subagent' })
  assert.equal(r.ok, false); assert.equal(r.error_code, 'APPROVAL_REQUIRED')
  // re-approve with all current versions -> drafting allowed again, bindings must use v3/v2/v2
  ap2 = await store.approveStrategy(c, { approved_by: 'user-a', strategy_version: 'v3', claim_set_version: 'v2', evidence_snapshot_version: 'v2', scope: '确认新证据快照' })
  assert.equal(ap2.approval.status, 'ACTIVE')
  r = await startRoleTask(store, c, { task_id: 'task-draft4', role: 'drafting_agent', input_refs: ['strategy-1', 'claim-1', 'obj-1'], execution_mode: 'isolated-subagent' })
  assert.equal(r.ok, true); assert.equal(r.task.status, 'RUNNING')
  // still bound: old bindings v2/v2/v1 now rejected
  await expectError(completeRoleTask(store, c, 'task-draft4', { outputs: [
    { artifact_id: 'draft-1', artifact_type: 'response_draft', version_id: 'v1', content: responseDraft({ strategy_version: 'v2', claim_set_version: 'v2', evidence_snapshot_version: 'v1' }), dependency_refs: ['strategy-1', 'claim-1'] },
    { artifact_id: 'cc-1', artifact_type: 'claim_clean', version_id: 'v1', content: claimClean({ strategy_version: 'v2', claim_set_version: 'v2', evidence_snapshot_version: 'v1' }), dependency_refs: ['claim-1'] },
    { artifact_id: 'cm-1', artifact_type: 'claim_markup', version_id: 'v1', content: claimMarkup({ strategy_version: 'v2', claim_set_version: 'v2', evidence_snapshot_version: 'v1' }), dependency_refs: ['claim-1'] },
  ] }), 'APPROVAL_MISMATCH')
  r = await startRoleTask(store, c, { task_id: 'task-draft4', role: 'drafting_agent', input_refs: ['strategy-1', 'claim-1', 'obj-1'], execution_mode: 'isolated-subagent' })
  const okBind = { strategy_version: 'v3', claim_set_version: 'v2', evidence_snapshot_version: 'v2' }
  const done = await completeRoleTask(store, c, 'task-draft4', { outputs: [
    { artifact_id: 'draft-1', artifact_type: 'response_draft', version_id: 'v1', content: responseDraft(okBind), dependency_refs: ['strategy-1', 'claim-1'] },
    { artifact_id: 'cc-1', artifact_type: 'claim_clean', version_id: 'v1', content: claimClean(okBind), dependency_refs: ['claim-1'] },
    { artifact_id: 'cm-1', artifact_type: 'claim_markup', version_id: 'v1', content: claimMarkup(okBind), dependency_refs: ['claim-1'] },
  ] })
  assert.equal(done.task.status, 'SUCCEEDED')
})

// ---------------------------------------------------------------- schema helper
test('D-02b 输出契约校验函数：各类型合规/违规样例', () => {
  assert.deepEqual(validateOutputContent('objection_matrix', objectionMatrix()), [])
  assert.ok(validateOutputContent('objection_matrix', { objections: [] }).length > 0)
  assert.ok(validateOutputContent('objection_matrix', { objections: [{ objection_id: 'O1' }] }).length > 0)
  assert.deepEqual(validateOutputContent('claim_graph', claimGraph()), [])
  assert.ok(validateOutputContent('claim_graph', { nodes: [{ claim_id: 'C1', type: 'dependent' }], edges: [{ from: 'C1', to: 'C1' }] }).some((e) => e.includes('循环')))
  assert.deepEqual(validateOutputContent('review_findings', reviewFindings()), [])
  assert.ok(validateOutputContent('review_findings', reviewFindings({ findings: [] })).length > 0)
  assert.ok(validateOutputContent('unknown_type', {}).some((e) => e.includes('没有为输出类型')))
  assert.equal(ROLE_CONTRACTS.patent_analyst.required_outputs.length, 3)
  assert.equal(ROLE_CONTRACTS.legal_claim_analyst.required_outputs.length, 4)
  assert.equal(ROLE_CONTRACTS.engineering_evidence_analyst.required_outputs.length, 3)
  assert.equal(ROLE_CONTRACTS.drafting_agent.required_outputs.length, 3)
  assert.equal(ROLE_CONTRACTS.independent_reviewer.required_outputs.length, 1)
})
