'use strict'

const fs = require('fs')
const path = require('path')
const { createHash, randomUUID } = require('crypto')
const { openSqlite } = require('./sqlite_driver')
const { validateVikingUri } = require('./openviking_uri')
const { eventTimeDecay } = require('./event_time_decay')
const { previewBudget, boundPreviews, allocateBudgets, truncatePreview, withTruncationNotice } = require('./retrieval_budget')

const PRIVACY_VALUES = ['private', 'shared', 'public']
const ORIGIN_RANK = { draft: 1, auto: 2, verified: 3, user_curated: 4 }
const VALID_ORIGINS = new Set(Object.keys(ORIGIN_RANK))
const ID_RE = /^[A-Za-z0-9_.:/#%\p{L}\p{N}-]{1,240}$/u
const VERBOSE_RELATION_TYPE_RE = /[()（）,，;；:：。]/
const MAX_CONCISE_RELATION_TYPE_LEN = 16
const MAX_CORE_MEMORIES = 20
const MAX_BRIEF_CHARS = 2000
const MAX_ALIAS_CHARS = 120
const DEFAULT_L1_MAX_RELATIONS = 20
const DEFAULT_RECALL_BUDGET_CHARS = 2500
const LEGACY_EVIDENCE_TRUNCATION_RE = /\n\.\.\.\[truncated 0*[1-9]\d* chars\]\.\.\.(?=\n)/g
const CJK_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u
const RESERVED_NODE_FIELDS = new Set([
  'id', 'uri', 'key', 'type', 'category', 'label', 'name', 'title', 'brief', 'brief_privacy', 'briefPrivacy',
  'aliases', 'add_aliases', 'addAliases', 'remove_aliases', 'removeAliases',
  'contacts', 'add_contacts', 'addContacts', 'remove_contacts', 'removeContacts',
  'content', 'append_content', 'appendContent', 'summary', 'facets', 'facet_id', 'facetId', 'delete_facets', 'deleteFacets',
  'privacy', 'share_with', 'shareWith', 'sharing_basis', 'sharingBasis', 'sharing_context', 'sharingContext', 'origin',
  'source_ids', 'sourceIds', 'add_source_ids', 'addSourceIds', 'remove_source_ids', 'removeSourceIds',
  'tags', 'project_id', 'projectId', 'source_app_id', 'sourceAppId', 'source_app_name', 'sourceAppName',
  'occurred_at', 'occurredAt', 'core', 'overwrite', 'level', 'relations', 'relation_count', 'relations_truncated',
  'scopes', 'recipient_context', 'evidence', 'memory', 'created_at', 'updated_at',
])

function fail(code, message, status = 400) {
  return Object.assign(new Error(message), { code, status })
}

function sha256(value) {
  return createHash('sha256').update(String(value)).digest('hex')
}

function legacyEvidenceBounds(excerpt) {
  let bounds = null
  let ambiguous = false
  for (const marker of excerpt.matchAll(LEGACY_EVIDENCE_TRUNCATION_RE)) {
    const prefixEnd = marker.index
    const suffixStart = prefixEnd + marker[0].length + 1
    if (prefixEnd === 0 || suffixStart === excerpt.length) continue
    // The old formatter kept equal-length ends, which can themselves contain a literal marker.
    if (prefixEnd === excerpt.length - suffixStart) return { prefixEnd, suffixStart }
    if (bounds) ambiguous = true
    bounds = { prefixEnd, suffixStart }
  }
  return ambiguous ? null : bounds
}

function parseJson(raw, fallback) {
  if (typeof raw !== 'string' || !raw) return fallback
  try { return JSON.parse(raw) } catch { return fallback }
}

function cleanText(value, label, { allowEmpty = false, max = 1000000 } = {}) {
  if (typeof value !== 'string' || (!allowEmpty && !value.trim()) || value.length > max) {
    throw fail('invalid_input', `${label} must be ${allowEmpty ? 'a' : 'a non-empty'} string of at most ${max} characters`)
  }
  return value
}

function validateId(value, label = 'ID') {
  if (typeof value !== 'string' || !value.trim() || !ID_RE.test(value.trim()) || /[\x00-\x1f\x7f\\]/.test(value)) {
    throw fail('invalid_input', `${label} is invalid: ${String(value)}`)
  }
  return value.trim()
}

function normalizeStringArray(value, label) {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) throw fail('invalid_input', `${label} must be an array of strings`)
  const out = []
  for (const item of value) {
    if (typeof item !== 'string' || !item.trim()) throw fail('invalid_input', `${label} entries must be non-empty strings`)
    const trimmed = item.trim()
    if (!out.includes(trimmed)) out.push(trimmed)
  }
  return out
}

function normalizeTags(value) {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.length > 20) throw fail('invalid_query', 'tags must be an array of at most 20 k=v strings')
  const seen = new Set()
  return value.map(tag => {
    if (typeof tag !== 'string' || tag.length > 200 || !/^[^=\s\x00-\x1f]+=[^=\x00-\x1f]+$/.test(tag)) {
      throw fail('invalid_query', 'tags must use non-empty k=v strings')
    }
    const normalized = tag.toLowerCase().trim()
    const eq = normalized.indexOf('=')
    const key = normalized.slice(0, eq)
    const val = normalized.slice(eq + 1).trim()
    if (!val) throw fail('invalid_query', 'tag value must not be blank')
    if (seen.has(key)) throw fail('invalid_query', `duplicate tag key: ${key}`)
    seen.add(key)
    return `${key}=${val}`
  })
}

function normalizeAudience(audience) {
  if (audience === undefined || audience === null) return { mode: 'private_self', recipient_ids: [] }
  if (typeof audience === 'string') {
    try { audience = JSON.parse(audience) } catch {
      throw fail('invalid_audience', 'audience must be an object or JSON-encoded audience')
    }
  }
  if (!audience || typeof audience !== 'object' || Array.isArray(audience)) {
    throw fail('invalid_audience', 'audience must be a JSON object')
  }
  for (const key of Object.keys(audience)) {
    if (!['mode', 'recipient_ids', 'recipient_id', 'recipientIds', 'recipientId'].includes(key)) {
      throw fail('invalid_audience', `Unknown audience field: ${key}`)
    }
  }
  const mode = audience.mode
  if (!['private_self', 'public', 'shared_with'].includes(mode)) {
    throw fail('invalid_audience', "audience.mode must be 'private_self', 'public', or 'shared_with'")
  }
  const rawList = audience.recipient_ids ?? audience.recipientIds
    ?? (audience.recipient_id !== undefined ? [audience.recipient_id]
      : audience.recipientId !== undefined ? [audience.recipientId] : undefined)
  if (mode !== 'shared_with') {
    if (rawList !== undefined && !(Array.isArray(rawList) && rawList.length === 0)) {
      throw fail('invalid_audience', `audience.${mode} does not accept recipient_ids`)
    }
    return { mode, recipient_ids: [] }
  }
  if (!Array.isArray(rawList) || !rawList.length) {
    throw fail('invalid_audience', "audience.mode='shared_with' requires a non-empty recipient_ids array")
  }
  const recipients = normalizeStringArray(rawList, 'audience.recipient_ids')
  return { mode, recipient_ids: recipients }
}

function isVisibleToAudience(record, audience) {
  if (audience.mode === 'private_self') return true
  const privacy = record.privacy || 'private'
  if (privacy === 'public') return true
  if (audience.mode === 'shared_with' && privacy === 'shared') {
    const shareWith = Array.isArray(record.share_with) ? record.share_with : parseJson(record.share_with_json, [])
    if (!shareWith.length) return false
    const allowed = new Set(shareWith)
    const scopeSets = audience._scopeSets
    if (scopeSets instanceof Map) {
      return audience.recipient_ids.every(r => {
        const scopes = scopeSets.get(r)
        if (!scopes) return allowed.has(r)
        for (const s of scopes) {
          if (allowed.has(s)) return true
        }
        return false
      })
    }
    return audience.recipient_ids.every(r => allowed.has(r))
  }
  return false
}

function validateDisclosure(record, label, { requireExplicit = false } = {}) {
  if (record.privacy === undefined) {
    if (requireExplicit) {
      throw fail('invalid_privacy', `${label} must include privacy ('private', 'shared', or 'public')`)
    }
    record.privacy = 'private'
  }
  if (!PRIVACY_VALUES.includes(record.privacy)) {
    throw fail('invalid_privacy', `${label} privacy must be one of ${PRIVACY_VALUES.join(', ')}`)
  }
  const rawShareWith = record.share_with !== undefined ? record.share_with : record.shareWith
  const shareWith = rawShareWith === undefined || rawShareWith === null
    ? []
    : normalizeStringArray(rawShareWith, `${label} share_with`)
  if (Array.isArray(rawShareWith) && new Set(rawShareWith.map(s => String(s).trim())).size !== rawShareWith.length) {
    throw fail('invalid_privacy', `${label} share_with cannot contain duplicate recipient IDs`)
  }
  const rawBasis = record.sharing_basis !== undefined ? record.sharing_basis : record.sharingBasis
  const rawContext = record.sharing_context !== undefined ? record.sharing_context : record.sharingContext
  const sharingBasis = rawBasis === undefined || rawBasis === null ? '' : String(rawBasis)
  const sharingContext = rawContext === undefined || rawContext === null ? '' : String(rawContext)
  if (record.privacy === 'shared') {
    if (!shareWith.length) throw fail('invalid_privacy', `Shared ${label} requires a non-empty share_with array`)
    if (!sharingBasis.trim()) throw fail('invalid_privacy', `Shared ${label} requires a non-empty sharing_basis`)
  } else if (record.privacy === 'public') {
    if (!sharingBasis.trim()) throw fail('invalid_privacy', `Public ${label} requires a non-empty sharing_basis`)
    if (shareWith.length) throw fail('invalid_privacy', `Public ${label} cannot keep non-empty share_with`)
  } else if (shareWith.length) {
    throw fail('invalid_privacy', `Private ${label} cannot keep non-empty share_with`)
  }
  return {
    privacy: record.privacy,
    share_with: shareWith,
    sharing_basis: sharingBasis,
    sharing_context: sharingContext,
  }
}

function tokenizeForFts(text) {
  const s = String(text || '').toLowerCase().normalize('NFKC')
  if (!s.trim()) return ''
  const tokens = []
  const wordMatches = s.match(/[\p{L}\p{N}_:-]+/gu) || []
  for (const word of wordMatches) {
    tokens.push(word)
    if (CJK_RE.test(word)) {
      const chars = [...word].filter(ch => CJK_RE.test(ch))
      for (let i = 0; i < chars.length; i++) {
        tokens.push(chars[i])
        if (i + 1 < chars.length) tokens.push(chars[i] + chars[i + 1])
      }
    }
  }
  return [...new Set(tokens)].join(' ')
}

function cjkBigrams(text) {
  const s = String(text || '').toLowerCase().normalize('NFKC')
  const out = []
  const runs = s.match(/[\p{Script=Han}]+/gu) || []
  for (const run of runs) {
    const chars = [...run]
    if (chars.length === 1) out.push(chars[0])
    else {
      for (let i = 0; i + 1 < chars.length; i++) out.push(chars[i] + chars[i + 1])
    }
  }
  return [...new Set(out)]
}

function ftsMatchExpression(terms, matchMode = 'any', { exactAll = false } = {}) {
  const groups = []
  for (const term of terms) {
    const clean = String(term || '').toLowerCase().normalize('NFKC').trim()
    if (!clean) continue
    const asciiWords = clean.match(/[a-z0-9_.:-]{2,}/g) || []
    const bigrams = cjkBigrams(clean)
    const subTokens = [...new Set([...asciiWords, ...bigrams])]
    if (!subTokens.length) {
      const fallback = tokenizeForFts(clean).split(/\s+/).filter(Boolean)
      if (!fallback.length) continue
      const quoted = fallback.map(tok => `"${tok.replace(/"/g, '""')}"`)
      groups.push(quoted.length === 1 ? quoted[0] : `(${quoted.join(' OR ')})`)
      continue
    }
    const quoted = subTokens.map(tok => `"${tok.replace(/"/g, '""')}"`)
    const joiner = exactAll ? ' AND ' : ' OR '
    groups.push(quoted.length === 1 ? quoted[0] : `(${quoted.join(joiner)})`)
  }
  if (!groups.length) return ''
  return groups.join(matchMode === 'all' && exactAll ? ' AND ' : ' OR ')
}

function validateExplicitBrief(rawBrief) {
  if (typeof rawBrief !== 'string') {
    throw fail('invalid_input', 'brief must be a string')
  }
  const trimmed = rawBrief.trim()
  if (trimmed.length > MAX_BRIEF_CHARS) {
    throw fail('invalid_input', `brief exceeds ${MAX_BRIEF_CHARS} characters`)
  }
  return trimmed
}

function deduplicateAliases(label, explicitAliases = []) {
  const dedupAliases = []
  const seen = new Set([String(label || '').trim().toLowerCase()])
  for (const a of explicitAliases) {
    const clean = String(a || '').trim()
    if (!clean) continue
    if (clean.length > MAX_ALIAS_CHARS) {
      throw fail('invalid_input', `alias exceeds ${MAX_ALIAS_CHARS} characters`)
    }
    const k = clean.toLowerCase()
    if (seen.has(k)) continue
    seen.add(k)
    dedupAliases.push(clean)
  }
  return dedupAliases
}

const CONTACT_PRIVACY_VALUES = ['private', 'public']
const MACHINE_HANDLE_RE = /^(?:wxid_|gh_|ou_|oc_|on_|cli_|@|\+?\d[\d\s\-()]{5,}$|[^@\s]+@[^@\s]+\.[^@\s]+$|.*@(?:chatroom|openim|weclaw)$)/i

function isHumanContactSurfaceName(value) {
  const clean = String(value || '').trim()
  if (!clean || clean.length > 80) return false
  if (MACHINE_HANDLE_RE.test(clean)) return false
  return true
}

function normalizeContactEntry(raw, label = 'contact') {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw fail('invalid_input', `${label} must be a JSON object`)
  }
  const rawChannel = raw.channel ?? raw.platform ?? raw.app
  if (typeof rawChannel !== 'string' || !rawChannel.trim() || rawChannel.trim().length > 64) {
    throw fail('invalid_input', `${label}.channel must be a non-empty string (<= 64 chars)`)
  }
  const channel = rawChannel.trim().toLowerCase()
  const rawAccount = raw.account ?? raw.handle ?? raw.value ?? raw.id
  const account = rawAccount !== undefined && rawAccount !== null ? String(rawAccount).trim() : ''
  if (account.length > 240) throw fail('invalid_input', `${label}.account exceeds 240 characters`)
  const rawName = raw.name ?? raw.display_name ?? raw.displayName ?? raw.remark
  const name = rawName !== undefined && rawName !== null ? String(rawName).trim() : ''
  if (name.length > 200) throw fail('invalid_input', `${label}.name exceeds 200 characters`)
  if (!account && !name) {
    throw fail('invalid_input', `${label} requires a non-empty account or name`)
  }
  if (raw.preferred !== undefined && typeof raw.preferred !== 'boolean') {
    throw fail('invalid_input', `${label}.preferred must be a boolean`)
  }
  const preferred = raw.preferred === true
  const rawPrivacy = raw.privacy === undefined || raw.privacy === null ? 'private' : raw.privacy
  if (!CONTACT_PRIVACY_VALUES.includes(rawPrivacy)) {
    throw fail('invalid_privacy', `${label}.privacy must be 'private' or 'public'`)
  }
  const rawNote = raw.note ?? raw.notes
  const note = rawNote !== undefined && rawNote !== null ? String(rawNote).trim() : ''
  if (note.length > 300) throw fail('invalid_input', `${label}.note exceeds 300 characters`)
  return {
    channel,
    ...(account ? { account } : {}),
    ...(name ? { name } : {}),
    ...(preferred ? { preferred: true } : {}),
    privacy: rawPrivacy,
    ...(note ? { note } : {}),
  }
}

function contactIdentityKey(c) {
  if (c.account) return `${c.channel}\0acc:${c.account.toLowerCase()}`
  return `${c.channel}\0name:${String(c.name || '').toLowerCase()}`
}

function mergeContacts(existingList = [], incomingList = [], { conservativePrivacy = false } = {}) {
  const out = existingList.map(c => ({ ...c }))
  for (const inc of incomingList) {
    const incAcc = inc.account ? inc.account.toLowerCase() : ''
    const incName = inc.name ? inc.name.toLowerCase() : ''
    let idx = -1
    if (incAcc) {
      idx = out.findIndex(c => c.channel === inc.channel && c.account && c.account.toLowerCase() === incAcc)
      if (idx === -1 && incName) {
        idx = out.findIndex(c => c.channel === inc.channel && !c.account && c.name && c.name.toLowerCase() === incName)
      }
    } else if (incName) {
      idx = out.findIndex(c => c.channel === inc.channel && c.name && c.name.toLowerCase() === incName)
    }
    if (idx === -1) {
      out.push({ ...inc })
    } else {
      const prev = out[idx]
      const nextPrivacy = conservativePrivacy
        ? (prev.privacy === 'public' && inc.privacy === 'public' ? 'public' : 'private')
        : (inc.privacy || prev.privacy || 'private')
      const nextAccount = inc.account || prev.account || ''
      const nextName = inc.name || prev.name || ''
      const nextNote = inc.note || prev.note || ''
      const nextPreferred = Boolean(prev.preferred || inc.preferred)
      out[idx] = {
        channel: prev.channel,
        ...(nextAccount ? { account: nextAccount } : {}),
        ...(nextName ? { name: nextName } : {}),
        ...(nextPreferred ? { preferred: true } : {}),
        privacy: nextPrivacy,
        ...(nextNote ? { note: nextNote } : {}),
      }
    }
  }
  return out
}

function normalizeContacts(rawList, label = 'contacts') {
  if (rawList === undefined || rawList === null) return []
  if (!Array.isArray(rawList)) throw fail('invalid_input', `${label} must be an array`)
  if (rawList.length > 50) throw fail('invalid_input', `${label} supports at most 50 entries per node`)
  const parsed = rawList.map((entry, idx) => normalizeContactEntry(entry, `${label}[${idx}]`))
  return mergeContacts([], parsed)
}

function removeContacts(existingList = [], removeSpecs = [], label = 'remove_contacts') {
  if (!Array.isArray(removeSpecs)) throw fail('invalid_input', `${label} must be an array`)
  if (!removeSpecs.length) return existingList
  const matchers = removeSpecs.map((spec, idx) => {
    if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
      throw fail('invalid_input', `${label}[${idx}] must be an object`)
    }
    const ch = typeof spec.channel === 'string' ? spec.channel.trim().toLowerCase() : ''
    const acc = spec.account !== undefined && spec.account !== null ? String(spec.account).trim().toLowerCase() : ''
    const name = spec.name !== undefined && spec.name !== null ? String(spec.name).trim().toLowerCase() : ''
    if (!ch && !acc && !name) throw fail('invalid_input', `${label}[${idx}] requires channel, account, or name`)
    return { ch, acc, name }
  })
  return existingList.filter(c => !matchers.some(m => {
    if (m.ch && c.channel !== m.ch) return false
    if (m.acc && String(c.account || '').toLowerCase() !== m.acc) return false
    if (m.name && String(c.name || '').toLowerCase() !== m.name) return false
    return true
  }))
}

function visibleContactsForAudience(contacts, audience) {
  if (!Array.isArray(contacts) || !contacts.length) return []
  if (audience.mode === 'private_self') return contacts
  return contacts.filter(c => c.privacy === 'public')
}

function formatContactsSignpost(contacts, maxItems = 4) {
  if (!Array.isArray(contacts) || !contacts.length) return ''
  const ordered = [...contacts].sort((a, b) => Number(Boolean(b.preferred)) - Number(Boolean(a.preferred)))
  const parts = []
  for (const c of ordered.slice(0, maxItems)) {
    const labelPart = c.name && c.account && c.name.toLowerCase() !== c.account.toLowerCase()
      ? `${c.name}(${c.account})`
      : (c.name || c.account)
    const suffix = c.preferred ? '[preferred]' : ''
    parts.push(`${c.channel}:${labelPart}${suffix}`)
  }
  const joined = parts.join(' / ')
  return joined.length <= 240 ? joined : joined.slice(0, 239) + '…'
}

function firstSentence(text, maxChars = 120) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim()
  if (!clean) return ''
  const cut = clean.split(/(?:(?<=[。！？!?\n])|(?<![0-9])\.(?![0-9]))\s*/)[0] || clean
  return cut.length <= maxChars ? cut : cut.slice(0, maxChars - 1).trimEnd() + '…'
}

function vectorToBlob(vec) {
  if (!vec) return null
  const f32 = vec instanceof Float32Array ? vec : Float32Array.from(vec)
  return Buffer.from(f32.buffer, f32.byteOffset, f32.byteLength)
}

function cosineWithBlob(queryVec, blob) {
  if (!queryVec || !blob || blob.byteLength !== queryVec.length * 4) return null
  const aligned = (blob.byteOffset % 4 === 0)
    ? blob
    : Buffer.from(blob.subarray(0, queryVec.length * 4))
  const doc = new Float32Array(aligned.buffer, aligned.byteOffset, queryVec.length)
  let dot = 0
  let qNorm = 0
  let dNorm = 0
  for (let i = 0; i < queryVec.length; i++) {
    const q = queryVec[i]
    const d = doc[i]
    dot += q * d
    qNorm += q * q
    dNorm += d * d
  }
  const denom = Math.sqrt(qNorm) * Math.sqrt(dNorm)
  return denom > 0 ? dot / denom : 0
}

function parseTimeBound(value, key, nowMs) {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || value.length > 64) {
    throw fail('invalid_query', `${key} must be an ISO date/time or relative duration such as 7d`)
  }
  const relative = /^(\d+)([smhdw])$/.exec(value)
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(value)
  if (!relative && !dateOnly && !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) {
    throw fail('invalid_query', `${key} must include a timezone, or use YYYY-MM-DD or 7d`)
  }
  const ms = relative
    ? nowMs - Number(relative[1]) * { s: 1000, m: 60000, h: 3600000, d: 86400000, w: 604800000 }[relative[2]]
    : Date.parse(value + (dateOnly ? (key === 'until' ? 'T23:59:59.999Z' : 'T00:00:00Z') : ''))
  if (!Number.isFinite(ms) || (!relative && dateOnly && new Date(ms).toISOString().slice(0, 10) !== value.slice(0, 10))) {
    throw fail('invalid_query', `invalid ${key}`)
  }
  return ms
}

function durationMs(spec) {
  if (!spec) return null
  if (spec === '0') return 0
  const m = /^(\d+)([mhd])$/.exec(spec)
  if (!m) return null
  return Number(m[1]) * { m: 60000, h: 3600000, d: 86400000 }[m[2]]
}

function decayFactor(recordTimeIso, protectionSpec, nowMs) {
  const protectMs = durationMs(protectionSpec)
  if (protectMs === null) return 1
  const ts = Date.parse(recordTimeIso || '')
  if (!Number.isFinite(ts)) return 1
  const ageMs = Math.max(0, nowMs - ts)
  if (ageMs <= protectMs) return 1
  const extraDays = (ageMs - protectMs) / 86400000
  // Smooth 90-day half-life after protection window expires.
  return Math.pow(0.5, extraDays / 90)
}

class PersonalMemoryStore {
  constructor({ dataDir, user = 'default', actorPeer = 'violoop', embedder = null } = {}) {
    if (!dataDir) throw new Error('PersonalMemoryStore requires dataDir')
    this.dataDir = path.resolve(dataDir)
    this.user = user
    this.actorPeer = actorPeer
    this.embedder = embedder
    fs.mkdirSync(this.dataDir, { recursive: true, mode: 0o700 })
    this.dbPath = path.join(this.dataDir, 'personal-memory.db')
    this.db = openSqlite(this.dbPath)
    try { fs.chmodSync(this.dbPath, 0o600) } catch { /* Windows pipe hosts */ }
    this._initSchema()
    this.closed = false
  }

