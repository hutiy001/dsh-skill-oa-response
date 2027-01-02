// Child process used by crash-recovery tests: applies one event and lets the
// injected fault (OA_RUNTIME_FAULT) kill the process mid-write.
import { CaseStore } from '../oa-runtime.mjs'

const [rootDir, caseId, eventJson] = process.argv.slice(2)
const store = new CaseStore(rootDir)
const input = JSON.parse(eventJson)
try {
  await store.applyEvent(caseId, input)
  process.stdout.write('CHILD_DONE\n')
  process.exit(0)
} catch (error) {
  process.stderr.write(`${error.code || 'ERROR'}: ${error.message}\n`)
  process.exit(3)
}
