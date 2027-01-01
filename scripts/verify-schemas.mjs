import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
const root = fileURLToPath(new URL('../assets/oa-response/schemas/', import.meta.url))
const files = (await readdir(root)).filter((name) => name.endsWith('.schema.json'))
const required = ['case.schema.json','evidence.schema.json','conclusion.schema.json','gate-result.schema.json','event.schema.json','claim-diff.schema.json','state-transition.schema.json','legal-baseline.schema.json','task.schema.json','claim-graph.schema.json']
const errors = []
for (const name of required) if (!files.includes(name)) errors.push('missing schema: ' + name)
for (const name of files) {
  try {
    const schema = JSON.parse(await readFile(join(root, name), 'utf8'))
    if (schema.$schema !== 'https://json-schema.org/draft/2020-12/schema') errors.push(name + ': wrong/missing $schema')
    if (schema.type !== 'object' || !schema.properties || !Array.isArray(schema.required)) errors.push(name + ': invalid top-level object schema')
  } catch (error) { errors.push(name + ': ' + error.message) }
}
if (errors.length) { console.error(errors.join('\n')); process.exit(1) }
console.log('SCHEMAS: PASS (' + files.length + ' schema files parsed; full Draft 2020-12 semantic validation requires a host validator)')
