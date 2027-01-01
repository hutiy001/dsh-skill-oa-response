const states = ['CREATED','INGESTING','SOURCE_VERIFIED','ANALYZING','ANALYSIS_READY','STRATEGY_PENDING','DRAFTING','VALIDATING','REVISION_REQUIRED','DELIVERY_READY','DELIVERED','BLOCKED','ARCHIVED']
const edges = [
['CREATED','INGESTING'],['INGESTING','SOURCE_VERIFIED'],['INGESTING','BLOCKED'],['BLOCKED','INGESTING'],['SOURCE_VERIFIED','ANALYZING'],
['ANALYZING','ANALYSIS_READY'],['ANALYZING','BLOCKED'],['ANALYSIS_READY','STRATEGY_PENDING'],['STRATEGY_PENDING','ANALYZING'],
['STRATEGY_PENDING','DRAFTING'],['DRAFTING','VALIDATING'],['VALIDATING','REVISION_REQUIRED'],['REVISION_REQUIRED','ANALYZING'],
['REVISION_REQUIRED','DRAFTING'],['REVISION_REQUIRED','VALIDATING'],['VALIDATING','DELIVERY_READY'],['DELIVERY_READY','DELIVERED'],['DELIVERED','ARCHIVED']
]
const allowed = new Set(edges.map(([a,b]) => a + '->' + b))
const failures = []
for (const [a,b] of edges) if (!states.includes(a) || !states.includes(b)) failures.push('unknown state: ' + a + '->' + b)
for (const required of ['BLOCKED->INGESTING','STRATEGY_PENDING->DRAFTING','VALIDATING->REVISION_REQUIRED','VALIDATING->DELIVERY_READY']) if (!allowed.has(required)) failures.push('missing required transition ' + required)
if (allowed.has('BLOCKED->DELIVERY_READY') || allowed.has('STRATEGY_PENDING->DELIVERY_READY')) failures.push('unsafe direct transition detected')
if (failures.length) { console.error(failures.join('\n')); process.exit(1) }
console.log('STATE MACHINE: PASS (' + states.length + ' states, ' + edges.length + ' guarded transition definitions)')