  _initSchema() {
    this.db.pragma('busy_timeout = 5000')
    this.db.pragma('trusted_schema = OFF')
    this.db.pragma('journal_mode = WAL')
    this.db.pragma('foreign_keys = ON')
    this.db.pragma('synchronous = NORMAL')
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS nodes (
        id TEXT PRIMARY KEY,
        uri TEXT NOT NULL UNIQUE,
        type TEXT NOT NULL,
        category TEXT NOT NULL DEFAULT '',
        label TEXT NOT NULL,
        brief TEXT NOT NULL DEFAULT '',
        brief_privacy TEXT NOT NULL DEFAULT 'private',
        aliases_json TEXT NOT NULL DEFAULT '[]',
        contacts_json TEXT NOT NULL DEFAULT '[]',
        core INTEGER NOT NULL DEFAULT 0,
        project_id TEXT,
        source_app_id TEXT,
        source_app_name TEXT,
        tags_json TEXT NOT NULL DEFAULT '[]',
        extra_json TEXT NOT NULL DEFAULT '{}',
        occurred_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_nodes_type ON nodes(type);
      CREATE INDEX IF NOT EXISTS idx_nodes_core ON nodes(core);
      CREATE INDEX IF NOT EXISTS idx_nodes_project ON nodes(project_id);
      CREATE INDEX IF NOT EXISTS idx_nodes_app ON nodes(source_app_id, updated_at DESC);

      CREATE TABLE IF NOT EXISTS node_facets (
        node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
        facet_id TEXT NOT NULL,
        summary TEXT NOT NULL,
        content TEXT NOT NULL,
        privacy TEXT NOT NULL,
        share_with_json TEXT NOT NULL DEFAULT '[]',
        sharing_basis TEXT NOT NULL DEFAULT '',
        sharing_context TEXT NOT NULL DEFAULT '',
        origin TEXT NOT NULL DEFAULT 'auto',
        source_ids_json TEXT NOT NULL DEFAULT '[]',
        embedding BLOB,
        embedding_dim INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (node_id, facet_id)
      );

      CREATE TABLE IF NOT EXISTS relations (
        id TEXT PRIMARY KEY,
        source TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
        target TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
        type TEXT NOT NULL,
        content TEXT NOT NULL DEFAULT '',
        weight REAL NOT NULL DEFAULT 1.0,
        circle_member INTEGER NOT NULL DEFAULT 0,
        privacy TEXT NOT NULL,
        share_with_json TEXT NOT NULL DEFAULT '[]',
        sharing_basis TEXT NOT NULL DEFAULT '',
        sharing_context TEXT NOT NULL DEFAULT '',
        origin TEXT NOT NULL DEFAULT 'auto',
        source_ids_json TEXT NOT NULL DEFAULT '[]',
        extra_json TEXT NOT NULL DEFAULT '{}',
        embedding BLOB,
        embedding_dim INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_relations_source ON relations(source);
      CREATE INDEX IF NOT EXISTS idx_relations_target ON relations(target);
      CREATE INDEX IF NOT EXISTS idx_relations_type ON relations(type);

      CREATE TABLE IF NOT EXISTS evidence_sources (
        source_id TEXT PRIMARY KEY,
        channel TEXT NOT NULL DEFAULT 'unknown',
        locator TEXT NOT NULL DEFAULT '',
        speaker TEXT NOT NULL DEFAULT '',
        recorded_at TEXT,
        excerpt TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS revisions (
        revision INTEGER PRIMARY KEY,
        time TEXT NOT NULL,
        reason TEXT NOT NULL,
        origin TEXT NOT NULL,
        operations_json TEXT NOT NULL,
        cited_source_ids_json TEXT NOT NULL,
        changed_node_ids_json TEXT NOT NULL,
        changed_relation_ids_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS persona_versions (
        version INTEGER PRIMARY KEY AUTOINCREMENT,
        content TEXT NOT NULL,
        behavior_json TEXT,
        expression_json TEXT,
        manifest_json TEXT,
        origin TEXT NOT NULL DEFAULT 'verified',
        reason TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL
      );

      CREATE VIRTUAL TABLE IF NOT EXISTS search_fts USING fts5(
        doc_key UNINDEXED,
        kind UNINDEXED,
        owner_id UNINDEXED,
        sub_id UNINDEXED,
        title_tokens,
        body_tokens,
        endpoint_tokens,
        tokenize = 'unicode61'
      );
    `)
    const relCols = this.db.prepare('PRAGMA table_info(relations)').all()
    if (!relCols.some(c => c.name === 'circle_member')) {
      this.db.exec('ALTER TABLE relations ADD COLUMN circle_member INTEGER NOT NULL DEFAULT 0')
    }
    this.db.exec('CREATE INDEX IF NOT EXISTS idx_relations_circle_member ON relations(circle_member) WHERE circle_member = 1')

    const nodeCols = this.db.prepare('PRAGMA table_info(nodes)').all()
    if (!nodeCols.some(c => c.name === 'contacts_json')) {
      this.db.exec("ALTER TABLE nodes ADD COLUMN contacts_json TEXT NOT NULL DEFAULT '[]'")
    }

    const rev = this.db.prepare("SELECT value FROM meta WHERE key = 'revision'").get()
    if (!rev) {
      this.db.prepare("INSERT INTO meta (key, value) VALUES ('revision', '0')").run()
    }
    const embVer = this.db.prepare("SELECT value FROM meta WHERE key = 'embedding_format_version'").get()
    if (!embVer || embVer.value !== '2') {
      this.db.exec(`
        UPDATE node_facets SET embedding = NULL, embedding_dim = 0;
        UPDATE relations SET embedding = NULL, embedding_dim = 0;
        INSERT INTO meta (key, value) VALUES ('embedding_format_version', '2')
          ON CONFLICT(key) DO UPDATE SET value = '2';
      `)
    }
  }

  getRevision() {
    const row = this.db.prepare("SELECT value FROM meta WHERE key = 'revision'").get()
    return row ? Number(row.value) : 0
  }

  getWorkingMemoryIngestResult(ingestId) {
    const rows = this.db.prepare(`
      SELECT revision, changed_node_ids_json, changed_relation_ids_json FROM revisions
      WHERE json_extract(operations_json, '$.working_memory_ingest_id') = ? ORDER BY revision
    `).all(ingestId)
    if (!rows.length) return null
    return {
      revision: rows.at(-1).revision,
      changed_node_ids: [...new Set(rows.flatMap(row => parseJson(row.changed_node_ids_json, [])))],
      changed_relation_ids: [...new Set(rows.flatMap(row => parseJson(row.changed_relation_ids_json, [])))],
    }
  }

  canonicalUri(value) {
    validateVikingUri(value)
    const stripped = value === 'viking://' ? value : value.replace(/\/(\.abstract|\.overview)\.md$/, '').replace(/\/$/, '')
    return stripped.replace(/^viking:\/\/~\//, `viking://user/${this.user}/`)
  }

  defaultUriForNode(type, id) {
    const safeType = String(type || 'entities').replace(/[^A-Za-z0-9_.-]/g, '_').toLowerCase() || 'entities'
    const slug = String(id).replace(/[/\\\x00-\x1f\x7f]/g, '_')
    return `viking://user/${this.user}/memories/${safeType}/${slug}.md`
  }

  parseCompatibilityUri(rawUri) {
    const canonical = this.canonicalUri(rawUri)
    const userRoot = `viking://user/${this.user}/`
    const peerRoot = `viking://user/${this.user}/peers/${this.actorPeer}/`
    let tail = null
    if (canonical.startsWith(peerRoot)) tail = canonical.slice(peerRoot.length)
    else if (canonical.startsWith(userRoot)) tail = canonical.slice(userRoot.length)
    else throw fail('invalid_query', 'URI is outside current user memory namespace')
    const parts = tail.split('/').filter(Boolean)
    if (parts[0] !== 'memories') return { canonical, isMemoryRoot: false, parts }
    return { canonical, isMemoryRoot: true, parts: parts.slice(1) }
  }

  resolveNodeRow(keyOrId) {
    if (typeof keyOrId !== 'string' || !keyOrId.trim()) return null
    const trimmed = keyOrId.trim()
    if (trimmed.startsWith('viking://')) {
      const canonical = this.canonicalUri(trimmed)
      return this.db.prepare('SELECT * FROM nodes WHERE uri = ?').get(canonical) || null
    }
    return this.db.prepare('SELECT * FROM nodes WHERE id = ? OR uri = ?').get(trimmed, trimmed) || null
  }

  _reindexNodeFts(nodeId, { endpointsChanged = true, inserting = false } = {}) {
    if (!inserting) this.db.prepare("DELETE FROM search_fts WHERE kind = 'facet' AND owner_id = ?").run(nodeId)
    const node = this.db.prepare('SELECT * FROM nodes WHERE id = ?').get(nodeId)
    if (!node) return
    const facets = this.db.prepare('SELECT * FROM node_facets WHERE node_id = ?').all(nodeId)
    const aliases = parseJson(node.aliases_json, [])
    const publicTitleTokens = tokenizeForFts([node.id, node.label, node.type, node.category].filter(Boolean).join(' '))
    const privateTitleTokens = tokenizeForFts([node.id, node.label, node.type, node.category, ...aliases].filter(Boolean).join(' '))
    const insert = this.db.prepare(
      'INSERT INTO search_fts (doc_key, kind, owner_id, sub_id, title_tokens, body_tokens, endpoint_tokens) VALUES (?, ?, ?, ?, ?, ?, ?)'
    )
    for (const facet of facets) {
      const includeBrief = facet.privacy === 'private' || node.brief_privacy === 'public'
      const titleTokens = facet.privacy === 'private' ? privateTitleTokens : publicTitleTokens
      const bodyTokens = tokenizeForFts([includeBrief ? node.brief : '', facet.summary, facet.content].filter(Boolean).join(' '))
      insert.run(`facet:${nodeId}:${facet.facet_id}`, 'facet', nodeId, facet.facet_id, titleTokens, bodyTokens, '')
    }
    // Endpoint label changes also affect incident relations' endpoint_tokens.
    if (endpointsChanged) {
      const rels = this.db.prepare('SELECT id FROM relations WHERE source = ? OR target = ?').all(nodeId, nodeId)
      for (const r of rels) this._reindexRelationFts(r.id)
    }
  }

  _reindexRelationFts(relationId, inserting = false) {
    if (!inserting) this.db.prepare("DELETE FROM search_fts WHERE kind = 'relation' AND owner_id = ?").run(relationId)
    const rel = this.db.prepare('SELECT * FROM relations WHERE id = ?').get(relationId)
    if (!rel) return
    const src = this.db.prepare('SELECT label FROM nodes WHERE id = ?').get(rel.source)
    const dst = this.db.prepare('SELECT label FROM nodes WHERE id = ?').get(rel.target)
    const titleTokens = tokenizeForFts(`${rel.id} ${rel.type}`)
    const bodyTokens = tokenizeForFts(rel.content || '')
    const endpointTokens = tokenizeForFts([src?.label || rel.source, dst?.label || rel.target].join(' '))
    this.db.prepare(
      'INSERT INTO search_fts (doc_key, kind, owner_id, sub_id, title_tokens, body_tokens, endpoint_tokens) VALUES (?, ?, ?, ?, ?, ?, ?)'
    ).run(`relation:${rel.id}`, 'relation', rel.id, '', titleTokens, bodyTokens, endpointTokens)
  }

  hasEvidenceSource(sourceId) {
    return !!this.db.prepare('SELECT 1 FROM evidence_sources WHERE source_id = ?').get(sourceId)
  }

  registerEvidenceBatch(evidenceList = [], now = new Date().toISOString()) {
    if (!Array.isArray(evidenceList) || !evidenceList.length) return []
    const selectExisting = this.db.prepare('SELECT content_hash, excerpt FROM evidence_sources WHERE source_id = ?')
    const insertNew = this.db.prepare(`
      INSERT INTO evidence_sources (source_id, channel, locator, speaker, recorded_at, excerpt, content_hash, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `)
    const fillMissingMeta = this.db.prepare(`
      UPDATE evidence_sources SET
        channel = CASE WHEN channel = 'unknown' AND ? != 'unknown' THEN ? ELSE channel END,
        locator = CASE WHEN locator = '' AND ? != '' THEN ? ELSE locator END,
        speaker = CASE WHEN speaker = '' AND ? != '' THEN ? ELSE speaker END,
        recorded_at = COALESCE(recorded_at, ?)
      WHERE source_id = ?
    `)
    const ids = []
    const conflicts = []
    for (const item of evidenceList) {
      if (!item || typeof item !== 'object') throw fail('invalid_input', 'evidence item must be an object')
      const sourceId = validateId(item.source_id || item.sourceId || item.id, 'evidence source_id')
      const excerpt = cleanText(item.excerpt ?? item.content ?? '', `evidence ${sourceId} excerpt`)
      const channel = typeof item.channel === 'string' && item.channel.trim() ? item.channel.trim() : 'unknown'
      const locator = typeof item.locator === 'string' ? item.locator : ''
      const speaker = typeof item.speaker === 'string' ? item.speaker : ''
      const rawRecordedAt = item.recorded_at ?? item.recordedAt
      const recordedAt = typeof rawRecordedAt === 'string' && rawRecordedAt.trim() ? rawRecordedAt.trim() : null
      const computedHash = 'sha256:' + sha256(excerpt)
      const rawHash = item.content_hash ?? item.contentHash
      if (rawHash && rawHash !== computedHash) {
        throw fail('invalid_input', `Evidence ${sourceId} content_hash does not match excerpt`)
      }
      const existing = selectExisting.get(sourceId)
      if (existing) {
        if (existing.content_hash !== computedHash) {
          const bounds = excerpt.length > existing.excerpt.length ? legacyEvidenceBounds(existing.excerpt) : null
          if (!bounds || !excerpt.startsWith(existing.excerpt.slice(0, bounds.prefixEnd)) ||
              !excerpt.endsWith(existing.excerpt.slice(bounds.suffixStart))) {
            conflicts.push({
              source_id: sourceId,
              existing_hash: existing.content_hash,
              incoming_hash: computedHash,
              existing_length: existing.excerpt.length,
              incoming_length: excerpt.length,
              existing_preview: existing.excerpt.slice(0, 120),
              incoming_preview: excerpt.slice(0, 120),
            })
            continue
          }
          if (!conflicts.length) {
            this.db.prepare('UPDATE evidence_sources SET excerpt = ?, content_hash = ? WHERE source_id = ?')
              .run(excerpt, computedHash, sourceId)
          }
        }
        if (!conflicts.length) {
          fillMissingMeta.run(channel, channel, locator, locator, speaker, speaker, recordedAt, sourceId)
        }
      } else if (!conflicts.length) {
        insertNew.run(sourceId, channel, locator, speaker, recordedAt, excerpt, computedHash, now)
      }
      ids.push(sourceId)
    }
    if (conflicts.length) {
      const first = conflicts[0]
      const extra = conflicts.length > 1
        ? ` (${conflicts.length} conflicting source_id(s) in batch: ${conflicts.slice(0, 5).map(c => c.source_id).join(', ')})`
        : ''
      const err = fail(
        'evidence_conflict',
        `Evidence source_id "${first.source_id}" already exists with different verbatim content; L3 evidence is immutable${extra}`,
        409,
      )
      err.conflict_count = conflicts.length
      err.conflicts = conflicts.slice(0, 50)
      throw err
    }
    return ids
  }

  _normalizeNodeInput(raw, { defaultOrigin = 'auto', requirePrivacy = true } = {}) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw fail('invalid_input', 'Node must be an object')
    const id = validateId(raw.id, 'Node ID')
    const type = cleanText(raw.type, `Node ${id} type`, { max: 120 }).trim()
    const label = cleanText(raw.label ?? raw.name, `Node ${id} label`, { max: 240 }).trim()
    const uri = raw.uri ? this.canonicalUri(raw.uri) : this.defaultUriForNode(type, id)
    const category = typeof raw.category === 'string' ? raw.category.trim() : ''
    const explicitAliases = normalizeStringArray(raw.aliases, `Node ${id} aliases`)
    const contacts = normalizeContacts(raw.contacts, `Node ${id} contacts`)
    const origin = raw.origin || defaultOrigin
    if (!VALID_ORIGINS.has(origin)) throw fail('invalid_input', `Invalid origin: ${origin}`)
    const aliases = deduplicateAliases(label, explicitAliases)
    const tags = normalizeTags(raw.tags) || []
    const projectTag = tags.find(t => t.startsWith('project_id='))
    const rawProjectId = raw.project_id ?? raw.projectId
    const projectId = rawProjectId || (projectTag ? projectTag.slice('project_id='.length) : null)
    const rawOccurredAt = raw.occurred_at ?? raw.occurredAt
    const occurredAt = typeof rawOccurredAt === 'string' && rawOccurredAt.trim() ? rawOccurredAt.trim() : null

    let facetsInput = raw.facets
    if (facetsInput !== undefined && (!Array.isArray(facetsInput) || !facetsInput.length)) {
      throw fail('invalid_input', `Node ${id} facets must be a non-empty array when provided`)
    }
    if (!facetsInput) {
      const content = raw.content !== undefined ? cleanText(raw.content, `Node ${id} content`, { allowEmpty: true }) : label
      const summary = typeof raw.summary === 'string' && raw.summary.trim() ? raw.summary.trim() : firstSentence(content || label, 160)
      const sourceIds = normalizeStringArray(raw.source_ids ?? raw.sourceIds ?? [], `Node ${id} source_ids`)
      const disc = validateDisclosure(raw, `Node ${id}`, { requireExplicit: requirePrivacy })
      facetsInput = [{
        facet_id: 'main',
        summary: summary || label,
        content: content || summary || label,
        ...disc,
        origin,
        source_ids: sourceIds,
      }]
    } else {
      facetsInput = facetsInput.map((f, idx) => {
        if (!f || typeof f !== 'object' || Array.isArray(f)) throw fail('invalid_input', `Node ${id} facet[${idx}] must be an object`)
        const facetId = validateId(f.facet_id || f.facetId || f.id || `facet_${idx + 1}`, `Node ${id} facet_id`)
        const rawContent = f.content !== undefined ? cleanText(f.content, `Node ${id} facet ${facetId} content`, { allowEmpty: true }) : ''
        const rawSummary = f.summary !== undefined ? cleanText(f.summary, `Node ${id} facet ${facetId} summary`, { allowEmpty: true, max: 2000 }) : ''
        const content = rawContent || rawSummary
        if (!content.trim()) throw fail('invalid_input', `Node ${id} facet ${facetId} requires summary or content`)
        const summary = rawSummary.trim() ? rawSummary.trim() : firstSentence(content, 160)
        const facetOrigin = f.origin || origin
        if (!VALID_ORIGINS.has(facetOrigin)) throw fail('invalid_input', `Invalid facet origin: ${facetOrigin}`)
        const sourceIds = normalizeStringArray(f.source_ids ?? f.sourceIds ?? raw.source_ids ?? raw.sourceIds ?? [], `Node ${id} facet ${facetId} source_ids`)
        const disc = validateDisclosure(f, `Node ${id}#${facetId}`, { requireExplicit: requirePrivacy })
        return { facet_id: facetId, summary, content, ...disc, origin: facetOrigin, source_ids: sourceIds }
      })
    }

    const seenFacetIds = new Set()
    for (const f of facetsInput) {
      if (seenFacetIds.has(f.facet_id)) throw fail('invalid_input', `Duplicate facet_id ${f.facet_id} on node ${id}`)
      seenFacetIds.add(f.facet_id)
    }

    const hasPublicFacet = facetsInput.some(f => f.privacy === 'public')
    const allPublicFacets = facetsInput.every(f => f.privacy === 'public')
    const publicFacet = facetsInput.find(f => f.privacy === 'public')
    const explicitBrief = (raw.brief !== undefined && raw.brief !== null)
      ? validateExplicitBrief(raw.brief)
      : ''
    const hasExplicitBrief = Boolean(explicitBrief)
    const brief = hasExplicitBrief
      ? explicitBrief
      : firstSentence((publicFacet || facetsInput[0]).summary, 120)
    const rawBriefPriv = raw.brief_privacy ?? raw.briefPrivacy
    if (rawBriefPriv !== undefined && !['private', 'public'].includes(rawBriefPriv)) {
      throw fail('invalid_privacy', `Node ${id} brief_privacy must be 'private' or 'public'`)
    }
    const briefPrivacy = !hasPublicFacet
      ? 'private'
      : rawBriefPriv
        ? rawBriefPriv
        : (hasExplicitBrief ? (allPublicFacets ? 'public' : 'private') : 'public')

    const extra = {}
    for (const [k, v] of Object.entries(raw)) {
      if (!RESERVED_NODE_FIELDS.has(k) && v !== undefined) extra[k] = v
    }

    return {
      id, uri, type, category, label, brief, briefPrivacy, aliases, contacts,
      core: raw.core === true ? 1 : 0,
      projectId,
      sourceAppId: raw.source_app_id ?? raw.sourceAppId ?? null,
      sourceAppName: raw.source_app_name ?? raw.sourceAppName ?? null,
      tags,
      extra,
      occurredAt,
      facets: facetsInput,
    }
  }

  _resolveCircleMemberFlag(obj, label, fallback = false) {
    for (const key of ['circle_member', 'circleMember', 'grants_membership', 'grantsMembership']) {
      if (Object.hasOwn(obj, key) && obj[key] !== undefined) {
        if (typeof obj[key] !== 'boolean') {
          throw fail('invalid_input', `${label} ${key} must be a boolean`)
        }
        return obj[key]
      }
    }
    return fallback
  }

  _normalizeRelationInput(raw, { defaultOrigin = 'auto', requirePrivacy = true } = {}) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw fail('invalid_input', 'Relation must be an object')
    const id = validateId(raw.id, 'Relation ID')
    const source = validateId(raw.source, `Relation ${id} source`)
    const target = validateId(raw.target, `Relation ${id} target`)
    const type = cleanText(raw.type || raw.relationType, `Relation ${id} type`, { max: 120 }).trim()
    const content = raw.content !== undefined
      ? cleanText(raw.content, `Relation ${id} content`, { allowEmpty: true })
      : (typeof raw.description === 'string' ? raw.description : '')
    const weight = raw.weight === undefined ? 1.0 : Number(raw.weight)
    if (!Number.isFinite(weight)) throw fail('invalid_input', `Relation ${id} weight must be finite`)
    const circleMember = this._resolveCircleMemberFlag(raw, `Relation ${id}`, false)
    const origin = raw.origin || defaultOrigin
    if (!VALID_ORIGINS.has(origin)) throw fail('invalid_input', `Invalid relation origin: ${origin}`)
    const sourceIds = normalizeStringArray(raw.source_ids ?? raw.sourceIds ?? [], `Relation ${id} source_ids`)
    const disc = validateDisclosure(raw, `Relation ${id}`, { requireExplicit: requirePrivacy })
    const reserved = new Set([
      'id', 'source', 'target', 'type', 'relationType', 'content', 'description', 'weight',
      'circle_member', 'circleMember', 'grants_membership', 'grantsMembership',
      'privacy', 'share_with', 'shareWith', 'sharing_basis', 'sharingBasis', 'sharing_context', 'sharingContext', 'origin', 'source_ids', 'sourceIds',
    ])
    const extra = {}
    for (const [k, v] of Object.entries(raw)) {
      if (!reserved.has(k) && v !== undefined) extra[k] = v
    }
    return { id, source, target, type, content, weight, circle_member: circleMember ? 1 : 0, ...disc, origin, source_ids: sourceIds, extra }
  }

  _suggestNodesForEndpoint(missingId) {
    const raw = String(missingId || '').toLowerCase().trim()
    const slugTail = raw.includes(':') ? raw.split(':').slice(1).join(':') : raw
    const all = this.db.prepare('SELECT id, type, label, aliases_json FROM nodes').all()
    const hits = []
    for (const n of all) {
      const idLow = n.id.toLowerCase()
      const labelLow = n.label.toLowerCase()
      const aliasesLow = parseJson(n.aliases_json, []).map(a => a.toLowerCase())
      if (
        (slugTail && (idLow.endsWith(':' + slugTail) || labelLow.includes(slugTail) || aliasesLow.some(a => a.includes(slugTail)))) ||
        ((raw === 'person:self' || raw === 'self' || raw === 'user') && n.type === 'person')
      ) {
        hits.push(`${n.id} ("${n.label}")`)
      }
      if (hits.length >= 4) break
    }
    return hits
  }

  _assertNoContactConflicts(touchedNodeIds) {
    if (!touchedNodeIds || !touchedNodeIds.size) return
    const allNodes = this.db.prepare("SELECT id, label, contacts_json FROM nodes WHERE contacts_json != '[]'").all()
    const ownersByKey = new Map()
    for (const row of allNodes) {
      const contacts = parseJson(row.contacts_json, [])
      for (const c of contacts) {
        if (!c || !c.channel || !c.account) continue
        const key = `${String(c.channel).toLowerCase()}\0${String(c.account).toLowerCase()}`
        const prev = ownersByKey.get(key)
        if (!prev) {
          ownersByKey.set(key, { id: row.id, label: row.label, channel: c.channel, account: c.account })
        } else if (prev.id !== row.id && (touchedNodeIds.has(row.id) || touchedNodeIds.has(prev.id))) {
          throw fail(
            'contact_conflict',
            `Contact account (${c.channel}: ${c.account}) is already bound to both "${prev.id}" ("${prev.label}") and "${row.id}" ("${row.label}"). Use patch_nodes on the existing node or merge_nodes to unify duplicate nodes.`,
            409
          )
        }
      }
    }
  }

  _mergeNodeInto(rawFrom, rawInto, { now, changedNodeIds, changedRelationIds, citedSourceIds }) {
    const fromRow = this.resolveNodeRow(rawFrom)
    if (!fromRow) throw fail('unknown_memory_id', `Cannot merge unknown source node: ${rawFrom}`, 404)
    const intoRow = this.resolveNodeRow(rawInto)
    if (!intoRow) throw fail('unknown_memory_id', `Cannot merge into unknown target node: ${rawInto}`, 404)
    if (fromRow.id === intoRow.id) {
      throw fail('invalid_input', `Cannot merge node "${fromRow.id}" into itself`)
    }

    const fromAliases = parseJson(fromRow.aliases_json, [])
    const intoAliases = parseJson(intoRow.aliases_json, [])
    // Node labels may be up to 240 chars while aliases cap at MAX_ALIAS_CHARS (120);
    // only demote fromRow.label into aliases when it fits within the alias limit.
    const mergedAliases = deduplicateAliases(intoRow.label, [
      ...intoAliases,
      ...(String(fromRow.label || '').trim().length <= MAX_ALIAS_CHARS ? [fromRow.label] : []),
      ...fromAliases,
    ])

    const fromContacts = parseJson(fromRow.contacts_json, [])
    const intoContacts = parseJson(intoRow.contacts_json, [])
    const mergedContacts = mergeContacts(intoContacts, fromContacts, { conservativePrivacy: true })

    const intoTags = parseJson(intoRow.tags_json, [])
    const fromTags = parseJson(fromRow.tags_json, [])
    const seenTagKeys = new Set(intoTags.map(t => t.slice(0, t.indexOf('='))))
    const mergedTags = [...intoTags]
    for (const tag of fromTags) {
      const key = tag.slice(0, tag.indexOf('='))
      if (!seenTagKeys.has(key)) {
        seenTagKeys.add(key)
        mergedTags.push(tag)
      }
    }
    const mergedExtra = { ...parseJson(fromRow.extra_json, {}), ...parseJson(intoRow.extra_json, {}) }
    const mergedCore = Math.max(Number(intoRow.core || 0), Number(fromRow.core || 0))

    // 1. Merge facets from `fromRow` into `intoRow` without losing facts or widening privacy.
    const fromFacets = this.db.prepare('SELECT * FROM node_facets WHERE node_id = ? ORDER BY facet_id').all(fromRow.id)
    const intoFacetsList = this.db.prepare('SELECT * FROM node_facets WHERE node_id = ? ORDER BY facet_id').all(intoRow.id)
    const intoFacetMap = new Map(intoFacetsList.map(f => [f.facet_id, f]))
    const fromSlug = fromRow.id.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 32) || 'node'

    for (const ff of fromFacets) {
      const fSources = parseJson(ff.source_ids_json, [])
      for (const sid of fSources) citedSourceIds.add(sid)
      const existing = intoFacetMap.get(ff.facet_id)
      if (!existing) {
        this.db.prepare(`
          INSERT INTO node_facets (
            node_id, facet_id, summary, content, privacy, share_with_json, sharing_basis, sharing_context,
            origin, source_ids_json, embedding, embedding_dim, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, ?, ?)
        `).run(
          intoRow.id, ff.facet_id, ff.summary, ff.content, ff.privacy, ff.share_with_json,
          ff.sharing_basis, ff.sharing_context, ff.origin, ff.source_ids_json, ff.created_at || now, now
        )
        intoFacetMap.set(ff.facet_id, { ...ff, node_id: intoRow.id })
        continue
      }
      if (existing.content.trim() === ff.content.trim() && existing.privacy === ff.privacy) {
        const unionSources = [...new Set([...parseJson(existing.source_ids_json, []), ...fSources])]
        let nextShareWith = parseJson(existing.share_with_json, [])
        if (existing.privacy === 'shared') {
          nextShareWith = [...new Set([...nextShareWith, ...parseJson(ff.share_with_json, [])])]
        }
        this.db.prepare(`
          UPDATE node_facets SET source_ids_json = ?, share_with_json = ?, updated_at = ?
          WHERE node_id = ? AND facet_id = ?
        `).run(JSON.stringify(unionSources), JSON.stringify(nextShareWith), now, intoRow.id, existing.facet_id)
        continue
      }
      let newFid = `${ff.facet_id}__from_${fromSlug}`
      let suffix = 2
      while (intoFacetMap.has(newFid)) {
        newFid = `${ff.facet_id}__from_${fromSlug}_${suffix++}`
      }
      this.db.prepare(`
        INSERT INTO node_facets (
          node_id, facet_id, summary, content, privacy, share_with_json, sharing_basis, sharing_context,
          origin, source_ids_json, embedding, embedding_dim, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, ?, ?)
      `).run(
        intoRow.id, newFid, ff.summary, ff.content, ff.privacy, ff.share_with_json,
        ff.sharing_basis, ff.sharing_context, ff.origin, ff.source_ids_json, ff.created_at || now, now
      )
      intoFacetMap.set(newFid, { ...ff, node_id: intoRow.id, facet_id: newFid })
    }

    // 2. Rewire all incident relations from `fromRow` onto `intoRow` (dropping self-loops and merging exact duplicates).
    const incidentRels = this.db.prepare('SELECT * FROM relations WHERE source = ? OR target = ? ORDER BY id').all(fromRow.id, fromRow.id)
    for (const rel of incidentRels) {
      const nextSource = rel.source === fromRow.id ? intoRow.id : rel.source
      const nextTarget = rel.target === fromRow.id ? intoRow.id : rel.target
      if (nextSource === nextTarget) {
        this.db.prepare('DELETE FROM relations WHERE id = ?').run(rel.id)
        this._reindexRelationFts(rel.id)
        changedRelationIds.add(rel.id)
        continue
      }
      const candidates = this.db.prepare(
        'SELECT * FROM relations WHERE source = ? AND target = ? AND type = ? AND privacy = ? AND id != ? ORDER BY id'
      ).all(nextSource, nextTarget, rel.type, rel.privacy, rel.id)
      const relSwKey = JSON.stringify([...parseJson(rel.share_with_json, [])].sort())
      const dup = candidates.find(c => rel.privacy !== 'shared' || JSON.stringify([...parseJson(c.share_with_json, [])].sort()) === relSwKey)
      if (dup) {
        const mergedSources = [...new Set([...parseJson(dup.source_ids_json, []), ...parseJson(rel.source_ids_json, [])])]
        const mergedCm = (dup.circle_member || rel.circle_member) ? 1 : 0
        const dupContent = String(dup.content || '').trim()
        const relContent = String(rel.content || '').trim()
        const mergedContent = !relContent || dupContent.includes(relContent)
          ? dupContent
          : (dupContent ? `${dupContent}\n${relContent}` : relContent)
        this.db.prepare(`
          UPDATE relations SET content = ?, circle_member = ?, source_ids_json = ?, embedding = NULL, embedding_dim = 0, updated_at = ?
          WHERE id = ?
        `).run(mergedContent, mergedCm, JSON.stringify(mergedSources), now, dup.id)
        this._reindexRelationFts(dup.id)
        this.db.prepare('DELETE FROM relations WHERE id = ?').run(rel.id)
        this._reindexRelationFts(rel.id)
        changedRelationIds.add(dup.id)
        changedRelationIds.add(rel.id)
      } else {
        this.db.prepare(`
          UPDATE relations SET source = ?, target = ?, embedding = NULL, embedding_dim = 0, updated_at = ?
          WHERE id = ?
        `).run(nextSource, nextTarget, now, rel.id)
        this._reindexRelationFts(rel.id)
        changedRelationIds.add(rel.id)
      }
    }

    // 3. Rewrite every share_with reference across all facets and relations from `fromRow.id` to `intoRow.id`.
    for (const f of this.db.prepare("SELECT node_id, facet_id, share_with_json FROM node_facets WHERE share_with_json != '[]'").all()) {
      const sw = parseJson(f.share_with_json, [])
      if (!sw.includes(fromRow.id)) continue
      const nextSw = [...new Set(sw.map(x => (x === fromRow.id ? intoRow.id : x)))]
      this.db.prepare('UPDATE node_facets SET share_with_json = ?, updated_at = ? WHERE node_id = ? AND facet_id = ?')
        .run(JSON.stringify(nextSw), now, f.node_id, f.facet_id)
      if (f.node_id !== fromRow.id) changedNodeIds.add(f.node_id)
    }
    for (const r of this.db.prepare("SELECT id, share_with_json FROM relations WHERE share_with_json != '[]'").all()) {
      const sw = parseJson(r.share_with_json, [])
      if (!sw.includes(fromRow.id)) continue
      const nextSw = [...new Set(sw.map(x => (x === fromRow.id ? intoRow.id : x)))]
      this.db.prepare('UPDATE relations SET share_with_json = ?, updated_at = ? WHERE id = ?')
        .run(JSON.stringify(nextSw), now, r.id)
      changedRelationIds.add(r.id)
    }

    // 4. Update surviving node metadata, delete merged node, and reindex FTS.
    const finalFacets = this.db.prepare('SELECT privacy FROM node_facets WHERE node_id = ?').all(intoRow.id)
    const nextBriefPrivacy = finalFacets.some(f => f.privacy === 'public') ? intoRow.brief_privacy : 'private'
    this.db.prepare(`
      UPDATE nodes SET
        aliases_json = ?, contacts_json = ?, tags_json = ?, extra_json = ?, core = ?, brief_privacy = ?, updated_at = ?
      WHERE id = ?
    `).run(
      JSON.stringify(mergedAliases), JSON.stringify(mergedContacts), JSON.stringify(mergedTags),
      JSON.stringify(mergedExtra), mergedCore, nextBriefPrivacy, now, intoRow.id
    )
    this.db.prepare('DELETE FROM nodes WHERE id = ?').run(fromRow.id)
    this._reindexNodeFts(fromRow.id, { endpointsChanged: false })
    this._reindexNodeFts(intoRow.id, { endpointsChanged: true })
    changedNodeIds.add(fromRow.id)
    changedNodeIds.add(intoRow.id)
    return { from: fromRow.id, into: intoRow.id, from_label: fromRow.label, into_label: intoRow.label }
  }

  edit(input = {}, { workingMemoryIngestId, countNodeWrites = false } = {}) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw fail('invalid_input', 'Edit payload must be a JSON object')
    }
    const now = new Date().toISOString()
    const origin = input.origin || 'auto'
    if (!VALID_ORIGINS.has(origin)) throw fail('invalid_input', `Invalid edit origin: ${origin}`)
    const callerRank = ORIGIN_RANK[origin]
    const reason = cleanText(input.reason || `memory edit (${origin})`, 'reason', { max: 2000 }).trim()
    const requirePrivacy = input.require_privacy !== false
    const ops = input.operations && typeof input.operations === 'object' ? input.operations : input

