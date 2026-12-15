/**
 * Mirror selected top-level Cordis patch rows from the active profile to sibling
 * profiles after a successful configuration reload.
 *
 * Cordis patches replace a row's whole config, so the sync unit is a top-level
 * `- id: <row>` block, never an individual field.
 */
import { randomBytes } from 'node:crypto'
import { readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

export const name = 'profile-patch-sync'

/** Boot service that owns the active profile locations. */
export const inject = ['profileContext']

const PATCH_FILENAME = 'cordis.patch.yml'
const ITEM_START = /^-\s/
const ROW_ID = /^-\s+id:\s*(.*)$/
const RETRYABLE_RENAME_ERRORS = new Set(['EACCES', 'EBUSY', 'EPERM'])
const RENAME_RETRY_LIMIT = 8

/**
 * Sync the configured rows whenever a configuration reload succeeded, and once
 * at startup so a profile edited while this process was stopped is picked up.
 * @param ctx - Host context carrying the active profile locations.
 * @param config - Bundle configuration: targets and rows.
 */
export function apply(ctx, config) {
  const rows = normalizeRows(config)
  if (rows.length === 0) {
    ctx.logger.warn('profile-patch-sync: no rows with targets configured; nothing will sync')
    return
  }

  let running = false
  let dirty = false
  const flush = () => {
    if (running) {
      dirty = true
      return
    }
    running = true
    void (async () => {
      try {
        do {
          dirty = false
          await syncOnce(ctx, rows)
        } while (dirty)
      } catch (error) {
        ctx.logger.warn(`profile-patch-sync: ${messageOf(error)}`)
      } finally {
        running = false
      }
    })()
  }

  ctx.on('app-boot/config-reload', flush)
  flush()
}

/** One configured row and its recipients. */
function normalizeRows(config) {
  const raw = config !== null && typeof config === 'object' ? config : {}
  const baseTargets = stringList(raw.targets)
  const entries = Array.isArray(raw.rows) ? raw.rows : []
  const rows = []
  for (const entry of entries) {
    if (typeof entry === 'string') {
      rows.push({ id: entry, targets: baseTargets, includeDisabled: false })
      continue
    }
    if (entry === null || typeof entry !== 'object' || typeof entry.id !== 'string') continue
    rows.push({
      id: entry.id,
      targets: Array.isArray(entry.targets) ? stringList(entry.targets) : baseTargets,
      includeDisabled: entry.includeDisabled === true,
    })
  }
  return rows.filter(row => row.id.length > 0 && row.targets.length > 0)
}

/** Keep only non-empty strings. */
function stringList(value) {
  return Array.isArray(value) ? value.filter(item => typeof item === 'string' && item.length > 0) : []
}

/** Read and mirror every configured row into every recipient. */
async function syncOnce(ctx, rows) {
  const profile = ctx.profileContext
  const source = await readPatch(profile.patchPath)
  if (source === undefined) return
  const sourceLines = toLines(source)
  const synced = []

  for (const row of rows) {
    const block = extractRowBlock(sourceLines, row.id)
    if (block === undefined) continue
    const payload = row.includeDisabled ? block : stripItemKey(block, 'disabled')
    for (const target of row.targets) {
      const targetDir = join(profile.home, 'profiles', target)
      const targetPath = join(targetDir, PATCH_FILENAME)
      if (targetPath === profile.patchPath) continue
      if (!await isDirectory(targetDir)) {
        ctx.logger.warn(`profile-patch-sync: profile "${target}" not found; skipped`)
        continue
      }
      const before = await readPatch(targetPath)
      const after = upsertRowBlock(before, row.id, payload)
      if (after === before) continue
      await writePatch(targetPath, after)
      synced.push(`${target}/${row.id}`)
    }
  }

  if (synced.length > 0) ctx.logger.info(`profile-patch-sync: synced ${synced.join(', ')}`)
}

/**
 * Return the lines of the top-level `- id: <id>` item, without trailing blank
 * lines. `undefined` when the document has no such row.
 * @param lines - Document lines.
 * @param id - Row id to find.
 */
export function extractRowBlock(lines, id) {
  const [range] = blockRanges(lines, id)
  return range === undefined ? undefined : lines.slice(range[0], range[1])
}

/**
 * Replace (or append) the top-level row block in a patch document, preserving
 * every other line. A flow empty sequence `[]` is dropped because a block entry
 * cannot follow it.
 * @param text - Current document, or `undefined` when the file is absent.
 * @param id - Row id to replace.
 * @param block - Replacement block lines, starting with `- id: …`.
 * @returns Complete next document text.
 */
export function upsertRowBlock(text, id, block) {
  const lines = text === undefined ? [] : toLines(text)
  const cleaned = lines.filter(line => !/^\s*\[\]\s*$/.test(line))
  const ranges = blockRanges(cleaned, id)
  const result = [...cleaned]
  if (ranges.length === 0) {
    trimTrailingBlanks(result)
    if (result.length > 0) result.push('')
    result.push(...block)
  } else {
    const [first] = ranges
    for (const [start, end] of [...ranges].reverse()) result.splice(start, end - start)
    result.splice(first[0], 0, ...block)
  }
  trimTrailingBlanks(result)
  return result.length === 0 ? '\n' : `${result.join('\n')}\n`
}

/**
 * Remove an item-level key (for example `disabled`) while keeping keys nested
 * deeper inside `config`. The item-level indent is the smallest indent among the
 * item's own key lines.
 * @param block - Row block lines.
 * @param key - Item-level key to remove.
 */
export function stripItemKey(block, key) {
  if (block.length <= 1) return block
  let indent = Number.POSITIVE_INFINITY
  for (const line of block.slice(1)) {
    const match = line.match(/^(\s+)[^\s#][^:]*:/)
    if (match) indent = Math.min(indent, match[1].length)
  }
  if (!Number.isFinite(indent)) return block
  const own = `${' '.repeat(indent)}${key}:`
  // A deeper nested key has more indentation, so it cannot start with `own`.
  return block.filter(line => !line.startsWith(own))
}

/** Ranges of every top-level block carrying `id`. */
function blockRanges(lines, id) {
  const ranges = []
  for (let index = 0; index < lines.length; index++) {
    const match = lines[index].match(ROW_ID)
    if (!match || unquote(match[1]) !== id) continue
    let end = index + 1
    while (end < lines.length && !ITEM_START.test(lines[end])) end++
    // Trailing blank lines and column-0 comments sit between items, not in the row.
    while (end > index + 1 && (lines[end - 1].trim() === '' || lines[end - 1].startsWith('#'))) end--
    ranges.push([index, end])
    index = end - 1
  }
  return ranges
}

/** Strip a trailing YAML comment and matching quotes from a scalar. */
function unquote(value) {
  const trimmed = value.replace(/\s+#.*$/, '').trim()
  const quoted = trimmed.length >= 2
    && ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'")))
  return quoted ? trimmed.slice(1, -1) : trimmed
}

/** Split text into lines, tolerating CRLF and a BOM. */
function toLines(text) {
  return text.replace(/^\uFEFF/, '').split(/\r?\n/)
}

/** Drop trailing blank lines in place. */
function trimTrailingBlanks(lines) {
  while (lines.length > 0 && lines[lines.length - 1].trim() === '') lines.pop()
}

/** Read a patch file, returning `undefined` when it does not exist. */
async function readPatch(path) {
  try {
    return await readFile(path, 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') return undefined
    throw error
  }
}

/** Whether a path is an existing directory. */
async function isDirectory(path) {
  try {
    return (await stat(path)).isDirectory()
  } catch {
    return false
  }
}

/**
 * Replace a patch file atomically: write a sibling temp file, then rename over
 * the target. Windows transient rename failures are retried briefly.
 */
async function writePatch(path, content) {
  const temp = `${path}.${randomBytes(6).toString('hex')}.tmp`
  let delay = 20
  try {
    await writeFile(temp, content, { mode: 0o600, flag: 'wx' })
    for (let attempt = 0; ; attempt += 1) {
      try {
        await rename(temp, path)
        return
      } catch (error) {
        if (!RETRYABLE_RENAME_ERRORS.has(error.code) || attempt >= RENAME_RETRY_LIMIT) throw error
      }
      await new Promise(resolve => setTimeout(resolve, delay))
      delay = Math.min(delay * 2, 200)
    }
  } catch (error) {
    await rm(temp, { force: true }).catch(() => {})
    throw error
  }
}

/** Message text for a caught value. */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}
