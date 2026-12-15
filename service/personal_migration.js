'use strict'

// One-way import. Never bootstrap the old engine, regenerate facts with a
// model, or use the truncated /legacy/snapshot preview as migration input.
const fs = require('node:fs')
const path = require('node:path')
const Database = require('./sqlite_driver')
const { hash, readLegacySnapshot, legacyProjectKey } = require('./legacy_source')
const { isProjectId } = require('./openviking_manual')
const { validateVikingUri } = require('./openviking_uri')

const RECEIPT = 'personal_migration_v1'
const check = (condition, code) => {
  if (!condition) throw Object.assign(new Error(code), { migrationCode: code })
}
function exists(file) {
  if (!file) return false
  const entry = fs.lstatSync(file, { throwIfNoEntry: false })
  check(!entry?.isSymbolicLink(), 'unsafe_source')
  return !!entry
}

function readMarkdown(dir, rootUri, plan) {
  const decode = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
  function walk(folder, prefix) {
    for (const name of fs.readdirSync(folder).sort()) {
      if (name.startsWith('.')) continue
      const file = path.join(folder, name)
      const stat = fs.lstatSync(file)
      check(!stat.isSymbolicLink(), 'unsafe_source')
      const rel = prefix + name
      if (stat.isDirectory()) { walk(file, rel + '/'); continue }
      if (!stat.isFile() || !/\.md$/i.test(name)) continue
      const raw = decode.decode(fs.readFileSync(file))
      const uri = rootUri ? validateVikingUri(rootUri + rel) : undefined
      const key = uri || 'markdown:' + rel
      const marker = uri && /(?:\r?\n){0,2}<!--\s*MEMORY_FIELDS\b([\s\S]*?)\s*-->\s*$/.exec(raw)
      check(!uri || marker || !/<!--\s*MEMORY_FIELDS\b/.test(raw), 'invalid_metadata')
      let fields = marker ? JSON.parse(marker[1]) : {}
      if (Array.isArray(fields) && fields.length === 1) fields = fields[0]
      check(fields && typeof fields === 'object' && !Array.isArray(fields), 'invalid_metadata')
      const parts = rel.replace(/\.md$/i, '').split('/')
      const tags = Array.isArray(fields.tags) ? fields.tags : []
      const project = fields.project_id || tags.find(t => t.startsWith('project_id='))?.slice(11)
        || (parts[0] === 'entities' && /^prj_/i.test(parts[1]) && parts[1])
      plan.nodes.push({
        key, uri, label: fields.name || fields.event_name || fields.topic || parts.at(-1) || name,
        type: fields.memory_type || parts[0] || 'memory', category: fields.category,
        content: marker ? raw.slice(0, marker.index) : raw,
        created_at: fields.created_at || stat.mtime.toISOString(),
        updated_at: fields.updated_at || stat.mtime.toISOString(),
        occurred_at: fields.event_date, core: fields.core === true || tags.includes('core=true'),
        project_id: isProjectId(project) ? project : null, legacy_fields: fields,
      })
      const links = fields.links ?? []
      check(Array.isArray(links), 'invalid_links')
      for (const link of links) {
        plan.links.push({ source: link.from_uri || key, target: link.to_uri,
          type: link.link_type || 'related_to', content: link.description || '', weight: link.weight ?? 1 })
      }
    }
  }
  walk(dir, '')
}

function readGraph(file, plan) {
  const graph = readLegacySnapshot(file)
  for (const m of graph.memories) {
    const project = legacyProjectKey(m.key)
    plan.nodes.push({ key: 'note:' + m.key, label: m.title || project?.name || m.key, type: m.type || 'memory',
      content: m.content ?? '', created_at: m.created_at, updated_at: m.updated_at,
      core: m.type === 'core' || m.key.startsWith('core.') || /\bcore\b/i.test(m.tags),
      project_id: project?.projectId, legacy_fields: { id: m.id, tags: m.tags, meta: m.meta } })
  }
  for (const e of graph.entities) {
    const content = [...e.observations.map(o => typeof o === 'string' ? o : JSON.stringify(o)),
      ...Object.entries(e.properties).map(([k, v]) => k + ': ' + (typeof v === 'string' ? v : JSON.stringify(v)))].join('\n')
    plan.nodes.push({ key: 'entity:' + e.id, label: e.name || e.id, type: e.type || 'entity',
      content, created_at: e.created_at, updated_at: e.updated_at,
      legacy_fields: { aliases: e.aliases, domains: e.domains, curated: e.curated } })
  }
  for (const r of graph.relations) {
    plan.links.push({ source: 'entity:' + r.source, target: 'entity:' + r.target, type: r.relation_type || 'related_to',
      content: JSON.stringify(r.properties), weight: r.confidence ?? 1, legacy_id: r.id,
      valid_until: r.valid_until, decay: r.decay })
  }
}