    const upsertNodes = ops.upsert_nodes ?? ops.upsertNodes ?? []
    const patchNodes = ops.patch_nodes ?? ops.patchNodes ?? []
    const deleteNodes = ops.delete_nodes ?? ops.deleteNodes ?? []
    const mergeNodes = ops.merge_nodes ?? ops.mergeNodes ?? []
    const upsertRelations = ops.upsert_relations ?? ops.upsertRelations ?? []
    const patchRelations = ops.patch_relations ?? ops.patchRelations ?? []
    const deleteRelations = ops.delete_relations ?? ops.deleteRelations ?? []
    const evidenceBatch = input.evidence ?? ops.evidence ?? []
    const reconcileDrafts = Boolean(input.reconcile_drafts ?? input.reconcileDrafts)
    const strictUpsert = Boolean(input.strict_upsert ?? input.strictUpsert)

    for (const [arr, name] of [
      [upsertNodes, 'upsert_nodes'], [patchNodes, 'patch_nodes'], [deleteNodes, 'delete_nodes'], [mergeNodes, 'merge_nodes'],
      [upsertRelations, 'upsert_relations'], [patchRelations, 'patch_relations'], [deleteRelations, 'delete_relations'],
    ]) {
      if (!Array.isArray(arr)) throw fail('invalid_input', `${name} must be an array`)
    }

