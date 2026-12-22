// Packaging tests for scripts/package-dsh-plugin.mjs: layout, manifest,
// executable binary, tar archive and that the packaged plugin resolves its own
// bundled binary/static directory when loaded from the output directory.

import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import { packagePlugin, parseArgs } from './package-dsh-plugin.mjs'

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..')
const SCRIPT = path.join(SCRIPT_DIR, 'package-dsh-plugin.mjs')
const VAR_DIR = path.join(REPO_ROOT, 'var')
const SOURCE_BIN = fs.existsSync(path.join(REPO_ROOT, 'target', 'release', 'ai-ledger'))
  ? path.join(REPO_ROOT, 'target', 'release', 'ai-ledger')
  : path.join(REPO_ROOT, 'target', 'debug', 'ai-ledger')

function tempDir(t) {
  fs.mkdirSync(VAR_DIR, { recursive: true })
  const dir = fs.mkdtempSync(path.join(VAR_DIR, 'test-package-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
}

test('parseArgs handles --out / --binary / --tar and rejects unknown flags', () => {
  const dir = path.join(VAR_DIR, 'parse-args-out')
  const args = parseArgs(['--out', dir, '--binary', '/tmp/bin', '--tar'])
  assert.equal(args.outDir, path.resolve(dir))
  assert.equal(args.binary, '/tmp/bin')
  assert.equal(args.tar, true)
  assert.equal(parseArgs(['--out=/tmp/x']).outDir, path.resolve('/tmp/x'))
  assert.throws(() => parseArgs(['--nope']), /未知参数/)
  assert.throws(() => parseArgs(['--out']), /需要一个参数值/)
})

test('packagePlugin builds the full plugin layout and resolves the bundled binary/static', (t) => {
  const tmp = tempDir(t)
  const outDir = path.join(tmp, 'dsh-ai-ledger')
  const result = packagePlugin({ outDir, binary: SOURCE_BIN, tar: true })
  const suffix = process.platform === 'win32' ? '.exe' : ''
  const binName = `ai-ledger-${process.platform}-${process.arch}${suffix}`
  assert.equal(result.outDir, outDir)
  assert.equal(result.binName, binName)
  assert.equal(result.binPath, path.join(outDir, 'bin', binName))

  for (const rel of ['lib/index.js', 'lib/client.js', 'lib/skills.js', 'package.json', 'cordis.patch.yml', 'README.md', path.join('static', 'index.html'), path.join('bin', binName)]) {
    assert.ok(fs.existsSync(path.join(outDir, rel)), `missing ${rel}`)
  }
  assert.ok(fs.existsSync(path.join(outDir, 'overlays', 'full-dsh.yml')))
  assert.equal(fs.statSync(result.binPath).mode & 0o111, 0o111, 'binary is executable')
  assert.equal(sha256(result.binPath), sha256(SOURCE_BIN), 'binary bytes copied verbatim')
  assert.equal(result.binarySize, fs.statSync(SOURCE_BIN).size)

  const manifest = JSON.parse(fs.readFileSync(path.join(outDir, 'package.json'), 'utf8'))
  assert.equal(manifest.dsh.client.platform, 'web')
  assert.equal(manifest.exports['./client'], './lib/client.js')
  assert.ok(manifest.files.includes('lib/*.js'))
  assert.ok(manifest.files.includes('static'))
  assert.ok(!fs.readFileSync(path.join(outDir, 'cordis.patch.yml'), 'utf8').includes('DSH_PROFILE'))

  // Load the packaged entry from the output directory (fresh process, cwd=outDir).
  const probe = spawnSync(process.execPath, ['--input-type=module', '--eval', "const m = await import('./lib/index.js'); console.log(JSON.stringify(m.DEFAULTS));"], {
    cwd: outDir,
    encoding: 'utf8',
    env: { ...process.env, AI_LEDGER_SERVER_BIN: '' },
  })
  assert.equal(probe.status, 0, probe.stderr)
  const defaults = JSON.parse(probe.stdout.trim().split('\n').at(-1))
  assert.equal(defaults.serverCommand[0], result.binPath, 'packaged plugin resolves its bundled binary')
  assert.equal(defaults.staticDir, path.join(outDir, 'static'))
  assert.equal(defaults.serverDir, path.dirname(outDir))
  assert.ok(defaults.dataDir.endsWith(path.join('storages', 'ai-ledger', 'data')), `packaged dataDir falls back to DSH storages: ${defaults.dataDir}`)
  assert.notEqual(defaults.dataDir, path.join(path.dirname(outDir), 'data'))

  // tar.gz exists next to the output directory and contains the plugin.
  assert.ok(result.tarPath && fs.existsSync(result.tarPath))
  assert.equal(path.dirname(result.tarPath), tmp)
  const listed = spawnSync('tar', ['-tzf', result.tarPath], { encoding: 'utf8' })
  assert.equal(listed.status, 0, listed.stderr)
  const entries = listed.stdout.split('\n').filter(Boolean)
  for (const required of ['dsh-ai-ledger/package.json', 'dsh-ai-ledger/lib/index.js', 'dsh-ai-ledger/lib/client.js', 'dsh-ai-ledger/cordis.patch.yml', 'dsh-ai-ledger/static/index.html', `dsh-ai-ledger/bin/${binName}`]) {
    assert.ok(entries.includes(required), `tar missing ${required}`)
  }
})

test('CLI rejects a missing explicit binary and prints help', (t) => {
  const tmp = tempDir(t)
  const missing = path.join(tmp, 'no-such-binary')
  const failed = spawnSync(process.execPath, [SCRIPT, '--out', path.join(tmp, 'out'), '--binary', missing], { encoding: 'utf8' })
  assert.notEqual(failed.status, 0)
  assert.match(failed.stderr, /找不到指定的内核二进制/)
  assert.equal(fs.existsSync(path.join(tmp, 'out')), false, 'no output dir on binary failure')

  const help = spawnSync(process.execPath, [SCRIPT, '--help'], { encoding: 'utf8' })
  assert.equal(help.status, 0)
  assert.match(help.stdout, /用法：node scripts\/package-dsh-plugin\.mjs/)
})

test('CLI builds the default layout with --out and --tar', (t) => {
  const tmp = tempDir(t)
  const outDir = path.join(tmp, 'dsh-ai-ledger')
  const res = spawnSync(process.execPath, [SCRIPT, '--out', outDir, '--binary', SOURCE_BIN, '--tar'], { encoding: 'utf8' })
  assert.equal(res.status, 0, res.stderr || res.stdout)
  assert.match(res.stdout, /打包完成/)
  assert.ok(fs.existsSync(path.join(outDir, 'lib', 'client.js')))
  assert.ok(fs.existsSync(path.join(outDir, 'bin', `ai-ledger-${process.platform}-${process.arch}${process.platform === 'win32' ? '.exe' : ''}`)))
  assert.ok(fs.readdirSync(tmp).some((name) => name.endsWith('.tar.gz')))
})