// A projection is only a consistency check. Importing it could revive deleted notes.
function projectionHasData(dataDir, account, user) {
  const file = path.join(dataDir, 'openviking-graph.db')
  if (!exists(file)) return false
  const db = new Database(file, { readonly: true, fileMustExist: true })
  try {
    return db.prepare('SELECT DISTINCT scope FROM projection_nodes').all().some(row => {
      const [, a, u] = JSON.parse(row.scope)
      return a === account && u === user
    })
  } finally { db.close() }
}

function snapshot({ dataDir, account, user, legacySourceFile, legacyMemoryDir, coexistence }) {
  const plan = { nodes: [], links: [], sources: [], barrier: false }
  for (const segment of [account, user]) {
    check(segment && !/[\\/\x00-\x1f]/.test(segment) && !['.', '..'].includes(segment), 'unsafe_scope')
  }
  const unscoped = account === 'default' && user === 'default'
  const state = path.join(dataDir, 'legacy-migration', 'state.json')
  const prior = unscoped && exists(state) ? JSON.parse(fs.readFileSync(state, 'utf8')) : null
  const graph = legacySourceFile || path.join(dataDir, 'graph.db')
  const staged = prior?.coexistence && !prior.activatedAt
  const managed = prior?.activatedAt || (prior && !prior.coexistence && !prior.started &&
    Array.isArray(prior.batches) && [...prior.batches, ...(prior.projectMemories || [])].every(b => b.status === 'completed'))
  // A staged native workspace is disposable. Its source graph is still live.
  if (!staged) {
    const locate = segments => {
      let dir = dataDir
      for (const name of ['openviking', 'viking', ...segments, 'user', user, 'memories']) {
        dir = path.join(dir, name)
        if (!exists(dir)) return null
      }
      return dir
    }
    const dir = locate([account]) || (account === 'default' && locate([]))
    if (dir) {
      readMarkdown(dir, 'viking://user/' + user + '/memories/', plan)
      if (managed || plan.nodes.length) plan.sources.push('openviking')
    }
    if (!plan.nodes.length) {
      check(!projectionHasData(dataDir, account, user), 'missing_openviking_files')
      check(!managed || dir, 'missing_openviking_workspace')
    }
  }
  // Never re-import a superseded graph after managed cutover, even if
  // the user has since removed every memory.
  if (unscoped && !managed && !plan.sources.length) {
    if (exists(graph)) {
      readGraph(graph, plan)
      plan.sources.push('graph')
      plan.barrier = Boolean(coexistence)
    } else {
      check(!staged && !coexistence, 'missing_legacy_graph')
      if (exists(legacyMemoryDir)) {
        readMarkdown(legacyMemoryDir, null, plan)
        plan.sources.push('markdown')
      }
    }
  }
  plan.sourceRevision = hash(JSON.stringify(plan))
  return plan
}