    const tx = this.db.transaction(() => {
      const currentRev = this.getRevision()
      const expectedRev = input.expected_revision ?? input.expectedRevision
      if (expectedRev !== undefined && expectedRev !== null) {
        if (!Number.isSafeInteger(expectedRev) || expectedRev !== currentRev) {
          throw fail('revision_conflict', `Expected revision ${expectedRev}, current revision is ${currentRev}`, 409)
        }
      }

      this.registerEvidenceBatch(evidenceBatch, now)

      const changedNodeIds = new Set()
      const changedRelationIds = new Set()
      const citedSourceIds = new Set()
      const warnings = []

      // 1. Delete relations.
      for (const rawId of deleteRelations) {
        const relId = validateId(rawId, 'delete_relations ID')
        const existing = this.db.prepare('SELECT * FROM relations WHERE id = ?').get(relId)
        if (!existing) throw fail('unknown_memory_id', `Cannot delete unknown relation: ${relId}`, 404)
        this.db.prepare('DELETE FROM relations WHERE id = ?').run(relId)
        this._reindexRelationFts(relId)
        changedRelationIds.add(relId)
      }

      // 2. Delete nodes.
      // Count explicit writes only. Merge side effects can touch many nodes.
      // The caller receives these counts only if the transaction commits.
      let created = 0, updated = 0
      const deletedNodeSet = new Set()
      for (const rawId of deleteNodes) {
        const nodeRow = this.resolveNodeRow(rawId)
        if (!nodeRow) throw fail('unknown_memory_id', `Cannot delete unknown node: ${rawId}`, 404)
        const incident = this.db.prepare('SELECT id FROM relations WHERE source = ? OR target = ?').all(nodeRow.id, nodeRow.id)
        for (const rel of incident) {
          this.db.prepare("DELETE FROM search_fts WHERE kind = 'relation' AND owner_id = ?").run(rel.id)
          changedRelationIds.add(rel.id)
        }
        this.db.prepare('DELETE FROM nodes WHERE id = ?').run(nodeRow.id)
        this._reindexNodeFts(nodeRow.id, { endpointsChanged: false })
        changedNodeIds.add(nodeRow.id)
        deletedNodeSet.add(nodeRow.id)
      }

      // 3. Reconcile Tier 0 onboarding drafts when cold-start publish requests it.
      if (reconcileDrafts && callerRank >= ORIGIN_RANK.verified) {
        const draftRels = this.db.prepare("SELECT id FROM relations WHERE origin = 'draft'").all()
        this.db.prepare("DELETE FROM relations WHERE origin = 'draft'").run()
        for (const { id: rid } of draftRels) {
          this._reindexRelationFts(rid)
          changedRelationIds.add(rid)
        }
        const draftFacetNodes = this.db.prepare("SELECT DISTINCT node_id FROM node_facets WHERE origin = 'draft'").all()
        this.db.prepare("DELETE FROM node_facets WHERE origin = 'draft'").run()
        for (const { node_id: nid } of draftFacetNodes) {
          const leftFacets = this.db.prepare('SELECT privacy FROM node_facets WHERE node_id = ?').all(nid)
          if (!leftFacets.length) {
            const incident = this.db.prepare('SELECT id FROM relations WHERE source = ? OR target = ?').all(nid, nid)
            for (const rel of incident) {
              this.db.prepare("DELETE FROM search_fts WHERE kind = 'relation' AND owner_id = ?").run(rel.id)
              changedRelationIds.add(rel.id)
            }
            this.db.prepare('DELETE FROM nodes WHERE id = ?').run(nid)
            this._reindexNodeFts(nid, { endpointsChanged: false })
            deletedNodeSet.add(nid)
          } else {
            if (!leftFacets.some(f => f.privacy === 'public')) {
              this.db.prepare("UPDATE nodes SET brief_privacy = 'private' WHERE id = ?").run(nid)
            }
            this._reindexNodeFts(nid, { endpointsChanged: false })
          }
          changedNodeIds.add(nid)
        }
      }

      // 3.5. Merge duplicate nodes atomically before upserts/patches.
      const mergedNodesApplied = []
      for (const spec of mergeNodes) {
        if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
          throw fail('invalid_input', 'merge_nodes entry must be an object with { from, into }')
        }
        const fromId = spec.from ?? spec.from_id ?? spec.fromId ?? spec.source
        const intoId = spec.into ?? spec.into_id ?? spec.intoId ?? spec.target
        if (!fromId || !intoId) {
          throw fail('invalid_input', 'merge_nodes entry requires both from and into node IDs')
        }
        mergedNodesApplied.push(this._mergeNodeInto(fromId, intoId, { now, changedNodeIds, changedRelationIds, citedSourceIds }))
      }

      // 4. Upsert nodes & facets transparently as specified by the model.
      for (const rawNode of upsertNodes) {
        if ((rawNode.summary || rawNode.description) && rawNode.content === undefined && !rawNode.facets) {
          warnings.push({ code: 'summary_without_content', id: rawNode.id })
        }
        const normalized = this._normalizeNodeInput(rawNode, { defaultOrigin: origin, requirePrivacy })
        const existingNode = this.db.prepare('SELECT * FROM nodes WHERE id = ?').get(normalized.id)
        const existingFacets = existingNode
          ? new Map(this.db.prepare('SELECT * FROM node_facets WHERE node_id = ?').all(normalized.id).map(f => [f.facet_id, f]))
          : new Map()
        if (existingNode && strictUpsert && rawNode.overwrite !== true) {
          const curPreview = [...existingFacets.values()].map(f => `[${f.facet_id}] ${firstSentence(f.content || f.summary, 180)}`).join(' ; ')
          throw fail(
            'existing_node_conflict',
            `Node "${normalized.id}" ("${existingNode.label}") already exists (${curPreview}). Use patch_nodes (with add_source_ids) to update it without overwriting prior facts and provenance, or set overwrite: true after reading its full content.`,
            409
          )
        }

        const createdAt = existingNode?.created_at || now
        const finalUri = existingNode ? existingNode.uri : normalized.uri

        if (!existingNode) {
          const uriCollision = this.db.prepare('SELECT id FROM nodes WHERE uri = ? AND id != ?').get(finalUri, normalized.id)
          if (uriCollision) throw fail('conflict', `URI ${finalUri} is already owned by node ${uriCollision.id}`, 409)
        }

        const mergedAliases = existingNode
          ? deduplicateAliases(normalized.label, [...parseJson(existingNode.aliases_json, []), ...normalized.aliases])
          : normalized.aliases
        const mergedContacts = rawNode.contacts !== undefined
          ? (existingNode && rawNode.overwrite !== true
            ? mergeContacts(parseJson(existingNode.contacts_json, []), normalized.contacts)
            : normalized.contacts)
          : (existingNode ? parseJson(existingNode.contacts_json, []) : normalized.contacts)
        const mergedTags = rawNode.tags !== undefined
          ? normalized.tags
          : (existingNode ? parseJson(existingNode.tags_json, []) : normalized.tags)
        const mergedExtra = existingNode
          ? { ...parseJson(existingNode.extra_json, {}), ...normalized.extra }
          : normalized.extra

        this.db.prepare(`
          INSERT INTO nodes (
            id, uri, type, category, label, brief, brief_privacy, aliases_json, contacts_json, core,
            project_id, source_app_id, source_app_name, tags_json, extra_json, occurred_at, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            type = excluded.type,
            category = excluded.category,
            label = excluded.label,
            brief = excluded.brief,
            brief_privacy = excluded.brief_privacy,
            aliases_json = excluded.aliases_json,
            contacts_json = excluded.contacts_json,
            project_id = COALESCE(excluded.project_id, nodes.project_id),
            source_app_id = COALESCE(excluded.source_app_id, nodes.source_app_id),
            source_app_name = COALESCE(excluded.source_app_name, nodes.source_app_name),
            tags_json = excluded.tags_json,
            extra_json = excluded.extra_json,
            occurred_at = COALESCE(excluded.occurred_at, nodes.occurred_at),
            updated_at = excluded.updated_at
        `).run(
          normalized.id, finalUri, normalized.type, normalized.category || existingNode?.category || '',
          normalized.label, normalized.brief, normalized.briefPrivacy, JSON.stringify(mergedAliases), JSON.stringify(mergedContacts),
          existingNode ? existingNode.core : normalized.core,
          normalized.projectId ?? existingNode?.project_id ?? null,
          normalized.sourceAppId ?? existingNode?.source_app_id ?? null,
          normalized.sourceAppName ?? existingNode?.source_app_name ?? null,
          JSON.stringify(mergedTags), JSON.stringify(mergedExtra),
          normalized.occurredAt ?? existingNode?.occurred_at ?? null,
          createdAt, now
        )

        // When caller passes an explicit full `facets` array on upsert_nodes, synchronize the node's facet set to match.
        if (Array.isArray(rawNode.facets)) {
          const incomingIds = new Set(normalized.facets.map(f => f.facet_id))
          for (const fid of existingFacets.keys()) {
            if (!incomingIds.has(fid)) {
              this.db.prepare('DELETE FROM node_facets WHERE node_id = ? AND facet_id = ?').run(normalized.id, fid)
            }
          }
        }

        const labelOrTypeChanged = Boolean(existingNode && (existingNode.label !== normalized.label || existingNode.type !== normalized.type))
        const labelChanged = !existingNode || existingNode.label !== normalized.label
        for (const facet of normalized.facets) {
          const prevTarget = existingFacets.get(facet.facet_id)
          const textChanged = !prevTarget || labelOrTypeChanged || prevTarget.summary !== facet.summary || prevTarget.content !== facet.content
          this.db.prepare(`
            INSERT INTO node_facets (
              node_id, facet_id, summary, content, privacy, share_with_json, sharing_basis, sharing_context,
              origin, source_ids_json, embedding, embedding_dim, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(node_id, facet_id) DO UPDATE SET
              summary = excluded.summary,
              content = excluded.content,
              privacy = excluded.privacy,
              share_with_json = excluded.share_with_json,
              sharing_basis = excluded.sharing_basis,
              sharing_context = excluded.sharing_context,
              origin = excluded.origin,
              source_ids_json = excluded.source_ids_json,
              embedding = CASE WHEN ? THEN NULL ELSE node_facets.embedding END,
              embedding_dim = CASE WHEN ? THEN 0 ELSE node_facets.embedding_dim END,
              updated_at = excluded.updated_at
          `).run(
            normalized.id, facet.facet_id, facet.summary, facet.content,
            facet.privacy, JSON.stringify(facet.share_with), facet.sharing_basis, facet.sharing_context,
            facet.origin, JSON.stringify(facet.source_ids), null, 0,
            prevTarget?.created_at || now, now,
            textChanged ? 1 : 0, textChanged ? 1 : 0
          )
          for (const sid of facet.source_ids) citedSourceIds.add(sid)
        }

        if (existingNode && existingNode.label !== normalized.label) {
          this.db.prepare('UPDATE relations SET embedding = NULL, embedding_dim = 0 WHERE source = ? OR target = ?')
            .run(normalized.id, normalized.id)
        }

        const currentFacets = this.db.prepare('SELECT privacy, summary FROM node_facets WHERE node_id = ?').all(normalized.id)
        const anyPublic = currentFacets.some(f => f.privacy === 'public')
        if (!anyPublic) {
          this.db.prepare("UPDATE nodes SET brief_privacy = 'private' WHERE id = ?").run(normalized.id)
        }
        this._reindexNodeFts(normalized.id, { endpointsChanged: labelChanged, inserting: !existingNode })
        if (existingNode) updated++
        else created++
        changedNodeIds.add(normalized.id)
      }

      // 5. Patch nodes (supports both single-facet shorthand and targeted multi-facet patches).
      for (const patch of patchNodes) {
        if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw fail('invalid_input', 'Node patch must be an object')
        const existingNode = this.resolveNodeRow(patch.id)
        if (!existingNode) throw fail('unknown_memory_id', `Cannot patch unknown node: ${patch.id}`, 404)
        const existingFacets = this.db.prepare('SELECT * FROM node_facets WHERE node_id = ? ORDER BY facet_id').all(existingNode.id)

        const nextLabel = patch.label !== undefined ? cleanText(patch.label, `Node ${existingNode.id} label`, { max: 240 }).trim() : existingNode.label
        const nextType = patch.type !== undefined ? cleanText(patch.type, `Node ${existingNode.id} type`, { max: 120 }).trim() : existingNode.type
        const nextCategory = patch.category !== undefined
          ? (patch.category === null ? '' : cleanText(patch.category, `Node ${existingNode.id} category`, { allowEmpty: true, max: 120 }).trim())
          : existingNode.category
        const nextBrief = patch.brief !== undefined
          ? (patch.brief === null ? '' : validateExplicitBrief(patch.brief))
          : existingNode.brief
        const rawPatchBriefPriv = patch.brief_privacy ?? patch.briefPrivacy
        if (rawPatchBriefPriv !== undefined && !['private', 'public'].includes(rawPatchBriefPriv)) {
          throw fail('invalid_privacy', `Node ${existingNode.id} brief_privacy must be 'private' or 'public'`)
        }
        const hasAddAliases = Object.hasOwn(patch, 'add_aliases') || Object.hasOwn(patch, 'addAliases')
        const hasRemAliases = Object.hasOwn(patch, 'remove_aliases') || Object.hasOwn(patch, 'removeAliases')
        let nextAliases = parseJson(existingNode.aliases_json, [])
        if (patch.aliases !== undefined) {
          if (hasAddAliases || hasRemAliases) {
            throw fail('invalid_input', 'Cannot combine aliases with add_aliases/remove_aliases')
          }
          nextAliases = patch.aliases === null ? [] : deduplicateAliases(nextLabel, normalizeStringArray(patch.aliases, 'aliases'))
        } else if (hasAddAliases || hasRemAliases) {
          const removeSet = new Set(normalizeStringArray(patch.remove_aliases ?? patch.removeAliases ?? [], 'remove_aliases').map(a => a.toLowerCase()))
          const kept = nextAliases.filter(a => !removeSet.has(String(a).toLowerCase()))
          const added = normalizeStringArray(patch.add_aliases ?? patch.addAliases ?? [], 'add_aliases')
          nextAliases = deduplicateAliases(nextLabel, [...kept, ...added])
        } else if (existingNode.label !== nextLabel) {
          nextAliases = deduplicateAliases(nextLabel, nextAliases)
        }

        const hasAddContacts = Object.hasOwn(patch, 'add_contacts') || Object.hasOwn(patch, 'addContacts')
        const hasRemContacts = Object.hasOwn(patch, 'remove_contacts') || Object.hasOwn(patch, 'removeContacts')
        let nextContacts = parseJson(existingNode.contacts_json, [])
        if (patch.contacts !== undefined) {
          if (hasAddContacts || hasRemContacts) {
            throw fail('invalid_input', 'Cannot combine contacts with add_contacts/remove_contacts')
          }
          nextContacts = patch.contacts === null ? [] : normalizeContacts(patch.contacts, `Node ${existingNode.id} contacts`)
        } else if (hasAddContacts || hasRemContacts) {
          const remList = patch.remove_contacts ?? patch.removeContacts ?? []
          const addList = patch.add_contacts ?? patch.addContacts ?? []
          nextContacts = removeContacts(nextContacts, remList, `Node ${existingNode.id} remove_contacts`)
          if (addList !== null && addList !== undefined) {
            nextContacts = mergeContacts(nextContacts, normalizeContacts(addList, `Node ${existingNode.id} add_contacts`))
          }
        }

        const nextTags = patch.tags !== undefined
          ? (patch.tags === null ? [] : normalizeTags(patch.tags))
          : parseJson(existingNode.tags_json, [])
        const rawPatchProjectId = patch.project_id !== undefined ? patch.project_id : patch.projectId
        const projectTagFromTags = nextTags.find(t => t.startsWith('project_id='))
        const nextProjectId = rawPatchProjectId !== undefined
          ? (rawPatchProjectId === null ? null : String(rawPatchProjectId).trim() || null)
          : (patch.tags !== undefined ? (projectTagFromTags ? projectTagFromTags.slice('project_id='.length) : null) : existingNode.project_id)
        const nextExtra = { ...parseJson(existingNode.extra_json, {}) }
        for (const [k, v] of Object.entries(patch)) {
          if (RESERVED_NODE_FIELDS.has(k)) continue
          if (v === null) delete nextExtra[k]
          else nextExtra[k] = v
        }
        const rawPatchOccurredAt = patch.occurred_at !== undefined ? patch.occurred_at : patch.occurredAt
        const labelChanged = existingNode.label !== nextLabel
        const labelOrTypeChanged = labelChanged || existingNode.type !== nextType
        this.db.prepare(`
          UPDATE nodes SET label = ?, type = ?, category = ?, brief = ?, aliases_json = ?, contacts_json = ?, tags_json = ?, project_id = ?, extra_json = ?,
            occurred_at = ?, updated_at = ? WHERE id = ?
        `).run(
          nextLabel, nextType, nextCategory, nextBrief, JSON.stringify(nextAliases), JSON.stringify(nextContacts), JSON.stringify(nextTags), nextProjectId,
          JSON.stringify(nextExtra),
          rawPatchOccurredAt !== undefined ? rawPatchOccurredAt : existingNode.occurred_at,
          now, existingNode.id
        )
        if (labelOrTypeChanged) {
          this.db.prepare('UPDATE node_facets SET embedding = NULL, embedding_dim = 0 WHERE node_id = ?').run(existingNode.id)
        }
        if (labelChanged) {
          this.db.prepare('UPDATE relations SET embedding = NULL, embedding_dim = 0 WHERE source = ? OR target = ?')
            .run(existingNode.id, existingNode.id)
        }

        const deleteFacetsList = normalizeStringArray(patch.delete_facets ?? patch.deleteFacets ?? [], 'delete_facets')
        const hasShorthandFacetFields = !Array.isArray(patch.facets) && [
          'content', 'append_content', 'appendContent', 'summary', 'privacy',
          'share_with', 'shareWith', 'sharing_basis', 'sharingBasis', 'sharing_context', 'sharingContext',
          'source_ids', 'sourceIds', 'add_source_ids', 'addSourceIds', 'remove_source_ids', 'removeSourceIds',
        ].some(k => Object.hasOwn(patch, k))
        if (hasShorthandFacetFields && existingFacets.length > 1 && !patch.facet_id && !patch.facetId) {
          throw fail(
            'invalid_input',
            `Node "${existingNode.id}" has multiple facets ([${existingFacets.map(f => f.facet_id).join(', ')}]); specify facet_id or pass facets: [...] in patch_nodes.`
          )
        }
        const facetPatches = [
          ...(Array.isArray(patch.facets)
            ? patch.facets
            : (hasShorthandFacetFields
              ? [{ ...patch, facet_id: patch.facet_id || patch.facetId || (existingFacets[0]?.facet_id || 'main') }]
              : [])),
          ...deleteFacetsList.map(fid => ({ facet_id: fid, delete: true })),
        ]

        let anyFacetTextPatched = false
        for (const fp of facetPatches) {
          const fid = validateId(fp.facet_id || fp.facetId || 'main', 'facet_id')
          const current = this.db.prepare('SELECT * FROM node_facets WHERE node_id = ? AND facet_id = ?').get(existingNode.id, fid)
          if (fp.delete === true) {
            if (!current) continue
            this.db.prepare('DELETE FROM node_facets WHERE node_id = ? AND facet_id = ?').run(existingNode.id, fid)
            anyFacetTextPatched = true
            continue
          }

          const rawAppend = fp.append_content ?? fp.appendContent
          let nextContent
          if (fp.content !== undefined) {
            nextContent = cleanText(fp.content, `Facet ${fid} content`)
          } else if (rawAppend !== undefined) {
            const addText = cleanText(rawAppend, `Facet ${fid} append_content`)
            nextContent = current?.content ? `${current.content.trimEnd()}\n${addText}` : addText
          } else {
            nextContent = current ? current.content : cleanText(fp.summary ?? '', `Facet ${fid} content`)
          }
          const nextSummary = fp.summary !== undefined
            ? cleanText(fp.summary, `Facet ${fid} summary`, { max: 2000 }).trim()
            : ((fp.content !== undefined || rawAppend !== undefined || !current) ? firstSentence(nextContent, 160) : current.summary)
          const targetPriv = fp.privacy !== undefined ? fp.privacy : (current?.privacy ?? (requirePrivacy ? undefined : 'private'))
          const hasSw = Object.hasOwn(fp, 'share_with') || Object.hasOwn(fp, 'shareWith')
          const rawSw = Object.hasOwn(fp, 'share_with') ? fp.share_with : fp.shareWith
          const hasSb = Object.hasOwn(fp, 'sharing_basis') || Object.hasOwn(fp, 'sharingBasis')
          const rawSb = Object.hasOwn(fp, 'sharing_basis') ? fp.sharing_basis : fp.sharingBasis
          const hasSc = Object.hasOwn(fp, 'sharing_context') || Object.hasOwn(fp, 'sharingContext')
          const rawSc = Object.hasOwn(fp, 'sharing_context') ? fp.sharing_context : fp.sharingContext
          const inheritedShareWith = targetPriv === 'shared' ? parseJson(current?.share_with_json, []) : []
          const disc = validateDisclosure({
            privacy: targetPriv,
            share_with: hasSw ? (rawSw === null ? [] : rawSw) : inheritedShareWith,
            sharing_basis: hasSb ? (rawSb === null ? '' : rawSb) : (current?.sharing_basis ?? ''),
            sharing_context: hasSc ? (rawSc === null ? '' : rawSc) : (current?.sharing_context ?? ''),
          }, `Node ${existingNode.id}#${fid}`, { requireExplicit: requirePrivacy && !current })

          const hasSrc = Object.hasOwn(fp, 'source_ids') || Object.hasOwn(fp, 'sourceIds')
          const rawSrc = fp.source_ids ?? fp.sourceIds
          const hasAddSrc = Object.hasOwn(fp, 'add_source_ids') || Object.hasOwn(fp, 'addSourceIds')
          const rawAddSrc = fp.add_source_ids ?? fp.addSourceIds
          const hasRemSrc = Object.hasOwn(fp, 'remove_source_ids') || Object.hasOwn(fp, 'removeSourceIds')
          const rawRemSrc = fp.remove_source_ids ?? fp.removeSourceIds
          let nextSources = parseJson(current?.source_ids_json, [])
          if (hasSrc) {
            if (hasAddSrc || hasRemSrc) {
              throw fail('invalid_input', 'Cannot combine source_ids with add_source_ids/remove_source_ids')
            }
            nextSources = normalizeStringArray(rawSrc, 'source_ids')
          } else if (hasAddSrc || hasRemSrc) {
            const removeSet = new Set(normalizeStringArray(rawRemSrc ?? [], 'remove_source_ids'))
            nextSources = nextSources.filter(s => !removeSet.has(s))
            for (const add of normalizeStringArray(rawAddSrc ?? [], 'add_source_ids')) {
              if (!nextSources.includes(add)) nextSources.push(add)
            }
          }
          const nextOrigin = fp.origin || origin
          if (!VALID_ORIGINS.has(nextOrigin)) throw fail('invalid_input', `Invalid facet origin: ${nextOrigin}`)
          const textChanged = !current || labelOrTypeChanged || current.content !== nextContent || current.summary !== nextSummary
          if (textChanged) anyFacetTextPatched = true
          this.db.prepare(`
            INSERT INTO node_facets (
              node_id, facet_id, summary, content, privacy, share_with_json, sharing_basis, sharing_context,
              origin, source_ids_json, embedding, embedding_dim, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, ?, ?)
            ON CONFLICT(node_id, facet_id) DO UPDATE SET
              summary = excluded.summary, content = excluded.content, privacy = excluded.privacy,
              share_with_json = excluded.share_with_json, sharing_basis = excluded.sharing_basis,
              sharing_context = excluded.sharing_context, origin = excluded.origin,
              source_ids_json = excluded.source_ids_json,
              embedding = CASE WHEN ? THEN NULL ELSE node_facets.embedding END,
              embedding_dim = CASE WHEN ? THEN 0 ELSE node_facets.embedding_dim END,
              updated_at = excluded.updated_at
          `).run(
            existingNode.id, fid, nextSummary, nextContent,
            disc.privacy, JSON.stringify(disc.share_with), disc.sharing_basis, disc.sharing_context,
            nextOrigin, JSON.stringify(nextSources), current?.created_at || now, now,
            textChanged ? 1 : 0, textChanged ? 1 : 0
          )
          for (const sid of nextSources) citedSourceIds.add(sid)
        }

        const remainingFacets = this.db.prepare('SELECT facet_id, summary, privacy FROM node_facets WHERE node_id = ? ORDER BY facet_id').all(existingNode.id)
        if (!remainingFacets.length) throw fail('invalid_input', `Node ${existingNode.id} must retain at least one facet`)
        const anyRemainingPublic = remainingFacets.some(f => f.privacy === 'public')
        const allRemainingPublic = remainingFacets.every(f => f.privacy === 'public')
        const matchesAutoBrief = (brief, facet) => Boolean(brief) && (
          brief === firstSentence(facet.summary, 120) || brief === firstSentence(facet.summary, 160)
        )
        const remainingById = new Map(remainingFacets.map(f => [f.facet_id, f]))
        const derivedFromFacets = existingFacets.filter(f => matchesAutoBrief(existingNode.brief, f))
        const briefWasAuto = !existingNode.brief || derivedFromFacets.length > 0
        const publicFacetRevoked = existingFacets.some(f => {
          if (f.privacy !== 'public') return false
          const rem = remainingById.get(f.facet_id)
          return !rem || rem.privacy !== 'public'
        })
        const derivedSourceRevokedOrChanged = derivedFromFacets.some(f => {
          const rem = remainingById.get(f.facet_id)
          return !rem || (f.privacy === 'public' && rem.privacy !== 'public') || rem.summary !== f.summary
        })
        const stillBackedByPublicFacet = remainingFacets.some(f => f.privacy === 'public' && matchesAutoBrief(existingNode.brief, f))
        if (
          patch.brief === undefined
          && briefWasAuto
          && ((derivedSourceRevokedOrChanged && !stillBackedByPublicFacet) || (!existingNode.brief && anyFacetTextPatched))
        ) {
          const sourceFacet = remainingFacets.find(f => f.privacy === 'public') || remainingFacets[0]
          const derivedPriv = !anyRemainingPublic
            ? 'private'
            : (rawPatchBriefPriv || (sourceFacet.privacy === 'public' ? 'public' : 'private'))
          this.db.prepare('UPDATE nodes SET brief = ?, brief_privacy = ? WHERE id = ?')
            .run(firstSentence(sourceFacet.summary, 120), derivedPriv, existingNode.id)
        } else {
          const nextBriefPriv = !anyRemainingPublic
            ? 'private'
            : rawPatchBriefPriv
              ? rawPatchBriefPriv
              : patch.brief !== undefined
                ? (allRemainingPublic ? 'public' : 'private')
                : (publicFacetRevoked ? 'private' : existingNode.brief_privacy)
          this.db.prepare('UPDATE nodes SET brief_privacy = ? WHERE id = ?').run(nextBriefPriv, existingNode.id)
        }
        this._reindexNodeFts(existingNode.id, { endpointsChanged: labelChanged })
        updated++
        changedNodeIds.add(existingNode.id)
      }

      this._assertNoContactConflicts(changedNodeIds)

      // 6. Upsert relations.
      for (const rawRel of upsertRelations) {
        const rel = this._normalizeRelationInput(rawRel, { defaultOrigin: origin, requirePrivacy })
        if (rel.type.length > MAX_CONCISE_RELATION_TYPE_LEN || VERBOSE_RELATION_TYPE_RE.test(rel.type)) {
          warnings.push({ code: 'verbose_relation_type', id: rel.id, type: rel.type })
        }
        const src = this.db.prepare('SELECT id FROM nodes WHERE id = ?').get(rel.source)
        const dst = this.db.prepare('SELECT id FROM nodes WHERE id = ?').get(rel.target)
        if (!src || !dst) {
          const missing = !src ? rel.source : rel.target
          const hints = this._suggestNodesForEndpoint(missing)
          const hintMsg = hints.length ? ` Matching existing nodes: [${hints.join(', ')}].` : ''
          throw fail('dangling_relation', `Relation ${rel.id} references unknown endpoint "${missing}" (${rel.source} -> ${rel.target}).${hintMsg} Create the node first or use an existing node ID.`)
        }
        const existingRel = this.db.prepare('SELECT * FROM relations WHERE id = ?').get(rel.id)
        const textChanged = !existingRel || existingRel.source !== rel.source || existingRel.target !== rel.target || existingRel.type !== rel.type || existingRel.content !== rel.content
        this.db.prepare(`
          INSERT INTO relations (
            id, source, target, type, content, weight, circle_member, privacy, share_with_json, sharing_basis, sharing_context,
            origin, source_ids_json, extra_json, embedding, embedding_dim, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            source = excluded.source, target = excluded.target, type = excluded.type, content = excluded.content,
            weight = excluded.weight, circle_member = excluded.circle_member, privacy = excluded.privacy, share_with_json = excluded.share_with_json,
            sharing_basis = excluded.sharing_basis, sharing_context = excluded.sharing_context,
            origin = excluded.origin, source_ids_json = excluded.source_ids_json, extra_json = excluded.extra_json,
            embedding = CASE WHEN ? THEN NULL ELSE relations.embedding END,
            embedding_dim = CASE WHEN ? THEN 0 ELSE relations.embedding_dim END,
            updated_at = excluded.updated_at
        `).run(
          rel.id, rel.source, rel.target, rel.type, rel.content, rel.weight, rel.circle_member,
          rel.privacy, JSON.stringify(rel.share_with), rel.sharing_basis, rel.sharing_context,
          rel.origin, JSON.stringify(rel.source_ids), JSON.stringify(rel.extra),
          existingRel?.created_at || now, now,
          textChanged ? 1 : 0, textChanged ? 1 : 0
        )
        this._reindexRelationFts(rel.id, !existingRel)
        changedRelationIds.add(rel.id)
        for (const sid of rel.source_ids) citedSourceIds.add(sid)
      }

      // 7. Patch relations.
      for (const patch of patchRelations) {
        if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw fail('invalid_input', 'Relation patch must be an object')
        const relId = validateId(patch.id, 'Relation patch ID')
        const existing = this.db.prepare('SELECT * FROM relations WHERE id = ?').get(relId)
        if (!existing) throw fail('unknown_memory_id', `Cannot patch unknown relation: ${relId}`, 404)
        const nextSource = patch.source !== undefined ? validateId(patch.source, 'source') : existing.source
        const nextTarget = patch.target !== undefined ? validateId(patch.target, 'target') : existing.target
        const hasSrc = this.db.prepare('SELECT 1 FROM nodes WHERE id = ?').get(nextSource)
        const hasDst = this.db.prepare('SELECT 1 FROM nodes WHERE id = ?').get(nextTarget)
        if (!hasSrc || !hasDst) {
          const missing = !hasSrc ? nextSource : nextTarget
          const hints = this._suggestNodesForEndpoint(missing)
          const hintMsg = hints.length ? ` Matching existing nodes: [${hints.join(', ')}].` : ''
          throw fail('dangling_relation', `Relation ${relId} references unknown endpoint "${missing}".${hintMsg}`)
        }
        const nextType = patch.type !== undefined ? cleanText(patch.type, 'type', { max: 120 }).trim() : existing.type
        if (nextType.length > MAX_CONCISE_RELATION_TYPE_LEN || VERBOSE_RELATION_TYPE_RE.test(nextType)) {
          warnings.push({ code: 'verbose_relation_type', id: relId, type: nextType })
        }
        const rawRelAppend = patch.append_content ?? patch.appendContent
        const nextContent = patch.content !== undefined
          ? (patch.content === null ? '' : cleanText(patch.content, 'content', { allowEmpty: true }))
          : (rawRelAppend !== undefined
            ? (existing.content ? `${existing.content.trimEnd()}\n${cleanText(rawRelAppend, 'append_content')}` : cleanText(rawRelAppend, 'append_content'))
            : existing.content)
        const nextWeight = patch.weight !== undefined ? Number(patch.weight) : existing.weight
        if (!Number.isFinite(nextWeight)) throw fail('invalid_input', `Relation ${relId} weight must be finite`)
        const nextCircleMember = this._resolveCircleMemberFlag(patch, `Relation ${relId}`, Boolean(existing.circle_member)) ? 1 : 0
        const targetRelPriv = patch.privacy !== undefined ? patch.privacy : existing.privacy
        const hasRelSw = Object.hasOwn(patch, 'share_with') || Object.hasOwn(patch, 'shareWith')
        const rawRelSw = Object.hasOwn(patch, 'share_with') ? patch.share_with : patch.shareWith
        const hasRelSb = Object.hasOwn(patch, 'sharing_basis') || Object.hasOwn(patch, 'sharingBasis')
        const rawRelSb = Object.hasOwn(patch, 'sharing_basis') ? patch.sharing_basis : patch.sharingBasis
        const hasRelSc = Object.hasOwn(patch, 'sharing_context') || Object.hasOwn(patch, 'sharingContext')
        const rawRelSc = Object.hasOwn(patch, 'sharing_context') ? patch.sharing_context : patch.sharingContext
        const inheritedRelShareWith = targetRelPriv === 'shared' ? parseJson(existing.share_with_json, []) : []
        const disc = validateDisclosure({
          privacy: targetRelPriv,
          share_with: hasRelSw ? (rawRelSw === null ? [] : rawRelSw) : inheritedRelShareWith,
          sharing_basis: hasRelSb ? (rawRelSb === null ? '' : rawRelSb) : existing.sharing_basis,
          sharing_context: hasRelSc ? (rawRelSc === null ? '' : rawRelSc) : existing.sharing_context,
        }, `Relation ${relId}`, { requireExplicit: requirePrivacy })

        const hasRelSrc = Object.hasOwn(patch, 'source_ids') || Object.hasOwn(patch, 'sourceIds')
        const rawRelSrc = patch.source_ids ?? patch.sourceIds
        const hasRelAddSrc = Object.hasOwn(patch, 'add_source_ids') || Object.hasOwn(patch, 'addSourceIds')
        const rawRelAddSrc = patch.add_source_ids ?? patch.addSourceIds
        const hasRelRemSrc = Object.hasOwn(patch, 'remove_source_ids') || Object.hasOwn(patch, 'removeSourceIds')
        const rawRelRemSrc = patch.remove_source_ids ?? patch.removeSourceIds
        let nextSources = parseJson(existing.source_ids_json, [])
        if (hasRelSrc) {
          if (hasRelAddSrc || hasRelRemSrc) {
            throw fail('invalid_input', 'Cannot combine source_ids with add_source_ids/remove_source_ids')
          }
          nextSources = normalizeStringArray(rawRelSrc, 'source_ids')
        } else if (hasRelAddSrc || hasRelRemSrc) {
          const removeSet = new Set(normalizeStringArray(rawRelRemSrc ?? [], 'remove_source_ids'))
          nextSources = nextSources.filter(s => !removeSet.has(s))
          for (const add of normalizeStringArray(rawRelAddSrc ?? [], 'add_source_ids')) {
            if (!nextSources.includes(add)) nextSources.push(add)
          }
        }
        const nextOrigin = patch.origin || origin
        if (!VALID_ORIGINS.has(nextOrigin)) throw fail('invalid_input', `Invalid relation origin: ${nextOrigin}`)
        const nextRelExtra = { ...parseJson(existing.extra_json, {}) }
        for (const [k, v] of Object.entries(patch)) {
          if ([
            'id', 'source', 'target', 'type', 'relationType', 'content', 'description', 'append_content', 'appendContent', 'weight',
            'circle_member', 'circleMember', 'grants_membership', 'grantsMembership',
            'privacy', 'share_with', 'shareWith', 'sharing_basis', 'sharingBasis', 'sharing_context', 'sharingContext',
            'origin', 'source_ids', 'sourceIds', 'add_source_ids', 'addSourceIds', 'remove_source_ids', 'removeSourceIds',
          ].includes(k)) continue
          if (v === null) delete nextRelExtra[k]
          else nextRelExtra[k] = v
        }
        const textChanged = existing.source !== nextSource || existing.target !== nextTarget || existing.type !== nextType || existing.content !== nextContent
        this.db.prepare(`
          UPDATE relations SET
            source = ?, target = ?, type = ?, content = ?, weight = ?, circle_member = ?,
            privacy = ?, share_with_json = ?, sharing_basis = ?, sharing_context = ?,
            origin = ?, source_ids_json = ?, extra_json = ?,
            embedding = CASE WHEN ? THEN NULL ELSE embedding END,
            embedding_dim = CASE WHEN ? THEN 0 ELSE embedding_dim END,
            updated_at = ?
          WHERE id = ?
        `).run(
          nextSource, nextTarget, nextType, nextContent, nextWeight, nextCircleMember,
          disc.privacy, JSON.stringify(disc.share_with), disc.sharing_basis, disc.sharing_context,
          nextOrigin, JSON.stringify(nextSources), JSON.stringify(nextRelExtra),
          textChanged ? 1 : 0, textChanged ? 1 : 0,
          now, relId
        )
        this._reindexRelationFts(relId)
        changedRelationIds.add(relId)
        for (const sid of nextSources) citedSourceIds.add(sid)
      }

      if (deletedNodeSet.size > 0) {
        for (const f of this.db.prepare("SELECT node_id, facet_id, share_with_json FROM node_facets WHERE share_with_json != '[]'").all()) {
          const stale = parseJson(f.share_with_json, []).filter(x => deletedNodeSet.has(x))
          if (stale.length) warnings.push({ code: 'dangling_share_with_reference', kind: 'facet', id: `${f.node_id}#${f.facet_id}`, deleted_ids: stale })
        }
        for (const r of this.db.prepare("SELECT id, share_with_json FROM relations WHERE share_with_json != '[]'").all()) {
          const stale = parseJson(r.share_with_json, []).filter(x => deletedNodeSet.has(x))
          if (stale.length) warnings.push({ code: 'dangling_share_with_reference', kind: 'relation', id: r.id, deleted_ids: stale })
        }
      }

      const changed = changedNodeIds.size > 0 || changedRelationIds.size > 0
      const nextRev = changed ? currentRev + 1 : currentRev
      if (changed) {
        this.db.prepare("UPDATE meta SET value = ? WHERE key = 'revision'").run(String(nextRev))
        this.db.prepare(`
          INSERT INTO revisions (
            revision, time, reason, origin, operations_json, cited_source_ids_json, changed_node_ids_json, changed_relation_ids_json
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          nextRev, now, reason, origin,
          JSON.stringify({
            upsert_nodes: upsertNodes, patch_nodes: patchNodes, delete_nodes: deleteNodes, merge_nodes: mergeNodes,
            upsert_relations: upsertRelations, patch_relations: patchRelations, delete_relations: deleteRelations,
            ...(workingMemoryIngestId ? { working_memory_ingest_id: workingMemoryIngestId } : {}),
          }),
          JSON.stringify([...citedSourceIds]),
          JSON.stringify([...changedNodeIds]),
          JSON.stringify([...changedRelationIds])
        )
      }

      const appliedNodes = []
      const newIsolatedNodeIds = []
      const untouchedAdjacent = []
      const seenAdjacent = new Set()
      for (const nid of changedNodeIds) {
        const nRow = this.db.prepare('SELECT id, type, label, brief, aliases_json, contacts_json FROM nodes WHERE id = ?').get(nid)
        if (!nRow) continue
        const nFacets = this.db.prepare('SELECT facet_id, summary, privacy, share_with_json, origin, source_ids_json FROM node_facets WHERE node_id = ? ORDER BY facet_id').all(nid)
        const incident = this.db.prepare('SELECT id, source, target, type, content FROM relations WHERE source = ? OR target = ?').all(nid, nid)
        if (incident.length === 0) newIsolatedNodeIds.push(nid)
        for (const r of incident) {
          if (!changedRelationIds.has(r.id) && !seenAdjacent.has(r.id)) {
            seenAdjacent.add(r.id)
            if (untouchedAdjacent.length < 20) {
              untouchedAdjacent.push({ id: r.id, source: r.source, target: r.target, type: r.type, content: firstSentence(r.content, 120) })
            }
          }
        }
        const nContacts = parseJson(nRow.contacts_json, [])
        appliedNodes.push({
          id: nRow.id,
          type: nRow.type,
          label: nRow.label,
          aliases: parseJson(nRow.aliases_json, []),
          ...(nContacts.length ? { contacts: nContacts } : {}),
          brief: nRow.brief,
          degree: incident.length,
          facets: nFacets.map(f => {
            const shareWith = parseJson(f.share_with_json, [])
            return {
              facet_id: f.facet_id,
              summary: f.summary,
              privacy: f.privacy,
              ...(shareWith.length ? { share_with: shareWith } : {}),
              origin: f.origin,
              source_count: parseJson(f.source_ids_json, []).length,
            }
          }),
        })
      }

      const appliedRelations = []
      for (const rid of changedRelationIds) {
        const rRow = this.db.prepare('SELECT id, source, target, type, content, circle_member, privacy, share_with_json, origin FROM relations WHERE id = ?').get(rid)
        if (!rRow) continue
        const shareWith = parseJson(rRow.share_with_json, [])
        appliedRelations.push({
          id: rRow.id,
          source: rRow.source,
          target: rRow.target,
          type: rRow.type,
          content: firstSentence(rRow.content, 140),
          circle_member: Boolean(rRow.circle_member),
          privacy: rRow.privacy,
          ...(shareWith.length ? { share_with: shareWith } : {}),
          origin: rRow.origin,
        })
      }

      const verboseRelationTypes = warnings.filter(w => w.code === 'verbose_relation_type').map(w => ({ id: w.id, type: w.type }))

      return {
        changed,
        revision: nextRev,
        ...(countNodeWrites ? { node_writes: {
          created, updated, merged: mergedNodesApplied.length, deleted: deletedNodeSet.size,
        } } : {}),
        changed_node_ids: [...changedNodeIds],
        changed_relation_ids: [...changedRelationIds],
        cited_source_ids: [...citedSourceIds],
        applied: {
          nodes: appliedNodes,
          relations: appliedRelations,
          ...(mergedNodesApplied.length ? { merged_nodes: mergedNodesApplied } : {}),
        },
        hygiene: {
          new_isolated_node_ids: newIsolatedNodeIds,
          untouched_adjacent_relations: untouchedAdjacent,
          verbose_relation_types: verboseRelationTypes,
        },
        ...(warnings.length ? { warnings } : {}),
      }
    })

    return tx()
  }

  async indexPendingEmbeddings({ signal, limit = 64, embedder = this.embedder } = {}) {
    if (!embedder || embedder.enabled === false) return { indexed: 0 }
    if (embedder.ensureLoaded && !(await embedder.ensureLoaded())) return { indexed: 0 }
    const dim = embedder.dim
    if (!dim) return { indexed: 0 }

    let indexed = 0
    let skipped = 0
    const pendingFacets = this.db.prepare(`
      SELECT f.node_id, f.facet_id, f.summary, f.content, f.updated_at, n.label, n.type
      FROM node_facets f JOIN nodes n ON n.id = f.node_id
      WHERE f.embedding_dim >= 0 AND (f.embedding IS NULL OR f.embedding_dim != ?)
      ORDER BY f.updated_at ASC, f.node_id ASC, f.facet_id ASC
      LIMIT ?
    `).all(dim, limit)

    for (const row of pendingFacets) {
      if (signal?.aborted || this.closed) break
      const title = `${row.label} (${row.type})`
      const body = row.content && row.content !== row.summary ? `${row.summary}\n${row.content}` : row.summary
      let vec = null
      try {
        vec = await embedder.embedDocument({ title, text: body }, { signal, truncate: true })
      } catch (err) {
        if (signal?.aborted || this.closed || err?.status === 429 || err?.name === 'TimeoutError') break
        console.warn(`[personal-store] skipping unembeddable facet ${row.node_id}#${row.facet_id}:`, err?.message || err)
      }
      if (signal?.aborted || this.closed || embedder._suspended) break
      if (!vec) {
        if (embedder.status && embedder.status()?.state !== 'ready') break
        this.db.prepare(`
          UPDATE node_facets SET embedding = NULL, embedding_dim = -1
          WHERE node_id = ? AND facet_id = ? AND updated_at = ?
        `).run(row.node_id, row.facet_id, row.updated_at)
        skipped++
        continue
      }
      const res = this.db.prepare(`
        UPDATE node_facets
        SET embedding = ?, embedding_dim = ?
        WHERE node_id = ? AND facet_id = ? AND updated_at = ? AND summary = ? AND content = ?
          AND EXISTS (SELECT 1 FROM nodes WHERE id = ? AND label = ? AND type = ?)
      `).run(
        vectorToBlob(vec), vec.length,
        row.node_id, row.facet_id, row.updated_at, row.summary, row.content,
        row.node_id, row.label, row.type
      )
      if (res.changes > 0) indexed++
      else skipped++
    }

    const remaining = limit - (indexed + skipped)
    if (remaining > 0 && !signal?.aborted && !this.closed) {
      const pendingRels = this.db.prepare(`
        SELECT r.id, r.source, r.target, r.type, r.content, r.updated_at, s.label AS source_label, t.label AS target_label
        FROM relations r
        JOIN nodes s ON s.id = r.source
        JOIN nodes t ON t.id = r.target
        WHERE r.embedding_dim >= 0 AND (r.embedding IS NULL OR r.embedding_dim != ?)
        ORDER BY r.updated_at ASC, r.id ASC
        LIMIT ?
      `).all(dim, remaining)
      for (const row of pendingRels) {
        if (signal?.aborted || this.closed) break
        const title = `${row.source_label} —[${row.type}]→ ${row.target_label}`
        let vec = null
        try {
          vec = await embedder.embedDocument({ title, text: row.content || title }, { signal, truncate: true })
        } catch (err) {
          if (signal?.aborted || this.closed || err?.status === 429 || err?.name === 'TimeoutError') break
          console.warn(`[personal-store] skipping unembeddable relation ${row.id}:`, err?.message || err)
        }
        if (signal?.aborted || this.closed || embedder._suspended) break
        if (!vec) {
          if (embedder.status && embedder.status()?.state !== 'ready') break
          this.db.prepare(`
            UPDATE relations SET embedding = NULL, embedding_dim = -1
            WHERE id = ? AND updated_at = ?
          `).run(row.id, row.updated_at)
          skipped++
          continue
        }
        const res = this.db.prepare(`
          UPDATE relations
          SET embedding = ?, embedding_dim = ?
          WHERE id = ? AND updated_at = ? AND source = ? AND target = ? AND type = ? AND content = ?
            AND EXISTS (SELECT 1 FROM nodes WHERE id = ? AND label = ?)
            AND EXISTS (SELECT 1 FROM nodes WHERE id = ? AND label = ?)
        `).run(
          vectorToBlob(vec), vec.length,
          row.id, row.updated_at, row.source, row.target, row.type, row.content,
          row.source, row.source_label, row.target, row.target_label
        )
        if (res.changes > 0) indexed++
        else skipped++
      }
    }

    return { indexed, skipped }
  }

