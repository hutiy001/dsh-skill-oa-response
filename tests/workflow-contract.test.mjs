import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
const transitionsPath = fileURLToPath(new URL('../assets/oa-response/data/state-transitions.json', import.meta.url))
const model = JSON.parse(await readFile(transitionsPath, 'utf8'))
const states = new Set(model.states)
const edges = new Set(model.transitions.map((item) => item.from + '>' + item.to))
test('all transition endpoints and guards are valid', () => {
  for (const item of model.transitions) {
    assert.ok(states.has(item.from)); assert.ok(states.has(item.to))
    assert.ok(item.event && item.guards.length > 0)
  }
})
test('strategy confirmation is required before drafting', () => {
  assert.ok(edges.has('STRATEGY_PENDING>DRAFTING'))
  assert.ok(!edges.has('ANALYSIS_READY>DRAFTING'))
})
test('blocked cases resume only to ingestion or analysis', () => {
  assert.ok(edges.has('BLOCKED>INGESTING')); assert.ok(edges.has('BLOCKED>ANALYZING'))
  assert.ok(!edges.has('BLOCKED>DELIVERY_READY')); assert.ok(!edges.has('BLOCKED>DELIVERED'))
})
test('validation failures route through revision state', () => {
  assert.ok(edges.has('VALIDATING>REVISION_REQUIRED')); assert.ok(edges.has('REVISION_REQUIRED>VALIDATING'))
})
test('all six gates are explicit in the gate contract', async () => {
  const path = fileURLToPath(new URL('../assets/oa-response/validation/gate-contract.md', import.meta.url))
  const body = await readFile(path, 'utf8')
  for (const gate of ['G1','G2','G3','G4','G5','G6']) assert.ok(body.includes(gate))
})
