// OA Response V2.1 — logical role contracts & task orchestration helpers.
// Built on top of CaseStore (runtime/oa-runtime.mjs). V2.1 defines five logical
// responsibilities; DSH may execute them as isolated sub-agents or as staged
// single-agent runs. Each role task carries an input bundle (artifact + version
// + sha256) so downstream work is bound to concrete versions, and a task can
// only reach SUCCEEDED when its outputs pass the role output schema and its
// dependencies are still current.
import { OaError } from './oa-runtime.mjs'

export const ROLE_IDS = Object.freeze([
  'patent_analyst', 'legal_claim_analyst', 'engineering_evidence_analyst', 'drafting_agent', 'independent_reviewer',
])

export const ROLE_CONTRACTS = Object.freeze({
  patent_analyst: {
    name: 'Patent Analyst',
    task_type: 'analysis.patent',
    required_outputs: ['objection_matrix', 'feature_mapping', 'prior_art_assessment'],
    input_types: ['source_file', 'source_parse', 'claim_set', 'evidence_unit', 'evidence_snapshot', 'legal_baseline_record', 'claim_diff', 'claim_graph'],
    description: 'OA 逐项拆解、对比文件特征映射、审查员推理链',
  },
  legal_claim_analyst: {
    name: 'Legal & Claim Analyst',
    task_type: 'analysis.legal_claim',
    required_outputs: ['legal_baseline_record', 'amendment_basis_matrix', 'claim_diff', 'claim_graph'],
    input_types: ['source_file', 'source_parse', 'claim_set', 'evidence_unit', 'evidence_snapshot', 'legal_baseline', 'legal_baseline_record'],
    description: '法律版本、条款、过渡规则、修改依据、Claim Diff/Graph',
  },
  engineering_evidence_analyst: {
    name: 'Engineering & Evidence Analyst',
    task_type: 'analysis.engineering_evidence',
    required_outputs: ['engineering_findings', 'evidence_cards', 'test_gaps'],
    input_types: ['source_file', 'source_parse', 'evidence_unit', 'evidence_snapshot', 'claim_set'],
    description: '技术机理、工程边界、原文/推断/假设区分、证据边界',
  },
  drafting_agent: {
    name: 'Drafting Agent',
    task_type: 'draft.prepare',
    required_outputs: ['response_draft', 'claim_clean', 'claim_markup'],
    input_types: null, // any artifact type, but approval must be ACTIVE and versions must match
    description: '仅按已确认策略和版本起草，不擅自改变策略',
  },
  independent_reviewer: {
    name: 'Independent Reviewer',
    task_type: 'review.independent',
    required_outputs: ['review_findings'],
    input_types: null,
    requires_original_source: true,
    description: '独立回读原件、反向构造审查员意见、检查引用和证据',
  },
})

const SEVERITIES = ['P0', 'P1', 'P2', 'P3']
const DISCLOSURE_LEVELS = ['explicit', 'directly_determinable', 'engineering_inference', 'hypothesis', 'external_general_knowledge']
const INDEPENDENCE_MODES = ['isolated-subagent', 'staged-single-agent']

const str = (v) => typeof v === 'string' && v.trim().length > 0
const arr = (v) => Array.isArray(v)
const nonEmptyArr = (v) => Array.isArray(v) && v.length > 0
const obj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
const GENERIC_REVIEW_RE = /^(通过|同意|无问题|无意见|OK|pass|ok|良好)[。.!！\s]*$/i

