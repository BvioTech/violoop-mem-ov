'use strict'

const { createHash } = require('crypto')
const { PersonalMemoryStore, DEFAULT_RECALL_BUDGET_CHARS, normalizeAudience } = require('./personal_store')
const { PersonalIngestJournal, defaultCallDeviceLlm } = require('./personal_extractor')
const { createMigration } = require('./personal_migration')
const { collectLegacySnapshot } = require('./personal_legacy')
const { validateVikingUri } = require('./openviking_uri')
const { previewBudget } = require('./retrieval_budget')
const manual = require('./openviking_manual')

const MAX_BODY_BYTES = 10 * 1024 * 1024
const MAX_QUERY_CHARS = 2000
const TRIVIAL_RE = /^(continue|go on|next|ok(ay)?|yep|yes|no|sure|done|thx|thanks?|嗯+|哦+|好+的?|继续|行|对|是的?|可以|没事了?|不用了?|算了)[\s.!~。！？]*$/i

function fail(code, message, status = 400) {
  return Object.assign(new Error(message), { code, status })
}

function integer(value, fallback, max = 100, min = 0) {
  if (value === undefined) return fallback
  if (!Number.isInteger(value) || value < min || value > max) {
    throw fail('invalid_query', `parameter must be an integer in [${min}, ${max}]`)
  }
  return value
}

function queryInt(searchParams, name, fallback, max = 100, min = 0) {
  if (!searchParams.has(name)) return fallback
  const raw = searchParams.get(name)
  const num = Number(raw)
  if (typeof raw !== 'string' || !/^\d+$/.test(raw) || !Number.isSafeInteger(num) || num < min || num > max) {
    throw fail('invalid_query', `${name} must be an integer in [${min}, ${max}]`)
  }
  return num
}

function validateBodyContent(content, label = 'content') {
  if (typeof content !== 'string' || !content.trim() || content.length > 1000000) {
    throw fail('invalid_query', `${label} is required (maximum 1000000 characters)`)
  }
  if (/<!--\s*MEMORY_FIELDS\b/i.test(content)) {
    throw fail('invalid_query', 'Reserved memory metadata cannot be entered in the body')
  }
  return content
}

function validateQuery(value, name = 'query') {
  if (typeof value !== 'string' || !value.trim()) throw fail('invalid_query', `${name} must be a non-empty string`)
  const text = value.trim()
  if (text.length > MAX_QUERY_CHARS) {
    throw Object.assign(fail('query_too_long', `${name} exceeds ${MAX_QUERY_CHARS} UTF-16 units`, 422), {
      maxChars: MAX_QUERY_CHARS,
      actualChars: text.length,
    })
  }
  return text
}

async function readJson(req) {
  const chunks = await new Promise((resolve, reject) => {
    let size = 0
    let oversized = false
    const buffered = []
    req.on('data', chunk => {
      if (oversized) return
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        oversized = true
        buffered.length = 0
        reject(fail('invalid_query', 'request body too large', 413))
      } else buffered.push(chunk)
    })
    req.on('end', () => { if (!oversized) resolve(buffered) })
    req.on('error', reject)
    req.on('aborted', () => reject(fail('invalid_query', 'request aborted')))
  })
  let body
  try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') } catch {
    throw fail('invalid_query', 'invalid JSON body')
  }
  if (!body || Array.isArray(body) || typeof body !== 'object') throw fail('invalid_query', 'JSON object required')
  return body
}

function json(res, status, value) {
  const body = JSON.stringify(value)
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) })
  res.end(body)
}

function nodeToRecallEntity(node, hitScore, matchedBy = 'semantic') {
  const obs = (node.facets || []).map(f => String(f.summary || f.content || '').slice(0, 160)).filter(Boolean)
  const rels = (node.relations || []).slice(0, 6).map(r => ({
    direction: r.direction,
    relationType: r.type,
    other: r.peer_label || r.peer_id,
  }))
  return {
    id: node.id,
    name: node.label,
    type: node.type || 'memory',
    aliases: node.aliases || [],
    ...(node.contacts !== undefined ? { contacts: node.contacts } : {}),
    domains: [node.type || 'memory'],
    curated: (node.facets || []).some(f => f.origin === 'user_curated' || f.origin === 'verified'),
    observations: obs.length ? obs : [String(node.brief || '').slice(0, 160)].filter(Boolean),
    relations: rels,
    matchedBy,
    score: hitScore,
    uri: node.uri,
    key: node.uri,
    truncated: false,
  }
}

