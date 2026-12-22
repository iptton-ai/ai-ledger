// Plugin wiring without any network: exports, the services it injects, what
// apply() registers, and that every schema stays inside the JSON Schema subset
// the Harness enforces (type/properties/required/additionalProperties/items/
// enum/const + annotations).

import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { DEFAULTS, makeHost } from './helpers/host.mjs'
import * as plugin from '../lib/index.js'

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url))
const BUNDLE_DIR = path.resolve(TEST_DIR, '..')
const REPO_ROOT = path.resolve(BUNDLE_DIR, '..')

const EXPECTED_TOOLS = [
  'ai_ledger_list_companies',
  'ai_ledger_agency_overview',
  'ai_ledger_agency_review_queue',
  'ai_ledger_status',
  'ai_ledger_statements',
  'ai_ledger_vouchers',
  'ai_ledger_account_ledger',
  'ai_ledger_tax_summary',
  'ai_ledger_obligations',
  'ai_ledger_policies',
  'ai_ledger_invoices',
  'ai_ledger_packets',
  'ai_ledger_receipts',
  'ai_ledger_flows',
  'ai_ledger_proposal_create',
  'ai_ledger_invoice_upload',
  'ai_ledger_packet_generate',
  'ai_ledger_packet_submit',
  'ai_ledger_receipt_archive',
  'ai_ledger_obligation_mark',
  'ai_ledger_flow_save',
  'ai_ledger_flow_delete',
  'ai_ledger_verify_agency_tasks',
  'ai_ledger_restore_agency_tasks',
  'ai_ledger_update_handover_checklist',
  'ai_ledger_complete_handover',
  'ai_ledger_tax_reconciliation',
  'ai_ledger_settlement',
]

const SCHEMA_KEYWORDS = new Set([
  'type', 'oneOf', 'properties', 'required', 'additionalProperties', 'items', 'enum', 'const',
  'description', 'title', 'default', 'examples',
])

/** Mirror of the Harness's assertSupportedJsonSchema, enough to catch drift. */
function assertSchemaSubset(node, path) {
  assert.ok(node !== null && typeof node === 'object' && !Array.isArray(node), `${path} must be a schema object`)
  for (const key of Object.keys(node)) {
    assert.ok(SCHEMA_KEYWORDS.has(key), `${path}.${key} is not a supported keyword`)
  }
  if (Object.hasOwn(node, 'type') && Object.hasOwn(node, 'oneOf')) assert.fail(`${path} cannot declare both type and oneOf`)
  if (Object.hasOwn(node, 'type')) {
    assert.ok(['object', 'array', 'string', 'number', 'integer', 'boolean', 'null'].includes(node.type), `${path}.type is ${node.type}`)
    assert.ok(typeof node.type === 'string', `${path}.type arrays are not supported`)
    if (node.type === 'object') {
      if (Object.hasOwn(node, 'properties')) {
        assert.ok(node.properties !== null && typeof node.properties === 'object', `${path}.properties must be an object`)
        for (const [name, child] of Object.entries(node.properties)) assertSchemaSubset(child, `${path}.properties.${name}`)
      }
      if (Object.hasOwn(node, 'required')) {
        for (const name of node.required) assert.ok(Object.hasOwn(node.properties || {}, name), `${path}.required names ${name}, which is not in properties`)
      }
      if (Object.hasOwn(node, 'additionalProperties')) assert.equal(typeof node.additionalProperties, 'boolean')
    }
    if (node.type === 'array' && Object.hasOwn(node, 'items')) assertSchemaSubset(node.items, `${path}.items`)
    if (node.type !== 'string' && node.type !== 'number' && node.type !== 'integer' && node.type !== 'boolean' && node.type !== 'null') {
      assert.ok(!Object.hasOwn(node, 'enum') && !Object.hasOwn(node, 'const'), `${path}.enum/const only on scalars`)
    }
  }
}

test('module exports the plugin entry and defaults', () => {
  assert.deepEqual(plugin.inject, ['webServer', 'tools'])
  assert.equal(typeof plugin.apply, 'function')
  assert.equal(plugin.Config, undefined)
  const release = path.join(REPO_ROOT, 'target', 'release', 'ai-ledger')
  const debug = path.join(REPO_ROOT, 'target', 'debug', 'ai-ledger')
  const expectedBin = fs.existsSync(release) ? release : debug
  assert.deepEqual(plugin.DEFAULTS, {
    baseUrl: 'http://127.0.0.1:8790',
    serverDir: REPO_ROOT,
    serverCommand: [expectedBin],
    staticDir: path.join(REPO_ROOT, 'static'),
    dataDir: path.join(REPO_ROOT, 'data'),
    timeoutMs: 30_000,
    minCoreVersion: '0.1.0',
  })
  assert.ok(Object.isFrozen(plugin.DEFAULTS))
  assert.ok(Object.isFrozen(plugin.DEFAULTS.serverCommand))
  assert.ok(fs.existsSync(plugin.DEFAULTS.serverCommand[0]), 'resolved kernel binary exists')
  assert.ok(fs.statSync(plugin.DEFAULTS.serverCommand[0]).size > 0)
  assert.equal(plugin.DEFAULTS.serverDir, REPO_ROOT)
  const source = fs.readFileSync(path.join(BUNDLE_DIR, 'lib', 'index.js'), 'utf8')
  assert.ok(!source.includes('/Users/'), 'lib/index.js must not hard-code a user path')
  assert.ok(!source.includes('zxnap'), 'lib/index.js must not hard-code a user path')
})