// Per-artifact-type content validators. Each returns an array of error strings.
export const OUTPUT_SCHEMAS = Object.freeze({
  objection_matrix: (c) => {
    const e = []
    if (!obj(c) || !nonEmptyArr(c.objections)) return ['objection_matrix.objections 必须是非空数组']
    c.objections.forEach((o, i) => {
      if (!obj(o)) return e.push(`objections[${i}] 必须是对象`)
      if (!str(o.objection_id)) e.push(`objections[${i}].objection_id 必填`)
      if (!arr(o.claim_ids) || o.claim_ids.length === 0) e.push(`objections[${i}].claim_ids 必须是非空数组`)
      if (!str(o.reasoning)) e.push(`objections[${i}].reasoning 必填`)
      if (!str(o.conclusion)) e.push(`objections[${i}].conclusion 必填`)
    })
    return e
  },
  feature_mapping: (c) => {
    const e = []
    if (!obj(c) || !nonEmptyArr(c.mappings)) return ['feature_mapping.mappings 必须是非空数组']
    c.mappings.forEach((m, i) => {
      if (!obj(m)) return e.push(`mappings[${i}] 必须是对象`)
      if (!str(m.feature_id)) e.push(`mappings[${i}].feature_id 必填`)
      if (!str(m.claim_id)) e.push(`mappings[${i}].claim_id 必填`)
      if (!str(m.disclosure) && !str(m.evidence_id)) e.push(`mappings[${i}] 需要 disclosure 或 evidence_id`)
    })
    return e
  },
  prior_art_assessment: (c) => {
    const e = []
    if (!obj(c)) return ['prior_art_assessment 必须是对象']
    if (!str(c.closest_prior_art)) e.push('closest_prior_art 必填')
    if (!nonEmptyArr(c.distinguishing_features)) e.push('distinguishing_features 必须是非空数组')
    if (!str(c.technical_problem)) e.push('technical_problem 必填')
    if (!str(c.teaching) && !nonEmptyArr(c.teaching)) e.push('teaching 必填')
    if (!str(c.motivation)) e.push('motivation 必填')
    return e
  },
  legal_baseline_record: (c) => {
    const e = []
    if (!obj(c)) return ['legal_baseline_record 必须是对象']
    for (const k of ['jurisdiction', 'procedure', 'legal_instrument', 'version', 'effective_date']) if (!str(c[k])) e.push(`${k} 必填`)
    if (c.source_verified !== true) e.push('source_verified 必须为 true')
    return e
  },
  amendment_basis_matrix: (c) => {
    const e = []
    if (!obj(c) || !nonEmptyArr(c.entries)) return ['amendment_basis_matrix.entries 必须是非空数组']
    c.entries.forEach((x, i) => {
      if (!obj(x)) return e.push(`entries[${i}] 必须是对象`)
      for (const k of ['feature_change', 'before', 'after', 'original_basis', 'derivation_chain', 'risk', 'verification_status']) if (!str(x[k])) e.push(`entries[${i}].${k} 必填`)
    })
    return e
  },
  claim_diff: (c) => {
    const e = []
    if (!obj(c) || !nonEmptyArr(c.claims)) return ['claim_diff.claims 必须是非空数组']
    c.claims.forEach((x, i) => {
      if (!obj(x)) return e.push(`claims[${i}] 必须是对象`)
      if (!str(x.claim_id)) e.push(`claims[${i}].claim_id 必填`)
      if (!str(x.before)) e.push(`claims[${i}].before 必填`)
      if (!str(x.after)) e.push(`claims[${i}].after 必填`)
      if (!arr(x.changes)) e.push(`claims[${i}].changes 必须是数组`)
    })
    return e
  },
  claim_graph: (c) => {
    const e = []
    if (!obj(c) || !nonEmptyArr(c.nodes)) return ['claim_graph.nodes 必须是非空数组']
    if (!arr(c.edges)) e.push('claim_graph.edges 必须是数组')
    const ids = new Set()
    c.nodes.forEach((n, i) => {
      if (!obj(n) || !str(n.claim_id)) return e.push(`nodes[${i}].claim_id 必填`)
      if (ids.has(n.claim_id)) e.push(`nodes[${i}].claim_id 重复: ${n.claim_id}`)
      ids.add(n.claim_id)
      if (!['independent', 'dependent'].includes(n.type)) e.push(`nodes[${i}].type 必须是 independent/dependent`)
    })
    const adj = new Map()
    for (const [i, edge] of (c.edges || []).entries()) {
      if (!obj(edge) || !str(edge.from) || !str(edge.to)) { e.push(`edges[${i}] 需要 from/to`); continue }
      if (!ids.has(edge.from) || !ids.has(edge.to)) e.push(`edges[${i}] 引用了不存在的权项`)
      if (!adj.has(edge.from)) adj.set(edge.from, [])
      adj.get(edge.from).push(edge.to)
    }
    // cycle detection (DFS colours)
    const colour = new Map()
    const dfs = (n) => {
      colour.set(n, 1)
      for (const m of adj.get(n) || []) {
        if (colour.get(m) === 1) return true
        if (!colour.get(m) && dfs(m)) return true
      }
      colour.set(n, 2)
      return false
    }
    for (const n of ids) if (!colour.get(n) && dfs(n)) { e.push('claim_graph 存在循环引用'); break }
    return e
  },
  engineering_findings: (c) => {
    const e = []
    if (!obj(c) || !nonEmptyArr(c.findings)) return ['engineering_findings.findings 必须是非空数组']
    c.findings.forEach((x, i) => {
      if (!obj(x)) return e.push(`findings[${i}] 必须是对象`)
      if (!str(x.id)) e.push(`findings[${i}].id 必填`)
      if (!DISCLOSURE_LEVELS.includes(x.disclosure_level)) e.push(`findings[${i}].disclosure_level 必须是 ${DISCLOSURE_LEVELS.join('/')}`)
      if (!str(x.basis)) e.push(`findings[${i}].basis 必填`)
    })
    return e
  },
  evidence_cards: (c) => {
    const e = []
    if (!obj(c) || !nonEmptyArr(c.cards)) return ['evidence_cards.cards 必须是非空数组']
    c.cards.forEach((x, i) => {
      if (!obj(x)) return e.push(`cards[${i}] 必须是对象`)
      for (const k of ['evidence_id', 'source', 'public_date', 'read_scope', 'proves', 'does_not_prove']) if (!str(x[k])) e.push(`cards[${i}].${k} 必填`)
    })
    return e
  },
  test_gaps: (c) => {
    const e = []
    if (!obj(c) || !arr(c.gaps)) return ['test_gaps.gaps 必须是数组']
    c.gaps.forEach((x, i) => {
      if (!obj(x)) return e.push(`gaps[${i}] 必须是对象`)
      if (!str(x.description)) e.push(`gaps[${i}].description 必填`)
      if (!str(x.needed_action)) e.push(`gaps[${i}].needed_action 必填`)
    })
    return e
  },
  response_draft: (c) => {
    const e = []
    if (!obj(c)) return ['response_draft 必须是对象']
    if (!nonEmptyArr(c.sections)) e.push('sections 必须是非空数组')
    else c.sections.forEach((s, i) => { if (!obj(s) || !str(s.heading) || !str(s.text)) e.push(`sections[${i}] 需要 heading/text`) })
    if (!obj(c.bindings)) e.push('bindings 必填')
    return e
  },
  claim_clean: (c) => {
    const e = []
    if (!obj(c)) return ['claim_clean 必须是对象']
    if (!nonEmptyArr(c.claims)) e.push('claims 必须是非空数组')
    else c.claims.forEach((x, i) => { if (!obj(x) || !str(x.claim_id) || !str(x.text)) e.push(`claims[${i}] 需要 claim_id/text`) })
    if (!obj(c.bindings)) e.push('bindings 必填')
    return e
  },
  claim_markup: (c) => {
    const e = []
    if (!obj(c)) return ['claim_markup 必须是对象']
    if (!nonEmptyArr(c.claims)) e.push('claims 必须是非空数组')
    else c.claims.forEach((x, i) => { if (!obj(x) || !str(x.claim_id) || !arr(x.changes)) e.push(`claims[${i}] 需要 claim_id/changes`) })
    if (!obj(c.bindings)) e.push('bindings 必填')
    return e
  },
  review_findings: (c) => {
    const e = []
    if (!obj(c)) return ['review_findings 必须是对象']
    if (!str(c.review_id)) e.push('review_id 必填')
    if (!obj(c.reviewed_artifact_versions) || Object.keys(c.reviewed_artifact_versions).length === 0) e.push('reviewed_artifact_versions 必须是非空对象')
    if (!INDEPENDENCE_MODES.includes(c.review_independence_mode)) e.push(`review_independence_mode 必须是 ${INDEPENDENCE_MODES.join('/')}`)
    if (!arr(c.unresolved_risks)) e.push('unresolved_risks 必须是数组')
    if (!str(c.recheck_conclusion)) e.push('recheck_conclusion 必填')
    if (!nonEmptyArr(c.findings)) e.push('findings 必须是非空数组（不得只输出“通过”）')
    else {
      let substantive = 0
      c.findings.forEach((f, i) => {
        if (!obj(f)) return e.push(`findings[${i}] 必须是对象`)
        if (!SEVERITIES.includes(f.severity)) e.push(`findings[${i}].severity 必须是 ${SEVERITIES.join('/')}`)
        for (const k of ['evidence', 'impact', 'recommendation']) if (!str(f[k])) e.push(`findings[${i}].${k} 必填`)
        const desc = str(f.description) ? f.description : str(f.claim) ? f.claim : ''
        if (!desc) e.push(`findings[${i}].description 必填`)
        else if (!GENERIC_REVIEW_RE.test(desc.trim())) substantive += 1
      })
      if (substantive === 0) e.push('findings 全部为泛泛结论（如“通过”），不构成独立审查意见')
    }
    return e
  },
})