  _isPersonNode(nodeRow) {
    const type = String(nodeRow?.type || '').trim().toLowerCase()
    const id = String(nodeRow?.id || '').trim().toLowerCase()
    // Imported v1 contacts retain the entities collection and its original category.
    return type === 'person' || id.startsWith('person:') ||
      (type === 'entities' && ['人物', 'person'].includes(String(nodeRow?.category || '').trim().toLowerCase()))
  }

  _resolveRecipientRow(rawEntry) {
    if (typeof rawEntry !== 'string' || !rawEntry.trim()) return null
    const trimmed = rawEntry.trim()
    const byId = this.resolveNodeRow(trimmed)
    if (byId) return byId
    const lower = trimmed.toLowerCase()
    const matched = new Map()
    const matchedKinds = new Set()
    const addMatches = (rows, kind) => {
      if (!rows.length) return
      matchedKinds.add(kind)
      for (const row of rows) {
        if (!matched.has(row.id)) matched.set(row.id, row)
      }
    }
    addMatches(this.db.prepare('SELECT * FROM nodes WHERE lower(label) = lower(?) ORDER BY id').all(trimmed), 'label')
    const candidates = this.db.prepare("SELECT * FROM nodes WHERE aliases_json != '[]' OR contacts_json != '[]' ORDER BY id").all()
    addMatches(candidates.filter(r => parseJson(r.aliases_json, []).some(a => String(a).toLowerCase() === lower)), 'alias')
    addMatches(candidates.filter(r => parseJson(r.contacts_json, []).some(c => c && c.account && String(c.account).toLowerCase() === lower)), 'contact account')
    addMatches(candidates.filter(r => parseJson(r.contacts_json, []).some(c => c && c.name && String(c.name).toLowerCase() === lower)), 'contact name')
    if (matched.size > 1) {
      const rows = [...matched.values()].sort((a, b) => a.id.localeCompare(b.id))
      const desc = rows.slice(0, 5).map(r => `${r.id} ("${r.label}"${r.brief ? ` — ${r.brief}` : ''})`).join(', ')
      const kindLabel = matchedKinds.size === 1 && !matchedKinds.has('label')
        ? ` ${[...matchedKinds][0]}`
        : ''
      throw fail('ambiguous_recipient', `Ambiguous recipient${kindLabel} "${trimmed}" matches multiple nodes: [${desc}]. Pass the exact node ID.`)
    }
    return matched.size === 1 ? [...matched.values()][0] : null
  }

  _collectRecipientCircles(nodeId) {
    const root = this.db.prepare('SELECT id, type, category FROM nodes WHERE id = ?').get(nodeId)
    if (root && !this._isPersonNode(root)) return []
    const rows = this.db.prepare(`
      SELECT n.id, n.label, n.type, n.category, r.type AS relation_type
      FROM relations r
      JOIN nodes n ON n.id = CASE WHEN r.source = ? THEN r.target ELSE r.source END
      WHERE (r.source = ? OR r.target = ?)
        AND r.circle_member = 1
        AND r.privacy != 'private'
      ORDER BY n.type, n.id
    `).all(nodeId, nodeId, nodeId)
    const seen = new Set()
    const circles = []
    for (const row of rows) {
      if (seen.has(row.id) || this._isPersonNode(row)) continue
      seen.add(row.id)
      circles.push({ id: row.id, label: row.label, type: row.type, relation_type: row.relation_type })
    }
    return circles
  }

  _resolveAudience(rawAudience) {
    if (rawAudience && typeof rawAudience === 'object' && rawAudience._scopeSets instanceof Map) {
      return rawAudience
    }
    const audience = normalizeAudience(rawAudience)
    if (audience.mode !== 'shared_with') return audience
    const scopeSets = new Map()
    const circleMap = new Map()
    for (const rid of audience.recipient_ids) {
      const scopes = new Set([rid])
      const resolved = this._resolveRecipientRow(rid)
      const canonicalId = resolved ? resolved.id : rid
      scopes.add(canonicalId)
      const circles = this._collectRecipientCircles(canonicalId)
      for (const c of circles) scopes.add(c.id)
      scopeSets.set(rid, scopes)
      circleMap.set(rid, circles)
    }
    Object.defineProperty(audience, '_scopeSets', { value: scopeSets, enumerable: false })
    Object.defineProperty(audience, '_circleMap', { value: circleMap, enumerable: false })
    return audience
  }

  _resolvePerspective(rawRecipient, audience) {
    if (audience.mode !== 'private_self' || rawRecipient === undefined || rawRecipient === null) return null
    const list = typeof rawRecipient === 'string'
      ? (rawRecipient.trim() ? [rawRecipient.trim()] : [])
      : normalizeStringArray(rawRecipient, 'recipient')
    if (!list.length) return null
    const resolvedIds = []
    const allCircles = []
    const seenCircles = new Set()
    for (const item of list) {
      const row = this._resolveRecipientRow(item)
      const id = row ? row.id : item
      resolvedIds.push(id)
      for (const c of this._collectRecipientCircles(id)) {
        if (!seenCircles.has(c.id)) {
          seenCircles.add(c.id)
          allCircles.push(c)
        }
      }
    }
    const sharedAudience = this._resolveAudience({ mode: 'shared_with', recipient_ids: resolvedIds })
    return {
      requested: list,
      recipient_ids: resolvedIds,
      circles: allCircles,
      sharedAudience,
    }
  }

  _nodeLabelMap() {
    const rows = this.db.prepare('SELECT id, label FROM nodes').all()
    return new Map(rows.map(r => [r.id, r.label]))
  }

  _labelMapForFacets(facets) {
    const ids = new Set()
    for (const f of facets) {
      for (const id of parseJson(f.share_with_json, [])) ids.add(id)
    }
    if (!ids.size) return new Map()
    const rows = this.db.prepare('SELECT id, label FROM nodes WHERE id IN (SELECT value FROM json_each(?))')
      .all(JSON.stringify([...ids]))
    return new Map(rows.map(r => [r.id, r.label]))
  }

  _formatShareWithLabels(shareWith, labelMap) {
    return shareWith.map(id => {
      const label = labelMap.get(id)
      return label && label !== id ? `${id}(${label})` : id
    })
  }

  _formatFacetScopeTag(facetRow, labelMap, perspective = null) {
    const shareWith = parseJson(facetRow.share_with_json, [])
    const targets = shareWith.length ? this._formatShareWithLabels(shareWith, labelMap).join(', ') : ''
    let head = facetRow.privacy === 'shared' && targets
      ? `shared -> ${targets}`
      : facetRow.privacy
    if (facetRow.sharing_basis) {
      head += ` | ${firstSentence(facetRow.sharing_basis, 80)}`
    }
    if (perspective) {
      const known = isVisibleToAudience(facetRow, perspective.sharedAudience)
      head += ` | known_to_recipient=${known ? 'yes' : 'no'}`
    }
    return head
  }

  _buildFacetScopes(visibleFacets, labelMap, perspective = null) {
    return visibleFacets.map(f => {
      const shareWith = parseJson(f.share_with_json, [])
      return {
        facet_id: f.facet_id,
        privacy: f.privacy,
        ...(shareWith.length ? {
          share_with: shareWith,
          share_with_labels: this._formatShareWithLabels(shareWith, labelMap),
        } : {}),
        ...(f.sharing_basis ? { sharing_basis: f.sharing_basis } : {}),
        ...(f.sharing_context ? { sharing_context: f.sharing_context } : {}),
        ...(perspective ? { known_to_recipient: isVisibleToAudience(f, perspective.sharedAudience) } : {}),
      }
    })
  }

  _visibleFacetsForNode(nodeId, audience) {
    const resolved = this._resolveAudience(audience)
    const rows = this.db.prepare('SELECT * FROM node_facets WHERE node_id = ? ORDER BY facet_id').all(nodeId)
    return rows.filter(f => isVisibleToAudience(f, resolved))
  }

  _isNodeVisible(nodeId, rawAudience) {
    return this._visibleNodeIds([nodeId], rawAudience).has(nodeId)
  }

  _projectFacet(row, audience, level, labelMap = null, perspective = null) {
    const base = {
      facet_id: row.facet_id,
      summary: row.summary,
      ...(level >= 2 ? { content: row.content } : {}),
      privacy: row.privacy,
      origin: row.origin,
      updated_at: row.updated_at,
    }
    if (audience.mode === 'private_self') {
      const shareWith = parseJson(row.share_with_json, [])
      if (shareWith.length) {
        base.share_with = shareWith
        if (labelMap) base.share_with_labels = this._formatShareWithLabels(shareWith, labelMap)
      }
      if (row.sharing_basis) base.sharing_basis = row.sharing_basis
      if (row.sharing_context) base.sharing_context = row.sharing_context
      base.source_ids = parseJson(row.source_ids_json, [])
      if (perspective) base.known_to_recipient = isVisibleToAudience(row, perspective.sharedAudience)
    }
    return base
  }

  _visibleNodeIds(nodeIds, rawAudience) {
    const audience = this._resolveAudience(rawAudience)
    const ids = nodeIds == null ? null : [...nodeIds]
    const visibleIds = new Set()
    if (ids?.length === 0) return visibleIds

    // Use one bind parameter even when a hub has thousands of endpoints.
    const query = `
      SELECT f.node_id, f.privacy, f.share_with_json
      FROM node_facets f JOIN nodes n ON n.id = f.node_id
    `
    const facets = ids === null
      ? this.db.prepare(query).all()
      : this.db.prepare(`${query} WHERE f.node_id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(ids))
    for (const facet of facets) {
      if (isVisibleToAudience(facet, audience)) visibleIds.add(facet.node_id)
    }
    return visibleIds
  }

  _visibleRelationsForNode(nodeId, rawAudience, level = 2, { maxRelations } = {}) {
    const audience = this._resolveAudience(rawAudience)
    let effectiveLimit = level === 1 ? DEFAULT_L1_MAX_RELATIONS : null
    if (maxRelations !== undefined) {
      effectiveLimit = maxRelations === null ? null : Math.max(0, Number(maxRelations) || 0)
    }
    const rows = this.db.prepare(`
      SELECT * FROM relations WHERE source = ? OR target = ? ORDER BY updated_at DESC, weight DESC, id
    `).all(nodeId, nodeId).filter(rel => isVisibleToAudience(rel, audience))
    if (!rows.length) return { relations: [], totalCount: 0, truncated: false }

    const peerIdFor = rel => rel.source === nodeId ? rel.target : rel.source
    const visiblePeerIds = this._visibleNodeIds(new Set(rows.map(peerIdFor)), audience)
    const visibleEdges = rows.filter(rel => visiblePeerIds.has(peerIdFor(rel)))
    const totalCount = visibleEdges.length
    const selected = effectiveLimit === null ? visibleEdges : visibleEdges.slice(0, effectiveLimit)
    if (!selected.length) return { relations: [], totalCount, truncated: totalCount > 0 }

    const selectedPeerIds = new Set(selected.map(peerIdFor))
    const peers = this.db.prepare(`
      SELECT id, uri, label, type FROM nodes WHERE id IN (SELECT value FROM json_each(?))
    `).all(JSON.stringify([...selectedPeerIds]))
    const peersById = new Map(peers.map(peer => [peer.id, peer]))
    const relations = []
    for (const rel of selected) {
      const peer = peersById.get(peerIdFor(rel))
      if (!peer) continue
      const entry = {
        id: rel.id,
        direction: rel.source === nodeId ? 'out' : 'in',
        source: rel.source,
        target: rel.target,
        type: rel.type,
        peer_id: peer.id,
        peer_uri: peer.uri,
        peer_label: peer.label,
        peer_type: peer.type,
        content: rel.content,
        weight: rel.weight,
        privacy: rel.privacy,
        origin: rel.origin,
      }
      if (audience.mode === 'private_self') {
        entry.circle_member = Boolean(rel.circle_member)
        const shareWith = parseJson(rel.share_with_json, [])
        if (shareWith.length) entry.share_with = shareWith
        if (rel.sharing_basis) entry.sharing_basis = rel.sharing_basis
        entry.source_ids = parseJson(rel.source_ids_json, [])
      }
      relations.push(entry)
    }
    return { relations, totalCount, truncated: totalCount > relations.length }
  }

  _visibleRelationCounts(nodeIds, audience) {
    const counts = new Map()
    if (!nodeIds.size) return counts
    const ids = JSON.stringify([...nodeIds])
    const adjacent = this.db.prepare(`
      SELECT source, target, privacy, share_with_json FROM relations
      WHERE source IN (SELECT value FROM json_each(?)) OR target IN (SELECT value FROM json_each(?))
    `).all(ids, ids)
    const visibleEdges = []
    const endpointIds = new Set()
    for (const edge of adjacent) {
      if (!isVisibleToAudience(edge, audience)) continue
      visibleEdges.push(edge)
      endpointIds.add(edge.source)
      endpointIds.add(edge.target)
    }

    if (!visibleEdges.length) return counts
    const visibleIds = this._visibleNodeIds(endpointIds, audience)

    for (const { source, target } of visibleEdges) {
      if (!visibleIds.has(source) || !visibleIds.has(target)) continue
      if (nodeIds.has(source)) counts.set(source, (counts.get(source) || 0) + 1)
      if (target !== source && nodeIds.has(target)) counts.set(target, (counts.get(target) || 0) + 1)
    }
    return counts
  }

  _safeBriefForAudience(nodeRow, visibleFacets, audience) {
    if (audience.mode === 'private_self') return nodeRow.brief || firstSentence(visibleFacets[0]?.summary || '', 120)
    if (nodeRow.brief && nodeRow.brief_privacy === 'public') return nodeRow.brief
    return firstSentence(visibleFacets[0]?.summary || '', 120)
  }

  _renderNodeContent(nodeRow, facets, relations, evidence, level, audience, labelMap = null, perspective = null) {
    const safeBrief = this._safeBriefForAudience(nodeRow, facets, audience)
    if (level === 0) {
      return safeBrief ? `${nodeRow.label} (${nodeRow.type}) — ${safeBrief}` : `${nodeRow.label} (${nodeRow.type})`
    }
    if (level === 1) {
      const lines = [`# ${nodeRow.label} [${nodeRow.type}]`]
      if (safeBrief) lines.push(safeBrief)
      const visibleContacts = visibleContactsForAudience(parseJson(nodeRow.contacts_json, []), audience)
      if (visibleContacts.length) {
        lines.push(`Contacts: ${formatContactsSignpost(visibleContacts, 8)}`)
      }
      for (const f of facets) {
        if (audience.mode === 'private_self' && labelMap) {
          lines.push(`- [${f.facet_id} | ${this._formatFacetScopeTag(f, labelMap, perspective)}] ${f.summary}`)
        } else {
          const prefix = facets.length > 1 ? `[${f.facet_id}/${f.privacy}] ` : ''
          lines.push(`- ${prefix}${f.summary}`)
        }
      }
      if (relations.length) {
        lines.push('', '## Relations')
        for (const r of relations.slice(0, DEFAULT_L1_MAX_RELATIONS)) {
          const arrow = r.direction === 'out' ? `—[${r.type}]→ ${r.peer_label}` : `←[${r.type}]— ${r.peer_label}`
          lines.push(`- ${arrow}${r.content ? ': ' + firstSentence(r.content, 100) : ''}`)
        }
      }
      return lines.join('\n')
    }
    // Level 2: preserve exact single-facet content so `mem.update({oldText, newText})` works cleanly.
    let body
    if (facets.length === 1 && facets[0].facet_id === 'main' && !perspective) {
      body = facets[0].content
    } else if (audience.mode === 'private_self' && labelMap) {
      body = facets.map(f => `## ${f.facet_id} [${this._formatFacetScopeTag(f, labelMap, perspective)}]\n${f.content}`).join('\n\n')
    } else {
      body = facets.map(f => `## ${f.facet_id} (${f.privacy})\n${f.content}`).join('\n\n')
    }
    if (level === 2) return body

    // Level 3: private_self raw evidence appended cleanly.
    const evLines = evidence.map(ev => {
      const meta = [ev.channel, ev.recorded_at, ev.speaker, ev.locator].filter(Boolean).join(' | ')
      return `- [${ev.source_id}]${meta ? ` (${meta})` : ''}: ${ev.excerpt}`
    })
    return evLines.length ? `${body}\n\n## Raw Evidence (L3)\n${evLines.join('\n')}` : body
  }