function commit(store, plan) {
  const db = store.db
  return db.transaction(() => {
    const ids = new Map()
    const nodes = []
    let conflicts = 0
    for (const { key, ...item } of plan.nodes) {
      const id = 'legacy-' + hash(key)
      check(!ids.has(key) && !store.resolveNodeRow(id), 'duplicate_node_id')
      ids.set(key, id)
      if (item.uri && store.resolveNodeRow(item.uri)) {
        // Keep the live binding, including its privacy, and attach old links
        // to the separate imported record, never to a newer unrelated note.
        item.uri = store.defaultUriForNode('legacy', id)
        conflicts++
      }
      const uri = item.uri || store.defaultUriForNode('legacy', id)
      check(!store.resolveNodeRow(uri), 'duplicate_node_uri')
      const tags = item.project_id ? ['project_id=' + item.project_id] : []
      if (item.core) tags.push('core=true')
      nodes.push({ ...item, id, uri, tags, content: item.content || item.label, legacy_key: key, privacy: 'private' })
    }
    const edges = new Map()
    let dangling = 0
    for (const link of plan.links) {
      const source = ids.get(link.source)
      const target = ids.get(link.target)
      if (!source || !target) { dangling++; continue }
      const id = 'legacy-' + hash(JSON.stringify(link))
      check(!db.prepare('SELECT 1 FROM relations WHERE id=?').get(id), 'duplicate_relation_id')
      edges.set(id, { ...link, id, source, target, privacy: 'private' })
    }

    // Bound the edit journal / FTS work per call. All batches and the receipt
    // share one outer transaction, including with the node:sqlite driver.
    for (const [op, items] of [['upsert_nodes', nodes], ['upsert_relations', [...edges.values()]]]) {
      for (let i = 0; i < items.length; i += 100) {
        store.edit({ origin: 'auto', reason: 'Import previous memory store', strict_upsert: true, [op]: items.slice(i, i + 100) })
      }
    }
    const facet = db.prepare("SELECT content,privacy FROM node_facets WHERE node_id=? AND facet_id='main'")
    const edge = db.prepare('SELECT * FROM relations WHERE id=?')
    const update = db.prepare('UPDATE nodes SET created_at=COALESCE(?,created_at), updated_at=COALESCE(?,updated_at) WHERE id=?')
    const time = value => value && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null
    for (const node of nodes) {
      const row = facet.get(node.id)
      check(row?.content === node.content && row.privacy === 'private' && store.resolveNodeRow(node.uri)?.id === node.id, 'node_verification')
      update.run(time(node.created_at), time(node.updated_at), node.id)
    }
    for (const link of edges.values()) {
      const row = edge.get(link.id)
      check(row?.source === link.source && row.target === link.target && row.privacy === 'private'
        && row.content === link.content && row.type === link.type.trim(), 'relation_verification')
    }
    const receipt = { activatedAt: Date.now(), sourceRevision: plan.sourceRevision, sources: plan.sources,
      importedNodes: nodes.length, importedRelations: edges.size, dangling, conflicts, revision: store.getRevision() }
    db.prepare('INSERT INTO meta (key,value) VALUES (?,?)').run(RECEIPT, JSON.stringify(receipt))
    return receipt
  })()
}

function createMigration(store, options) {
  const saved = store.db.prepare('SELECT value FROM meta WHERE key=?').get(RECEIPT)
  let receipt = saved ? JSON.parse(saved.value) : null
  let staged = null
  let error = null
  function status() {
    const active = !!receipt
    const count = (receipt?.importedNodes || 0) + (receipt?.importedRelations || 0)
    const batch = active ? Number(count > 0) : 1
    return { backend: 'openviking', migration: true, enabled: true, initialized: true, running: false,
      phase: active ? 'activated' : error ? 'failed' : 'ready', activated: active, activatedAt: null,
      readyForCutover: active || !!staged, sourceRevision: staged?.sourceRevision || null,
      sourceAvailable: !!(receipt?.sources.length || staged), pendingCount: active ? 0 : Math.max(1, staged?.count || 0),
      completedCount: count, failedCount: Number(!!error), totalBatches: batch,
      completedBatches: active ? batch : 0, failedBatches: Number(!!error), lastError: error, ...receipt }
  }
  function run(expectedRevision) {
    if (receipt) return status()
    error = null
    staged = null
    try {
      const plan = snapshot(options)
      if (plan.barrier && expectedRevision !== plan.sourceRevision) {
        staged = { sourceRevision: plan.sourceRevision, count: plan.nodes.length + plan.links.length }
      } else {
        receipt = commit(store, plan)
      }
    } catch (err) {
      // Never put notes, private filesystem paths or bad JSON in status/logs.
      error = { message: err.migrationCode || (err instanceof SyntaxError ? 'invalid_metadata' : 'migration_failed'), at: Date.now() }
      console.error('[violoop-mem-ov] personal migration failed', error.message)
    }
    return status()
  }
  run()
  return { status, run }
}

module.exports = { createMigration }
