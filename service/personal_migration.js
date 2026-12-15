'use strict'

// One-way import. Never bootstrap the old engine, regenerate facts with a
// model, or use the truncated /legacy/snapshot preview as migration input.
const { Worker, parentPort, workerData } = require('node:worker_threads')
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
  if (managed) parentPort.postMessage({ nativeAuthoritative: true })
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
    if (!managed && plan.nodes.length) parentPort.postMessage({ nativeAuthoritative: true })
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

function buildStage(store, plan) {
  const db = store.db
  return db.transaction(() => {
    const ids = new Map()
    const nodes = []
    for (const { key, ...item } of plan.nodes) {
      const id = 'legacy-' + hash(key)
      check(!ids.has(key) && !store.resolveNodeRow(id), 'duplicate_node_id')
      ids.set(key, id)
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

    const totalBatches = Math.ceil(nodes.length / 100) + Math.ceil(edges.size / 100)
    let completedBatches = 0
    let prepared = 0
    const progress = () => parentPort.postMessage({ phase: 'building', totalBatches, completedBatches,
      pendingCount: Math.max(1, nodes.length + edges.size - prepared) })
    progress()
    for (const [op, items] of [['upsert_nodes', nodes], ['upsert_relations', [...edges.values()]]]) {
      for (let i = 0; i < items.length; i += 100) {
        store.edit({ origin: 'auto', reason: 'Import previous memory store', strict_upsert: true, [op]: items.slice(i, i + 100) })
        prepared += Math.min(items.length - i, 100)
        completedBatches++
        progress()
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
    return { sourceRevision: plan.sourceRevision, sources: plan.sources, importedNodes: nodes.length,
      importedRelations: edges.size, dangling, totalBatches, completedBatches }
  })()
}

// The worker builds and verifies an isolated DB. Only the final set-based
// inserts need the live writer lock. WAL readers see either complete version.
function publish(dbPath, stage, summary, startedAt, user) {
  const db = new Database(dbPath, { fileMustExist: true })
  try {
    db.pragma('busy_timeout = 5000')
    db.pragma('foreign_keys = ON')
    db.pragma('synchronous = FULL')
    db.prepare('ATTACH DATABASE ? AS incoming').run(stage)
    const publishStart = Date.now()
    return db.transaction(() => {
      db.prepare("UPDATE main.meta SET value=value WHERE key='revision'").run()
      const existing = db.prepare('SELECT value FROM main.meta WHERE key=?').get(RECEIPT)
      if (existing) return JSON.parse(existing.value)
      const revision = Number(db.prepare("SELECT value FROM main.meta WHERE key='revision'").get().value)
      // Resolve collisions against the latest committed writes, including
      // notes created while we were building. Never overwrite live rows.
      const conflicts = db.prepare('SELECT s.id FROM incoming.nodes s JOIN main.nodes n ON n.uri=s.uri').all()
      for (const { id } of conflicts) {
        db.prepare('UPDATE incoming.nodes SET uri=? WHERE id=?').run('viking://user/' + user + '/memories/legacy/' + id + '.md', id)
      }
      const { importedNodes, importedRelations } = summary
      for (const [table, count] of [['nodes', importedNodes], ['node_facets', importedNodes],
        ['relations', importedRelations], ['search_fts', importedNodes + importedRelations]]) {
        // Older live tables can have a different physical column order.
        const cols = db.prepare('PRAGMA incoming.table_info(' + table + ')').all().map(c => c.name).join(',')
        const copied = db.prepare('INSERT INTO main.' + table + '(' + cols + ') SELECT ' + cols + ' FROM incoming.' + table).run()
        check(copied.changes === count, 'incomplete_copy')
      }
      check(!db.prepare('SELECT 1 FROM incoming.node_facets s LEFT JOIN main.node_facets n ON n.node_id=s.node_id AND n.facet_id=s.facet_id WHERE n.content IS NOT s.content OR n.privacy IS NOT s.privacy LIMIT 1').get(), 'node_verification')
      check(!db.prepare('SELECT 1 FROM incoming.relations s LEFT JOIN main.relations r ON r.id=s.id WHERE r.source IS NOT s.source OR r.target IS NOT s.target OR r.content IS NOT s.content OR r.privacy IS NOT s.privacy LIMIT 1').get(), 'relation_verification')
      const next = revision + Number(!!(importedNodes + importedRelations))
      if (next !== revision) {
        db.prepare("UPDATE main.meta SET value=? WHERE key='revision'").run(String(next))
        db.prepare("INSERT INTO main.revisions(revision,time,reason,origin,operations_json,cited_source_ids_json,changed_node_ids_json,changed_relation_ids_json) VALUES (?,?,?,'auto',?,'[]',(SELECT json_group_array(id) FROM incoming.nodes),(SELECT json_group_array(id) FROM incoming.relations))")
          .run(next, new Date().toISOString(), 'Personal memory migration', JSON.stringify({ migration: summary.sourceRevision }))
      }
      const activatedAt = Date.now()
      const receipt = { ...summary, conflicts: conflicts.length, activatedAt, revision: next,
        durationMs: activatedAt - startedAt, publishMs: activatedAt - publishStart }
      db.prepare('INSERT INTO main.meta (key,value) VALUES (?,?)').run(RECEIPT, JSON.stringify(receipt))
      return receipt
    })()
  } finally { db.close() }
}

async function prepare({ options, dir, dbPath }) {
  const startedAt = Date.now()
  const plan = snapshot(options)
  if (!plan.barrier && !plan.sources.includes('openviking')) parentPort.postMessage({ nativeAuthoritative: true })
  const { PersonalMemoryStore } = require('./personal_store')
  const stage = new PersonalMemoryStore({ dataDir: dir, user: options.user })
  let summary
  try { summary = buildStage(stage, plan) } finally { stage.close() }
  if (plan.barrier) {
    parentPort.postMessage({ phase: 'ready', sourceRevision: plan.sourceRevision })
    const requested = await new Promise(resolve => parentPort.once('message', resolve))
    if (requested !== plan.sourceRevision || snapshot(options).sourceRevision !== requested) {
      parentPort.postMessage({ phase: 'stale' })
      return
    }
  }
  parentPort.postMessage({ phase: 'committing' })
  publish(dbPath, stage.dbPath, summary, startedAt, options.user)
}

if (workerData?.task === RECEIPT) {
  prepare(workerData).catch(err => {
    const code = err.migrationCode || (err instanceof SyntaxError ? 'invalid_metadata'
      : ['ENOSPC', 'SQLITE_FULL'].includes(err.code) ? 'insufficient_space'
        : ['SQLITE_BUSY', 'SQLITE_LOCKED', 'EAGAIN', 'EBUSY'].includes(err.code) ? 'source_busy' : 'migration_failed')
    parentPort.postMessage({ phase: 'failed', code })
  })
}

function createMigration(store, options, onAvailable) {
  const saved = () => store.db.prepare('SELECT value FROM meta WHERE key=?').get(RECEIPT)?.value
  let receipt = JSON.parse(saved() || 'null')
  let state = {}
  let worker = null
  let closing = false
  let retries = 0
  let retryTimer
  // Only reclaim abandoned staging databases created by this importer.
  for (const name of fs.readdirSync(store.dataDir)) {
    const match = /^\.personal-import-(\d+)-[a-z0-9]{6}$/i.exec(name)
    if (!match) continue
    try { process.kill(Number(match[1]), 0) } catch (err) {
      if (err.code !== 'ESRCH') continue
      const dir = path.join(store.dataDir, name)
      try {
        if (!fs.lstatSync(dir).isDirectory()) continue
        for (const file of fs.readdirSync(dir)) {
          if (/^personal-memory\.db(?:-wal|-shm|-journal)?$/.test(file)) fs.unlinkSync(path.join(dir, file))
        }
        fs.rmdirSync(dir)
      } catch { /* best effort */ }
    }
  }
  let settled = Promise.resolve()
  let resolveStep
  let exited = Promise.resolve()
  const step = () => { settled = new Promise(resolve => { resolveStep = resolve }) }
  function status() {
    const active = !!receipt
    const ready = state.phase === 'ready'
    const failed = state.phase === 'failed'
    return { backend: 'openviking', migration: true, enabled: true, initialized: true,
      activated: active, activatedAt: null, sourceAvailable: active ? !!receipt.sources.length : ready,
      readyForCutover: active || ready, running: !active && !ready && !failed,
      sourceRevision: null, completedCount: (receipt?.importedNodes || 0) + (receipt?.importedRelations || 0),
      totalBatches: 1, completedBatches: 0, failedCount: Number(failed), failedBatches: Number(failed),
      lastError: null, pendingCount: 1, ...state, ...receipt, ...(active ? { phase: 'activated', pendingCount: 0 } : {}) }
  }
  function fail(code) {
    state = { ...state, phase: 'failed', lastError: { message: code, at: Date.now() } }
    console.error('[violoop-mem-ov] personal migration failed', code)
    if (code === 'source_busy' && retries < 3) {
      const delay = [5000, 15000, 60000][retries++]
      state.nextRetryAt = Date.now() + delay
      retryTimer = setTimeout(start, delay)
      retryTimer.unref()
    }
  }
  function start() {
    if (receipt || worker || closing) return false
    step()
    clearTimeout(retryTimer)
    state = { phase: 'scanning', startedAt: Date.now(), nativeAuthoritative: state.nativeAuthoritative }
    let dir
    try {
      dir = fs.mkdtempSync(path.join(store.dataDir, '.personal-import-' + process.pid + '-'))
      worker = new Worker(__filename, { workerData: { task: RECEIPT, options, dbPath: store.dbPath, dir } })
    } catch {
      if (dir) fs.rmSync(dir, { recursive: true, force: true })
      fail('stage_unavailable')
      resolveStep()
      return false
    }
    exited = new Promise(resolve => worker.once('exit', () => {
      worker = null
      try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* cleanup on next boot */ }
      if (!closing) {
        // A worker can exit after COMMIT but before sending its message.
        receipt = JSON.parse(saved() || 'null')
        if (receipt) { state = {}; onAvailable() }
        else if (state.phase !== 'stale') fail(state.code || 'worker_stopped')
      }
      resolveStep()
      resolve()
      if (!closing && state.phase === 'stale') start()
    }))
    worker.on('error', () => { state.code = 'worker_error' })
    worker.on('message', message => {
      if (closing) return
      if (message.phase === 'failed') { state.code = message.code; return }
      state = { ...state, ...message }
      if (message.nativeAuthoritative) onAvailable()
      if (state.phase === 'ready') resolveStep()
    })
    return true
  }
  async function activate(revision) {
    if (!receipt && state.phase === 'ready' && revision === state.sourceRevision) {
      step()
      state.phase = 'checking'
      worker.postMessage(revision)
    }
    if (state.phase === 'checking' || state.phase === 'committing') await settled
    return status()
  }
  async function close() {
    closing = true
    clearTimeout(retryTimer)
    if (worker && !['checking', 'committing'].includes(state.phase)) await worker.terminate()
    await exited
  }
  // A clean account has no historical work. Skip the worker and filesystem
  // scan on ordinary restarts after the first verified commit.
  if (!receipt) {
    const hasSource = options.coexistence || [options.legacySourceFile, options.legacyMemoryDir,
      ...['graph.db', 'openviking', 'openviking-graph.db', 'legacy-migration'].map(name => path.join(options.dataDir, name))]
      .some(name => {
        try { return name && fs.lstatSync(name, { throwIfNoEntry: false }) } catch { return true }
      })
    if (hasSource) start()
    else {
      receipt = { sources: [], importedNodes: 0, importedRelations: 0, activatedAt: Date.now(),
        revision: store.getRevision(), totalBatches: 0, completedBatches: 0 }
      store.db.prepare('INSERT INTO meta (key,value) VALUES (?,?)').run(RECEIPT, JSON.stringify(receipt))
    }
  }
  return { status, start, activate, close, done: () => settled }
}

module.exports = { createMigration }