export function validateOutputContent(artifactType, content) {
  const validator = OUTPUT_SCHEMAS[artifactType]
  if (!validator) return [`没有为输出类型 ${artifactType} 定义契约校验`]
  try { return validator(content) } catch (error) { return [`校验异常: ${error.message}`] }
}

function refOf(ref) {
  const text = String(ref)
  const at = text.indexOf('@')
  return at >= 0 ? { id: text.slice(0, at), version: text.slice(at + 1) } : { id: text, version: null }
}

function resolveInput(state, ref) {
  const { id, version } = refOf(ref)
  const candidates = (state.artifacts || []).filter((a) => a.artifact_id === id)
  if (candidates.length === 0) return { ref, missing: true, reason: 'ARTIFACT_NOT_FOUND' }
  if (version) {
    const exact = candidates.find((a) => a.version_id === version)
    if (!exact) return { ref, missing: true, reason: 'VERSION_NOT_FOUND' }
    if (exact.status !== 'ACTIVE') return { ref, missing: true, reason: `NOT_ACTIVE:${exact.status}` }
    return { ref, meta: exact }
  }
  const active = candidates.find((a) => a.status === 'ACTIVE')
  if (!active) return { ref, missing: true, reason: `NOT_ACTIVE:${candidates.map((c) => c.status).join('/')}` }
  return { ref, meta: active }
}

