import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
const path = fileURLToPath(new URL('../assets/oa-response/data/state-transitions.json', import.meta.url))
const model = JSON.parse(await readFile(path, 'utf8'))
const states = new Set(model.states)
const edges = new Set(model.transitions.map((item) => item.from + '->' + item.to))
const failures = []
for (const item of model.transitions) {
  if (!states.has(item.from) || !states.has(item.to)) failures.push('unknown state in ' + item.from + '->' + item.to)
  if (!item.event || !Array.isArray(item.guards) || item.guards.length === 0) failures.push('missing event/guards for ' + item.from + '->' + item.to)
}
for (const required of ['BLOCKED->INGESTING','BLOCKED->ANALYZING','STRATEGY_PENDING->DRAFTING','VALIDATING->REVISION_REQUIRED','REVISION_REQUIRED->VALIDATING','VALIDATING->DELIVERY_READY']) if (!edges.has(required)) failures.push('missing required transition ' + required)
for (const forbidden of ['BLOCKED->DELIVERY_READY','BLOCKED->DELIVERED','STRATEGY_PENDING->DELIVERY_READY','ANALYSIS_READY->DRAFTING']) if (edges.has(forbidden)) failures.push('unsafe direct transition ' + forbidden)
if (failures.length) { console.error(failures.join('\n')); process.exit(1) }
console.log('STATE MACHINE: PASS (' + states.size + ' states, ' + model.transitions.length + ' guarded transitions)')
