import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply, extractRowBlock, stripItemKey, upsertRowBlock } from '../index.js'

const sample = `# Active profile patch
- id: agent-default-model
  name: "@deepseek-ai/dsh-agent-default-model"
  config:
    provider: example-gateway
    model: example-model
- id: subagent-model-selection-settings
  name: "@deepseek-ai/dsh-tool-subagent/model-selection-settings"
  config:
    enabled: true
    allowedModels:
      - provider: example-gateway
        model: example-model
# comment between rows
- id: unrelated-plugin
  name: unrelated-plugin
  config:
    enablePptTools: false
`

const lines = sample.split('\n')

// 1. Extract one row without its trailing comment.
const agentBlock = extractRowBlock(lines, 'agent-default-model')
assert.equal(agentBlock[0], '- id: agent-default-model')
assert.equal(agentBlock.at(-1), '    model: example-model')
assert.equal(extractRowBlock(lines, 'missing-row'), undefined)

// 2. Only the item-level disabled key is removed; nested keys stay.
const disabledBlock = [
  '- id: example',
  '  name: example',
  '  disabled: true',
  '  config:',
  '    disabled: false',
  '    enabled: true',
]
assert.deepEqual(stripItemKey(disabledBlock, 'disabled'), [
  '- id: example',
  '  name: example',
  '  config:',
  '    disabled: false',
  '    enabled: true',
])

// 3. A flow empty sequence is replaced by the block entry.
const fromEmpty = upsertRowBlock('[]\n', 'llm-pi-ai', ['- id: llm-pi-ai', '  config:', '    providers: {}'])
assert.ok(!fromEmpty.includes('[]'))
assert.ok(fromEmpty.startsWith('- id: llm-pi-ai\n'))
assert.ok(fromEmpty.endsWith('\n'))

// 4. Replacing one row preserves the other rows and their comments.
const replacement = ['- id: agent-default-model', '  config:', '    provider: replacement-gateway', '    model: next-model']
const replaced = upsertRowBlock(sample, 'agent-default-model', replacement)
assert.ok(replaced.includes('- id: subagent-model-selection-settings'))
assert.ok(replaced.includes('# comment between rows'))
assert.ok(replaced.includes('- id: agent-default-model\n  config:\n    provider: replacement-gateway\n    model: next-model'))
assert.ok(!replaced.includes('    provider: example-gateway\n    model: example-model'))

// 5. Upserting the same block twice is idempotent.
assert.equal(upsertRowBlock(replaced, 'agent-default-model', replacement), replaced)

// 6. Duplicate rows collapse to one.
const duplicated = `${sample}- id: agent-default-model\n  config:\n    model: older\n`
const collapsed = upsertRowBlock(duplicated, 'agent-default-model', replacement)
assert.equal(collapsed.match(/- id: agent-default-model/g).length, 1)

// 7. A missing document gains the block.
const created = upsertRowBlock(undefined, 'llm-pi-ai', ['- id: llm-pi-ai', '  config: {}'])
assert.equal(created, '- id: llm-pi-ai\n  config: {}\n')

// 8. Appending a row does not insert a blank separator.
const appended = upsertRowBlock(sample, 'llm-pi-ai', ['- id: llm-pi-ai', '  config: {}'])
assert.ok(appended.includes('    enablePptTools: false\n- id: llm-pi-ai\n'))
assert.ok(!appended.includes('\n\n'))

// 9. End-to-end: applying the plugin mirrors rows into an existing profile.
const home = await mkdtemp(join(tmpdir(), 'dsh-patch-sync-'))
try {
  const activeDir = join(home, 'profiles', 'active')
  const targetDir = join(home, 'profiles', 'target')
  await mkdir(activeDir, { recursive: true })
  await mkdir(targetDir, { recursive: true })
  const activePatch = join(activeDir, 'cordis.patch.yml')
  const targetPatch = join(targetDir, 'cordis.patch.yml')
  await writeFile(activePatch, sample, 'utf8')
  await writeFile(targetPatch, '[]\n', 'utf8')

  const warnings = []
  const fakeCtx = {
    profileContext: { home, patchPath: activePatch, dir: activeDir },
    logger: { info() {}, warn(message) { warnings.push(message) } },
    on() {},
  }
  apply(fakeCtx, {
    targets: ['target'],
    rows: [{ id: 'agent-default-model' }, { id: 'subagent-model-selection-settings' }, { id: 'llm-pi-ai' }],
  })

  let synced = ''
  for (let attempt = 0; attempt < 50; attempt += 1) {
    synced = await readFile(targetPatch, 'utf8')
    if (synced.includes('- id: agent-default-model') && synced.includes('- id: subagent-model-selection-settings')) break
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.ok(synced.includes('- id: agent-default-model'))
  assert.ok(synced.includes('- id: subagent-model-selection-settings'))
  assert.ok(!synced.includes('unrelated-plugin'), 'unconfigured rows must not be copied')
  assert.deepEqual(warnings, [])

  // A profile directory that does not exist is reported, not created.
  apply({ ...fakeCtx, on() {} }, { targets: ['missing'], rows: [{ id: 'agent-default-model' }] })
  await new Promise(resolve => setTimeout(resolve, 50))
  assert.ok(warnings.some(message => message.includes('"missing" not found')))
} finally {
  await rm(home, { recursive: true, force: true })
}

console.log('smoke: ok')