async function markTask(store, caseId, taskId, patch) {
  return store.updateTask(caseId, taskId, patch)
}

// Start a role task: resolves the input bundle, enforces role input types and
// preconditions (drafting requires an ACTIVE approval; reviewer requires original
// source material). Missing inputs / wrong types / missing approval -> BLOCKED.
export async function startRoleTask(store, caseId, input) {
  if (!input || typeof input !== 'object') throw new OaError('BAD_INPUT', 'startRoleTask 需要对象参数')
  const contract = ROLE_CONTRACTS[input.role]
  if (!contract) throw new OaError('ROLE_UNKNOWN', `未知逻辑角色: ${input.role}`)
  const state = await store.loadCase(caseId)
  const refs = Array.isArray(input.input_refs) ? input.input_refs : []
  const base = {
    task_id: input.task_id, task_type: input.task_type || contract.task_type, role: input.role,
    executor: input.executor || input.role, execution_mode: input.execution_mode || 'staged-single-agent',
    input_refs: refs, dependency_refs: Array.isArray(input.dependency_refs) ? input.dependency_refs : refs,
    output_refs: [], status: 'PENDING',
    // a restarted task must not inherit the previous attempt's failure state
    // (stale schema_error would otherwise block SUCCEEDED forever)
    error_code: null, schema_error: null, retryable: false, findings: [], finished_at: null,
  }
  const missing = []
  const bundle = []
  const wrongTypes = []
  for (const ref of refs) {
    const r = resolveInput(state, ref)
    if (r.missing) { missing.push({ ref: String(ref), reason: r.reason }); continue }
    bundle.push({ artifact_id: r.meta.artifact_id, version_id: r.meta.version_id, artifact_type: r.meta.artifact_type, sha256: r.meta.sha256 })
    if (contract.input_types && !contract.input_types.includes(r.meta.artifact_type)) wrongTypes.push({ ref: String(ref), artifact_type: r.meta.artifact_type })
  }
  const task = { ...base, input_bundle: bundle }
  if (refs.length === 0) {
    await store.saveTask(caseId, { ...task, status: 'BLOCKED', error_code: 'INPUT_MISSING', retryable: false, required_inputs: ['至少一个输入 artifact 引用'], findings: [{ code: 'INPUT_MISSING', message: '未提供输入引用' }] })
    return { ok: false, error_code: 'INPUT_MISSING', task: (await store.loadCase(caseId)).tasks.find((t) => t.task_id === input.task_id) }
  }
  if (missing.length > 0) {
    await store.saveTask(caseId, { ...task, status: 'BLOCKED', error_code: 'INPUT_MISSING', retryable: false, required_inputs: missing.map((m) => `${m.ref} (${m.reason})`), findings: missing.map((m) => ({ code: m.reason, ref: m.ref })) })
    return { ok: false, error_code: 'INPUT_MISSING', task: (await store.loadCase(caseId)).tasks.find((t) => t.task_id === input.task_id) }
  }
  if (wrongTypes.length > 0) {
    await store.saveTask(caseId, { ...task, status: 'BLOCKED', error_code: 'INPUT_TYPE_MISMATCH', retryable: false, required_inputs: [`${contract.name} 只接受类型: ${contract.input_types.join(', ')}`], findings: wrongTypes.map((w) => ({ code: 'INPUT_TYPE_MISMATCH', ref: w.ref, artifact_type: w.artifact_type })) })
    return { ok: false, error_code: 'INPUT_TYPE_MISMATCH', task: (await store.loadCase(caseId)).tasks.find((t) => t.task_id === input.task_id) }
  }
  if (contract.requires_original_source && !bundle.some((b) => b.artifact_type === 'source_file' || b.artifact_type === 'source_parse')) {
    await store.saveTask(caseId, { ...task, status: 'BLOCKED', error_code: 'REVIEW_NEEDS_ORIGINAL_SOURCE', retryable: false, required_inputs: ['原始申请/OA/对比文件（source_file）'], findings: [{ code: 'REVIEW_NEEDS_ORIGINAL_SOURCE', message: '独立审查必须直接读取原始材料，不能只接收起草者摘要' }] })
    return { ok: false, error_code: 'REVIEW_NEEDS_ORIGINAL_SOURCE', task: (await store.loadCase(caseId)).tasks.find((t) => t.task_id === input.task_id) }
  }
  if (input.role === 'drafting_agent' && !(state.approval && state.approval.status === 'ACTIVE')) {
    await store.saveTask(caseId, { ...task, status: 'BLOCKED', error_code: 'APPROVAL_REQUIRED', retryable: false, required_inputs: ['有效的用户策略确认（绑定 strategy_version / claim_set_version / evidence_snapshot_version）'], findings: [{ code: 'APPROVAL_REQUIRED', message: '未确认策略或旧确认已失效，不得开始起草' }] })
    return { ok: false, error_code: 'APPROVAL_REQUIRED', task: (await store.loadCase(caseId)).tasks.find((t) => t.task_id === input.task_id) }
  }
  const now = new Date().toISOString()
  await store.saveTask(caseId, { ...task, status: 'RUNNING', started_at: now })
  return { ok: true, task: (await store.loadCase(caseId)).tasks.find((t) => t.task_id === input.task_id) }
}

