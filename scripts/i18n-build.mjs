#!/usr/bin/env node
/**
 * Deterministic zero-dependency i18n generator for client.js and locale/*.json.
 *
 * Why inline instead of ESM import in client.js: DSH loads client.js as a classic
 * script through window.__ModuleLoader__.load, so top-level import is a syntax
 * error and client-static tests run it in a bare vm sandbox. Inlining the exact
 * <pure-start>..<pure-end> slice of i18n/core.mjs and JSON-serializing present
 * dictionaries keeps browser code and Node-tested code identical with --check
 * guarding against drift.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { RADIENT_TARGET_CODES } from '../i18n/core.mjs'

const defaultRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

export const CORE_MARKERS = Object.freeze({ start: '// <i18n-core:start>', end: '// <i18n-core:end>' })
export const DICT_MARKERS = Object.freeze({ start: '// <i18n-dictionaries:start>', end: '// <i18n-dictionaries:end>' })

// DSH active Chinese tag is 'zh'; detail metadata lookup also probes region
// subtags like 'zh-CN'. Writing both from the same zh-CN meta avoids duplicate
// case-folded ids in dsh-app-boot ('zh' and 'zh-cn' are distinct keys).
export function metaLocaleTargets(code) {
  if (code === 'en') return ['locale/en.json']
  if (code === 'zh-CN') return ['locale/zh.json', 'locale/zh-CN.json']
  return [`locale/${code}.json`]
}

function replaceMarkedBlock(source, markers, replacement, fallbackPlace) {
  const startIdx = source.indexOf(markers.start)
  if (startIdx !== -1) {
    const endIdx = source.indexOf(markers.end, startIdx)
    if (endIdx === -1) throw new Error(`missing closing marker ${markers.end} in client.js`)
    const lineStart = source.lastIndexOf('\n', startIdx) + 1
    let lineEnd = source.indexOf('\n', endIdx + markers.end.length)
    if (lineEnd === -1) lineEnd = source.length
    return source.slice(0, lineStart) + replacement + source.slice(lineEnd)
  }
  return fallbackPlace(source, replacement)
}

function indentBlock(text, spaces) {
  const pad = ' '.repeat(spaces)
  return text.split('\n').map((line) => (line ? pad + line : '')).join('\n')
}

export function buildCoreBlock(rootDir) {
  const corePath = path.join(rootDir, 'i18n', 'core.mjs')
  const source = readFileSync(corePath, 'utf8')
  const startMarker = '// <pure-start>'
  const endMarker = '// <pure-end>'
  const start = source.indexOf(startMarker)
  const end = source.indexOf(endMarker, start + startMarker.length)
  if (start === -1 || end === -1) throw new Error('i18n/core.mjs is missing <pure-start> / <pure-end> markers')
  const pureBody = source.slice(start + startMarker.length, end).trim()
  // These guards protect client-static.test.mjs source-wide regexes from being
  // tripped by inlined helper bodies or their comments.
  if (/^\s*(?:import|export)\b/m.test(pureBody)) {
    throw new Error('i18n/core.mjs pure block must not contain import/export statements')
  }
  if (/dangerouslySetInnerHTML|innerHTML|document\.body|document\.head|appendChild\(/.test(pureBody)) {
    throw new Error('i18n/core.mjs pure block contains a client-static banned DOM token')
  }

  const exportMatch = source.slice(end).match(/export\s*\{([\s\S]*?)\}/)
  if (!exportMatch) throw new Error('i18n/core.mjs must have a single named export { ... } list after <pure-end>')
  const names = exportMatch[1].split(',').map((s) => s.trim()).filter(Boolean)
  for (const name of names) {
    if (!/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name) || !new RegExp(`\\b(?:function|const|let)\\s+${name}\\b`).test(pureBody)) {
      throw new Error(`i18n/core.mjs export "${name}" is not a top-level declaration inside <pure-start>..<pure-end>`)
    }
  }

  const returnProps = names.map((name) => `    ${name}: ${name},`).join('\n')
  const body = [
    '    // <i18n-core:start>',
    '    // Generated from i18n/core.mjs by scripts/i18n-build.mjs — edit i18n/core.mjs instead.',
    '    const RadientI18n = (function () {',
    indentBlock(pureBody, 8),
    '      return {',
    returnProps,
    '      }',
    '    })()',
    '    // <i18n-core:end>',
  ].join('\n')
  return body
}

export function buildDictionariesBlock(rootDir) {
  const localesDir = path.join(rootDir, 'i18n', 'locales')
  const enPath = path.join(localesDir, 'en.json')
  if (!existsSync(enPath)) throw new Error('missing i18n/locales/en.json')
  const locales = { en: JSON.parse(readFileSync(enPath, 'utf8')) }
  for (const code of RADIENT_TARGET_CODES) {
    const file = path.join(localesDir, `${code}.json`)
    if (existsSync(file)) locales[code] = JSON.parse(readFileSync(file, 'utf8'))
  }
  const json = indentBlock(JSON.stringify(locales, null, 2), 4)
  return [
    '    // <i18n-dictionaries:start>',
    '    // Generated from i18n/locales/*.json by scripts/i18n-build.mjs — edit i18n/locales/*.json instead.',
    `    const RADIENT_LOCALES = ${json.trimStart()}`,
    '    const EN = RADIENT_LOCALES.en',
    '    // <i18n-dictionaries:end>',
  ].join('\n')
}

function computeClientSource(rootDir) {
  const clientPath = path.join(rootDir, 'client.js')
  let source = readFileSync(clientPath, 'utf8')
  const coreBlock = buildCoreBlock(rootDir)
  const dictBlock = buildDictionariesBlock(rootDir)

  source = replaceMarkedBlock(source, CORE_MARKERS, coreBlock, (text, block) => {
    const match = /^[ \t]*function plural\(t, base, n\) \{/m.exec(text)
    if (!match) throw new Error('cannot find function plural anchor in client.js to place <i18n-core>')
    return text.slice(0, match.index) + block + '\n\n' + text.slice(match.index)
  })

  source = replaceMarkedBlock(source, DICT_MARKERS, dictBlock, (text, block) => {
    const match = /^[ \t]*const EN = \{/m.exec(text)
    if (!match) throw new Error('cannot find const EN anchor in client.js to place <i18n-dictionaries>')
    const tailMarker = /\n\n[ \t]*\/\/ v1 ships/.exec(text.slice(match.index))
    if (!tailMarker) throw new Error('cannot find end of EN dictionary literal in client.js')
    const end = match.index + tailMarker.index
    return text.slice(0, match.index) + block + text.slice(end)
  })

  return source
}

export function computeLocaleOutputs(rootDir) {
  const outputs = new Map()
  const allCodes = ['en', ...RADIENT_TARGET_CODES]
  for (const code of allCodes) {
    const metaRel = path.join('i18n', 'meta', `${code}.json`)
    const metaPath = path.join(rootDir, metaRel)
    if (!existsSync(metaPath)) continue
    const raw = readFileSync(metaPath, 'utf8')
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(`${metaRel} must contain a JSON object`)
    }
    // Copy exact source bytes so locale/<tag>.json stays byte-identical to meta.
    for (const targetRel of metaLocaleTargets(code)) outputs.set(targetRel, raw)
  }
  return outputs
}

export function computeBuildOutputs(rootDir = defaultRoot) {
  const outputs = new Map()
  outputs.set('client.js', computeClientSource(rootDir))
  for (const [rel, text] of computeLocaleOutputs(rootDir)) outputs.set(rel, text)
  return outputs
}

export function runBuild({ rootDir = defaultRoot, check = false } = {}) {
  const outputs = computeBuildOutputs(rootDir)
  const stale = []
  for (const [rel, expected] of outputs) {
    const full = path.join(rootDir, rel)
    const current = existsSync(full) ? readFileSync(full, 'utf8') : null
    if (current === expected) continue
    if (check) stale.push(rel)
    else {
      mkdirSync(path.dirname(full), { recursive: true })
      writeFileSync(full, expected, 'utf8')
    }
  }
  if (check && stale.length) {
    const err = new Error(`stale or missing generated files (run node scripts/i18n-build.mjs):\n  - ${stale.join('\n  - ')}`)
    err.staleFiles = stale
    throw err
  }
  return { written: check ? [] : Array.from(outputs.keys()).filter((rel) => existsSync(path.join(rootDir, rel))), stale }
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invokedDirectly) {
  const args = process.argv.slice(2)
  const check = args.includes('--check')
  const rootIdx = args.indexOf('--root')
  const rootDir = rootIdx !== -1 && args[rootIdx + 1] ? path.resolve(args[rootIdx + 1]) : defaultRoot
  try {
    runBuild({ rootDir, check })
    if (check) console.log('i18n-build: generated client.js blocks and locale files are up to date')
    else console.log('i18n-build: wrote client.js i18n blocks and locale metadata files')
  } catch (error) {
    console.error(`i18n-build failed: ${error.message}`)
    process.exit(1)
  }
}
