// DSH OA Response skill provider.
import { readFile } from 'node:fs/promises'
import { isAbsolute, join, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

export const name = 'skill-oa-response'
export const inject = ['skills']

const SKILL_NAME = 'oa-response'
const DEFAULT_ASSET_ROOT = fileURLToPath(new URL('./assets/', import.meta.url))

/** Minimal frontmatter reader for the package's deliberately constrained YAML subset. */
export function parseFrontmatter(raw, path = 'SKILL.md') {
  if (typeof raw !== 'string') throw new TypeError('skill-oa-response: skill content must be a string')
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(raw)
  if (match === null) throw new Error(`skill-oa-response: ${path} 缺少有效 YAML frontmatter`)

  const lines = match[1].split(/\r?\n/u)
  const descriptionIndex = lines.findIndex((line) => /^description\s*:/u.test(line))
  if (descriptionIndex < 0) throw new Error(`skill-oa-response: ${path} 缺少 description`)

  const value = lines[descriptionIndex].replace(/^description\s*:\s*/u, '').trim()
  let description = value
  if (value === '' || /^(?:>|>-|>\+|\||\|-|\|\+)$/u.test(value)) {
    const block = []
    let blockIndent = null
    for (const line of lines.slice(descriptionIndex + 1)) {
      if (line.trim() === '') {
        if (blockIndent !== null) block.push('')
        continue
      }
      const indent = line.match(/^\s*/u)[0].length
      if (indent === 0) break
      if (blockIndent === null) blockIndent = indent
      if (indent < blockIndent) break
      block.push(line.slice(blockIndent))
    }
    description = block.join(value.startsWith('|') ? '\n' : ' ').trim()
  } else if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
    description = value.slice(1, -1)
  }

  if (description.length === 0) throw new Error(`skill-oa-response: ${path} 的 description 为空`)
  const content = raw.slice(match[0].length).trim()
  if (content.length === 0) throw new Error(`skill-oa-response: ${path} 的正文为空`)
  return { description, content }
}

function persistentReadFailure(error) {
  const code = error instanceof Error && 'code' in error ? error.code : undefined
  return code === 'ENOENT' || code === 'ENOTDIR'
}

export function apply(ctx, config = {}) {
  const root = typeof config.assetRoot === 'string' && config.assetRoot !== '' ? config.assetRoot : DEFAULT_ASSET_ROOT
  if (!isAbsolute(root)) throw new Error('skill-oa-response: assetRoot 必须是绝对路径')
  const dir = join(root, SKILL_NAME)
  const file = join(dir, 'SKILL.md')
  let lastFailure = ''

  async function readSkill(signal) {
    let raw
    try {
      raw = await readFile(file, { encoding: 'utf8', signal })
    } catch (error) {
      if (signal?.aborted === true) throw error
      const failure = String(error)
      if (failure !== lastFailure) {
        lastFailure = failure
        ctx.logger.warn(`skill-oa-response: 技能不可用：${failure}`)
      }
      return { kind: 'failed', error, persistent: persistentReadFailure(error) }
    }
    try {
      lastFailure = ''
      return { kind: 'loaded', ...parseFrontmatter(raw, file) }
    } catch (error) {
      lastFailure = String(error)
      ctx.logger.warn(`skill-oa-response: ${String(error)}`)
      return { kind: 'failed', error, persistent: true }
    }
  }

  ctx.skills.registerProvider((control) => ({
    name: 'dsh-skill-oa-response',
    async list(options = {}) {
      const read = await readSkill(options.signal)
      if (read.kind === 'failed') return { candidates: [], complete: read.persistent }
      return {
        candidates: [{
          name: SKILL_NAME,
          description: read.description,
          invocation: { modelInvocable: true, userInvocable: true },
          provider: 'dsh-skill-oa-response',
          source: 'bundled',
          rank: 600,
          resourceBase: { kind: 'directory', path: dir.split(sep).join('/') },
          locator: file,
        }],
        complete: true,
      }
    },
    async get(candidate, options = {}) {
      const { rank: _rank, locator: _locator, ...summary } = candidate
      const read = await readSkill(options.signal)
      if (read.kind === 'failed') {
        if (!read.persistent) throw read.error
        control.invalidate()
        return undefined
      }
      return { ...summary, content: read.content }
    },
  }))
}