// Complete a running role task with its outputs. Validates role output contract,
// dependency freshness, approval binding (drafting) and reviewer independence
// before anything is persisted; invalid outputs never reach downstream state.
export async function completeRoleTask(store, caseId, taskId, input) {
  const state = await store.loadCase(caseId)
  const task = (state.tasks || []).find((t) => t.task_id === taskId)
  if (!task) throw new OaError('TASK_NOT_FOUND', `任务不存在: ${taskId}`)
  const contract = ROLE_CONTRACTS[task.role]
  if (!contract) throw new OaError('ROLE_UNKNOWN', `任务未绑定已知角色: ${task.role}`)
  if (task.status !== 'RUNNING') throw new OaError('TASK_NOT_RUNNING', `任务 ${taskId} 当前状态 ${task.status}，不是 RUNNING`)
  const outputs = Array.isArray(input?.outputs) ? input.outputs : []
  const failTask = async (errorCode, retryable, detail) => {
    const patch = { status: 'FAILED', error_code: errorCode, retryable, schema_error: detail, finished_at: new Date().toISOString(), findings: [{ code: errorCode, message: detail }] }
    await markTask(store, caseId, taskId, patch)
    throw new OaError(errorCode === 'SCHEMA_ERROR' ? 'ROLE_OUTPUT_INVALID' : errorCode, detail, { task_id: taskId, error_code: errorCode })
  }
  // 1) dependencies must still be current (upstream failure / stale version)
  const problems = store._taskDependencyProblems(state, task)
  if (problems.length > 0) {
    const code = problems.some((p) => p.startsWith('DEPENDENCY_STALE')) ? 'DEPENDENCY_STALE' : 'DEPENDENCY_NOT_READY'
    await failTask(code, false, `上游依赖不可用: ${problems.join('; ')}`)
  }
  // 2) role output completeness + schema
  const producedTypes = outputs.map((o) => o?.artifact_type)
  const missingOutputs = contract.required_outputs.filter((t) => !producedTypes.includes(t))
  if (missingOutputs.length > 0) await failTask('SCHEMA_ERROR', false, `缺少角色必需输出: ${missingOutputs.join(', ')}`)
  for (const [i, out] of outputs.entries()) {
    if (!out || typeof out !== 'object') await failTask('SCHEMA_ERROR', false, `outputs[${i}] 必须是对象`)
    if (!str(out.artifact_id) || !str(out.version_id) || !str(out.artifact_type)) await failTask('SCHEMA_ERROR', false, `outputs[${i}] 需要 artifact_id/version_id/artifact_type`)
    if (out.artifact_type === 'strategy') await failTask('ROLE_CANNOT_WRITE_STRATEGY', false, `${contract.name} 不得直接产出策略（策略由 strategy.prepare 生成并由用户确认）`)
    const errors = validateOutputContent(out.artifact_type, out.content)
    if (errors.length > 0) await failTask('SCHEMA_ERROR', false, `输出 ${out.artifact_type} 不符合契约: ${errors.join('; ')}`)
    if (Array.isArray(out.dependency_refs) && out.dependency_refs.some((r) => refOf(r).id !== undefined && !(state.artifacts || []).some((a) => a.artifact_id === refOf(r).id))) {
      await failTask('SCHEMA_ERROR', false, `输出 ${out.artifact_type} 的 dependency_refs 引用了不存在的产物`)
    }
  }
  // 3) drafting: approval must be ACTIVE and output bindings must equal approval + current versions
  if (task.role === 'drafting_agent') {
    if (!(state.approval && state.approval.status === 'ACTIVE')) {
      await markTask(store, caseId, taskId, { status: 'BLOCKED', error_code: 'APPROVAL_REQUIRED', retryable: false, finished_at: new Date().toISOString(), findings: [{ code: 'APPROVAL_REQUIRED', message: '策略确认缺失或已失效' }] })
      throw new OaError('APPROVAL_REQUIRED', '起草任务需要有效的用户策略确认，当前确认缺失或已 INVALIDATED', { task_id: taskId })
    }
    const v = state.versions || {}
    const a = state.approval
    for (const out of outputs) {
      const b = out.content?.bindings || {}
      for (const key of ['strategy_version', 'claim_set_version', 'evidence_snapshot_version']) {
        if (b[key] !== a[key]) await failTask('APPROVAL_MISMATCH', false, `输出 ${out.artifact_type} 的 bindings.${key}=${b[key]} 与已确认版本 ${a[key]} 不一致（不得擅自改变策略版本）`)
        if (b[key] !== v[key]) await failTask('APPROVAL_MISMATCH', false, `输出 ${out.artifact_type} 的 bindings.${key}=${b[key]} 与当前活动版本 ${v[key]} 不一致`)
      }
    }
  }
  // 4) reviewer: must have re-read original source and produce substantive findings
  if (task.role === 'independent_reviewer') {
    const reviewOut = outputs.find((o) => o.artifact_type === 'review_findings')
    const sourceIds = (task.input_bundle || []).filter((b) => b.artifact_type === 'source_file' || b.artifact_type === 'source_parse').map((b) => b.artifact_id)
    const reviewDeps = (reviewOut.dependency_refs || []).map((r) => refOf(r).id)
    if (sourceIds.length === 0 || !sourceIds.some((id) => reviewDeps.includes(id))) {
      await failTask('REVIEW_NOT_INDEPENDENT', false, `独立审查输出必须声明已回读的原始材料（dependency_refs 需包含: ${sourceIds.join(', ') || '无原始材料'}）`)
    }
    if (reviewOut.content.review_independence_mode !== task.execution_mode) {
      await failTask('SCHEMA_ERROR', false, `review_independence_mode=${reviewOut.content.review_independence_mode} 与任务实际执行模式 ${task.execution_mode} 不一致`)
    }
  }
  // 5) persist outputs then mark SUCCEEDED (store re-checks dependency freshness + ACTIVE outputs)
  const written = []
  for (const out of outputs) {
    const artifact = {
      artifact_id: out.artifact_id, artifact_type: out.artifact_type, version_id: out.version_id,
      created_by: out.created_by || task.executor || task.role, content: out.content,
      dependency_refs: out.dependency_refs || [], input_refs: out.input_refs || [],
      ...(out.evidence_id ? { evidence_id: out.evidence_id } : {}), ...(out.source_file_id ? { source_file_id: out.source_file_id } : {}),
      ...(out.claims ? { claims: out.claims } : {}),
    }
    const meta = await store.putArtifact(caseId, artifact)
    written.push({ artifact_id: meta.artifact_id, version_id: meta.version_id, artifact_type: meta.artifact_type })
  }
  const outputRefs = written.map((w) => `${w.artifact_id}@${w.version_id}`)
  const updated = await markTask(store, caseId, taskId, { status: 'SUCCEEDED', output_refs: outputRefs, finished_at: new Date().toISOString() })
  return { ok: true, task: updated, outputs: written }
}