test('apply(ctx) works without config and registers one route plus 28 tools through ctx.effect', async () => {
  for (const config of [undefined, null, {}, { baseUrl: '', serverCommand: 'not-an-array' }]) {
    const host = await makeHost(config)
    assert.equal(host.routes.length, 1)
    assert.equal(host.route.kind, 'prefix')
    assert.equal(host.route.path, '/ai-ledger')
    assert.equal(typeof host.route.handler, 'function')
    assert.equal(host.tools.size, EXPECTED_TOOLS.length)
    assert.deepEqual([...host.tools.keys()].sort(), [...EXPECTED_TOOLS].sort())
    assert.equal(host.effects.length, 2 + EXPECTED_TOOLS.length)
    assert.equal(host.effects[0].label, 'ai-ledger: lifecycle')
    assert.equal(host.effects[1].label, 'ai-ledger: http routes')
    assert.deepEqual(host.effects.slice(2).map((effect) => effect.label), EXPECTED_TOOLS.map((name) => `ai-ledger: tool ${name}`))
    assert.ok(host.effects.every((effect) => typeof effect.dispose === 'function'))
  }
})

test('bundle patch enables ai-ledger in every profile and manifest exposes the client', () => {
  const patch = fs.readFileSync(path.join(BUNDLE_DIR, 'cordis.patch.yml'), 'utf8')
  assert.ok(!patch.includes('DSH_PROFILE'), 'patch must not depend on DSH_PROFILE')
  assert.ok(!/disabled\s*:/.test(patch), 'patch must not disable the plugin')
  assert.match(patch, /id:\s*ai-ledger/)
  assert.match(patch, /name:\s*['"]dsh-ai-ledger['"]/)

  const manifest = JSON.parse(fs.readFileSync(path.join(BUNDLE_DIR, 'package.json'), 'utf8'))
  assert.deepEqual(manifest.dsh.client, { platform: 'web', inject: [] })
  assert.equal(manifest.exports['.'], './lib/index.js')
  assert.equal(manifest.exports['./client'], './lib/client.js')
  assert.ok(manifest.files.includes('lib/*.js'))
  assert.ok(manifest.files.includes('bin/*'))
  assert.ok(manifest.files.includes('static'))
  assert.ok(manifest.files.includes('cordis.patch.yml'))
  assert.ok(fs.existsSync(path.join(BUNDLE_DIR, 'lib', 'client.js')))
})

test('every tool has a Chinese description, an object parameter schema, a render, and no red-line names', async () => {
  const { tools } = await makeHost()
  for (const [name, definition] of tools) {
    assert.ok(name.startsWith('ai_ledger_'), name)
    assert.doesNotMatch(name, /confirm|reject|revise|reverse|reversal|close|reopen|post/i, `${name} must not post to the ledger`)
    assert.ok(typeof definition.description === 'string' && definition.description.trim().length > 0, `${name} needs a description`)
    assert.match(definition.description, /[\u4e00-\u9fff]/, `${name} description should be Chinese`)
    assert.equal(definition.parameters.type, 'object', `${name} parameters must be an object schema`)
    assert.equal(definition.parameters.additionalProperties, false, `${name} parameters must be closed`)
    for (const required of definition.parameters.required || []) {
      assert.ok(Object.hasOwn(definition.parameters.properties, required), `${name} requires unknown ${required}`)
    }
    assert.equal(typeof definition.execute, 'function')
    assert.equal(typeof definition.output, 'object')
    assert.equal(typeof definition.output.render, 'function')
    assertSchemaSubset(definition.parameters, `${name}.parameters`)
    assertSchemaSubset(definition.output.schema, `${name}.output.schema`)
    assert.equal(definition.output.schema.type, 'object')
    assert.deepEqual(definition.output.schema.required, ['ok', 'text'])
    assert.deepEqual(definition.output.render({}, { text: '摘要' }), [{ type: 'text', text: '摘要' }])
    assert.deepEqual(definition.output.render({}, {}), [{ type: 'text', text: '' }])
    for (const [param, schema] of Object.entries(definition.parameters.properties)) {
      assert.ok(typeof schema.description === 'string' && schema.description.length > 0, `${name}.${param} needs a description`)
    }
  }
})

test('write tools are the ones the contract lists, and each is marked as not posting', async () => {
  const { tools } = await makeHost()
  const writes = EXPECTED_TOOLS.slice(14)
  for (const name of writes) {
    const definition = tools.get(name)
    assert.match(definition.description, /不过账|不会入账|未入账/, `${name} should say it does not post`)
  }
  assert.match(tools.get('ai_ledger_proposal_create').description, /用户必须在网站上确认后才过账/)
  assert.deepEqual(
    tools.get('ai_ledger_obligation_mark').parameters.properties.status.enum,
    ['pending', 'doing', 'done', 'done_self', 'done_by_agency', 'agency_unverified', 'skipped'],
  )
  assert.deepEqual(
    tools.get('ai_ledger_packets').parameters.properties.status.enum,
    ['ready', 'submitted', 'archived'],
  )
})

test('multi-company: ai_ledger_list_companies and company_id scoping', async () => {
  const { tools } = await makeHost({ baseUrl: 'http://127.0.0.1:9' })
  assert.ok(tools.has('ai_ledger_list_companies'))
  assert.ok(tools.get('ai_ledger_status').parameters.properties.company_id)
  assert.ok(tools.get('ai_ledger_proposal_create').parameters.properties.company_id)
  assert.equal(tools.get('ai_ledger_list_companies').parameters.properties.company_id, undefined)
})