function parseVikingKeyToNodeMeta(store, rawKey) {
  validateVikingUri(rawKey)
  if (rawKey.includes('/.') || rawKey.endsWith('/')) {
    throw fail('invalid_query', 'key must name a single .md file under memories/<schema>/; directories, hidden files and traversal are forbidden')
  }
  const parsed = store.parseCompatibilityUri(rawKey)
  if (!parsed.isMemoryRoot || !parsed.parts.length || !rawKey.endsWith('.md')) {
    throw fail('invalid_query', 'key must name a single .md file under memories/<schema>/; directories, hidden files and traversal are forbidden')
  }
  const type = parsed.parts.length >= 2 ? parsed.parts[0] : 'profile'
  const stem = parsed.parts.slice(parsed.parts.length >= 2 ? 1 : 0).join('/').replace(/\.md$/, '')
  const category = parsed.parts.length >= 3 ? parsed.parts.slice(1, -1).join('/') : ''
  const label = parsed.parts.at(-1).replace(/\.md$/, '')
  const id = `${type}:${stem}`.replace(/[^A-Za-z0-9_.:/#%\p{L}\p{N}-]/gu, '_')
  return { id, uri: parsed.canonical, type, category, label }
}

function createPersonalApp({
  dataDir,
  user = 'default',
  account = 'default',
  actorPeer = 'violoop',
  runtime = null,
  coexistence = false,
  legacySourceFile = null,
  legacyMemoryDir = null,
  deviceModelUrl = 'http://127.0.0.1:9090/internal/memory/chat/completions',
  llmMaxTokens = 4096,
  callLlm,
  recallMaxChars = 8000,
  searchMaxChars = 8000,
  abstractMaxChars = 600,
  readMaxChars = 6000,
} = {}) {
  if (!dataDir) throw new Error('personal adapter requires dataDir')
  const store = new PersonalMemoryStore({
    dataDir,
    user,
    actorPeer,
    embedder: runtime?.embedder || null,
  })

  const effectiveCallLlm = callLlm || (runtime?.token
    ? defaultCallDeviceLlm({ deviceModelUrl, getToken: () => runtime.token, maxTokens: llmMaxTokens })
    : null)

  const journal = new PersonalIngestJournal(store, {
    dataDir,
    scope: `${account}:${user}`,
    callLlm: effectiveCallLlm,
    embedQuery: query => runtime?.embedQuery ? runtime.embedQuery(query) : Promise.resolve(null),
    calibrateCosine: runtime?.embedder?.calibrateCosine
      ? (cos, pool) => runtime.embedder.calibrateCosine(cos, pool)
      : undefined,
    getOutputLanguage: () => runtime?.getOutputLanguage?.() || '',
    onCompleted: async () => { runtime?.scheduleEmbeddingPump?.(store) },
  })

  let backgroundPaused = false
  const kickIndex = () => runtime?.scheduleEmbeddingPump?.(store)

  const migration = createMigration(store, { dataDir, user, account, legacySourceFile, legacyMemoryDir, coexistence }, () => {
    if (!backgroundPaused) {
      if (journal.paused) journal.setPaused(false)
      kickIndex()
    }
  })
  const awaitingHandoff = () => {
    const state = migration.status()
    return coexistence && !state.activated && !state.nativeAuthoritative
  }
  if (awaitingHandoff()) journal.setPaused(true)

  async function runSearch(body, mode, requestedLimit) {
    if (!['recall', 'find', 'search'].includes(mode)) throw fail('invalid_query', 'mode must be recall, find or search')
    const automatic = mode === 'recall'
    const budgetChars = previewBudget(body.budgetChars, automatic ? recallMaxChars : searchMaxChars)
    const q = validateQuery(body.query ?? body.text, body.query !== undefined ? 'query' : 'text')
    const requested = integer(requestedLimit ?? body.limit, 10, 100)
    const limit = automatic ? Math.min(requested, 10) : requested
    if (!limit) return []
    const hasCjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]{2,}/u.test(q)
    if (automatic && (TRIVIAL_RE.test(q) || (!hasCjk && q.length < 8))) return []
    if (body.keywords !== undefined) {
      if (automatic) throw fail('invalid_query', 'keywords are only supported by search')
      if (!Array.isArray(body.keywords) || body.keywords.length > 8 || body.keywords.some(k => typeof k !== 'string' || !k.trim() || k.length > 60)) {
        throw fail('invalid_query', 'keywords must contain at most 8 non-empty literal strings of at most 60 characters each')
      }
    }
    const minScore = body.minScore ?? body.minSim
    if (minScore !== undefined && !Number.isFinite(minScore)) throw fail('invalid_query', 'minScore must be finite')
    const targetUri = body.targetUri || body.prefix
    if (targetUri !== undefined) {
      if (typeof targetUri !== 'string' || !targetUri.startsWith('viking://')) {
        throw fail('unsupported_prefix', 'prefix/targetUri must be a viking:// URI; legacy dotted namespaces are not available')
      }
      validateVikingUri(targetUri)
    }
    const level = body.level === undefined ? 2 : integer(body.level, 2, 2, 0)
    const queryVector = runtime?.embedQuery ? await runtime.embedQuery(q) : null
    const calibrateCosine = runtime?.embedder?.calibrateCosine
      ? (cos, pool) => runtime.embedder.calibrateCosine(cos, pool)
      : undefined

    const hits = store.search({
      ...body,
      query: q,
      mode,
      level,
      limit,
      minScore,
      budgetChars,
      queryVector,
      calibrateCosine,
    })

    if (targetUri) {
      const canonicalPrefix = store.canonicalUri(targetUri)
      return hits.filter(h => h.uri === canonicalPrefix || String(h.uri || '').startsWith(canonicalPrefix + '/'))
    }
    return hits
  }

  function readMemoryCompatible(key, params = {}) {
    const level = params.level === undefined ? 2 : integer(params.level, 2, 3, 0)
    const offset = integer(params.offset, 0, 100000000, 0)
    const limit = integer(params.limit, 80, 200, 1)
    const charOffset = integer(params.charOffset, 0, 100000000, 0)
    const audience = store._resolveAudience(params.audience)

    if (key.startsWith('viking://')) {
      validateVikingUri(key)
      const canonical = store.canonicalUri(key)
      const memRoot = `viking://user/${user}/memories`
      const dirPrefix = `${canonical}/`
      const childRows = !canonical.endsWith('.md')
        ? store.db.prepare('SELECT id FROM nodes WHERE substr(uri, 1, ?) = ? ORDER BY updated_at DESC').all(dirPrefix.length, dirPrefix)
        : []
      const visibleIds = store._visibleNodeIds(childRows.map(r => r.id), audience)
      const visibleChildren = childRows.filter(r => visibleIds.has(r.id))
      if ((canonical === memRoot && audience.mode === 'private_self') || visibleChildren.length > 0) {
        if (level === 2) {
          return {
            backend: 'openviking',
            engine: 'personal-graph',
            key: canonical,
            uri: canonical,
            level,
            kind: 'directory',
            content: '',
            truncated: false,
            hasMore: false,
            next: null,
            hint: 'Use memory.list on this URI, then memory.get(level=2) on a file URI.',
          }
        }
        const lines = visibleChildren.slice(0, 30)
          .map(r => store.getNode(r.id, { level: 0, audience }))
          .filter(Boolean)
          .map(n => `- ${n.label} (${n.id}): ${n.brief}`)
        const dirText = lines.join('\n')
        const cap = level === 0 ? abstractMaxChars : readMaxChars
        const sliced = dirText.slice(charOffset, charOffset + cap)
        const truncated = charOffset + sliced.length < dirText.length
        return {
          backend: 'openviking',
          engine: 'personal-graph',
          key: canonical,
          uri: canonical,
          requestedUri: key,
          level,
          kind: 'directory',
          content: sliced,
          truncated,
          hasMore: truncated,
          next: truncated ? { level, offset: 0, limit, charOffset: charOffset + sliced.length } : null,
        }
      }
    }

    const node = store.getNode(key, {
      level,
      audience,
      recipient: params.recipient,
      includeProvenance: params.includeProvenance === true,
    })
    if (!node) throw fail('not_found', 'Memory URI not found', 404)

    const allLines = String(node.content || '').split('\n')
    const useLinePaging = params.limit !== undefined || offset > 0
    const explicitPaging = useLinePaging || params.charOffset !== undefined || params.offset !== undefined
    const isContinuationPage = charOffset > 0 || offset > 0
    const pagedText = useLinePaging ? allLines.slice(offset, offset + limit).join('\n') : String(node.content || '')
    const cap = level === 0 ? abstractMaxChars : readMaxChars
    const content = pagedText.slice(charOffset, charOffset + cap)
    const hasMoreChars = charOffset + content.length < pagedText.length
    const hasMoreLines = useLinePaging && (offset + limit < allLines.length)
    const next = hasMoreChars
      ? { level, ...(useLinePaging ? { offset, limit } : {}), charOffset: charOffset + content.length }
      : (hasMoreLines ? { level, offset: offset + limit, limit, charOffset: 0 } : null)
    const truncated = Boolean(next)
    const isPagedSlice = explicitPaging && (isContinuationPage || truncated)

    return {
      backend: 'openviking',
      engine: 'personal-graph',
      id: node.id,
      key: node.uri,
      uri: node.uri,
      requestedUri: key,
      label: node.label,
      title: node.label,
      type: node.type,
      ...(node.category ? { category: node.category } : {}),
      ...(node.brief !== undefined ? { brief: node.brief } : {}),
      level,
      kind: 'file',
      ...(node.core !== undefined ? { core: node.core } : {}),
      ...(node.contacts !== undefined ? { contacts: node.contacts } : {}),
      ...(node.aliases !== undefined ? { aliases: node.aliases } : {}),
      content,
      facets: isPagedSlice && level >= 2 ? node.facets.map(({ content, ...facet }) => facet) : node.facets,
      ...(level < 2 || !isContinuationPage ? {
        relations: node.relations,
        ...(node.relation_count !== undefined ? { relation_count: node.relation_count } : {}),
        ...(node.relations_truncated !== undefined ? { relations_truncated: node.relations_truncated } : {}),
      } : {}),
      ...(node.scopes ? { scopes: node.scopes } : {}),
      ...(node.recipient_context ? { recipient_context: node.recipient_context } : {}),
      ...(level === 3 && !isContinuationPage ? { evidence: node.evidence } : {}),
      ...(node.occurred_at ? { occurred_at: node.occurred_at } : {}),
      ...(node.project_id ? { project_id: node.project_id } : {}),
      ...(node.created_at ? { created_at: node.created_at } : {}),
      ...(node.updated_at ? { updated_at: node.updated_at } : {}),
      ...(node.source_ids !== undefined ? { source_ids: node.source_ids } : {}),
      ...(node.tags !== undefined ? { tags: node.tags } : {}),
      truncated,
      hasMore: Boolean(next),
      next,
      ...(node.memory ? { memory: node.memory } : {}),
    }
  }

  function listDirectoryCompatible(prefix, { offset = 0, limit = 20, audience } = {}) {
    const aud = store._resolveAudience(audience)
    const canonical = store.canonicalUri(prefix || 'viking://~/memories')
    const dirPrefix = `${canonical}/`
    const rows = store.db.prepare('SELECT id, uri, label, type, updated_at FROM nodes WHERE substr(uri, 1, ?) = ? ORDER BY uri')
      .all(dirPrefix.length, dirPrefix)
    const visibleIds = store._visibleNodeIds(rows.map(r => r.id), aud)
    const entries = new Map()
    for (const n of rows.filter(r => visibleIds.has(r.id))) {
      const rest = n.uri.slice(canonical.length + 1)
      const seg = rest.split('/')[0]
      const isDir = rest.includes('/')
      const entryUri = `${canonical}/${seg}`
      if (!entries.has(entryUri)) {
        entries.set(entryUri, { uri: entryUri, name: seg, isDir, id: isDir ? undefined : n.id, updated_at: n.updated_at })
      }
    }
    const list = [...entries.values()]
    const items = list.slice(offset, offset + limit)
    return {
      backend: 'openviking',
      uri: prefix || 'viking://~/memories',
      items,
      hasMore: offset + items.length < list.length,
      nextOffset: offset + items.length < list.length ? offset + items.length : null,
    }
  }

  function listTreeCompatible(prefix, { depth = 3, offset = 0, limit = 50, audience } = {}) {
    const aud = store._resolveAudience(audience)
    const canonical = store.canonicalUri(prefix || 'viking://~/memories')
    const dirPrefix = `${canonical}/`
    const rows = store.db.prepare('SELECT id, uri FROM nodes WHERE substr(uri, 1, ?) = ? ORDER BY uri')
      .all(dirPrefix.length, dirPrefix)
    const visibleIds = store._visibleNodeIds(rows.map(r => r.id), aud)
    const seen = new Map()
    for (const n of rows.filter(r => visibleIds.has(r.id))) {
      const relParts = n.uri.slice(canonical.length + 1).split('/')
      const maxSeg = Math.min(relParts.length, depth)
      for (let i = 0; i < maxSeg; i++) {
        const subPath = relParts.slice(0, i + 1).join('/')
        const isDir = i < relParts.length - 1
        const itemUri = `${canonical}/${subPath}`
        if (!seen.has(subPath)) seen.set(subPath, { uri: itemUri, path: subPath, isDir })
      }
    }
    const allItems = [...seen.values()]
    const items = allItems.slice(offset, offset + limit)
    return {
      backend: 'openviking',
      uri: prefix || 'viking://~/memories',
      depth,
      items,
      hasMore: offset + items.length < allItems.length,
      nextOffset: offset + items.length < allItems.length ? offset + items.length : null,
    }
  }

  // Group by the next path component in the URI index. Only the requested
  // page of leaf labels is looked up. Keys remain literal (including % and _).
  function panelChildren(query) {
    const root = store.canonicalUri('viking://~/memories')
    const parent = store.canonicalUri(query.get('parent') || root)
    if (parent !== root && !parent.startsWith(root + '/')) throw fail('invalid_query', 'Invalid memory folder')
    const offset = queryInt(query, 'offset', 0, 100000000)
    const limit = queryInt(query, 'limit', 8, 30, 1)
    const prefix = parent + '/'
    // The character immediately following "/" in binary order is "0".
    const rows = store.db.prepare(`
      WITH paths AS (
        SELECT substr(uri, length(@prefix) + 1) AS path FROM nodes
        WHERE uri >= @prefix AND uri < @end
      ), children AS (
        SELECT path, instr(path, '/') > 0 AS folder,
          CASE WHEN instr(path, '/') > 0 THEN substr(path, 1, instr(path, '/') - 1) ELSE path END AS name
        FROM paths
      ), page AS (
        SELECT folder, name, count(*) AS n, sum(count(*)) OVER () AS total,
          CASE WHEN count(*) = 1 THEN min(path) END AS onlyPath
        FROM children GROUP BY folder, name ORDER BY folder DESC, name
        LIMIT @limit OFFSET @offset
      )
      SELECT page.*, nodes.label FROM page
      LEFT JOIN nodes ON nodes.uri = @prefix || page.onlyPath
      ORDER BY page.folder DESC, page.name
    `).all({ prefix, end: parent + '0', limit: limit + 1, offset })
    const items = rows.slice(0, limit).map(row => {
      const key = prefix + row.name
      if (!row.folder) return { key, title: row.label }
      const folder = { key, title: row.name, isFolder: true, count: row.n }
      // A count of one may still mean several intermediate directories.
      // Only expose a direct leaf, never a descendant or a document body.
      if (row.onlyPath && row.onlyPath.indexOf('/') === row.onlyPath.lastIndexOf('/')) {
        folder.singleChild = { key: prefix + row.onlyPath, title: row.label }
      }
      return folder
    })
    return { backend: 'openviking', view: 'children', items, count: rows[0]?.total ?? 0,
      nextOffset: rows.length > limit ? offset + limit : null }
  }

  function listFlatPanelEntries() {
    const rows = store.db.prepare('SELECT id, uri, label, type, updated_at FROM nodes ORDER BY uri').all()
    return rows.map(r => ({
      id: r.id,
      key: r.uri,
      uri: r.uri,
      level: 2,
      memoryType: r.type,
      title: `[L2] ${r.label}`,
      type: 'archival',
      source: 'openviking',
      updated_at: r.updated_at,
      frontmatter: {
        title: `[L2] ${r.label}`,
        type: 'archival',
        source: 'openviking',
        level: 2,
        uri: r.uri,
        id: r.id,
        memoryType: r.type,
        updated_at: r.updated_at,
      },
    }))
  }

  const app = async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost')
      const p = url.pathname.replace(/\/$/, '')

      if (req.method === 'GET' && p === '/v2/migration/status') return json(res, 200, migration.status())
      if (req.method === 'POST' && (p === '/v2/migration/activate' || p === '/v2/migration/start')) {
        const activate = p.endsWith('/activate')
        const body = await readJson(req)
        if (!activate) {
          const started = migration.start()
          return json(res, 200, { ...migration.status(), started })
        }
        const state = await migration.activate(body.sourceRevision)
        return json(res, state.activated ? 200 : state.lastError ? 503 : 409, state)
      }
      if (awaitingHandoff() && !['/readyz', '/healthz', '/v2/legacy/snapshot'].includes(p)) {
        throw fail('migration_pending', 'Memory upgrade has not committed', 503)
      }

      // --- Native Personal Memory Graph & Persona API ---
      if (req.method === 'POST' && p === '/v2/memory/read') {
        const body = await readJson(req)
        const action = body.action || 'summary'
        if (action === 'summary') return json(res, 200, store.summary(body))
        if (action === 'get') {
          const id = body.id || body.key
          if (!id) throw fail('invalid_query', 'get requires id or key')
          const node = store.getNode(id, {
            level: body.level ?? 2,
            audience: body.audience,
            recipient: body.recipient ?? body.recipient_ids ?? body.recipientIds,
            includeProvenance: body.includeProvenance === true,
          })
          if (!node) throw fail('not_found', `Node not found: ${id}`, 404)
          return json(res, 200, node)
        }
        if (action === 'neighbors') return json(res, 200, store.neighbors(body))
        if (action === 'diff') return json(res, 200, store.diff(body))
        if (action === 'search') {
          const q = body.query ? validateQuery(body.query, 'query') : ''
          const queryVector = q && runtime?.embedQuery ? await runtime.embedQuery(q) : null
          const calibrateCosine = runtime?.embedder?.calibrateCosine
            ? (cos, pool) => runtime.embedder.calibrateCosine(cos, pool)
            : undefined
          const results = store.search({ ...body, query: q, queryVector, calibrateCosine })
          return json(res, 200, { revision: store.getRevision(), results })
        }
        if (action === 'list') {
          const aud = store._resolveAudience(body.audience)
          const recipient = body.recipient ?? body.recipient_ids ?? body.recipientIds
          const level = body.level === undefined ? 0 : integer(body.level, 0, 2, 0)
          const offset = integer(body.offset, 0, 1000000, 0)
          const limit = integer(body.limit, 20, 100, 1)
          const rows = store.db.prepare('SELECT id, type FROM nodes ORDER BY updated_at DESC, id').all()
            .filter(r => !body.type || r.type === body.type)
          const visibleIds = store._visibleNodeIds(rows.map(r => r.id), aud)
          const visibleRows = rows.filter(r => visibleIds.has(r.id))
          const selected = visibleRows.slice(offset, offset + limit).map(r => store.getNode(r.id, { level, audience: aud, recipient }))
          return json(res, 200, {
            revision: store.getRevision(),
            items: selected,
            offset,
            limit,
            total: visibleRows.length,
            has_more: offset + limit < visibleRows.length,
          })
        }
        throw fail('invalid_query', `Unknown memory read action: ${action}`)
      }

      if (req.method === 'POST' && p === '/v2/memory/edit') {
        const body = await readJson(req)
        const result = store.edit(body)
        if (result.changed) kickIndex()
        return json(res, 200, result)
      }

      if (p === '/v2/persona') {
        if (req.method === 'GET') {
          const version = queryInt(url.searchParams, 'version', undefined, 100000000, 1)
          const includeDraftRaw = String(url.searchParams.get('include_draft') || '').toLowerCase()
          const includeDraft = includeDraftRaw === '1' || includeDraftRaw === 'true'
          const persona = store.getPersona({ version, includeDraft })
          const latestVersion = store.getLatestPersonaVersion()
          if (!persona) {
            return json(res, 200, { exists: false, version: 0, latest_version: latestVersion, content: '', origin: null })
          }
          return json(res, 200, { exists: true, ...persona, latest_version: latestVersion })
        }
        if (req.method === 'POST') {
          const body = await readJson(req)
          return json(res, 201, store.savePersona(body))
        }
        throw fail('method_not_allowed', 'Method not allowed', 405)
      }

      if (req.method === 'POST' && p === '/v2/search/subgraph') {
        const body = await readJson(req)
        return json(res, 200, store.neighbors(body))
      }

      // --- Consolidation / Migration / Graph UI Compatibility ---
      if (req.method === 'GET' && p === '/v2/memory/consolidation/status') {
        return json(res, 200, { running: false, lastRunAt: null, error: null })
      }
      if (req.method === 'POST' && p === '/v2/memory/consolidation/start') {
        kickIndex()
        return json(res, 202, { started: true })
      }
      if (req.method === 'POST' && p === '/v2/graph/sync') {
        kickIndex()
        return json(res, 202, { started: true })
      }

      if (req.method === 'GET') {
        if (p === '/healthz') {
          return json(res, 200, {
            status: 'ok',
            backend: 'openviking',
            engine: 'personal-graph',
            capabilities: {
              projectMemoryTags: true,
              personalGraph: true,
              audienceIsolation: true,
              persona: true,
              levels: [0, 1, 2, 3],
            },
          })
        }
        if (p === '/readyz') {
          return json(res, 200, { ready: !awaitingHandoff() || migration.status().readyForCutover, backend: 'openviking', engine: 'personal-graph', observationVersion: 1 })
        }
        if (p === '/v1/core-memories') return json(res, 200, store.listCoreMemories())
        if (p === '/v2/graph/status') {
          return json(res, 200, {
            revision: `personal:${store.getRevision()}`,
            running: false,
            pendingCount: 0,
            lastRunAt: Date.now(),
            error: null,
            readOnly: false,
          })
        }
        if (p === '/v2/graph/export') {
          const limit = queryInt(url.searchParams, 'limit', 5000, 10000, 1)
          return json(res, 200, store.exportForGraphUi({
            limit,
            skeleton: url.searchParams.get('skeleton') !== '0',
            revision: url.searchParams.get('revision'),
          }))
        }
        if (p === '/v2/graph/details') {
          return json(res, 200, store.detailForGraphUi(validateQuery(url.searchParams.get('id'), 'id')))
        }
        if (p === '/v2/legacy/snapshot') {
          const offset = queryInt(url.searchParams, 'offset', 0, 1000000, 0)
          const limit = queryInt(url.searchParams, 'limit', 50, 100, 1)
          const priorityRaw = url.searchParams.get('priority_only')
          const summaryRaw = url.searchParams.get('summary_only')
          const kind = url.searchParams.get('kind') || null
          return json(res, 200, collectLegacySnapshot({
            dataDir,
            account,
            user,
            legacySourceFile,
            legacyMemoryDir,
            kind,
            priorityOnly: priorityRaw === '1' || priorityRaw === 'true',
            summaryOnly: summaryRaw === '1' || summaryRaw === 'true',
            offset,
            limit,
          }))
        }
        if (p === '/v1/memory-entries') {
          if (url.searchParams.get('view') === 'children') return json(res, 200, panelChildren(url.searchParams))
          if (url.searchParams.get('view') === 'summary') {
            const offset = queryInt(url.searchParams, 'offset', 0, 100000000)
            const limit = queryInt(url.searchParams, 'limit', 8, 30, 1)
            // Same ordering and identity as listFlatPanelEntries, without
            // materializing the rest of the catalogue or any node bodies.
            const total = store.db.prepare('SELECT count(*) AS n FROM nodes').get().n
            const items = store.db.prepare(
              'SELECT uri AS key, label FROM nodes ORDER BY uri LIMIT ? OFFSET ?'
            ).all(limit, offset).map(row => ({
              key: row.key, title: `[L2] ${row.label}`, type: 'archival',
            }))
            return json(res, 200, { backend: 'openviking', view: 'summary', items, total })
          }
          return json(res, 200, { backend: 'openviking', items: listFlatPanelEntries() })
        }
        const entryMatch = p.match(/^\/v1\/memory-entries\/(.+)$/)
        if (entryMatch) {
          const decoded = decodeURIComponent(entryMatch[1])
          const node = store.getNode(decoded, { level: 2, audience: { mode: 'private_self' }, _skipRelations: true })
          if (!node) throw fail('not_found', 'Memory URI not found', 404)
          const text = String(node.content || '')
          const truncated = text.length > 60000
          return json(res, 200, {
            id: node.id,
            key: node.uri,
            uri: node.uri,
            level: 2,
            memoryType: node.type,
            title: `[L2] ${node.label}`,
            type: 'archival',
            source: 'openviking',
            backend: 'openviking',
            updated_at: node.updated_at,
            truncated,
            content: text.slice(0, 60000) + (truncated ? '\n\n[正文超过 60000 字符，面板预览已截断；可通过 memory.get 分页读取完整内容。]' : ''),
            frontmatter: {
              title: `[L2] ${node.label}`,
              type: 'archival',
              source: 'openviking',
              level: 2,
              uri: node.uri,
              id: node.id,
              memoryType: node.type,
              updated_at: node.updated_at,
            },
          })
        }
        const ingestMatch = p.match(/^\/v2\/ingests\/([a-f0-9]{64})$/)
        if (ingestMatch) return json(res, 200, journal.status(ingestMatch[1]))

        if (p === '/v1/memory-tree') {
          const prefix = url.searchParams.get('prefix') ?? 'viking://~/memories'
          validateVikingUri(prefix)
          const depth = queryInt(url.searchParams, 'depth', 3, 10, 1)
          const offset = queryInt(url.searchParams, 'offset', 0, 100000000, 0)
          const limit = queryInt(url.searchParams, 'limit', 50, 200, 1)
          const audience = url.searchParams.get('audience')
          return json(res, 200, listTreeCompatible(prefix, { depth, offset, limit, audience }))
        }

        const memoryMatch = p.match(/^\/v1\/memories\/(.+)$/)
        if (memoryMatch) {
          const params = {
            level: queryInt(url.searchParams, 'level', undefined, 3, 0),
            offset: queryInt(url.searchParams, 'offset', undefined, 100000000, 0),
            limit: queryInt(url.searchParams, 'limit', undefined, 200, 1),
            charOffset: queryInt(url.searchParams, 'charOffset', undefined, 100000000, 0),
          }
          if (url.searchParams.has('includeProvenance')) {
            if (!['true', 'false'].includes(url.searchParams.get('includeProvenance'))) {
              throw fail('invalid_query', 'includeProvenance must be boolean')
            }
            params.includeProvenance = url.searchParams.get('includeProvenance') === 'true'
          }
          if (url.searchParams.has('audience')) params.audience = url.searchParams.get('audience')
          if (url.searchParams.has('recipient')) {
            const rawRec = url.searchParams.get('recipient')
            if (rawRec.trim().startsWith('[')) {
              try { params.recipient = JSON.parse(rawRec) } catch { params.recipient = rawRec }
            } else {
              params.recipient = rawRec
            }
          }
          return json(res, 200, readMemoryCompatible(decodeURIComponent(memoryMatch[1]), params))
        }

        if (p === '/v1/memories' && url.searchParams.get('prefix')?.startsWith('viking://')) {
          const prefix = url.searchParams.get('prefix')
          validateVikingUri(prefix)
          const offset = queryInt(url.searchParams, 'offset', 0, 100000000, 0)
          const limit = queryInt(url.searchParams, 'limit', 20, 50, 1)
          const audience = url.searchParams.get('audience')
          return json(res, 200, listDirectoryCompatible(prefix, { offset, limit, audience }))
        }

        const catalogues = {
          '/v1/memories': { items: [] },
          '/v1/tree/simple': { flat: [] },
          '/v1/zones': { zones: [] },
          '/v2/domains': { domains: store.exportForGraphUi({ limit: 1 }).domains },
          '/v2/entities/dirty': { entities: [] },
        }
        if (catalogues[p]) return json(res, 200, { ...catalogues[p], backend: 'openviking' })
      }

      // --- Panel & Agent File-Compatible Mutations ---
      if (req.method === 'POST' && p === '/v1/memory-entries/preview') {
        const body = await readJson(req)
        const plan = manual.planMemory(body, { user })
        const exists = Boolean(store.resolveNodeRow(plan.uri))
        return json(res, 200, { ...plan, exists })
      }

      if (req.method === 'POST' && p === '/v1/memory-entries') {
        const body = await readJson(req)
        const plan = manual.planMemory(body, { user })
        const content = validateBodyContent(body.content)
        if (store.resolveNodeRow(plan.uri)) throw fail('edit_conflict', 'Memory already exists', 409)
        const tags = body.projectId === undefined ? [] : [manual.projectTag(body.projectId)]
        const meta = parseVikingKeyToNodeMeta(store, plan.uri)
        store.edit({
          reason: 'manual panel create',
          origin: 'user_curated',
          require_privacy: false,
          allow_duplicate_label: true,
          upsert_nodes: [{
            id: meta.id,
            uri: plan.uri,
            type: plan.memoryType,
            category: plan.fields.category || meta.category,
            label: plan.fields.name || plan.fields.topic || plan.fields.event_name || meta.label,
            occurred_at: plan.fields.event_date || null,
            content,
            privacy: 'private',
            origin: 'user_curated',
            tags,
            source_ids: [],
          }],
        })
        kickIndex()
        return json(res, 201, { backend: 'openviking', action: 'create', uri: plan.uri, key: plan.uri, result: { vector_status: 'queued' } })
      }

      const panelMutation = p.match(/^\/v1\/memory-entries\/(.+)$/)
      if (req.method === 'PATCH' && panelMutation) {
        const decoded = decodeURIComponent(panelMutation[1])
        const body = await readJson(req)
        const rawContent = validateBodyContent(body.content)
        const existing = store.getNode(decoded, { level: 2, audience: { mode: 'private_self' }, _skipRelations: true })
        if (!existing) throw fail('not_found', 'Memory URI not found', 404)
        if (body.expectedContent !== undefined && existing.content !== body.expectedContent) {
          throw fail('edit_conflict', 'Memory changed since it was opened; reopen it before saving', 409)
        }
        if (existing.facets.length > 1) {
          throw fail('edit_conflict', 'Multi-facet memory cannot be overwritten as a single flat file; edit facets via /v2/memory/edit or targeted PATCH /v1/memories/:key', 409)
        }
        const onlyFacet = existing.facets[0]
        let nextFacetContent = rawContent
        if (onlyFacet && onlyFacet.facet_id !== 'main') {
          const escapedId = onlyFacet.facet_id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
          const headerRe = new RegExp(`^## ${escapedId} \\[[^\\n]*\\]\\n`)
          if (headerRe.test(nextFacetContent)) {
            nextFacetContent = nextFacetContent.replace(headerRe, '')
          }
          if (!nextFacetContent.trim()) {
            throw fail('invalid_query', 'content is required (maximum 1000000 characters)')
          }
        }
        store.edit({
          reason: 'manual panel update',
          origin: 'user_curated',
          require_privacy: false,
          patch_nodes: [{
            id: existing.id,
            facet_id: onlyFacet?.facet_id || 'main',
            content: nextFacetContent,
            ...(Array.isArray(body.tags) ? {
              tags: existing.project_id && !body.tags.some(t => String(t).toLowerCase().startsWith('project_id='))
                ? [...body.tags, `project_id=${existing.project_id.toLowerCase()}`]
                : body.tags,
            } : {}),
            origin: 'user_curated',
          }],
        })
        kickIndex()
        return json(res, 200, { backend: 'openviking', action: 'replace', uri: existing.uri, key: existing.uri, result: { vector_status: 'queued' } })
      }

      if (req.method === 'PATCH' && p === '/v1/core-memories') {
        const { key, core } = await readJson(req)
        return json(res, 200, store.setCoreMemory(key, core))
      }

      if (req.method === 'POST' && p === '/v1/project-memories/list') {
        const body = await readJson(req)
        const tag = manual.projectTag(body.projectId)
        const projectId = tag.slice('project_id='.length)
        const offset = integer(body.offset, 0, 100000000, 0)
        const limit = integer(body.limit, 20, 50, 1)
        const rows = store.db.prepare('SELECT id, uri, label FROM nodes WHERE lower(project_id) = ? ORDER BY updated_at DESC, uri')
          .all(projectId)
        const slice = rows.slice(offset, offset + limit)
        return json(res, 200, {
          items: slice.map(r => {
            const preview = body.includePreview === true
              ? store.getNode(r.id, { level: 1, audience: { mode: 'private_self' } })?.content || ''
              : undefined
            return { uri: r.uri, key: r.uri, id: r.id, title: r.label, ...(preview !== undefined ? { abstract: preview } : {}) }
          }),
          nextOffset: offset + limit < rows.length ? offset + limit : null,
        })
      }

      if (req.method === 'POST' && p === '/v1/memories') {
        const body = await readJson(req)
        if (typeof body.key !== 'string' || !body.key.startsWith('viking://')) {
          throw fail('invalid_query', 'key must be a viking:// URI')
        }
        const content = validateBodyContent(body.content)
        if (Array.isArray(body.tags) && body.tags.some(t => String(t).toLowerCase().trim().startsWith('core='))) {
          throw fail('invalid_query', 'Use memory.set_core_status to manage the core memory tag')
        }
        const meta = parseVikingKeyToNodeMeta(store, body.key)
        if (store.resolveNodeRow(meta.uri) || store.resolveNodeRow(meta.id)) {
          throw fail('edit_conflict', 'Memory file already exists', 409)
        }
        store.edit({
          reason: 'agent create memory',
          origin: body.origin || 'user_curated',
          require_privacy: false,
          allow_duplicate_label: true,
          upsert_nodes: [{
            id: meta.id,
            uri: meta.uri,
            type: meta.type,
            category: meta.category,
            label: meta.label,
            content,
            privacy: body.privacy || 'private',
            share_with: body.share_with,
            sharing_basis: body.sharing_basis,
            tags: body.tags,
            origin: body.origin || 'user_curated',
            source_ids: [],
          }],
        })
        kickIndex()
        return json(res, 201, {
          backend: 'openviking',
          action: 'create',
          id: meta.id,
          uri: body.key,
          key: body.key,
          result: { vector_status: 'queued' },
        })
      }

      const memoryMutation = p.match(/^\/v1\/memories\/(.+)$/)
      if (memoryMutation && ['PUT', 'PATCH', 'DELETE'].includes(req.method)) {
        const targetKey = decodeURIComponent(memoryMutation[1])
        if (req.method === 'DELETE') {
          const existing = store.resolveNodeRow(targetKey)
          if (!existing) throw fail('not_found', 'Memory URI not found', 404)
          store.edit({
            reason: 'agent delete memory',
            origin: 'user_curated',
            require_privacy: false,
            delete_nodes: [existing.id],
          })
          return json(res, 200, { backend: 'openviking', action: 'delete', uri: targetKey, key: targetKey, deleted: true })
        }
        const body = await readJson(req)
        if (Array.isArray(body.tags) && body.tags.some(t => String(t).toLowerCase().trim().startsWith('core='))) {
          throw fail('invalid_query', 'Use memory.set_core_status to manage the core memory tag')
        }
        if (req.method === 'PUT') {
          const content = validateBodyContent(body.content)
          const isViking = targetKey.startsWith('viking://')
          const meta = isViking
            ? parseVikingKeyToNodeMeta(store, targetKey)
            : { id: targetKey, uri: store.defaultUriForNode(body.type || 'entities', targetKey), type: body.type || 'entities', category: '', label: body.title || targetKey }
          const existingNode = store.getNode(meta.uri, { level: 2, audience: { mode: 'private_self' }, _skipRelations: true })
            || store.getNode(meta.id, { level: 2, audience: { mode: 'private_self' }, _skipRelations: true })
          if (existingNode) {
            if (existingNode.facets.length > 1) {
              throw fail('edit_conflict', 'Multi-facet memory cannot be overwritten as a single flat file; edit facets via /v2/memory/edit or PATCH /v1/memories/:key', 409)
            }
            const onlyFacet = existingNode.facets[0]
            store.edit({
              reason: 'put memory',
              origin: 'user_curated',
              require_privacy: false,
              patch_nodes: [{
                id: existingNode.id,
                ...(body.title ? { label: body.title } : {}),
                ...(body.tags !== undefined ? { tags: body.tags } : {}),
                facet_id: onlyFacet?.facet_id || 'main',
                content,
                ...(body.privacy !== undefined ? {
                  privacy: body.privacy,
                  ...(body.share_with !== undefined ? { share_with: body.share_with } : {}),
                  ...(body.sharing_basis !== undefined ? { sharing_basis: body.sharing_basis } : {}),
                } : {}),
                origin: 'user_curated',
              }],
            })
            kickIndex()
            return json(res, 200, { key: targetKey, uri: existingNode.uri })
          }
          store.edit({
            reason: 'put memory',
            origin: 'user_curated',
            require_privacy: false,
            allow_duplicate_label: true,
            upsert_nodes: [{
              id: meta.id,
              uri: meta.uri,
              type: meta.type,
              category: meta.category,
              label: body.title || meta.label,
              content,
              privacy: body.privacy || 'private',
              ...(body.share_with !== undefined ? { share_with: body.share_with } : {}),
              ...(body.sharing_basis !== undefined ? { sharing_basis: body.sharing_basis } : {}),
              tags: body.tags,
              origin: 'user_curated',
              source_ids: [],
            }],
          })
          kickIndex()
          return json(res, 200, { key: targetKey, uri: meta.uri })
        }
        // PATCH exact oldText -> newText replacement
        const node = store.getNode(targetKey, { level: 2, audience: { mode: 'private_self' }, _skipRelations: true })
        if (!node) throw fail('not_found', 'Memory URI not found', 404)
        if (typeof body.oldText !== 'string' || !body.oldText.trim() || typeof body.newText !== 'string') {
          throw fail('invalid_query', 'oldText (non-empty) and newText are required')
        }
        const matchingFacets = (node.facets || []).filter(f => {
          const first = f.content.indexOf(body.oldText)
          return first >= 0 && f.content.indexOf(body.oldText, first + 1) < 0
        })
        const totalOccurrences = (node.facets || []).reduce((sum, f) => sum + (f.content.split(body.oldText).length - 1), 0)
        if (totalOccurrences !== 1 || matchingFacets.length !== 1) {
          throw fail('edit_conflict', 'oldText must match exactly once; read the current file and retry', 409)
        }
        const targetFacet = matchingFacets[0]
        const updatedText = targetFacet.content.replace(body.oldText, body.newText)
        if (!updatedText.trim()) throw fail('invalid_query', 'resulting content must be a non-empty string')
        if (body.tags !== undefined) {
          const existingProj = node.project_id ? `project_id=${node.project_id.toLowerCase()}` : null
          const reqProj = body.tags.map(t => String(t).toLowerCase().trim()).find(t => t.startsWith('project_id='))
          if (reqProj && reqProj !== existingProj) throw fail('invalid_query', 'Editing a memory cannot change its project tag')
        }
        store.edit({
          reason: 'agent update memory',
          origin: 'user_curated',
          require_privacy: false,
          patch_nodes: [{
            id: node.id,
            facet_id: targetFacet.facet_id,
            content: updatedText,
            ...(body.tags !== undefined ? {
              tags: node.project_id && !body.tags.some(t => String(t).toLowerCase().startsWith('project_id='))
                ? [...body.tags, `project_id=${node.project_id.toLowerCase()}`]
                : body.tags,
            } : {}),
          }],
        })
        kickIndex()
        return json(res, 200, {
          backend: 'openviking',
          action: 'update',
          id: node.id,
          uri: targetKey,
          key: targetKey,
          result: { vector_status: 'queued' },
        })
      }

      // --- Ingest / Search / Recall / Grep ---
      if (req.method === 'POST' && p === '/v2/ingests/lookup') {
        return json(res, 200, await journal.lookup(await readJson(req)))
      }
      if (req.method === 'POST' && p === '/v2/memory/recent-by-app') {
        const body = await readJson(req)
        return json(res, 200, store.recentByApp(body?.sourceAppId))
      }
      if (req.method === 'POST' && p === '/v2/compose/context') {
        const body = await readJson(req)
        return json(res, 200, store.composeContext(body))
      }
      if (req.method === 'POST' && p === '/v1/grep') {
        return json(res, 200, store.grep(await readJson(req)))
      }
      if (req.method === 'POST' && ['/v1/search', '/v2/search', '/v2/recall', '/v2/ingest'].includes(p)) {
        const body = await readJson(req)
        if (p === '/v2/ingest') {
          return json(res, 202, await journal.ingest(body))
        }
        if (p === '/v2/recall') {
          const text = validateQuery(body.text, 'text')
          if (body.keywords !== undefined) throw fail('invalid_query', 'keywords are only supported by search')
          const maxEntities = integer(body.maxEntities, 10, 50, 0)
          const maxRelations = integer(body.maxRelations, 5, 50, 0)
          const hasCjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]{2,}/u.test(text)
          const skipRecall = TRIVIAL_RE.test(text) || (!hasCjk && text.length < 8)
          const recalled = store.recallByLabels({
            text,
            audience: body.audience,
            excludeUris: body.excludeUris,
            maxEntities: skipRecall ? 0 : maxEntities,
            maxRelations,
            budgetChars: body.budgetChars !== undefined ? body.budgetChars : Math.min(recallMaxChars, DEFAULT_RECALL_BUDGET_CHARS),
          })
          const entities = recalled.entities.map(({ node, score }) => nodeToRecallEntity(node, score, 'label'))
          return json(res, 200, {
            backend: 'openviking',
            engine: 'personal-graph',
            strategy: 'label_reverse_match',
            results: recalled.results,
            entities,
            relations: [],
          })
        }
        const mode = body.mode ?? 'search'
        const hits = await runSearch(body, mode)
        return json(res, 200, { backend: 'openviking', engine: 'personal-graph', results: hits })
      }

      throw fail('not_found', `no route for ${req.method} ${p}`, 404)
    } catch (err) {
      if (res.destroyed) return
      if (!err.status) console.error('[violoop-mem-ov] personal adapter error:', err.message)
      return json(res, err.status || 500, {
        error: {
          code: err.code || 'internal',
          message: err.status ? err.message : 'internal error',
          ...(err.code === 'query_too_long' ? { maxChars: err.maxChars, actualChars: err.actualChars } : {}),
          ...(Array.isArray(err.conflicts) ? { conflict_count: err.conflict_count ?? err.conflicts.length, conflicts: err.conflicts } : {}),
        },
      })
    }
  }

  app.store = store
  app.journal = journal
  app.setPaused = paused => {
    backgroundPaused = paused
    runtime?.setIndexingPaused?.(paused)
    journal.setPaused(paused || awaitingHandoff())
    if (!journal.paused) kickIndex()
  }
  app.drainSubmissions = ({ isCancelled } = {}) => journal.drain({ isCancelled })
  app.migrationDone = migration.done
  app.close = async () => {
    await migration.close()
    await journal.stop()
    store.close()
  }
  app.resume = () => {
    journal.resume()
    if (!journal.paused) kickIndex()
  }
  return app
}

module.exports = { createPersonalApp }