// Mark a running task BLOCKED for non-retryable conditions (permission, missing
// file, missing evidence). BLOCKED tasks cannot be retried by retryTask.
export async function blockRoleTask(store, caseId, taskId, info = {}) {
  const state = await store.loadCase(caseId)
  const task = (state.tasks || []).find((t) => t.task_id === taskId)
  if (!task) throw new OaError('TASK_NOT_FOUND', `任务不存在: ${taskId}`)
  if (!['PENDING', 'RUNNING', 'FAILED'].includes(task.status)) throw new OaError('TASK_NOT_BLOCKABLE', `任务 ${taskId} 当前状态 ${task.status} 不可置为 BLOCKED`)
  const errorCode = info.error_code || 'BLOCKED'
  const patch = { status: 'BLOCKED', error_code: errorCode, retryable: false, finished_at: new Date().toISOString(), findings: [{ code: errorCode, message: info.reason || errorCode }], required_inputs: info.required_inputs || [] }
  const updated = await store.updateTask(caseId, taskId, patch)
  return updated
}

// Mark a running task FAILED with a transient (retryable) or non-retryable error.
export async function failRoleTask(store, caseId, taskId, info = {}) {
  const state = await store.loadCase(caseId)
  const task = (state.tasks || []).find((t) => t.task_id === taskId)
  if (!task) throw new OaError('TASK_NOT_FOUND', `任务不存在: ${taskId}`)
  if (!['PENDING', 'RUNNING'].includes(task.status)) throw new OaError('TASK_NOT_FAILABLE', `任务 ${taskId} 当前状态 ${task.status} 不可置为 FAILED`)
  const retryable = info.retryable === true
  const errorCode = info.error_code || 'TASK_ERROR'
  const updated = await store.updateTask(caseId, taskId, { status: 'FAILED', error_code: errorCode, retryable, finished_at: new Date().toISOString(), findings: [{ code: errorCode, message: info.reason || errorCode }] })
  return updated
}
