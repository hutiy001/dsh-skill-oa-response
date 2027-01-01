// DSH bundle 本地自测：结构、入口、Provider 和模块完整性检查。
import { readFile, readdir } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const pkgDir = resolve(process.argv[2] ?? '.')
const results = []
let failed = 0
const ok = (name, detail = '') => results.push(['PASS', name, detail])
const bad = (name, detail = '') => { failed += 1; results.push(['FAIL', name, detail]) }

async function walk(dir, out = []) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue
    const full = join(dir, entry.name)
    if (entry.isDirectory()) await walk(full, out)
    else out.push(full)
  }
  return out
}

let manifest
try {
  manifest = JSON.parse(await readFile(join(pkgDir, 'package.json'), 'utf8'))
  ok('package.json 合法', manifest.name + '@' + manifest.version)
} catch (error) {
  bad('package.json 解析失败', error.message)
  finish()
}

if (manifest.private === true) bad('package.json private 阻塞发布')
else ok('package.json 无 private 阻塞')
const patch = manifest?.dsh?.bundle?.patch
if (typeof patch === 'string' && existsSync(join(pkgDir, patch))) ok('bundle patch 存在', patch)
else bad('bundle patch 缺失或路径错误', String(patch))

const files = await walk(pkgDir)
for (const f of files.filter((item) => item.endsWith('.json'))) {
  try { JSON.parse(await readFile(f, 'utf8')); ok('JSON 合法', f.slice(pkgDir.length + 1)) }
  catch (error) { bad('JSON 解析失败', f.slice(pkgDir.length + 1) + ': ' + error.message) }
}
for (const f of files.filter((item) => item.endsWith('.svg'))) {
  const raw = await readFile(f, 'utf8')
  const rel = f.slice(pkgDir.length + 1)
  if (!/<svg[\\s>]/.test(raw) || !/<\\/svg>\\s*$/.test(raw.trim())) bad('SVG 结构不完整', rel)
  else if (/<script|<foreignObject|<style[\\s>]/i.test(raw)) bad('SVG 含禁用元素', rel)
  else ok('SVG 结构完整', rel)
}
for (const locale of ['zh','en']) {
  const path = join(pkgDir, 'locale', locale + '.json')
  if (!existsSync(path)) { bad('locale 缺失', locale); continue }
  const data = JSON.parse(await readFile(path, 'utf8'))
  if (typeof data?.meta?.title === 'string' && data.meta.title.length) ok('locale title', locale)
  else bad('locale title 缺失', locale)
  if (typeof data?.meta?.description === 'string' && data.meta.description.length) ok('locale description', locale)
  else bad('locale description 缺失', locale)
  if (typeof data?.meta?.detail === 'string' && !existsSync(join(pkgDir, data.meta.detail))) bad('locale detail 路径不存在', data.meta.detail)
}
const entry = join(pkgDir, manifest.main ?? 'index.js')
let mod
try { mod = await import(pathToFileURL(entry).href); ok('index.js 可 import') }
catch (error) { bad('index.js import 失败', error.message); finish() }

if (typeof mod.apply !== 'function') bad('index.js 未导出 apply')
else {
  const providers = []
  const warnings = []
  const ctx = { logger: { warn: (message) => warnings.push(message), info() {}, debug() {}, error() {} }, skills: { registerProvider: (fn) => providers.push(fn) } }
  try { mod.apply(ctx, {}); ok('apply() 执行', 'providers=' + providers.length) }
  catch (error) { bad('apply() 抛错', error.message) }
  if (providers.length !== 1) bad('Provider 数量异常', String(providers.length))
  else {
    const provider = providers[0]({ invalidate() {} })
    const listed = await provider.list({})
    if (listed.candidates?.length === 1) {
      const candidate = listed.candidates[0]
      ok('list() 返回唯一候选', candidate.name)
      if (candidate.resourceBase?.path && existsSync(candidate.resourceBase.path)) ok('resourceBase 存在')
      else bad('resourceBase 不存在')
      const loaded = await provider.get(candidate, {})
      if (loaded?.content?.length && !loaded.content.trimStart().startsWith('---')) ok('get() 正文有效', String(loaded.content.length) + ' chars')
      else bad('get() 正文为空或含 frontmatter')
    } else bad('list() 未返回唯一候选', 'complete=' + listed.complete)
  }
  try { mod.apply({ logger: ctx.logger, skills: { registerProvider() {} } }, { assetRoot: 'relative/path' }); bad('相对 assetRoot 未拒绝') }
  catch { ok('相对 assetRoot 被拒绝') }
  const malformed = ['missing delimiter', '---\\nname: x\\n---\\nbody', '---\\nname: x\\ndescription:  \\n---\\nbody']
  for (const raw of malformed) {
    try { mod.parseFrontmatter(raw); bad('错误 frontmatter 未拒绝') }
    catch { ok('错误 frontmatter 被拒绝') }
  }
  try {
    const parsed = mod.parseFrontmatter('---\\nname: x\\ndescription: >-\\n  first line\\n  second line\\n---\\nbody')
    if (parsed.description === 'first line second line' && parsed.content === 'body') ok('块标量 frontmatter 正确解析')
    else bad('块标量 frontmatter 结果错误', JSON.stringify(parsed))
  } catch (error) { bad('块标量 frontmatter 解析失败', error.message) }
}

const requiredModules = [
  'assets/oa-response/core/orchestrator.md','assets/oa-response/core/state-machine.md','assets/oa-response/core/case-management.md',
  'assets/oa-response/analysis/patent-analyst.md','assets/oa-response/analysis/legal-claim-analyst.md',
  'assets/oa-response/analysis/engineering-evidence-analyst.md','assets/oa-response/analysis/independent-reviewer.md',
  'assets/oa-response/validation/gate-contract.md','assets/oa-response/validation/g1-source.md','assets/oa-response/validation/g2-evidence.md',
  'assets/oa-response/validation/g3-legal.md','assets/oa-response/validation/g4-technical.md','assets/oa-response/validation/g5-claim-redteam.md',
  'assets/oa-response/validation/g6-delivery.md'
]
for (const path of requiredModules) if (existsSync(join(pkgDir, path))) ok('模块存在', path); else bad('模块缺失', path)

function finish() {
  const width = Math.max(10, ...results.map((row) => row[1].length))
  console.log(results.map(([status,name,detail]) => status + '  ' + name.padEnd(width) + '  ' + detail).join('\\n'))
  console.log(failed === 0 ? 'RESULT: PASS (' + results.filter((row) => row[0] === 'PASS').length + ' checks)' : 'RESULT: FAIL (' + failed + ' failures)')
  process.exit(failed === 0 ? 0 : 1)
}
finish()
