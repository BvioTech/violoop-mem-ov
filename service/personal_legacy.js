'use strict'

const fs = require('fs')
const path = require('path')
const { readLegacySnapshot } = require('./legacy_source')

const MAX_FILES_PER_DIR = 2000
const MAX_DIR_DEPTH = 8
const MAX_FILE_BYTES = 256 * 1024
const MAX_ITEM_TEXT_CHARS = 4000
const PRIORITY_RANK = Object.freeze({ curated: 0, core: 1, normal: 2 })
const VALID_KINDS = new Set(['legacy_graph_db', 'legacy_openviking', 'legacy_markdown_dir'])

function normalizeIsoTime(raw) {
  if (raw === undefined || raw === null || raw === '') return null
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    const ms = raw > 1e12 ? raw : raw * 1000
    const d = new Date(ms)
    return Number.isNaN(d.getTime()) ? null : d.toISOString()
  }
  const s = String(raw).trim()
  if (!s) return null
  if (/^\d{10,13}$/.test(s)) {
    const num = Number(s)
    const d = new Date(s.length >= 13 ? num : num * 1000)
    return Number.isNaN(d.getTime()) ? null : d.toISOString()
  }
  const d = new Date(s)
  return Number.isNaN(d.getTime()) ? null : d.toISOString()
}

function clampText(text, max = MAX_ITEM_TEXT_CHARS) {
  const s = String(text || '').trim()
  if (!s) return ''
  return s.length <= max ? s : s.slice(0, max - 1).trimEnd() + '…'
}

function safeRealpath(p) {
  try { return fs.realpathSync(p) } catch { return null }
}

function isCoreMarkdown(relPosix, text) {
  const normalized = relPosix.replace(/\.md$/i, '')
  if (/(^|\/)(core|profile|preferences)(\/|$)/i.test(normalized)) return true
  const fm = /^---\r?\n([\s\S]{0,1500}?)\r?\n---/.exec(text)
  if (fm && /(^|\n)\s*core\s*:\s*true\b/i.test(fm[1])) return true
  return false
}

function scanMarkdownDir(rootDir, sourceKind, prefixLabel) {
  const realRoot = safeRealpath(rootDir)
  if (!realRoot) return { source: null, items: [] }
  let rootStat
  try { rootStat = fs.lstatSync(realRoot) } catch { return { source: null, items: [] } }
  if (!rootStat.isDirectory()) return { source: null, items: [] }

  const items = []
  let filesScanned = 0
  let truncatedScan = false

  function walk(dir, depth) {
    if (depth > MAX_DIR_DEPTH || filesScanned >= MAX_FILES_PER_DIR) {
      if (filesScanned >= MAX_FILES_PER_DIR) truncatedScan = true
      return
    }
    let entries
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      if (filesScanned >= MAX_FILES_PER_DIR) { truncatedScan = true; return }
      if (entry.isSymbolicLink()) continue
      if (entry.name.startsWith('.')) continue
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        walk(full, depth + 1)
        continue
      }
      if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.md')) continue
      let stat
      try { stat = fs.statSync(full) } catch { continue }
      if (!stat.isFile() || stat.size === 0 || stat.size > MAX_FILE_BYTES) continue
      let raw
      try { raw = fs.readFileSync(full, 'utf8') } catch { continue }
      const text = clampText(raw)
      if (!text) continue
      filesScanned++
      const relPosix = path.relative(realRoot, full).split(path.sep).join('/')
      const priority = isCoreMarkdown(relPosix, raw) ? 'core' : 'normal'
      const title = relPosix.replace(/\.md$/i, '')
      items.push({
        origin_id: `${prefixLabel}:${relPosix}`,
        source_kind: sourceKind,
        record_type: 'markdown',
        priority,
        title,
        time: normalizeIsoTime(stat.mtimeMs),
        text,
      })
    }
  }

  walk(realRoot, 0)
  if (!items.length) return { source: null, items: [] }
  return {
    source: {
      kind: sourceKind,
      path: realRoot,
      files: items.length,
      ...(truncatedScan ? { truncated: true } : {}),
    },
    items,
  }
}

