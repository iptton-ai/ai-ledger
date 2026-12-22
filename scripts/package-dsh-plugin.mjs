#!/usr/bin/env node
// Package the dsh-ai-ledger plugin for local distribution:
//
//   var/dist/dsh-ai-ledger/
//     lib/            lib/index.js, lib/client.js, lib/skills.js
//     package.json    manifest (dsh.client + ./client export)
//     cordis.patch.yml
//     bin/ai-ledger-<platform>-<arch>   kernel binary (executable)
//     static/         ledger SPA assets
//     README.md, overlays/
//
// Usage:
//   node scripts/package-dsh-plugin.mjs [--out <dir>] [--binary <path>] [--tar]
//
// `--tar` also writes dsh-ai-ledger-<version>-<platform>-<arch>.tar.gz next to
// the output directory. The script verifies required files, executable bits,
// manifest fields and that the packaged lib/index.js resolves its own bundled
// binary and static directory.

import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))
export const REPO_ROOT = path.resolve(SCRIPT_DIR, '..')
export const BUNDLE_DIR = path.join(REPO_ROOT, 'dsh-bundle')
export const DEFAULT_OUT_DIR = path.join(REPO_ROOT, 'var', 'dist', 'dsh-ai-ledger')

const USAGE = `用法：node scripts/package-dsh-plugin.mjs [选项]

选项：
  --out <dir>       输出目录（默认 var/dist/dsh-ai-ledger）
  --binary <path>   内核二进制（默认 AI_LEDGER_SERVER_BIN 或 target/release/ai-ledger，再退到 target/debug）
  --tar             额外生成 tar.gz 压缩包（放在输出目录同级）
  --help, -h        显示本帮助

产物：lib/、package.json、cordis.patch.yml、bin/ai-ledger-<platform>-<arch>、static/、README.md`

export function parseArgs(argv = []) {
  const args = { outDir: DEFAULT_OUT_DIR, tar: false, binary: null, help: false }
  const needValue = (flag, value) => {
    if (value === undefined || value === '' || value.startsWith('--')) throw new Error(`${flag} 需要一个参数值`)
    return value
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--tar') args.tar = true
    else if (arg === '--help' || arg === '-h') args.help = true
    else if (arg === '--out' || arg === '--out-dir') args.outDir = path.resolve(needValue(arg, argv[++i]))
    else if (arg.startsWith('--out=')) args.outDir = path.resolve(needValue('--out', arg.slice('--out='.length)))
    else if (arg === '--binary') args.binary = path.resolve(needValue(arg, argv[++i]))
    else if (arg.startsWith('--binary=')) args.binary = path.resolve(needValue('--binary', arg.slice('--binary='.length)))
    else throw new Error(`未知参数：${arg}`)
  }
  return args
}

function assertSafeOutDir(outDir) {
  const resolved = path.resolve(outDir)
  const root = path.parse(resolved).root
  if (resolved === root) throw new Error(`拒绝把输出目录设为文件系统根：${resolved}`)
  if (resolved === REPO_ROOT) throw new Error(`拒绝把输出目录设为仓库根：${resolved}`)
  if (REPO_ROOT.startsWith(resolved + path.sep)) throw new Error(`拒绝把输出目录设为仓库的上级目录：${resolved}`)
  return resolved
}

function binaryCandidates(options = {}) {
  const env = options.env || process.env
  const suffix = process.platform === 'win32' ? '.exe' : ''
  if (options.binary) return [{ path: path.resolve(options.binary), explicit: true }]
  if (env.AI_LEDGER_SERVER_BIN) return [{ path: path.resolve(env.AI_LEDGER_SERVER_BIN), explicit: true }]
  return [
    { path: path.join(REPO_ROOT, 'target', 'release', `ai-ledger${suffix}`), explicit: false },
    { path: path.join(REPO_ROOT, 'target', 'debug', `ai-ledger${suffix}`), explicit: false },
  ]
}

function assertBinary(file, explicit) {
  let stat = null
  try {
    stat = fs.statSync(file)
  } catch {
    if (explicit) throw new Error(`找不到指定的内核二进制：${file}`)
    throw new Error(`找不到内核二进制：${file}。请先运行 CARGO_HOME="$PWD/.cargo-home" cargo build --release，或用 --binary 指定。`)
  }
  if (!stat.isFile()) throw new Error(`内核二进制不是普通文件：${file}`)
  if (stat.size === 0) throw new Error(`内核二进制为空文件：${file}`)
  try {
    fs.accessSync(file, fs.constants.X_OK)
  } catch {
    throw new Error(`内核二进制不可执行：${file}（请 chmod +x 后重试）`)
  }
  return stat
}

