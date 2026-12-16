const { encode } = require('gpt-tokenizer/encoding/o200k_base')
const { hash, observationHash, legacyProjectKey } = require('./legacy_source')
const { projectTag, entityMemoryPath } = require('./openviking_manual')

const MAX_TOKENS = 5000
const SOURCE_PREFIX = 'violoop-legacy-migration:'
const INTRO = 'Legacy records, not a current user message. Extract appropriate memory types by meaning, without assuming entries are events or entities are entity memories. Use the configured output language. Preserve names, verbatim evidence, relation direction and uncertainty. Repeated IDs identify one source. Resolve relative dates against each record time, which need not be the event time. Prefer explicit dates. Never create a migration event.'
const countMessages = messages => messages.reduce((n, m) => n + encode(m.role + '\n' + m.content + '\n' + m.createdAt).length + 8, 0)
const obsKey = (e, o) => `observation:${e.id}:${observationHash(o)}`
const entKey = e => `entity:${e.id}`
const relKey = r => `relation:${r.id}`
const noteKey = m => `memory:${m.id}`
// Include the whitespace recognized by Python's MEMORY_FIELDS parser.
const RESERVED_MARKER = /<(?=!--[\s\x1c-\x1f\x85]*MEMORY_FIELDS\b)/gi

function validTimestamp(value) {
  if (typeof value === 'string' && value.trim() && Number.isFinite(Date.parse(value))) {
    return new Date(value).toISOString()
  }
}
function timestamp(value) {
  const time = validTimestamp(value)
  if (time === undefined) throw new Error(`Legacy record has invalid created_at: ${String(value)}`)
  return time
}
function identity(e) { return { id: e.id, name: e.name, type: e.type, aliases: e.aliases } }
function card(e, observations) {
  return { ...identity(e), observations, properties: e.properties, domains: e.domains, curated: !!e.curated }
}
function assignProjectFilenames(memories) {
  memories.sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0)
  const reserved = new Set(memories.map(m => entityMemoryPath(m.category, m.name)))
  const assigned = new Set()
  for (const m of memories) {
    const base = entityMemoryPath(m.category, m.name)
    if (!assigned.has(base)) { assigned.add(base); continue }
    // Reserve natural paths first, including names that already end in a hash.
    for (let attempt = 0; ; attempt++) {
      const suffix = '-' + hash(attempt ? `${m.key}\0${attempt}` : m.key).slice(0, 10)
      const path = entityMemoryPath(m.category, m.name, suffix)
      if (reserved.has(path)) continue
      m.filenameSuffix = suffix
      reserved.add(path)
      break
    }
  }
}

function planMigration(snapshot, { maxTokens = MAX_TOKENS, count = countMessages } = {}) {
  const entities = new Map(snapshot.entities.map(e => [e.id, e]))
  const relations = new Map(snapshot.relations.map(r => [r.id, r]))
  const covered = new Set(), resources = [], associated = [], remaining = [], projectMemories = []
  const relationData = r => {
    const source = entities.get(r.source), target = entities.get(r.target)
    if (!source || !target) throw new Error(`Legacy relation ${r.id} has a missing endpoint`)
    return { id: r.id, source: identity(source), target: identity(target), relationType: r.relation_type,
      properties: r.properties, confidence: r.confidence, validUntil: r.valid_until, decay: r.decay }
  }
  function group(id, type, data, createdAt, claims) {
    const time = timestamp(createdAt)
    return { id, claims: [...new Set(claims)], messages: [{
      id: SOURCE_PREFIX + hash(id), role: 'user', createdAt: time,
      content: INTRO + '\nSource type: ' + type + '\nRecord time: ' + time + '\n' + JSON.stringify(data),
    }] }
  }
  for (const m of snapshot.memories) {
    resources.push({ id: noteKey(m), claims: [noteKey(m)] })
    const project = legacyProjectKey(m.key)
    if (project) {
      const content = typeof m.content === 'string' && /[^\s\x1c-\x1f\x85]/.test(m.content)
        ? m.content.replace(RESERVED_MARKER, '&lt;') : '(Empty legacy project memory)'
      projectMemories.push({ ...project, key: m.key, memoryType: 'entities', category: project.projectId,
        tag: projectTag(project.projectId), claims: [noteKey(m)], content,
        createdAt: validTimestamp(m.created_at), updatedAt: validTimestamp(m.updated_at) })
      continue
    }
    const a = snapshot.associations[m.key] || { observations: {}, relations: [] }
    const related = [], claims = [noteKey(m)]
    for (const [id, hashes] of Object.entries(a.observations)) {
      const e = entities.get(id)
      if (!e) continue
      const observations = e.observations.filter(o => hashes.includes(observationHash(o)))
      related.push(card(e, observations))
      claims.push(entKey(e), ...observations.map(o => obsKey(e, o)))
    }
    const links = a.relations.map(id => relations.get(id)).filter(Boolean)
    claims.push(...links.map(relKey))
    const g = group(noteKey(m), 'Legacy entry and linked sources', {
      entry: { id: m.id, key: m.key, title: m.title, content: m.content,
        type: m.type, tags: m.tags ? JSON.parse(m.tags) : [], updatedAt: m.updated_at },
      entities: related, relations: links.map(relationData),
    }, m.created_at, claims)
    if (related.length || links.length) { associated.push(g); claims.forEach(c => covered.add(c)) }
    else remaining.push(g)
  }
  for (const e of snapshot.entities) {
    const all = [entKey(e), ...e.observations.map(o => obsKey(e, o))]
    resources.push({ id: entKey(e), claims: [...new Set(all)] })
    const observations = e.observations.filter(o => !covered.has(obsKey(e, o)))
    const claims = all.filter(c => !covered.has(c))
    if (claims.length) remaining.push(group(entKey(e), 'Remaining entity facts', card(e, observations), e.created_at, claims))
  }
  for (const r of snapshot.relations) {
    resources.push({ id: relKey(r), claims: [relKey(r)] })
    if (!covered.has(relKey(r))) remaining.push(group(relKey(r), 'Legacy relation', relationData(r), r.created_at, [relKey(r)]))
  }
  const batches = []
  let batch = { messages: [], claims: [], groups: [], tokens: 0 }
  const flush = () => {
    if (!batch.messages.length) return
    batch.claims = [...new Set(batch.claims)]
    batch.id = hash(JSON.stringify(batch.messages))
    batches.push(batch)
    batch = { messages: [], claims: [], groups: [], tokens: 0 }
  }
  for (const g of [...associated, ...remaining]) {
    const tokens = count(g.messages)
    if (batch.messages.length && batch.tokens + tokens > maxTokens) flush()
    batch.messages.push(...g.messages); batch.claims.push(...g.claims)
    batch.groups.push(g.id); batch.tokens += tokens
    if (batch.tokens >= maxTokens) flush() // oversized indivisible groups travel alone
  }
  flush()
  assignProjectFilenames(projectMemories)
  return { resources, batches, projectMemories, tokenizer: 'o200k_base', maxTokens }
}

module.exports = { planMigration, countMessages, MAX_TOKENS, SOURCE_PREFIX }