function readLegacyGraphDb(file) {
  if (!file || typeof file !== 'string') return { source: null, items: [] }
  const realFile = safeRealpath(file)
  if (!realFile) return { source: null, items: [] }
  let snapshot
  try {
    snapshot = readLegacySnapshot(realFile)
  } catch (err) {
    return {
      source: { kind: 'legacy_graph_db', path: realFile, unreadable: true, error: err.message },
      items: [],
    }
  }

  const items = []
  const entityNameById = new Map()
  for (const e of snapshot.entities || []) {
    if (e && e.id) entityNameById.set(e.id, e.name || e.id)
  }

  for (const m of snapshot.memories || []) {
    const content = clampText(m.content)
    if (!content) continue
    const key = String(m.key || m.id || '').trim()
    const type = String(m.type || '').trim()
    const tags = typeof m.tags === 'string' ? m.tags.trim() : ''
    const isCore = type === 'core' || key.startsWith('core.') || /\bcore\b/i.test(tags)
    const header = [
      m.title ? `Title: ${m.title}` : '',
      key ? `Key: ${key}` : '',
      type ? `Type: ${type}` : '',
      tags ? `Tags: ${tags}` : '',
    ].filter(Boolean).join(' | ')
    items.push({
      origin_id: `legacy:graph_db:memory:${key || m.id}`,
      source_kind: 'legacy_graph_db',
      record_type: 'memory',
      priority: isCore ? 'core' : 'normal',
      title: m.title || key || String(m.id),
      time: normalizeIsoTime(m.updated_at || m.created_at),
      text: clampText(header ? `${header}\n${content}` : content),
    })
  }

  for (const e of snapshot.entities || []) {
    const obs = Array.isArray(e.observations)
      ? e.observations.map(o => (typeof o === 'string' ? o : (o?.text || o?.content || ''))).map(s => String(s || '').trim()).filter(Boolean)
      : []
    const props = e.properties && typeof e.properties === 'object' ? Object.entries(e.properties).filter(([, v]) => v !== null && v !== undefined && String(v).trim() !== '') : []
    if (!obs.length && !props.length) continue
    const curated = Boolean(e.curated)
    const parts = [
      `Entity: ${e.name || e.id}${e.type ? ` (${e.type})` : ''}${curated ? ' [User curated]' : ''}`,
      e.aliases?.length ? `Aliases: ${e.aliases.join(', ')}` : '',
      e.domains?.length ? `Domains: ${e.domains.join(', ')}` : '',
      props.length ? `Properties: ${props.map(([k, v]) => `${k}=${typeof v === 'object' ? JSON.stringify(v) : String(v)}`).join('; ')}` : '',
      obs.length ? `Observations:\n- ${obs.join('\n- ')}` : '',
    ].filter(Boolean)
    items.push({
      origin_id: `legacy:graph_db:entity:${e.id}`,
      source_kind: 'legacy_graph_db',
      record_type: 'entity',
      priority: curated ? 'curated' : 'normal',
      title: e.name || String(e.id),
      time: normalizeIsoTime(e.updated_at || e.created_at),
      text: clampText(parts.join('\n')),
    })
  }

  for (const r of snapshot.relations || []) {
    const src = entityNameById.get(r.source) || r.source
    const dst = entityNameById.get(r.target) || r.target
    const relType = String(r.relation_type || 'related_to').trim()
    if (!src || !dst) continue
    const props = r.properties && typeof r.properties === 'object'
      ? Object.entries(r.properties).filter(([, v]) => v !== null && v !== undefined && String(v).trim() !== '')
      : []
    const text = [
      `${src} --[${relType}]--> ${dst}`,
      r.valid_until ? `Valid until: ${r.valid_until}` : '',
      props.length ? `Properties: ${props.map(([k, v]) => `${k}=${typeof v === 'object' ? JSON.stringify(v) : String(v)}`).join('; ')}` : '',
    ].filter(Boolean).join(' | ')
    items.push({
      origin_id: `legacy:graph_db:relation:${r.id}`,
      source_kind: 'legacy_graph_db',
      record_type: 'relation',
      priority: 'normal',
      title: `${src} -> ${relType} -> ${dst}`,
      time: normalizeIsoTime(r.updated_at || r.created_at),
      text: clampText(text),
    })
  }

  if (!items.length) return { source: null, items: [] }
  return {
    source: {
      kind: 'legacy_graph_db',
      path: realFile,
      memories: (snapshot.memories || []).length,
      entities: (snapshot.entities || []).length,
      relations: (snapshot.relations || []).length,
    },
    items,
  }
}