export function resolveBinary(options = {}) {
  const candidates = binaryCandidates(options)
  let lastError = null
  for (const candidate of candidates) {
    try {
      const stat = assertBinary(candidate.path, candidate.explicit)
      return { path: candidate.path, stat }
    } catch (error) {
      if (candidate.explicit) throw error
      lastError = error
    }
  }
  throw lastError || new Error('找不到内核二进制')
}

function verifyPackage(outDir, manifest, binName) {
  const required = [
    'package.json',
    'cordis.patch.yml',
    'lib/index.js',
    'lib/client.js',
    path.join('bin', binName),
    path.join('static', 'index.html'),
  ]
  for (const rel of required) {
    const file = path.join(outDir, rel)
    if (!fs.existsSync(file)) throw new Error(`打包校验失败：缺少 ${rel}`)
  }
  const packagedManifest = JSON.parse(fs.readFileSync(path.join(outDir, 'package.json'), 'utf8'))
  if (!packagedManifest.dsh || !packagedManifest.dsh.client || packagedManifest.dsh.client.platform !== 'web') {
    throw new Error('打包校验失败：package.json 缺少 dsh.client.platform = web')
  }
  if (!packagedManifest.exports || packagedManifest.exports['./client'] !== './lib/client.js') {
    throw new Error('打包校验失败：package.json 缺少 exports["./client"]')
  }
  if (!Array.isArray(packagedManifest.files) || !packagedManifest.files.includes('lib/*.js')) {
    throw new Error('打包校验失败：package.json files 未包含 lib/*.js')
  }
  const patch = fs.readFileSync(path.join(outDir, 'cordis.patch.yml'), 'utf8')
  if (patch.includes('DSH_PROFILE')) throw new Error('打包校验失败：cordis.patch.yml 仍包含 DSH_PROFILE')
  if (packagedManifest.version !== manifest.version) throw new Error('打包校验失败：package.json 版本不一致')

  const binPath = path.join(outDir, 'bin', binName)
  const binStat = fs.statSync(binPath)
  if (binStat.size === 0) throw new Error('打包校验失败：内核二进制为空')
  try {
    fs.accessSync(binPath, fs.constants.X_OK)
  } catch {
    throw new Error(`打包校验失败：内核二进制不可执行 ${binPath}`)
  }

  // Syntax check every packaged lib/*.js.
  const libDir = path.join(outDir, 'lib')
  const libFiles = fs.readdirSync(libDir).filter((name) => name.endsWith('.js'))
  for (const name of libFiles) {
    const res = spawnSync(process.execPath, ['--check', path.join(libDir, name)], { encoding: 'utf8' })
    if (res.status !== 0) {
      throw new Error(`打包校验失败：${name} 语法检查未通过\n${res.stderr || res.stdout}`)
    }
  }

  // Load the packaged entry in a fresh process: it must resolve the bundled bin/static.
  const indexUrl = pathToFileURL(path.join(libDir, 'index.js')).href
  const probe = `const m = await import(${JSON.stringify(indexUrl)}); console.log(JSON.stringify({ serverCommand: m.DEFAULTS.serverCommand, staticDir: m.DEFAULTS.staticDir, dataDir: m.DEFAULTS.dataDir, serverDir: m.DEFAULTS.serverDir }));`
  const child = spawnSync(process.execPath, ['--input-type=module', '--eval', probe], {
    encoding: 'utf8',
    env: { ...process.env, AI_LEDGER_SERVER_BIN: '' },
  })
  if (child.status !== 0) {
    throw new Error(`打包校验失败：无法加载打包后的 lib/index.js\n${child.stderr || child.stdout}`)
  }
  let resolved = null
  try {
    resolved = JSON.parse(child.stdout.trim().split('\n').at(-1))
  } catch {
    throw new Error(`打包校验失败：无法解析打包插件的 DEFAULTS 输出：${child.stdout}`)
  }
  if (!Array.isArray(resolved.serverCommand) || resolved.serverCommand[0] !== binPath) {
    throw new Error(`打包校验失败：打包后的插件未解析到包内二进制（得到 ${JSON.stringify(resolved.serverCommand)}，期望 ${binPath}）`)
  }
  if (resolved.staticDir !== path.join(outDir, 'static')) {
    throw new Error(`打包校验失败：打包后的插件未解析到包内 static（得到 ${resolved.staticDir}）`)
  }
  if (resolved.serverDir !== path.dirname(outDir)) {
    throw new Error(`打包校验失败：打包后的插件 serverDir 应为 ${path.dirname(outDir)}（得到 ${resolved.serverDir}）`)
  }
  return { resolved, libFiles }
}