  getNode(keyOrId, { level = 2, audience: rawAudience, recipient, recipient_ids, recipientIds, includeProvenance = false, maxRelations, _labelMap = null, _perspective = undefined, _skipRelations = false, _render = true } = {}) {
    const audience = this._resolveAudience(rawAudience)
    if (![0, 1, 2, 3].includes(level)) throw fail('invalid_query', 'level must be 0, 1, 2, or 3')
    if (level === 3 && audience.mode !== 'private_self') {
      throw fail('forbidden_level', 'L3 raw evidence is restricted to audience.mode = "private_self"', 403)
    }
    const nodeRow = this.resolveNodeRow(keyOrId)
    if (!nodeRow) return null
    const visibleFacets = this._visibleFacetsForNode(nodeRow.id, audience)
    if (!visibleFacets.length) return null

    const perspective = _perspective !== undefined
      ? _perspective
      : this._resolvePerspective(recipient ?? recipient_ids ?? recipientIds, audience)
    const labelMap = audience.mode === 'private_self' ? (_labelMap || this._labelMapForFacets(visibleFacets)) : null

    const relResult = (level >= 1 && (!_skipRelations || level === 3))
      ? this._visibleRelationsForNode(nodeRow.id, audience, level, { maxRelations })
      : null
    const relations = relResult?.relations ?? []
    let evidence = []
    if (level === 3) {
      const sids = new Set()
      for (const f of visibleFacets) for (const sid of parseJson(f.source_ids_json, [])) sids.add(sid)
      for (const r of relations) for (const sid of r.source_ids || []) sids.add(sid)
      if (sids.size) {
        evidence = this.db.prepare(`
          SELECT * FROM evidence_sources WHERE source_id IN (SELECT value FROM json_each(?)) ORDER BY recorded_at, source_id
        `).all(JSON.stringify([...sids]))
      }
    }

    const projectedFacets = level >= 1 ? visibleFacets.map(f => this._projectFacet(f, audience, level, labelMap, perspective)) : []
    const content = _render
      ? this._renderNodeContent(nodeRow, visibleFacets, relations, evidence, level, audience, labelMap, perspective)
      : ''
    const safeBrief = this._safeBriefForAudience(nodeRow, visibleFacets, audience)
    const allSourceIds = audience.mode === 'private_self'
      ? [...new Set(visibleFacets.flatMap(f => parseJson(f.source_ids_json, [])))]
      : []
    const scopes = audience.mode === 'private_self'
      ? this._buildFacetScopes(visibleFacets, labelMap, perspective)
      : undefined
    const visibleContacts = visibleContactsForAudience(parseJson(nodeRow.contacts_json, []), audience)
    const storedExtra = audience.mode === 'private_self' ? parseJson(nodeRow.extra_json, {}) : {}
    const { relation_count, relations_truncated, ...extra } = storedExtra ?? {}

    return {
      ...extra,
      id: nodeRow.id,
      uri: nodeRow.uri,
      key: nodeRow.uri,
      type: nodeRow.type,
      category: nodeRow.category,
      label: nodeRow.label,
      title: nodeRow.label,
      brief: safeBrief,
      level,
      ...(audience.mode === 'private_self' ? { core: Boolean(nodeRow.core) } : {}),
      ...(audience.mode === 'private_self' || visibleContacts.length ? { contacts: visibleContacts } : {}),
      content,
      facets: projectedFacets,
      relations,
      ...(relResult ? { relation_count: relResult.totalCount, relations_truncated: relResult.truncated } : {}),
      ...(scopes ? { scopes } : {}),
      ...(perspective ? { recipient_context: { recipient_ids: perspective.recipient_ids, circles: perspective.circles } } : {}),
      ...(level === 3 ? { evidence } : {}),
      created_at: nodeRow.created_at,
      updated_at: nodeRow.updated_at,
      ...(audience.mode === 'private_self' ? {
        aliases: parseJson(nodeRow.aliases_json, []),
        tags: parseJson(nodeRow.tags_json, []),
        project_id: nodeRow.project_id,
        occurred_at: nodeRow.occurred_at,
        source_ids: allSourceIds,
      } : {}),
      ...(includeProvenance && audience.mode === 'private_self' ? {
        memory: {
          memory_type: nodeRow.type,
          created_at: nodeRow.created_at,
          updated_at: nodeRow.updated_at,
          source_extraction_ids: allSourceIds,
          version: this.getRevision(),
        },
      } : {}),
    }
  }