function collectLegacySnapshot({
  dataDir,
  account = 'default',
  user = 'default',
  legacySourceFile = null,
  legacyMemoryDir = null,
  kind = null,
  priorityOnly = false,
  summaryOnly = false,
  offset = 0,
  limit = 50,
} = {}) {
  if (kind && !VALID_KINDS.has(kind)) {
    throw Object.assign(new Error(`Invalid legacy kind: ${kind}`), { code: 'invalid_query', status: 400 })
  }

  const sources = []
  const allItems = []
  const seenDirs = new Set()

  if (!kind || kind === 'legacy_graph_db') {
    const dbRes = readLegacyGraphDb(legacySourceFile)
    if (dbRes.source) sources.push(dbRes.source)
    allItems.push(...dbRes.items)
  }

  if (!kind || kind === 'legacy_openviking') {
    const candidates = dataDir ? [
      path.join(dataDir, 'openviking', 'viking', account, 'user', user, 'memories'),
      path.join(dataDir, 'openviking', 'viking', 'default', 'user', user, 'memories'),
      path.join(dataDir, 'openviking', 'viking', 'user', user, 'memories'),
    ] : []
    for (const dir of candidates) {
      const real = safeRealpath(dir)
      if (!real || seenDirs.has(real)) continue
      seenDirs.add(real)
      const ovRes = scanMarkdownDir(real, 'legacy_openviking', 'legacy:openviking')
      if (ovRes.source) sources.push(ovRes.source)
      allItems.push(...ovRes.items)
    }
  }

  if ((!kind || kind === 'legacy_markdown_dir') && legacyMemoryDir) {
    const real = safeRealpath(legacyMemoryDir)
    if (real && !seenDirs.has(real)) {
      seenDirs.add(real)
      const mdRes = scanMarkdownDir(real, 'legacy_markdown_dir', 'legacy:markdown')
      if (mdRes.source) sources.push(mdRes.source)
      allItems.push(...mdRes.items)
    }
  }

  allItems.sort((a, b) => {
    const pa = PRIORITY_RANK[a.priority] ?? 2
    const pb = PRIORITY_RANK[b.priority] ?? 2
    if (pa !== pb) return pa - pb
    const ta = a.time || ''
    const tb = b.time || ''
    if (ta !== tb) return tb.localeCompare(ta)
    return a.origin_id.localeCompare(b.origin_id)
  })

  const priorityCounts = { curated: 0, core: 0, normal: 0 }
  for (const item of allItems) {
    priorityCounts[item.priority] = (priorityCounts[item.priority] || 0) + 1
  }

  const filtered = priorityOnly
    ? allItems.filter(item => item.priority === 'curated' || item.priority === 'core')
    : allItems
  const safeOffset = Math.max(0, Number.isInteger(offset) ? offset : 0)
  const safeLimit = Math.max(1, Math.min(Number.isInteger(limit) ? limit : 50, 100))
  const page = summaryOnly ? [] : filtered.slice(safeOffset, safeOffset + safeLimit)

  return {
    backend: 'openviking',
    engine: 'personal-graph',
    available: allItems.length > 0,
    sources,
    counts: {
      total: allItems.length,
      ...priorityCounts,
    },
    total: filtered.length,
    offset: safeOffset,
    limit: safeLimit,
    has_more: !summaryOnly && safeOffset + page.length < filtered.length,
    items: page,
  }
}

module.exports = { collectLegacySnapshot, VALID_KINDS }