function createTar(outDir, manifest) {
  const parent = path.dirname(outDir)
  const base = path.basename(outDir)
  const tarPath = path.join(parent, `${base}-${manifest.version}-${process.platform}-${process.arch}.tar.gz`)
  if (fs.existsSync(tarPath)) fs.rmSync(tarPath, { force: true })
  const created = spawnSync('tar', ['-czf', tarPath, '-C', parent, base], { encoding: 'utf8' })
  if (created.error || created.status !== 0) {
    throw new Error(`tar 打包失败：${created.error ? created.error.message : (created.stderr || `exit ${created.status}`)}`)
  }
  const listed = spawnSync('tar', ['-tzf', tarPath], { encoding: 'utf8' })
  if (listed.error || listed.status !== 0) {
    throw new Error(`tar 校验失败：${listed.error ? listed.error.message : (listed.stderr || `exit ${listed.status}`)}`)
  }
  const entries = listed.stdout.split('\n').filter(Boolean)
  for (const required of [`${base}/package.json`, `${base}/lib/index.js`, `${base}/lib/client.js`, `${base}/cordis.patch.yml`, `${base}/static/index.html`]) {
    if (!entries.includes(required)) throw new Error(`tar 校验失败：缺少 ${required}`)
  }
  if (!entries.some((entry) => entry.startsWith(`${base}/bin/ai-ledger-`))) {
    throw new Error('tar 校验失败：缺少内核二进制')
  }
  return { tarPath, tarEntries: entries.length }
}

/**
 * Build and verify the packaged plugin.
 * @param {{ outDir?: string, tar?: boolean, binary?: string, env?: object }} options
 */
export function packagePlugin(options = {}) {
  const outDir = assertSafeOutDir(options.outDir || DEFAULT_OUT_DIR)
  const manifest = JSON.parse(fs.readFileSync(path.join(BUNDLE_DIR, 'package.json'), 'utf8'))
  const { path: binary, stat: binaryStat } = resolveBinary(options)
  const binName = `ai-ledger-${process.platform}-${process.arch}${process.platform === 'win32' ? '.exe' : ''}`
  const staticSrc = path.join(REPO_ROOT, 'static')
  if (!fs.existsSync(path.join(staticSrc, 'index.html'))) throw new Error(`找不到前端静态目录：${staticSrc}`)

  if (fs.existsSync(outDir)) fs.rmSync(outDir, { recursive: true, force: true })
  fs.mkdirSync(path.join(outDir, 'lib'), { recursive: true })
  fs.mkdirSync(path.join(outDir, 'bin'), { recursive: true })

  const libSrc = path.join(BUNDLE_DIR, 'lib')
  const libFiles = fs.readdirSync(libSrc).filter((name) => name.endsWith('.js'))
  for (const name of libFiles) fs.copyFileSync(path.join(libSrc, name), path.join(outDir, 'lib', name))
  for (const name of ['package.json', 'cordis.patch.yml', 'README.md']) {
    const file = path.join(BUNDLE_DIR, name)
    if (fs.existsSync(file)) fs.copyFileSync(file, path.join(outDir, name))
  }
  const overlays = path.join(BUNDLE_DIR, 'overlays')
  if (fs.existsSync(overlays)) fs.cpSync(overlays, path.join(outDir, 'overlays'), { recursive: true })
  fs.cpSync(staticSrc, path.join(outDir, 'static'), { recursive: true })

  const binPath = path.join(outDir, 'bin', binName)
  fs.copyFileSync(binary, binPath)
  fs.chmodSync(binPath, 0o755)

  const verified = verifyPackage(outDir, manifest, binName)
  let tar = null
  if (options.tar) tar = createTar(outDir, manifest)

  return {
    outDir,
    version: manifest.version,
    binary,
    binarySize: binaryStat.size,
    binName,
    binPath,
    staticDir: path.join(outDir, 'static'),
    libFiles,
    resolvedDefaults: verified.resolved,
    tarPath: tar ? tar.tarPath : null,
    tarEntries: tar ? tar.tarEntries : 0,
  }
}

function main(argv = process.argv.slice(2)) {
  let args
  try {
    args = parseArgs(argv)
  } catch (error) {
    console.error(`参数错误：${(error && error.message) || error}\n\n${USAGE}`)
    process.exitCode = 1
    return
  }
  if (args.help) {
    console.log(USAGE)
    return
  }
  try {
    const result = packagePlugin({ outDir: args.outDir, tar: args.tar, binary: args.binary })
    console.log(`打包完成：${result.outDir}`)
    console.log(`  内核：${result.binary} -> ${result.binPath}（${result.binarySize} 字节）`)
    console.log(`  静态资源：${result.staticDir}`)
    console.log(`  lib：${result.libFiles.join(', ')}`)
    console.log(`  版本：${result.version}（${process.platform}-${process.arch}）`)
    if (result.tarPath) console.log(`  tar：${result.tarPath}（${result.tarEntries} 项）`)
  } catch (error) {
    console.error(`打包失败：${(error && error.message) || error}`)
    process.exitCode = 1
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main()
}