  neighbors({ id, depth = 1, exclude_ids = [], excludeIds, audience: rawAudience, recipient, recipient_ids, recipientIds, level = 0, limit = 50, offset = 0 } = {}) {
    const audience = this._resolveAudience(rawAudience)
    const perspective = this._resolvePerspective(recipient ?? recipient_ids ?? recipientIds, audience)
    const labelMap = null
    if (!Number.isInteger(depth) || depth < 1 || depth > 3) throw fail('invalid_query', 'depth must be an integer from 1 to 3')
    if (![0, 1, 2].includes(level)) throw fail('invalid_query', 'neighbors level must be 0, 1, or 2')
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw fail('invalid_query', 'limit must be an integer from 1 to 200')
    if (!Number.isInteger(offset) || offset < 0) throw fail('invalid_query', 'offset must be a non-negative integer')
    const rootRow = this._resolveRecipientRow(id)
    if (!rootRow || !this._isNodeVisible(rootRow.id, audience)) {
      throw fail('not_found', `Node not found or not visible: ${id}`, 404)
    }
    const excluded = new Set(normalizeStringArray(exclude_ids?.length ? exclude_ids : (excludeIds ?? []), 'exclude_ids'))
    excluded.delete(rootRow.id)

    const visited = new Map([[rootRow.id, 0]])
    const queue = [{ nodeId: rootRow.id, hop: 0 }]
    const traversedEdges = new Map()

    while (queue.length) {
      const { nodeId, hop } = queue.shift()
      if (hop >= depth) continue
      if (hop > 0 && excluded.has(nodeId)) continue
      const peerIdFor = edge => edge.source === nodeId ? edge.target : edge.source
      const edges = this.db.prepare('SELECT * FROM relations WHERE source = ? OR target = ? ORDER BY updated_at DESC, id').all(nodeId, nodeId)
        .filter(edge => isVisibleToAudience(edge, audience) && !excluded.has(peerIdFor(edge)))
      const visiblePeerIds = this._visibleNodeIds(new Set(edges.map(peerIdFor)), audience)
      for (const edge of edges) {
        const peerId = peerIdFor(edge)
        if (!visiblePeerIds.has(peerId)) continue
        traversedEdges.set(edge.id, edge)
        if (!visited.has(peerId)) {
          visited.set(peerId, hop + 1)
          queue.push({ nodeId: peerId, hop: hop + 1 })
        }
      }
    }

    visited.delete(rootRow.id)
    const sortedNeighbors = [...visited.entries()]
      .sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0]))
    const total = sortedNeighbors.length
    const nodeOptions = { audience, _labelMap: labelMap, _perspective: perspective, _skipRelations: true }
    const paged = sortedNeighbors
      .slice(offset, offset + limit)
      .map(([nid, hop]) => {
        const node = this.getNode(nid, { ...nodeOptions, level })
        return node ? { hop, ...node } : null
      })
      .filter(Boolean)
    const visibleNodeSet = new Set([rootRow.id, ...paged.map(n => n.id)])
    const relationCounts = this._visibleRelationCounts(visibleNodeSet, audience)
    const withRelationCount = ({ relations, ...node }) => ({
      ...node,
      relation_count: relationCounts.get(node.id) || 0,
    })
    const relations = [...traversedEdges.values()]
      .filter(e => visibleNodeSet.has(e.source) && visibleNodeSet.has(e.target))
      .map(e => {
        const shareWith = parseJson(e.share_with_json, [])
        return {
          id: e.id,
          source: e.source,
          target: e.target,
          type: e.type,
          content: level >= 1 ? e.content : firstSentence(e.content, 120),
          privacy: e.privacy,
          origin: e.origin,
          ...(audience.mode === 'private_self' ? { circle_member: Boolean(e.circle_member) } : {}),
          ...(audience.mode === 'private_self' && shareWith.length ? { share_with: shareWith } : {}),
          ...(perspective ? { known_to_recipient: isVisibleToAudience(e, perspective.sharedAudience) } : {}),
        }
      })

    const rootCircles = audience.mode === 'private_self' ? this._collectRecipientCircles(rootRow.id) : undefined
    const root = this.getNode(rootRow.id, { ...nodeOptions, level: Math.min(level, 1) })
    return {
      root: root ? withRelationCount(root) : null,
      ...(rootCircles?.length ? { circles: rootCircles } : {}),
      ...(perspective ? { recipient_context: { recipient_ids: perspective.recipient_ids, circles: perspective.circles } } : {}),
      depth,
      level,
      neighbors: paged.map(withRelationCount),
      relations,
      offset,
      limit,
      total,
      has_more: offset + limit < total,
    }
  }

  _nodeHit(projected, previewText, extra = {}) {
    const { relations, facets, ...compactProjected } = projected
    return {
      ...compactProjected,
      summary: projected.brief,
      preview: previewText,
      abstract: previewText,
      content: previewText,
      relation_count: projected.relation_count ?? relations.length,
      facet_count: facets.length,
      contextType: 'memory',
      truncated: false,
      ...extra,
    }
  }

  search(options = {}) {
    const audience = this._resolveAudience(options.audience)
    const perspective = this._resolvePerspective(options.recipient ?? options.recipient_ids ?? options.recipientIds, audience)
    const labelMap = null
    const rawQuery = typeof options.query === 'string' ? options.query.trim() : ''
    const keywords = options.keywords ? normalizeStringArray(options.keywords, 'keywords') : []
    const matchMode = options.match_mode || options.matchMode || 'any'
    if (!['all', 'any'].includes(matchMode)) throw fail('invalid_query', "match_mode must be 'all' or 'any'")
    const level = options.level === undefined ? 2 : Number(options.level)
    if (![0, 1, 2].includes(level)) throw fail('invalid_query', 'search level must be 0, 1, or 2')
    const limit = options.limit === undefined ? 10 : Number(options.limit)
    if (!Number.isInteger(limit) || limit < 0 || limit > 100) throw fail('invalid_query', 'limit must be an integer in [0, 100]')
    if (limit === 0) return []

    const nowMs = Date.now()
    const timeField = options.timeField === 'created_at' ? 'created_at' : 'updated_at'
    const sinceMs = parseTimeBound(options.since, 'since', nowMs)
    const untilMs = parseTimeBound(options.until, 'until', nowMs)
    if (sinceMs !== undefined && untilMs !== undefined && sinceMs > untilMs) {
      throw fail('invalid_query', 'since must not be after until')
    }
    const protection = eventTimeDecay(options, { automatic: options.mode === 'recall' })
    const requiredTags = options.tags ? normalizeTags(options.tags) : null
    const typeFilter = options.type
      ? normalizeStringArray(Array.isArray(options.type) ? options.type : [options.type], 'type')
      : (options.memoryType ? [String(options.memoryType).trim()] : null)
    const privacyFilter = options.privacy
      ? normalizeStringArray(Array.isArray(options.privacy) ? options.privacy : [options.privacy], 'privacy')
      : null
    const kindFilter = options.kind || null
    const projectId = options.projectId || null
    const rawTargetPrefix = options.targetUri || options.prefix || null
    const uriPrefix = rawTargetPrefix ? this.canonicalUri(rawTargetPrefix) : null
    const excludedUris = new Set((options.excludeUris || []).map(u => this.canonicalUri(u)))
    const minScore = options.minScore ?? options.min_score

    // Separate prose punctuation from search terms. Keep identifier separators
    // such as hyphens, dots and namespace colons within the term.
    const terms = rawQuery
      ? [...new Set(rawQuery.toLowerCase().split(/[\s,，、;；：!?！？。]+/).filter(Boolean))]
      : []

    // Fast FTS5 candidate pre-scoring.
    const ftsScores = new Map()
    const kwLower = keywords.map(k => k.toLowerCase())
    const ftsQueryExpr = ftsMatchExpression(terms, matchMode, { exactAll: false })
    const ftsKwExpr = kwLower.length ? ftsMatchExpression(kwLower, matchMode, { exactAll: true }) : ''
    const ftsExpr = [ftsQueryExpr, ftsKwExpr].filter(Boolean).join(' OR ')
    if (ftsExpr) {
      try {
        const rows = this.db.prepare(
          'SELECT doc_key, bm25(search_fts, 10.0, 3.0, 4.0) AS rank FROM search_fts WHERE search_fts MATCH ? ORDER BY rank LIMIT 200'
        ).all(ftsExpr)
        for (const r of rows) ftsScores.set(r.doc_key, Math.max(0.1, -Number(r.rank || 0)))
      } catch { /* fallback to substring scan below */ }
    }

    const queryVec = options.queryVector || null
    const calibrate = options.calibrateCosine || (sim => Math.max(0, Math.min(1, (sim - 0.35) / 0.45)))
    const queryBigrams = rawQuery.length >= 2 ? cjkBigrams(rawQuery) : []

    const nodeBest = new Map()
    const visibleRelCountByNode = new Map()
    const relationCandidates = []
    let nodeLabelById = null
    let visibleNodeIds = null

    const isOwnerAudience = audience.mode === 'private_self'
    const matchesNodeFilters = nodeRow => {
      if (uriPrefix && nodeRow.uri !== uriPrefix && !nodeRow.uri.startsWith(uriPrefix + '/')) return false
      if (excludedUris.has(nodeRow.uri)) return false
      if (projectId && (!isOwnerAudience || nodeRow.project_id !== projectId)) return false
      if (typeFilter && !typeFilter.some(t => nodeRow.type === t || (t === 'entities' && !['events', 'preferences', 'profile'].includes(nodeRow.type)) || (t === 'events' && nodeRow.type === 'event') || (t === 'preferences' && nodeRow.type === 'preference'))) {
        return false
      }
      if (requiredTags?.length) {
        const nodeTags = new Set(isOwnerAudience ? parseJson(nodeRow.tags_json, []) : [])
        nodeTags.add(`memory_type=${nodeRow.type}`)
        if (isOwnerAudience) {
          if (nodeRow.project_id) nodeTags.add(`project_id=${nodeRow.project_id.toLowerCase()}`)
          if (nodeRow.source_app_id) nodeTags.add(`source_app=${nodeRow.source_app_id.toLowerCase()}`)
          if (nodeRow.core) nodeTags.add('core=true')
        }
        if (!requiredTags.every(t => nodeTags.has(t))) return false
      }
      const ts = Date.parse(nodeRow[timeField] || '')
      if (sinceMs !== undefined && (!Number.isFinite(ts) || ts < sinceMs)) return false
      if (untilMs !== undefined && (!Number.isFinite(ts) || ts > untilMs)) return false
      return true
    }

    if (!kindFilter || kindFilter === 'node') {
      const allNodes = this.db.prepare('SELECT * FROM nodes').all()
      nodeLabelById = new Map(allNodes.map(n => [n.id, n.label]))
      const allFacets = this.db.prepare('SELECT * FROM node_facets').all()
      const facetsByNode = new Map()
      visibleNodeIds = new Set()
      for (const f of allFacets) {
        if (!isVisibleToAudience(f, audience)) continue
        visibleNodeIds.add(f.node_id)
        if (privacyFilter && !privacyFilter.includes(f.privacy)) continue
        let list = facetsByNode.get(f.node_id)
        if (!list) { list = []; facetsByNode.set(f.node_id, list) }
        list.push(f)
      }

      const relContextByNode = new Map()
      const allVisibleRels = this.db.prepare('SELECT source, target, type, content, privacy, share_with_json FROM relations').all()
      for (const r of allVisibleRels) {
        if (!isVisibleToAudience(r, audience)) continue
        if (visibleNodeIds.has(r.source) && visibleNodeIds.has(r.target) && nodeLabelById.has(r.source) && nodeLabelById.has(r.target)) {
          visibleRelCountByNode.set(r.source, (visibleRelCountByNode.get(r.source) || 0) + 1)
          if (r.target !== r.source) {
            visibleRelCountByNode.set(r.target, (visibleRelCountByNode.get(r.target) || 0) + 1)
          }
        }
        if (!facetsByNode.has(r.source) || !facetsByNode.has(r.target)) continue
        const sText = `${r.type} ${nodeLabelById.get(r.target) || ''} ${r.content || ''}`.toLowerCase()
        const tText = `${r.type} ${nodeLabelById.get(r.source) || ''} ${r.content || ''}`.toLowerCase()
        relContextByNode.set(r.source, (relContextByNode.get(r.source) || '') + ' ' + sText)
        relContextByNode.set(r.target, (relContextByNode.get(r.target) || '') + ' ' + tText)
      }

      // Do not depend on a small model repeating every detail of an update.
      // Project the linked, complete quotations for private owner searches
      // only. Read them once per query without copying L3 into the graph.
      const quotesByNode = new Map()
      if (isOwnerAudience && !perspective && level === 2 && options.mode === 'search') {
        const refs = new Map()
        for (const [nodeId, facets] of facetsByNode) {
          for (const facet of facets) {
            if (facet.privacy !== 'private' || facet.origin !== 'auto') continue
            const ids = parseJson(facet.source_ids_json, [])
            // A first summary can omit details just as an update can. The
            // quote marker already proves this was a selected whole block.
            for (const id of ids.slice(-6)) {
              if (!id.startsWith('wm:quote:')) continue
              if (!refs.has(nodeId)) refs.set(nodeId, new Set())
              refs.get(nodeId).add(id)
            }
          }
        }
        if (refs.size) {
          const keys = [...new Set([...refs.values()].flatMap(ids => [...ids]))]
          const rows = this.db.prepare(`SELECT source_id, excerpt FROM evidence_sources
            WHERE channel='working_memory' AND source_id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(keys))
          const quotes = new Map(rows.map(row => [row.source_id, row.excerpt]))
          for (const [nodeId, ids] of refs) {
            const originals = [...ids].map(id => quotes.get(id)).filter(Boolean)
            if (originals.length) quotesByNode.set(nodeId, originals)
          }
        }
      }

      const rawQueryLower = rawQuery.trim().toLowerCase()
      const keywordsLower = keywords.map(kw => String(kw || '').trim().toLowerCase()).filter(Boolean)
      const rawCosines = []
      const nodeEntries = []
      for (const nodeRow of allNodes) {
        const facets = facetsByNode.get(nodeRow.id)
        if (!facets?.length || !matchesNodeFilters(nodeRow)) continue
        let bestCos = null
        let bestLex = 0
        let matchedTerms = 0
        const visibleAliasesLower = isOwnerAudience
          ? parseJson(nodeRow.aliases_json, []).map(a => String(a || '').trim().toLowerCase()).filter(Boolean)
          : []
        const aliasesText = visibleAliasesLower.join(' ')
        const visibleContacts = visibleContactsForAudience(parseJson(nodeRow.contacts_json, []), audience)
        const contactAccountsLower = visibleContacts.map(c => String(c.account || '').trim().toLowerCase()).filter(Boolean)
        const contactNamesLower = visibleContacts.map(c => String(c.name || '').trim().toLowerCase()).filter(Boolean)
        const contactsText = visibleContacts.map(c => [c.channel, c.account, c.name, c.note].filter(Boolean).join(' ')).join(' ').toLowerCase()
        const idText = nodeRow.id.toLowerCase()
        const labelLower = String(nodeRow.label || '').trim().toLowerCase()
        const labelText = `${labelLower} ${aliasesText}`.trim()
        const idLabel = `${idText} ${labelText} ${contactsText}`.trim()
        const visibleBrief = this._safeBriefForAudience(nodeRow, facets, audience)
        const originals = quotesByNode.get(nodeRow.id)
        const bodyAll = [visibleBrief, ...facets.map(f => `${f.summary} ${f.content}`), ...(originals || [])].join('\n').toLowerCase()
        const relText = relContextByNode.get(nodeRow.id) || ''

        const identityNames = new Set()
        if (labelLower) identityNames.add(labelLower)
        for (const a of visibleAliasesLower) identityNames.add(a)
        for (const cn of contactNamesLower) identityNames.add(cn)

        let exactAccountHit = false
        let exactIdentityTier = 0 // 2 = full query or exact keyword hits canonical id/label/alias/contact-name; 1 = sub-term (len>=2) exact identity hit
        if (rawQueryLower) {
          if (contactAccountsLower.includes(rawQueryLower)) exactAccountHit = true
          if (idText === rawQueryLower || identityNames.has(rawQueryLower)) exactIdentityTier = 2
        }
        if (exactIdentityTier < 2 && keywordsLower.length) {
          for (const kw of keywordsLower) {
            if (contactAccountsLower.includes(kw)) exactAccountHit = true
            if (idText === kw || identityNames.has(kw)) { exactIdentityTier = 2; break }
          }
        }
        if (terms.length) {
          for (const term of terms) {
            let s = 0
            if (contactAccountsLower.some(acc => acc === term)) { s += 14; exactAccountHit = true }
            else if (contactAccountsLower.some(acc => acc.includes(term))) s += 11
            if (idText === term) { s += 16; exactIdentityTier = Math.max(exactIdentityTier, 2) }
            else if (idText.includes(term)) s += 10
            if (term.length >= 2 && identityNames.has(term)) { s += 16; exactIdentityTier = Math.max(exactIdentityTier, 1) }
            else if (labelText.includes(term)) s += 9
            if (contactsText && contactsText.includes(term)) s += 7
            if (nodeRow.type.toLowerCase().includes(term)) s += 5
            if (bodyAll.includes(term)) s += 4
            if (relText && relText.includes(term)) s += 3
            if (s === 0 && term.length >= 3 && CJK_RE.test(term)) {
              const bgs = cjkBigrams(term)
              let labelBgHits = 0
              let bodyBgHits = 0
              for (const bg of bgs) {
                if (labelText.includes(bg)) labelBgHits++
                else if (bodyAll.includes(bg) || relText.includes(bg)) bodyBgHits++
              }
              if (labelBgHits > 0) s += labelBgHits * 4.5
              if (bodyBgHits >= 2 || (labelBgHits > 0 && bodyBgHits > 0)) s += bodyBgHits * 2
            }
            if (s > 0) { matchedTerms++; bestLex += s }
          }
          if (matchMode === 'all' && !queryVec && matchedTerms < terms.length && queryBigrams.length === 0) continue
        }
        const allowFtsBoost = isOwnerAudience || bestLex > 0
        for (const f of facets) {
          if (allowFtsBoost) {
            const fts = ftsScores.get(`facet:${nodeRow.id}:${f.facet_id}`) || 0
            if (fts > bestLex) bestLex = Math.max(bestLex, fts)
          }
          if (queryVec && f.embedding) {
            const cos = cosineWithBlob(queryVec, f.embedding)
            if (cos !== null && (bestCos === null || cos > bestCos)) bestCos = cos
          }
        }
        const kwHits = keywords.filter(kw => idLabel.includes(kw.toLowerCase()) || bodyAll.includes(kw.toLowerCase()))
        if (bestCos !== null) rawCosines.push(bestCos)
        nodeEntries.push({ nodeRow, facets, bestCos, bestLex, matchedTerms, kwHits, exactAccountHit, exactIdentityTier })
      }

      for (const item of nodeEntries) {
        const { nodeRow, facets, bestCos, bestLex, matchedTerms, kwHits, exactAccountHit, exactIdentityTier } = item
        const hasSemantic = bestCos !== null && rawQuery.length > 0
        const semScore = hasSemantic ? calibrate(bestCos, rawCosines) : 0
        let lexNorm = bestLex > 0
          ? Math.min(0.95, 0.55 + Math.min(matchedTerms, 4) * 0.08 + Math.min(bestLex, 30) * 0.008)
          : 0
        if (exactIdentityTier === 1) lexNorm = Math.max(lexNorm, 0.92)
        if (exactIdentityTier >= 2 || exactAccountHit) lexNorm = Math.max(lexNorm, 0.97)
        let combined = Math.max(semScore, lexNorm)
        if (semScore > 0.5 && lexNorm > 0.5) {
          const synergy = Math.min(0.99, Math.max(semScore, lexNorm) + Math.min(semScore, lexNorm) * 0.06)
          combined = Math.max(combined, synergy)
        }
        if (!rawQuery && !keywords.length) combined = 0.8

        if (protection && (nodeRow.type === 'event' || nodeRow.type === 'events')) {
          combined *= decayFactor(nodeRow.occurred_at || nodeRow.updated_at, protection, nowMs)
        }

        const sources = []
        if (hasSemantic && (semScore >= 0.48 || (!bestLex && !kwHits.length))) sources.push('semantic')
        if (bestLex > 0 || kwHits.length > 0) sources.push('keyword')
        if (rawQuery && combined <= 0 && !kwHits.length) continue
        if (matchMode === 'all' && terms.length > 1 && matchedTerms < terms.length && semScore < 0.62) continue
        if (minScore !== undefined && combined < minScore && !kwHits.length) continue

        nodeBest.set(nodeRow.id, {
          kind: 'node',
          nodeRow,
          facets, originals: quotesByNode.get(nodeRow.id),
          // Lexical scores saturate on long queries. Resolve equal scores
          // using coverage before falling back to last edit time.
          matchedTerms: quotesByNode.size ? matchedTerms : 0,
          score: Number(combined.toFixed(4)),
          semanticScore: hasSemantic ? Number(semScore.toFixed(4)) : null,
          kwHits,
          retrievalSources: sources.length ? sources : ['semantic'],
        })
      }
    }

    if (!uriPrefix && (kindFilter === 'relation' || options.includeRelations === true)) {
      const rels = this.db.prepare('SELECT * FROM relations').all()
      const labelById = nodeLabelById || this._nodeLabelMap()
      const relEndpointVisibleIds = (isOwnerAudience ? labelById : visibleNodeIds) ?? this._visibleNodeIds(null, audience)
      const rawRelCosines = []
      const stagedRels = []
      for (const rel of rels) {
        if (!isVisibleToAudience(rel, audience)) continue
        if (privacyFilter && !privacyFilter.includes(rel.privacy)) continue
        if (!relEndpointVisibleIds.has(rel.source) || !relEndpointVisibleIds.has(rel.target)) continue
        const srcLabel = labelById.get(rel.source) || ''
        const dstLabel = labelById.get(rel.target) || ''
        const endpointText = `${srcLabel} ${dstLabel}`.toLowerCase()
        const full = `${rel.id} ${rel.type} ${rel.content} ${endpointText}`.toLowerCase()
        let matched = 0
        let lex = ftsScores.get(`relation:${rel.id}`) || 0
        for (const term of terms) {
          if (full.includes(term)) { matched++; lex += endpointText.includes(term) ? 6 : 5 }
        }
        if (matchMode === 'all' && terms.length && matched < terms.length) continue
        const cos = (queryVec && rel.embedding) ? cosineWithBlob(queryVec, rel.embedding) : null
        if (cos !== null) rawRelCosines.push(cos)
        stagedRels.push({ rel, srcLabel, dstLabel, matched, lex, cos })
      }
      for (const { rel, srcLabel, dstLabel, matched, lex, cos } of stagedRels) {
        const sem = (cos !== null && rawQuery.length > 0) ? calibrate(cos, rawRelCosines) : 0
        const score = Math.max(sem, lex > 0 ? Math.min(0.94, 0.55 + matched * 0.08 + Math.min(lex, 20) * 0.008) : 0)
        if (rawQuery && score <= 0) continue
        if (minScore !== undefined && score < minScore) continue
        relationCandidates.push({
          kind: 'relation',
          id: rel.id,
          key: rel.id,
          title: `${srcLabel || rel.source} —[${rel.type}]→ ${dstLabel || rel.target}`,
          source: rel.source,
          source_label: srcLabel,
          target: rel.target,
          target_label: dstLabel,
          type: rel.type,
          content: rel.content,
          abstract: rel.content || `${srcLabel || rel.source} ${rel.type} ${dstLabel || rel.target}`,
          privacy: rel.privacy,
          origin: rel.origin,
          ...(isOwnerAudience ? { circle_member: Boolean(rel.circle_member) } : {}),
          score: Number(score.toFixed(4)),
          truncated: false,
        })
      }
    }

    const sortedNodes = [...nodeBest.values()]
      .sort((a, b) => b.score - a.score || b.matchedTerms - a.matchedTerms ||
        b.nodeRow.updated_at.localeCompare(a.nodeRow.updated_at))
      .slice(0, limit)
      .map(entry => {
        const projected = this.getNode(entry.nodeRow.id, {
          level,
          audience,
          includeProvenance: options.includeProvenance === true,
          _labelMap: labelMap,
          _perspective: perspective,
          _skipRelations: true,
        })
        const preview = entry.originals
          ? [projected.content, '[Source observations in submission order; earlier values may be superseded]', ...entry.originals.map(text => JSON.stringify(text))].join('\n')
          : projected.content
        return this._nodeHit(projected, preview, {
          ...(entry.kwHits.length ? { keyword_hits: entry.kwHits } : {}),
          relation_count: visibleRelCountByNode.get(entry.nodeRow.id) || 0,
          score: entry.score,
          semanticScore: entry.semanticScore,
          group: entry.retrievalSources.includes('semantic') ? 'semantic' : 'keyword',
          retrievalSources: entry.retrievalSources,
          ...(options.includeProvenance === true ? {
            provenance: {
              retrieval: [{ query: rawQuery, tier: `L${level}`, matchReason: entry.retrievalSources.join('+'), score: entry.score }],
            },
          } : {}),
        })
      })

    relationCandidates.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))
    // Stable sorting keeps nodes ahead of relations with the same score.
    const combinedHits = (kindFilter === 'relation'
      ? relationCandidates
      : [...sortedNodes, ...relationCandidates].sort((a, b) => b.score - a.score)
    ).slice(0, limit)

    if (options.budgetChars !== undefined) {
      return boundPreviews(combinedHits, previewBudget(options.budgetChars))
    }
    return combinedHits
  }

  _extractLabelSurfaceTerms(label) {
    const clean = String(label || '').trim()
    if (!clean) return []
    const out = [clean]
    const paren = /^(.+?)\s*[（(]([^（）()]+)[）)]\s*$/.exec(clean)
    if (paren) {
      const base = paren[1].trim()
      const inner = paren[2].trim()
      if (base) out.push(base)
      if (inner && !/^\d{4}(?:[.\-/–—~至]\d{1,4})*$/.test(inner)) out.push(inner)
    }
    return [...new Set(out)]
  }

  _getLabelReverseIndex() {
    const rev = this.getRevision()
    if (this._labelReverseCache && this._labelReverseCache.revision === rev) {
      return this._labelReverseCache.entries
    }
    const rows = this.db.prepare('SELECT id, uri, type, label, aliases_json, contacts_json, updated_at FROM nodes').all()
    const entries = []
    const seen = new Set()
    const pushTerm = (row, rawTerm, isAlias, isPrivateTerm = isAlias) => {
      const term = String(rawTerm || '').trim()
      const normTerm = term.toLowerCase().normalize('NFKC')
      const charLen = [...normTerm].length
      if (charLen < 2) return
      const hasCjk = CJK_RE.test(normTerm)
      if (!hasCjk && /^\d+$/.test(normTerm)) return
      if (!/[\p{L}\p{N}]/u.test(normTerm)) return
      const dedupeKey = `${row.id}\0${normTerm}\0${isAlias ? 1 : 0}\0${isPrivateTerm ? 1 : 0}`
      if (seen.has(dedupeKey)) return
      seen.add(dedupeKey)
      entries.push({
        nodeId: row.id,
        uri: row.uri,
        type: row.type,
        label: row.label,
        term,
        normTerm,
        len: charLen,
        isAlias,
        isPrivateTerm,
        startsAsciiAlnum: /^[a-z0-9]/.test(normTerm),
        endsAsciiAlnum: /[a-z0-9]$/.test(normTerm),
        updatedAt: row.updated_at || '',
      })
    }
    for (const row of rows) {
      for (const surface of this._extractLabelSurfaceTerms(row.label)) {
        pushTerm(row, surface, false, false)
      }
      for (const alias of parseJson(row.aliases_json, [])) {
        pushTerm(row, alias, true, true)
      }
      for (const c of parseJson(row.contacts_json, [])) {
        if (!c || !c.name || !isHumanContactSurfaceName(c.name)) continue
        for (const surface of this._extractLabelSurfaceTerms(c.name)) {
          pushTerm(row, surface, true, c.privacy !== 'public')
        }
      }
    }
    entries.sort((a, b) =>
      b.normTerm.length - a.normTerm.length ||
      Number(a.isAlias) - Number(b.isAlias) ||
      b.updatedAt.localeCompare(a.updatedAt) ||
      a.nodeId.localeCompare(b.nodeId)
    )
    this._labelReverseCache = { revision: rev, entries }
    return entries
  }

  _renderRecallSignpost(projected, { matchedTerm, isOwnerAudience, forCompose = false }) {
    const lines = []
    if (projected.brief) lines.push(projected.brief)
    const metaParts = [`type=${projected.type}`, `matched="${matchedTerm}"`]
    if (isOwnerAudience && Array.isArray(projected.aliases) && projected.aliases.length) {
      metaParts.push(`aliases=${projected.aliases.join('/')}`)
    }
    lines.push(`[${metaParts.join(' | ')}]`)
    if (Array.isArray(projected.contacts) && projected.contacts.length) {
      const contactLine = formatContactsSignpost(projected.contacts, 4)
      if (contactLine) lines.push(`contacts: ${contactLine}`)
    }
    const facets = Array.isArray(projected.facets) ? projected.facets : []
    for (const f of facets.slice(0, 4)) {
      // Compose shares one budget across the audience-visible hits.
      const detail = forCompose ? (f.content || f.summary) : firstSentence(f.summary)
      if (isOwnerAudience) {
        const sharePart = f.privacy === 'shared' && Array.isArray(f.share_with_labels) && f.share_with_labels.length
          ? `shared -> ${f.share_with_labels.join(', ')}`
          : f.privacy
        lines.push(`- [${f.facet_id} | ${sharePart}] ${detail}`)
      } else {
        const prefix = facets.length > 1 ? `[${f.facet_id}/${f.privacy}] ` : ''
        lines.push(`- ${prefix}${detail}`)
      }
    }
    const rels = Array.isArray(projected.relations) ? projected.relations : []
    if (rels.length) {
      const relSummary = rels.map(r => {
        const circleTag = isOwnerAudience && r.circle_member ? ', circle' : ''
        const peerText = `${r.peer_id}(${r.peer_label})`
        return r.direction === 'out'
          ? `—[${r.type}${circleTag}]→ ${peerText}`
          : `←[${r.type}${circleTag}]— ${peerText}`
      }).join('; ')
      lines.push(`relations: ${relSummary}`)
    }
    return lines.join('\n')
  }

  recallByLabels({
    text,
    audience: rawAudience,
    excludeUris = [],
    maxEntities = 6,
    maxRelations = 5,
    forCompose = false,
    budgetChars,
  } = {}) {
    const budget = budgetChars === undefined
      ? DEFAULT_RECALL_BUDGET_CHARS
      : (budgetChars === null ? null : previewBudget(budgetChars, DEFAULT_RECALL_BUDGET_CHARS))
    const rawText = typeof text === 'string' ? text.trim() : ''
    const limit = Math.max(0, Math.min(Number(maxEntities) || 0, 50))
    if (!rawText || !limit) return { results: [], entities: [] }

    const audience = this._resolveAudience(rawAudience)
    const isOwnerAudience = audience.mode === 'private_self'
    const excluded = new Set((excludeUris || []).map(u => this.canonicalUri(u)))
    const normText = rawText.toLowerCase().normalize('NFKC')
    const coveredLen = new Uint16Array(normText.length)
    const indexEntries = this._getLabelReverseIndex()
    const visibleNodeIds = this._visibleNodeIds(null, audience)
    const matchedByNode = new Map()
    const isAsciiAlnum = ch => Boolean(ch && /[a-z0-9]/.test(ch))

    for (const entry of indexEntries) {
      if (entry.isPrivateTerm && !isOwnerAudience) continue
      if (excluded.has(entry.uri)) continue
      if (!visibleNodeIds.has(entry.nodeId)) continue
      const needle = entry.normTerm
      const nLen = needle.length
      let from = 0
      let matchedHere = false
      while (from <= normText.length - nLen) {
        const pos = normText.indexOf(needle, from)
        if (pos === -1) break
        from = pos + 1
        if (entry.startsAsciiAlnum && pos > 0 && isAsciiAlnum(normText[pos - 1])) continue
        if (entry.endsAsciiAlnum && pos + nLen < normText.length && isAsciiAlnum(normText[pos + nLen])) continue
        let fullyCoveredByLonger = true
        for (let i = pos; i < pos + nLen; i++) {
          if (coveredLen[i] <= nLen) { fullyCoveredByLonger = false; break }
        }
        if (fullyCoveredByLonger) continue
        for (let i = pos; i < pos + nLen; i++) {
          if (nLen > coveredLen[i]) coveredLen[i] = nLen
        }
        matchedHere = true
      }
      if (!matchedHere) continue
      const existing = matchedByNode.get(entry.nodeId)
      if (!existing || nLen > existing.matchLen || (nLen === existing.matchLen && existing.isAlias && !entry.isAlias)) {
        matchedByNode.set(entry.nodeId, {
          nodeId: entry.nodeId,
          matchedTerm: entry.term,
          matchLen: nLen,
          isAlias: entry.isAlias,
          updatedAt: entry.updatedAt,
        })
      }
    }

    if (!matchedByNode.size) return { results: [], entities: [] }

    const ranked = [...matchedByNode.values()]
      .sort((a, b) =>
        b.matchLen - a.matchLen ||
        Number(a.isAlias) - Number(b.isAlias) ||
        b.updatedAt.localeCompare(a.updatedAt) ||
        a.nodeId.localeCompare(b.nodeId)
      )
      .slice(0, limit)

    const relLimit = Math.max(0, Number(maxRelations) || 0)
    const hits = []
    const entityNodes = []
    for (const item of ranked) {
      const projected = this.getNode(item.nodeId, { level: forCompose ? 2 : 1, audience, maxRelations: relLimit, _render: false })
      if (!projected) continue
      const score = Number(Math.min(0.99, (item.isAlias ? 0.9 : 0.94) + Math.min(item.matchLen, 10) * 0.005).toFixed(4))
      const signpost = this._renderRecallSignpost(projected, {
        matchedTerm: item.matchedTerm,
        isOwnerAudience,
        forCompose,
      })
      hits.push(this._nodeHit(projected, signpost, {
        matched_term: item.matchedTerm,
        matchedBy: 'label',
        score,
        group: 'label',
        retrievalSources: ['label'],
      }))
      entityNodes.push({ node: projected, score, matchedTerm: item.matchedTerm })
    }

    if (forCompose && budget !== null) {
      // A long body should not displace other matching memories.
      return { results: boundPreviews(hits, budget), entities: entityNodes }
    }
    if (budget !== null) {
      let usedChars = 0
      for (let i = 0; i < hits.length; i++) {
        const hit = hits[i]
        const signpostLen = String(hit.content || hit.abstract || '').length
        if (usedChars + signpostLen <= budget) {
          usedChars += signpostLen
          continue
        }

        if (i === 0) {
          const [boundedHit] = boundPreviews([hit], budget)
          hits[0] = boundedHit
        }
        const keptCount = Math.max(1, i)
        hits.length = keptCount
        entityNodes.length = keptCount
        break
      }
    }

    return { results: hits, entities: entityNodes }
  }

  _trimOnBoundary(text, maxChars) {
    const clean = String(text || '').trim()
    if (!clean || maxChars <= 0) return { content: '', truncated: false }
    if (clean.length <= maxChars) return { content: clean, truncated: false }
    const slice = clean.slice(0, Math.max(1, maxChars - 1))
    const minKeep = Math.floor(slice.length * 0.6)
    const paraBreak = slice.lastIndexOf('\n\n')
    const lineBreak = slice.lastIndexOf('\n')
    const cut = paraBreak >= minKeep ? paraBreak : (lineBreak >= minKeep ? lineBreak : slice.length)
    return {
      content: slice.slice(0, cut).replace(/[\uD800-\uDBFF]$/, '').trimEnd() + '…',
      truncated: true,
    }
  }

  _compactPersonaForCompose(content, maxChars, manifest) {
    const clean = String(content || '').replace(/\r\n/g, '\n').trim()
    if (!clean || maxChars <= 0) return { content: '', truncated: false }
    if (clean.length <= maxChars) return { content: clean, truncated: false }
    const lines = clean.split('\n')
    const preamble = []
    const sections = []
    let current = null
    for (const line of lines) {
      if (/^##\s+/.test(line)) {
        current = { heading: line, lines: [line] }
        sections.push(current)
      } else if (current) {
        current.lines.push(line)
      } else {
        preamble.push(line)
      }
    }
    if (!sections.length) return this._trimOnBoundary(clean, maxChars)
    // The manifest only classifies existing Markdown. A user edit, stale
    // digest or unexpected heading must not inject text or steer truncation.
    const layout = manifest?.sections
    const matched = Array.isArray(layout) && layout.length === sections.length
      && layout.every((s, i) => ['expression', 'behavior'].includes(s?.kind)
        && typeof s.title === 'string' && sections[i].heading === '## ' + s.title)
      && new Set(layout.map(s => s.kind)).size === layout.length
      && manifest.content_sha256 === createHash('sha256').update(content, 'utf8').digest('hex')
    // Frozen compatibility aliases for pre-manifest and hand-written guides.
    const exprRe = /^##\s+(?:表达方式|表达|语气|风格|(?:expression|style|tone)\b|(?:表現スタイル|표현 방식|Estilo de expresión|Style d’expression|Ausdrucksweise|Стиль общения|Estilo de expressão|Stile espressivo|أسلوب التعبير|Gaya komunikasi|Uttryckssätt|ಅಭಿವ್ಯಕ್ತಿ ಶೈಲಿ)\s*$)/iu
    const exprSections = [], otherSections = []
    sections.forEach((section, i) => {
      const expression = matched ? layout[i].kind === 'expression' : exprRe.test(section.heading)
      if (expression) exprSections.push(section)
      else otherSections.push(section)
    })
    const titleLine = preamble.find(l => /^#\s+/.test(l)) || ''
    if (!exprSections.length || !otherSections.length) {
      return this._trimOnBoundary(clean, maxChars)
    }
    const exprText = exprSections.map(s => s.lines.join('\n').trim()).join('\n\n')
    const otherText = otherSections.map(s => s.lines.join('\n').trim()).join('\n\n')
    const prefix = titleLine ? `${titleLine}\n\n` : ''
    const avail = maxChars - prefix.length
    if (avail < 100) return this._trimOnBoundary(clean, maxChars)
    const exprBudget = Math.min(exprText.length, Math.max(Math.floor(avail * 0.65), avail - otherText.length - 2))
    const exprPart = this._trimOnBoundary(exprText, exprBudget)
    const remBudget = avail - exprPart.content.length - 2
    if (remBudget < 80) {
      return { content: `${prefix}${exprPart.content}`, truncated: true }
    }
    const otherPart = this._trimOnBoundary(otherText, remBudget)
    return {
      content: `${prefix}${exprPart.content}\n\n${otherPart.content}`,
      truncated: exprPart.truncated || otherPart.truncated,
    }
  }

  _tryResolveCandidate(candidate) {
    if (typeof candidate !== 'string') return { status: 'skip', row: null }
    const trimmed = candidate.trim()
    if (!trimmed || trimmed.length > 256) return { status: 'skip', row: null }
    try {
      const row = this._resolveRecipientRow(trimmed)
      return row ? { status: 'resolved', row } : { status: 'unresolved', row: null }
    } catch (err) {
      if (err?.code === 'ambiguous_recipient') return { status: 'ambiguous', row: null }
      return { status: 'unresolved', row: null }
    }
  }

  composeContext({
    mode = 'reply',
    text = '',
    recipientCandidates = [],
    senderCandidates = [],
    isGroup,
    includePersona = true,
    maxEntities = 4,
    maxRelations = 4,
    budgetChars = 1600,
    personaBudgetChars = 1800,
  } = {}) {
    if (!['reply', 'self'].includes(mode)) {
      throw fail('invalid_query', "compose mode must be 'reply' or 'self'")
    }
    const cleanText = typeof text === 'string' ? text.trim().slice(0, 4000) : ''
    const entLimit = Math.max(0, Math.min(Number(maxEntities) || 0, 10))
    const relLimit = Math.max(0, Math.min(Number(maxRelations) || 0, 10))
    const memBudget = Math.max(0, Math.min(Number(budgetChars) || 1600, 4000))
    const pBudget = Math.max(0, Math.min(Number(personaBudgetChars) || 1800, 4000))
    const normalizeList = raw => Array.isArray(raw)
      ? [...new Set(raw.filter(v => typeof v === 'string').map(v => v.trim()).filter(v => v && v.length <= 256))].slice(0, 12)
      : []
    const convList = normalizeList(recipientCandidates)
    const senderList = normalizeList(senderCandidates)

    let effectiveAudience = { mode: 'private_self' }
    let resolved = null
    let recipientStatus = 'skipped'

    if (mode === 'reply') {
      effectiveAudience = { mode: 'public' }
      recipientStatus = 'unresolved'
      const matchedRows = new Map()
      let ambiguous = false

      const inspectCandidates = (list, filterFn) => {
        for (const item of list) {
          const outcome = this._tryResolveCandidate(item)
          if (outcome.status === 'ambiguous') { ambiguous = true; break }
          if (outcome.status === 'resolved' && outcome.row && filterFn(outcome.row)) {
            matchedRows.set(outcome.row.id, outcome.row)
          }
        }
      }

      if (isGroup === true) {
        inspectCandidates(convList, row => !this._isPersonNode(row))
      } else if (isGroup === false) {
        inspectCandidates([...convList, ...senderList], row => this._isPersonNode(row))
      } else {
        inspectCandidates(convList, () => true)
        if (!ambiguous && !matchedRows.size && senderList.length) {
          const normConv = new Set(convList.map(v => v.toLowerCase()))
          const canUseSender = !convList.length || senderList.every(s => normConv.has(s.toLowerCase()))
          if (canUseSender) inspectCandidates(senderList, row => this._isPersonNode(row))
        } else if (!ambiguous && matchedRows.size === 1) {
          const onlyRow = [...matchedRows.values()][0]
          if (this._isPersonNode(onlyRow) && senderList.length) {
            for (const s of senderList) {
              const out = this._tryResolveCandidate(s)
              if (out.status === 'ambiguous') { ambiguous = true; break }
              if (out.status === 'resolved' && out.row && this._isPersonNode(out.row) && out.row.id !== onlyRow.id) {
                ambiguous = true
                break
              }
            }
          }
        }
      }

      if (ambiguous || matchedRows.size > 1) {
        recipientStatus = 'ambiguous'
        effectiveAudience = { mode: 'public' }
      } else if (matchedRows.size === 1) {
        resolved = [...matchedRows.values()][0]
        recipientStatus = 'resolved'
        effectiveAudience = { mode: 'shared_with', recipient_ids: [resolved.id] }
      }
    }

    const memories = []
    let usedChars = 0
    const excludeUris = []

    if (resolved && entLimit > 0 && memBudget > 0) {
      const audienceObj = this._resolveAudience(effectiveAudience)
      const pushProjected = (nodeId, matchedBy) => {
        if (memories.length >= entLimit || usedChars >= memBudget) return
        const projected = this.getNode(nodeId, {
          level: 1,
          audience: audienceObj,
          maxRelations: relLimit,
          _render: false,
        })
        if (!projected || excludeUris.includes(projected.uri)) return
        const signpost = this._renderRecallSignpost(projected, {
          matchedTerm: projected.label,
          isOwnerAudience: false,
          forCompose: true,
        })
        const rem = memBudget - usedChars
        if (rem < 80 && memories.length > 0) return
        const bounded = this._trimOnBoundary(signpost, Math.max(80, rem))
        if (!bounded.content) return
        memories.push({
          id: projected.id,
          type: projected.type,
          uri: projected.uri,
          title: projected.label,
          summary: bounded.content,
          relation_count: projected.relation_count ?? (projected.relations?.length || 0),
          matched_by: matchedBy,
        })
        usedChars += bounded.content.length
        excludeUris.push(projected.uri)
      }

      pushProjected(resolved.id, 'recipient')
      if (this._isPersonNode(resolved) && memories.length < entLimit) {
        const circles = this._collectRecipientCircles(resolved.id)
        for (const circle of circles.slice(0, 2)) {
          if (memories.length >= entLimit) break
          pushProjected(circle.id, 'recipient_circle')
        }
      }
    }

    const remEntities = entLimit - memories.length
    const remBudget = memBudget - usedChars
    if (cleanText && remEntities > 0 && remBudget >= 80) {
      const recalled = this.recallByLabels({
        forCompose: true,
        text: cleanText,
        audience: effectiveAudience,
        excludeUris,
        maxEntities: remEntities,
        maxRelations: relLimit,
        budgetChars: remBudget,
      })
      for (const hit of recalled.results) {
        const summary = String(hit.abstract || hit.content || hit.preview || '').trim()
        if (!summary) continue
        if (usedChars + summary.length > memBudget && memories.length > 0) break
        const bounded = usedChars + summary.length > memBudget
          ? this._trimOnBoundary(summary, Math.max(80, memBudget - usedChars))
          : { content: summary }
        if (!bounded.content) continue
        memories.push({
          id: hit.id,
          type: hit.type,
          uri: hit.uri,
          title: hit.title || hit.label || hit.id,
          summary: bounded.content,
          relation_count: hit.relation_count || 0,
          matched_by: 'label',
        })
        usedChars += bounded.content.length
      }
    }

    let persona = { exists: false, version: 0, origin: null, content: '', truncated: false }
    if (includePersona !== false && pBudget > 0) {
      const saved = this.getPersona({ includeDraft: false })
      if (saved && saved.content) {
        const compact = this._compactPersonaForCompose(saved.content, pBudget, saved.manifest)
        persona = {
          exists: true,
          version: saved.version,
          origin: saved.origin,
          content: compact.content,
          truncated: compact.truncated,
        }
      }
    }

    return {
      backend: 'openviking',
      engine: 'personal-graph',
      mode,
      audience: effectiveAudience,
      recipient: resolved ? { id: resolved.id, label: resolved.label, type: resolved.type } : null,
      recipientStatus,
      memories,
      persona,
    }
  }

  grep({ pattern, prefix, limit = 10, caseInsensitive = false, budgetChars = 6000, audience: rawAudience } = {}) {
    const audience = this._resolveAudience(rawAudience)
    if (typeof pattern !== 'string' || !pattern.trim() || pattern.length > 1000) {
      throw fail('invalid_pattern', 'pattern must be a non-empty regex string of at most 1000 characters')
    }
    let re
    try { re = new RegExp(pattern, caseInsensitive ? 'i' : '') } catch (err) {
      throw fail('invalid_pattern', `Invalid regex pattern: ${err.message}`)
    }
    const maxHits = Math.max(0, Math.min(Number(limit) || 10, 50))
    const targetPrefix = prefix ? this.canonicalUri(prefix) : `viking://user/${this.user}/memories`
    const nodes = this.db.prepare('SELECT * FROM nodes ORDER BY updated_at DESC, id').all()
    const matches = []
    let filesScanned = 0
    for (const nodeRow of nodes) {
      if (!nodeRow.uri.startsWith(targetPrefix)) continue
      const projected = this.getNode(nodeRow.id, { level: 2, audience, _skipRelations: true })
      if (!projected) continue
      filesScanned++
      const lines = String(projected.content || '').split('\n')
      for (let i = 0; i < lines.length; i++) {
        if (re.test(lines[i])) {
          matches.push({ uri: nodeRow.uri, key: nodeRow.uri, id: nodeRow.id, line: i + 1, level: 2, content: lines[i], truncated: false })
          if (matches.length >= maxHits) break
        }
      }
      if (matches.length >= maxHits) break
    }
    const bounded = boundPreviews(matches, previewBudget(budgetChars, 6000)).map(({ abstract, ...m }) => m)
    return {
      backend: 'openviking',
      uri: prefix || 'viking://~/memories',
      pattern,
      matches: bounded,
      count: bounded.length,
      limited: maxHits > 0 && matches.length >= maxHits,
      truncated: bounded.some(m => m.truncated),
      filesScanned,
    }
  }

  _visibleFacetsByNode(audience) {
    const rows = this.db.prepare(
      'SELECT node_id, facet_id, summary, privacy, share_with_json, origin FROM node_facets ORDER BY node_id, facet_id'
    ).all()
    const byNode = new Map()
    for (const f of rows) {
      if (!isVisibleToAudience(f, audience)) continue
      let list = byNode.get(f.node_id)
      if (!list) { list = []; byNode.set(f.node_id, list) }
      list.push(f)
    }
    return byNode
  }

  _formatDirectoryEntries(visibleNodes, visibleFacetsMap, degree, audience, limit) {
    return [...visibleNodes]
      .sort((a, b) => ((degree.get(b.id) || 0) - (degree.get(a.id) || 0)) || a.id.localeCompare(b.id))
      .slice(0, limit)
      .map(n => ({
        id: n.id,
        type: n.type,
        label: n.label,
        ...(audience.mode === 'private_self' ? { aliases: parseJson(n.aliases_json, []) } : {}),
        brief: this._safeBriefForAudience(n, visibleFacetsMap.get(n.id), audience),
        degree: degree.get(n.id) || 0,
      }))
  }

  entityDirectory({ audience: rawAudience, limit = 150, types = null } = {}) {
    const audience = this._resolveAudience(rawAudience)
    const allowedTypes = Array.isArray(types) && types.length ? new Set(types.map(t => String(t).toLowerCase())) : null
    const allNodes = this.db.prepare('SELECT id, type, label, brief, brief_privacy, aliases_json FROM nodes ORDER BY id').all()
    const allVisibleFacets = this._visibleFacetsByNode(audience)
    const visibleNodes = []
    const visibleFacetsMap = new Map()
    for (const n of allNodes) {
      if (allowedTypes && !allowedTypes.has(n.type.toLowerCase())) continue
      const facets = allVisibleFacets.get(n.id)
      if (!facets?.length) continue
      visibleNodes.push(n)
      visibleFacetsMap.set(n.id, facets)
    }
    const degree = new Map()
    const allRels = this.db.prepare('SELECT source, target, privacy, share_with_json FROM relations').all()
    for (const r of allRels) {
      if (!isVisibleToAudience(r, audience)) continue
      if (!visibleFacetsMap.has(r.source) || !visibleFacetsMap.has(r.target)) continue
      degree.set(r.source, (degree.get(r.source) || 0) + 1)
      degree.set(r.target, (degree.get(r.target) || 0) + 1)
    }
    return this._formatDirectoryEntries(visibleNodes, visibleFacetsMap, degree, audience, limit)
  }

  summary({ audience: rawAudience, include_directory = false, includeDirectory = false, directory_limit = 120 } = {}) {
    const audience = this._resolveAudience(rawAudience)
    const allNodes = this.db.prepare('SELECT id, type, label, brief, brief_privacy, aliases_json FROM nodes ORDER BY id').all()
    const visibleFacetsMap = this._visibleFacetsByNode(audience)
    const visibleNodes = []
    const typeCounts = {}
    const privacyCounts = { private: 0, shared: 0, public: 0 }
    const originCounts = { draft: 0, auto: 0, verified: 0, user_curated: 0 }

    for (const n of allNodes) {
      const facets = visibleFacetsMap.get(n.id)
      if (!facets?.length) continue
      visibleNodes.push(n)
      typeCounts[n.type] = (typeCounts[n.type] || 0) + 1
      for (const f of facets) {
        privacyCounts[f.privacy] = (privacyCounts[f.privacy] || 0) + 1
        originCounts[f.origin] = (originCounts[f.origin] || 0) + 1
      }
    }

    const visibleIdSet = new Set(visibleNodes.map(n => n.id))
    const allRelations = this.db.prepare('SELECT source, target, type, privacy, share_with_json FROM relations ORDER BY id').all()
      .filter(r => isVisibleToAudience(r, audience) && visibleIdSet.has(r.source) && visibleIdSet.has(r.target))

    const degree = new Map(visibleNodes.map(n => [n.id, 0]))
    const relationTypesRaw = {}
    for (const r of allRelations) {
      degree.set(r.source, (degree.get(r.source) || 0) + 1)
      degree.set(r.target, (degree.get(r.target) || 0) + 1)
      relationTypesRaw[r.type] = (relationTypesRaw[r.type] || 0) + 1
    }
    const relationTypes = Object.fromEntries(
      Object.entries(relationTypesRaw).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    )

    const isolatedNodeIds = [...degree.entries()].filter(([, d]) => d === 0).map(([id]) => id)
    let topHub = null
    for (const n of visibleNodes) {
      const deg = degree.get(n.id) || 0
      if (!topHub || deg > topHub.degree) topHub = { id: n.id, label: n.label, degree: deg }
    }
    const crossEdgeCount = topHub
      ? allRelations.filter(r => r.source !== topHub.id && r.target !== topHub.id).length
      : 0

    const wantDir = Boolean(include_directory || includeDirectory)
    return {
      revision: this.getRevision(),
      audience,
      node_count: visibleNodes.length,
      relation_count: allRelations.length,
      evidence_count: audience.mode === 'private_self'
        ? this.db.prepare('SELECT count(*) AS n FROM evidence_sources').get().n
        : undefined,
      node_types: typeCounts,
      relation_types: relationTypes,
      privacy_counts: privacyCounts,
      origin_counts: audience.mode === 'private_self' ? originCounts : undefined,
      isolated_node_count: isolatedNodeIds.length,
      isolated_node_ids: isolatedNodeIds,
      top_hub: topHub ? { ...topHub, non_hub_relation_count: crossEdgeCount } : null,
      ...(wantDir ? { directory: this._formatDirectoryEntries(visibleNodes, visibleFacetsMap, degree, audience, Number(directory_limit) || 120) } : {}),
    }
  }

  diff({ since_revision, sinceRevision, to_revision, toRevision, audience: rawAudience } = {}, { idsOnly = false } = {}) {
    const audience = this._resolveAudience(rawAudience)
    const since = since_revision ?? sinceRevision ?? 0
    const current = this.getRevision()
    const to = to_revision ?? toRevision ?? current
    if (!Number.isSafeInteger(since) || since < 0 || !Number.isSafeInteger(to) || to < since || to > current) {
      throw fail('invalid_query', `Invalid revision range [${since}, ${to}] (current=${current})`)
    }
    const rows = this.db.prepare(`
      SELECT changed_node_ids_json, changed_relation_ids_json, cited_source_ids_json
      FROM revisions WHERE revision > ? AND revision <= ? ORDER BY revision
    `).all(since, to)
    const includeOwnerDetails = audience.mode === 'private_self' && !idsOnly
    const changedNodeIds = new Set()
    const changedRelIds = new Set()
    const citedSourceIds = new Set()
    for (const r of rows) {
      for (const id of parseJson(r.changed_node_ids_json, [])) changedNodeIds.add(id)
      for (const id of parseJson(r.changed_relation_ids_json, [])) changedRelIds.add(id)
      if (includeOwnerDetails) {
        for (const sid of parseJson(r.cited_source_ids_json, [])) citedSourceIds.add(sid)
      }
    }

    const changedNodes = []
    const deletedNodeIds = []
    if (idsOnly) {
      // Match getNode's URI lookup for revision IDs that also look like URI keys.
      const resolvedIds = [...changedNodeIds].map(id =>
        typeof id === 'string' && id.startsWith('viking://') ? this.resolveNodeRow(id)?.id : id)
      const visibleIds = this._visibleNodeIds(resolvedIds, audience)
      for (const id of resolvedIds) {
        if (visibleIds.has(id)) changedNodes.push({ id })
      }
    } else {
      for (const id of changedNodeIds) {
        const projected = this.getNode(id, { level: 2, audience, _skipRelations: true })
        if (projected) changedNodes.push(projected)
        else if (includeOwnerDetails && !this.db.prepare('SELECT 1 FROM nodes WHERE id = ?').get(id)) {
          deletedNodeIds.push(id)
        }
      }
    }

    const changedRelationsById = new Map()
    if (changedRelIds.size) {
      const columns = idsOnly
        ? 'id, source, target, privacy, share_with_json'
        : 'id, source, target, privacy, share_with_json, type, content, origin, circle_member'
      const rows = this.db.prepare(`SELECT ${columns} FROM relations WHERE id IN (SELECT value FROM json_each(?))`)
        .all(JSON.stringify([...changedRelIds]))
      for (const rel of rows) changedRelationsById.set(rel.id, rel)
    }
    const changedCandidates = []
    const deletedRelationIds = []
    // Preserve the order recorded by revisions after the batched row lookup.
    for (const id of changedRelIds) {
      const rel = changedRelationsById.get(id)
      if (!rel) {
        if (includeOwnerDetails) deletedRelationIds.push(id)
        continue
      }
      if (isVisibleToAudience(rel, audience)) changedCandidates.push(rel)
    }

    const adjacentCandidates = new Map()
    if (!idsOnly && changedNodes.length) {
      const selectIncident = this.db.prepare(`
        SELECT id, source, target, type, content, privacy, share_with_json
        FROM relations WHERE source = ? OR target = ?
      `)
      for (const node of changedNodes) {
        for (const rel of selectIncident.all(node.id, node.id)) {
          if (adjacentCandidates.has(rel.id) || changedRelIds.has(rel.id)) continue
          if (isVisibleToAudience(rel, audience)) adjacentCandidates.set(rel.id, rel)
        }
      }
    }

    const endpointIds = new Set([...changedCandidates, ...adjacentCandidates.values()].flatMap(rel => [rel.source, rel.target]))
    const visibleEndpointIds = this._visibleNodeIds(endpointIds, audience)
    const endpointsVisible = rel => visibleEndpointIds.has(rel.source) && visibleEndpointIds.has(rel.target)
    const changedRelations = changedCandidates.filter(endpointsVisible)
    const range = {
      since_revision: since,
      to_revision: to,
    }
    if (idsOnly) {
      return { ...range, changed_nodes: changedNodes, changed_relations: changedRelations.map(({ id }) => ({ id })) }
    }

    const relationCounts = this._visibleRelationCounts(new Set(changedNodes.map(node => node.id)), audience)
    return {
      ...range,
      changed_nodes: changedNodes.map(({ relations, ...node }) => ({
        ...node,
        relation_count: relationCounts.get(node.id) || 0,
      })),
      deleted_node_ids: deletedNodeIds,
      changed_relations: changedRelations.map(({ id, source, target, type, content, privacy, origin, circle_member }) => ({
        id, source, target, type, content, privacy, origin,
        ...(includeOwnerDetails ? { circle_member: Boolean(circle_member) } : {}),
      })),
      deleted_relation_ids: deletedRelationIds,
      untouched_adjacent_relations: [...adjacentCandidates.values()].filter(endpointsVisible)
        .map(({ id, source, target, type, content }) => ({ id, source, target, type, content })),
      ...(includeOwnerDetails ? { cited_source_ids: [...citedSourceIds] } : {}),
    }
  }

  getLatestPersonaVersion() {
    const row = this.db.prepare('SELECT COALESCE(MAX(version), 0) AS v FROM persona_versions').get()
    return Number(row?.v || 0)
  }

  // Without an explicit version, only verified/user_curated personas are active; an
  // unverified draft never silently overrides them unless includeDraft is requested.
  getPersona({ version, includeDraft = false } = {}) {
    if (version !== undefined && (!Number.isSafeInteger(version) || version < 1)) {
      throw fail('invalid_query', 'persona version must be a positive integer')
    }
    let row
    if (version !== undefined) {
      row = this.db.prepare('SELECT * FROM persona_versions WHERE version = ?').get(version)
    } else if (includeDraft) {
      row = this.db.prepare('SELECT * FROM persona_versions ORDER BY version DESC LIMIT 1').get()
    } else {
      row = this.db.prepare(
        "SELECT * FROM persona_versions WHERE origin IN ('verified', 'user_curated') ORDER BY version DESC LIMIT 1"
      ).get()
    }
    if (!row) return null
    return {
      version: row.version,
      latest_version: this.getLatestPersonaVersion(),
      content: row.content,
      origin: row.origin,
      reason: row.reason,
      created_at: row.created_at,
      behavior: parseJson(row.behavior_json, null),
      expression: parseJson(row.expression_json, null),
      manifest: parseJson(row.manifest_json, null),
    }
  }

  savePersona({
    content, behavior, expression, manifest, origin = 'draft', reason = 'update persona', expected_version, content_sha256,
  } = {}) {
    const clean = cleanText(content, 'persona content')
    if (!['draft', 'verified', 'user_curated'].includes(origin)) {
      throw fail('invalid_input', "persona origin must be 'draft', 'verified', or 'user_curated'")
    }
    if (expected_version === null) expected_version = undefined
    if (content_sha256 === null) content_sha256 = undefined
    if (expected_version !== undefined && (!Number.isSafeInteger(expected_version) || expected_version < 0)) {
      throw fail('invalid_input', 'persona expected_version must be a non-negative integer')
    }
    if (content_sha256 !== undefined) {
      if (typeof content_sha256 !== 'string' || content_sha256 !== createHash('sha256').update(clean, 'utf8').digest('hex')) {
        throw fail('invalid_input', 'persona content_sha256 mismatch', 400)
      }
    }
    for (const [val, name] of [[behavior, 'behavior'], [expression, 'expression'], [manifest, 'manifest']]) {
      if (val !== undefined && val !== null && (typeof val !== 'object' || Array.isArray(val))) {
        throw fail('invalid_input', `persona ${name} must be a JSON object`)
      }
    }
    const now = new Date().toISOString()
    const insert = this.db.transaction(() => {
      if (expected_version !== undefined) {
        const v = this.getLatestPersonaVersion()
        if (v !== expected_version) {
          throw fail('version_conflict', `Expected persona version ${expected_version}, got ${v}`, 409)
        }
      }
      return this.db.prepare(`
        INSERT INTO persona_versions (content, behavior_json, expression_json, manifest_json, origin, reason, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(
        clean,
        behavior ? JSON.stringify(behavior) : null,
        expression ? JSON.stringify(expression) : null,
        manifest ? JSON.stringify(manifest) : null,
        origin,
        String(reason || 'update persona'),
        now
      )
    })
    const res = insert()
    return this.getPersona({ version: Number(res.lastInsertRowid) })
  }

  listCoreMemories() {
    const rows = this.db.prepare('SELECT id, uri, label, updated_at FROM nodes WHERE core = 1 ORDER BY updated_at DESC, uri').all()
    return {
      items: rows.slice(0, MAX_CORE_MEMORIES).map(r => ({
        id: r.id,
        uri: r.uri,
        title: r.label,
        updatedAt: Date.parse(r.updated_at) || 0,
      })),
      hasMore: rows.length > MAX_CORE_MEMORIES,
      maxItems: MAX_CORE_MEMORIES,
    }
  }

  setCoreMemory(keyOrId, core) {
    if (typeof core !== 'boolean') throw fail('invalid_query', 'core must be a boolean')
    const nodeRow = this.resolveNodeRow(keyOrId)
    if (!nodeRow) throw fail('not_found', 'Memory URI not found', 404)
    if (core && !nodeRow.core) {
      const count = this.db.prepare('SELECT count(*) AS n FROM nodes WHERE core = 1').get().n
      if (count >= MAX_CORE_MEMORIES) {
        throw fail('core_memory_limit', `Core memory limit reached (${MAX_CORE_MEMORIES}). Unmark a memory to make room.`, 409)
      }
    }
    this.db.prepare('UPDATE nodes SET core = ?, updated_at = ? WHERE id = ?').run(core ? 1 : 0, new Date().toISOString(), nodeRow.id)
    return { backend: 'openviking', id: nodeRow.id, uri: nodeRow.uri, core }
  }

  recentByApp(sourceAppId, limit = 3) {
    if (typeof sourceAppId !== 'string' || !/^(macos|windows|linux):[^:=\s\p{Cc}]{1,200}$/u.test(sourceAppId)) {
      throw fail('invalid_input', 'Invalid native application source')
    }
    const rows = this.db.prepare('SELECT id FROM nodes WHERE source_app_id = ? ORDER BY updated_at DESC LIMIT ?')
      .all(sourceAppId, limit)
    const snippets = rows
      .map(r => this.getNode(r.id, { level: 1, audience: { mode: 'private_self' }, _skipRelations: true, _render: false }))
      .filter(Boolean)
      .map(n => {
        const text = `${n.label}: ${n.facets[0]?.summary || n.brief || ''}`.trim()
        return text.length <= 160 ? text : text.slice(0, 159).replace(/[\uD800-\uDBFF]$/, '').trimEnd() + '…'
      })
    return { backend: 'openviking', snippets }
  }

  exportForGraphUi({ limit = 5000, skeleton = true, revision } = {}) {
    const rev = this.getRevision()
    const stamp = `personal:${rev}`
    const allNodes = this.db.prepare('SELECT * FROM nodes ORDER BY label COLLATE NOCASE, id').all()
    const allRels = this.db.prepare('SELECT * FROM relations ORDER BY id').all()
    const domains = [...new Set(allNodes.map(n => n.type))].sort()
    const stats = {
      entityCount: allNodes.length,
      memoryCount: allNodes.length,
      relationCount: allRels.length,
      entityTypes: domains.map(t => ({ type: t, count: allNodes.filter(n => n.type === t).length })),
    }
    const base = {
      backend: 'openviking',
      graphKind: 'personal-graph',
      readOnly: false,
      revision: stamp,
      syncedAt: new Date().toISOString(),
      syncError: null,
      stats,
      domains,
      limited: allNodes.length > limit,
      skeleton,
    }
    if (revision === stamp) return { ...base, unchanged: true }
    const slice = allNodes.slice(0, limit)
    const idSet = new Set(slice.map(n => n.id))
    const entities = slice.map(n => {
      const facets = this.db.prepare('SELECT * FROM node_facets WHERE node_id = ? ORDER BY facet_id').all(n.id)
      const isCurated = facets.some(f => f.origin === 'user_curated' || f.origin === 'verified')
      return {
        id: n.id,
        uri: n.uri,
        name: n.label,
        type: n.type,
        category: n.category,
        domains: [n.type],
        curated: isCurated,
        obsCount: facets.length,
        updatedAt: n.updated_at,
        createdAt: n.created_at,
        readOnly: false,
        ...(!skeleton ? {
          observations: facets.map(f => `[${f.facet_id}/${f.privacy}] ${f.content}`),
          content: facets.map(f => f.content).join('\n\n'),
          sources: [...new Set(facets.flatMap(f => parseJson(f.source_ids_json, [])))],
          properties: parseJson(n.extra_json, {}),
        } : {}),
      }
    })
    const relations = allRels.filter(r => idSet.has(r.source) && idSet.has(r.target)).map(r => ({
      id: r.id,
      source: r.source,
      target: r.target,
      relationType: r.type,
      weight: r.weight,
      confidence: r.weight,
      circle_member: Boolean(r.circle_member),
      description: r.content,
      privacy: r.privacy,
      origin: r.origin,
      readOnly: false,
    }))
    return { ...base, entities, relations }
  }

  detailForGraphUi(id) {
    const node = this.getNode(id, { level: 3, audience: { mode: 'private_self' } })
    if (node) {
      return {
        id: node.id,
        uri: node.uri,
        name: node.label,
        type: 'entity',
        memoryType: node.type,
        category: node.category,
        domains: [node.type],
        curated: node.facets.some(f => f.origin === 'user_curated' || f.origin === 'verified'),
        obsCount: node.facets.length,
        updatedAt: node.updated_at,
        createdAt: node.created_at,
        readOnly: false,
        content: node.content,
        observations: node.facets.map(f => ({
          facetId: f.facet_id,
          privacy: f.privacy,
          origin: f.origin,
          text: f.content,
          episodeIds: f.source_ids || [],
        })),
        relations: node.relations,
        sources: node.evidence || [],
        properties: {},
      }
    }
    const rel = this.db.prepare('SELECT * FROM relations WHERE id = ?').get(id)
    if (rel) {
      const sids = parseJson(rel.source_ids_json, [])
      const sources = sids.length
        ? this.db.prepare('SELECT * FROM evidence_sources WHERE source_id IN (SELECT value FROM json_each(?))').all(JSON.stringify(sids))
        : []
      return {
        id: rel.id,
        type: 'relation',
        source: rel.source,
        target: rel.target,
        relationType: rel.type,
        weight: rel.weight,
        confidence: rel.weight,
        circle_member: Boolean(rel.circle_member),
        description: rel.content,
        privacy: rel.privacy,
        origin: rel.origin,
        readOnly: false,
        sources,
      }
    }
    throw fail('not_found', 'Memory graph item not found', 404)
  }

  close() {
    if (this.closed) return
    this.closed = true
    this.db.close()
  }
}

module.exports = {
  PersonalMemoryStore,
  DEFAULT_L1_MAX_RELATIONS,
  DEFAULT_RECALL_BUDGET_CHARS,
  normalizeAudience,
  isVisibleToAudience,
  validateDisclosure,
  tokenizeForFts,
  ORIGIN_RANK,
}
