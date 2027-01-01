import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

const states = new Set(['CREATED','INGESTING','SOURCE_VERIFIED','ANALYZING','ANALYSIS_READY','STRATEGY_PENDING','DRAFTING','VALIDATING','REVISION_REQUIRED','DELIVERY_READY','DELIVERED','BLOCKED','ARCHIVED'])
const edges = new Set(['CREATED>INGESTING','INGESTING>SOURCE_VERIFIED','INGESTING>BLOCKED','BLOCKED>INGESTING','SOURCE_VERIFIED>ANALYZING','ANALYZING>ANALYSIS_READY','ANALYZING>BLOCKED','ANALYSIS_READY>STRATEGY_PENDING','STRATEGY_PENDING>ANALYZING','STRATEGY_PENDING>DRAFTING','DRAFTING>VALIDATING','VALIDATING>REVISION_REQUIRED','REVISION_REQUIRED>ANALYZING','REVISION_REQUIRED>DRAFTING','REVISION_REQUIRED>VALIDATING','VALIDATING>DELIVERY_READY','DELIVERY_READY>DELIVERED','DELIVERED>ARCHIVED'])

test('all transition endpoints are declared states', () => {
  for (const edge of edges) { const [from,to] = edge.split('>'); assert.ok(states.has(from)); assert.ok(states.has(to)) }
})
test('strategy confirmation is required before drafting', () => {
  assert.ok(edges.has('STRATEGY_PENDING>DRAFTING'))
  assert.ok(!edges.has('ANALYSIS_READY>DRAFTING'))
})
test('blocked cases cannot jump to delivery', () => {
  assert.ok(!edges.has('BLOCKED>DELIVERY_READY'))
  assert.ok(!edges.has('BLOCKED>DELIVERED'))
})
test('validation failures route through revision state', () => {
  assert.ok(edges.has('VALIDATING>REVISION_REQUIRED'))
  assert.ok(edges.has('REVISION_REQUIRED>VALIDATING'))
})
test('all six gates are present in the gate contract', async () => {
  const path = fileURLToPath(new URL('../assets/oa-response/validation/gate-contract.md', import.meta.url))
  const body = await readFile(path, 'utf8')
  for (const gate of ['G1','G2','G3','G4','G5','G6']) assert.ok(body.includes(gate))
})
