'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const http = require('node:http')
const { Readable } = require('node:stream')
const { start } = require('../server')
const { loadConfig } = require('../config')
const { DEFAULT_L1_MAX_RELATIONS, DEFAULT_RECALL_BUDGET_CHARS } = require('../personal_store')

function invokeInProcess(app, method, route, body) {
  return new Promise((resolve, reject) => {
    const raw = body === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(body))
    const req = Readable.from(raw.length ? [raw] : [])
    req.method = method
    req.url = route
    req.headers = raw.length ? { 'content-type': 'application/json', 'content-length': String(raw.length) } : {}
    let statusCode = 200
    const chunks = []
    const res = {
      destroyed: false,
      writableEnded: false,
      on() { return this },
      once() { return this },
      writeHead(code) { statusCode = code },
      end(chunk) {
        if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)))
        this.writableEnded = true
        const text = Buffer.concat(chunks).toString('utf8')
        resolve({ status: statusCode, body: text ? JSON.parse(text) : null })
      },
    }
    Promise.resolve(app(req, res)).catch(reject)
  })
}

function requestSocket(socketPath, app, method, route, body) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body))
    const req = http.request({
      socketPath,
      method,
      path: route,
      headers: payload ? { 'content-type': 'application/json', 'content-length': payload.length } : {},
    }, res => {
      const chunks = []
      res.on('data', c => chunks.push(c))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        resolve({ status: res.statusCode, body: text ? JSON.parse(text) : null })
      })
    })
    req.on('error', err => {
      if (err.code === 'EPERM' && app) resolve(invokeInProcess(app, method, route, body))
      else reject(err)
    })
    if (payload) req.write(payload)
    req.end()
  })
}

function makeFakeEmbedder() {
  // Deterministic 1024-dim unit vector based on keyword buckets for semantic test verification.
  const vecFor = text => {
    const v = new Float32Array(1024)
    const lower = String(text || '').toLowerCase()
    if (/房东|租房|租金|空调|张姐/.test(lower)) v[0] = 1
    if (/火车|高铁|出行|travel|train/.test(lower)) v[1] = 1
    if (/violoop|记忆|图谱|架构/.test(lower)) v[2] = 1
    if (v[0] === 0 && v[1] === 0 && v[2] === 0) v[3] = 1
    return v
  }
  return {
    enabled: true,
    dim: 1024,
    async resume() {},
    async suspend() {},
    async ensureLoaded() { return true },
    async embedDocument(doc) {
      assert.equal(typeof doc, 'object', 'embedDocument must receive { title, text } object')
      return vecFor(`${doc.title}\n${doc.text}`)
    },
    async embedQuery(query) { return vecFor(query) },
    calibrateCosine(cos) { return cos > 0.5 ? 0.92 : 0.1 },
    status() { return { state: 'ready', dim: 1024 } },
  }
}

async function createServiceFixture(t, { callLlm } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-test-'))
  const socket = path.join(root, 'mem.sock')
  const config = loadConfig(['--socket', socket, '--data-dir', root], {
    OPENVIKING_RUNTIME_DIR: path.join(root, 'run'),
  })
  // Disable background SSE language polling against non-existent port 9090 in isolated tests.
  config.openviking.deviceModelUrl = ''
  const embedder = makeFakeEmbedder()
  const service = await start(config, {
    runtimeOptions: {
      embedder,
      callLlm,
    },
  })
  t.after(async () => {
    await service.shutdown()
    fs.rmSync(root, { recursive: true, force: true })
  })
  return {
    root,
    socket,
    service,
    call: (method, route, body) => requestSocket(socket, service.handler || service.app, method, route, body),
  }
}

test('default config boots native personal-graph engine without spawning Python and reports full capabilities', async t => {
  const f = await createServiceFixture(t)
  const health = await f.call('GET', '/healthz')
  assert.equal(health.status, 200)
  assert.equal(health.body.backend, 'openviking')
  assert.equal(health.body.engine, 'personal-graph')
  assert.equal(health.body.capabilities.personalGraph, true)
  assert.equal(health.body.capabilities.audienceIsolation, true)
  assert.equal(health.body.capabilities.persona, true)
  assert.deepEqual(health.body.capabilities.levels, [0, 1, 2, 3])

  const ready = await f.call('GET', '/readyz')
  assert.equal(ready.status, 200)
  assert.equal(ready.body.ready, true)
})

test('multi-facet node preserves graph connectivity across public/shared/private audiences and enforces L0-L3 progressive depth', async t => {
  const f = await createServiceFixture(t)

  const editRes = await f.call('POST', '/v2/memory/edit', {
    reason: 'cold-start verified import',
    origin: 'verified',
    evidence: [
      { source_id: 'wx_8821', channel: 'wechat', speaker: '张姐', recorded_at: '2026-06-02T06:20:00Z', excerpt: '空调热水器自然坏了算我的，退租提前一个月跟我说就行' },
      { source_id: 'sms_309', channel: 'apple.messages', speaker: 'bank', recorded_at: '2026-06-02T06:35:00Z', excerpt: '您向张*转账押一付三成功' },
      { source_id: 'pub_bio_1', channel: 'local_file', locator: 'bio.md', excerpt: '目前在团队负责记忆数据库架构' },
      { source_id: 'wx_collab_1', channel: 'wechat', speaker: 'self', excerpt: '下周三我们联调检索接口' },
    ],
    upsert_nodes: [
      {
        id: 'person:self',
        type: 'person',
        label: '本人',
        facets: [
          { facet_id: 'public_bio', summary: '负责记忆数据库架构研发', content: '公开职业方向：负责个人记忆数据库与智能体架构。', privacy: 'public', sharing_basis: '公开个人简介', source_ids: ['pub_bio_1'] },
          { facet_id: 'private_rent', summary: '租期至明年6月，押一付三已结清', content: '2026年6月签约，约定家电自然损坏归房东修，退租提前一个月通知。', privacy: 'private', source_ids: ['wx_8821', 'sms_309'] },
        ],
      },
      {
        id: 'person:alice',
        type: 'person',
        label: 'Alice',
        facets: [
          { facet_id: 'public_card', summary: '后端工程师', content: 'Alice 是后端研发合作者。', privacy: 'public', sharing_basis: '公开团队名录', source_ids: ['pub_bio_1'] },
          { facet_id: 'collab_plan', summary: '约定下周三联调检索接口', content: '双方在微信确认下周三下午联调新版检索与多跳接口。', privacy: 'shared', share_with: ['person:alice', 'person:bob'], sharing_basis: '与 Alice/Bob 共同推进的工作约定', source_ids: ['wx_collab_1'] },
        ],
      },
      {
        id: 'person:zhangjie',
        type: 'person',
        label: '房东张姐',
        content: '当前租住房源房东，负责家电自然损坏维修。',
        privacy: 'private',
        source_ids: ['wx_8821'],
      },
    ],
    upsert_relations: [
      { id: 'rel:self:collaborates:alice', source: 'person:self', target: 'person:alice', type: '协作', content: '共同推进记忆检索联调', privacy: 'shared', share_with: ['person:alice'], sharing_basis: '双方直接协作关系', source_ids: ['wx_collab_1'] },
      { id: 'rel:self:rents_from:zhangjie', source: 'person:self', target: 'person:zhangjie', type: '租房', content: '租住张姐房源，押一付三已付', privacy: 'private', source_ids: ['wx_8821', 'sms_309'] },
    ],
  })
  assert.equal(editRes.status, 200)
  assert.equal(editRes.body.revision, 1)

  // 1. Public audience on person:self sees ONLY public_bio facet; private_rent & private relation are invisible!
  const pubSelf = await f.call('POST', '/v2/memory/read', {
    action: 'get',
    id: 'person:self',
    level: 2,
    audience: { mode: 'public' },
  })
  assert.equal(pubSelf.status, 200)
  assert.deepEqual(pubSelf.body.facets.map(x => x.facet_id), ['public_bio'])
  assert.ok(!JSON.stringify(pubSelf.body).includes('押一付三'))
  assert.equal(pubSelf.body.relations.length, 0)

  // 2. Shared audience with Alice sees public_card + collab_plan AND incoming relation from self (because person:self is no longer wiped out by private facet!), WITHOUT leaking Bob's ID in share_with!
  const sharedAlice = await f.call('POST', '/v2/memory/read', {
    action: 'get',
    id: 'person:alice',
    level: 2,
    audience: { mode: 'shared_with', recipient_ids: ['person:alice'] },
  })
  assert.equal(sharedAlice.status, 200)
  assert.deepEqual(sharedAlice.body.facets.map(x => x.facet_id).sort(), ['collab_plan', 'public_card'])
  assert.ok(!JSON.stringify(sharedAlice.body.facets).includes('person:bob'), 'must not leak other recipients in share_with')
  assert.equal(sharedAlice.body.relations.length, 1)
  assert.equal(sharedAlice.body.relations[0].direction, 'in')
  assert.equal(sharedAlice.body.relations[0].peer_id, 'person:self')

  // 3. L3 raw evidence is strictly blocked for public and shared_with, and unlocked for private_self!
  const forbiddenL3 = await f.call('POST', '/v2/memory/read', {
    action: 'get',
    id: 'person:self',
    level: 3,
    audience: { mode: 'public' },
  })
  assert.equal(forbiddenL3.status, 403)

  const selfL0 = await f.call('POST', '/v2/memory/read', { action: 'get', id: 'person:self', level: 0 })
  const selfL1 = await f.call('POST', '/v2/memory/read', { action: 'get', id: 'person:self', level: 1 })
  const selfL3 = await f.call('POST', '/v2/memory/read', { action: 'get', id: 'person:self', level: 3 })
  assert.equal(selfL0.body.facets.length, 0)
  assert.ok(selfL0.body.content.includes('本人'))
  assert.ok(selfL1.body.content.includes('## Relations'))
  assert.equal(selfL3.status, 200)
  assert.equal(selfL3.body.evidence.length, 4)
  assert.ok(selfL3.body.content.includes('空调热水器自然坏了算我的'))

  const store = f.service.app.store
  const render = t.mock.method(store, '_renderNodeContent')
  const options = { level: 3, recipient: 'person:alice', includeProvenance: true, maxRelations: 1 }
  const rendered = store.getNode('person:self', options)
  assert.ok(rendered.relations_truncated && rendered.evidence.length && rendered.scopes.length)
  assert.deepEqual(store.getNode('person:self', { ...options, _render: false }), { ...rendered, content: '' })
  assert.equal(render.mock.callCount(), 1)
})

test('node upserts and patches keep reserved fields out of custom properties', async t => {
  const f = await createServiceFixture(t)
  const store = f.service.app.store
  const id = 'note:reserved-fields'
  const seed = await f.call('POST', '/v2/memory/edit', {
    upsert_nodes: [{
      id, type: 'note', name: 'Reserved fields', privacy: 'private', content: 'Original body',
      source_app_id: 'macos:fixture.app', appendContent: 'Patch-only field', color: 'blue',
    }],
  })
  assert.equal(seed.status, 200)
  assert.deepEqual(JSON.parse(store.resolveNodeRow(id).extra_json), { color: 'blue' })

  const patch = await f.call('POST', '/v2/memory/edit', {
    patch_nodes: [{
      id, name: 'Ignored name alias', overwrite: true, source_app_id: 'macos:other.app', sourceAppName: 'Other',
      facetId: 'main', append_content: 'Appended body', color: null, rating: 4,
    }],
  })
  assert.equal(patch.status, 200)
  const row = store.resolveNodeRow(id)
  assert.deepEqual(JSON.parse(row.extra_json), { rating: 4 })
  assert.equal(row.source_app_id, 'macos:fixture.app')
  assert.match(store.getNode(id).content, /Appended body/)
})

test('recipient labels and node and relation evidence use single binds beyond 999 IDs', async t => {
  const f = await createServiceFixture(t)
  const store = f.service.app.store
  const id = 'note:archive'
  const peer = 'person:reader'
  const relation = 'rel:archive-reader'
  const sourceIds = Array.from({ length: 1001 }, (_, i) => `source:${String(i).padStart(4, '0')}`).reverse()
  const seed = await f.call('POST', '/v2/memory/edit', {
    evidence: sourceIds.map(source_id => ({ source_id, excerpt: `Evidence for ${source_id}` })),
    upsert_nodes: [
      { id: peer, type: 'person', label: 'Reader', privacy: 'private' },
      {
        id, type: 'note', label: 'Archive', content: 'Shared collection', privacy: 'shared', sharing_basis: 'Shared records',
        share_with: [peer, ...sourceIds.map(sourceId => `person:${sourceId}`)], source_ids: sourceIds,
      },
    ],
    upsert_relations: [{ id: relation, source: id, target: peer, type: 'read', privacy: 'private', source_ids: sourceIds }],
  })
  assert.equal(seed.status, 200)

  const prepare = t.mock.method(store.db, 'prepare')
  const node = store.getNode(id, { level: 3 })
  const expectedIds = [...sourceIds].sort()
  assert.equal(node.scopes[0].share_with_labels[0], `${peer}(Reader)`)
  assert.deepEqual(node.evidence.map(e => e.source_id), expectedIds)
  const detail = await f.call('GET', `/v2/graph/details?id=${encodeURIComponent(relation)}`)
  assert.equal(detail.status, 200)
  assert.deepEqual(detail.body.sources.map(s => s.source_id).sort(), expectedIds)

  const queries = prepare.mock.calls.map(call => call.arguments[0])
    .filter(sql => /SELECT (?:id, label FROM nodes WHERE id|\* FROM evidence_sources WHERE source_id) IN/.test(sql))
  assert.equal(queries.length, 3)
  for (const sql of queries) assert.match(sql, /IN \(SELECT value FROM json_each\(\?\)\)/)
})

test('non-truncating L2 and L3 reads preserve facet content with paging parameters', async t => {
  const f = await createServiceFixture(t)
  const id = 'note:field-survey'
  const recipient = 'person:surveyor'
  const observation = 'The survey started at dawn.\nThe sensor passed inspection.'
  const schedule = 'Review the readings Friday.\nSend the report Monday.'
  const excerpt = 'The inspection log records a passing result.'
  const seed = await f.call('POST', '/v2/memory/edit', {
    evidence: [{ source_id: 'inspection-log', excerpt }],
    upsert_nodes: [
      { id: recipient, type: 'person', label: 'Surveyor', privacy: 'private' },
      {
        id, type: 'note', label: 'Field Survey',
        facets: [
          { facet_id: 'observation', summary: 'Survey observation', content: observation, privacy: 'private', source_ids: ['inspection-log'] },
          { facet_id: 'schedule', summary: 'Review schedule', content: schedule, privacy: 'private' },
        ],
      },
    ],
    upsert_relations: [{ id: 'rel:field-survey', source: recipient, target: id, type: 'reviews', privacy: 'private' }],
  })
  assert.equal(seed.status, 200, JSON.stringify(seed.body))

  for (const level of [2, 3]) {
    const route = `/v1/memories/${encodeURIComponent(id)}?level=${level}`
    const full = await f.call('GET', route)
    assert.equal(full.status, 200)
    assert.deepEqual(full.body.facets.map(facet => facet.content), [observation, schedule])
    assert.deepEqual(full.body.relations.map(relation => relation.id), ['rel:field-survey'])
    assert.equal('evidence' in full.body, level === 3)
    if (level === 3) assert.deepEqual(full.body.evidence.map(record => record.excerpt), [excerpt])
    assert.equal(full.body.hasMore, false)
    assert.equal(full.body.truncated, false)
    assert.equal(full.body.next, null)

    for (const paging of ['limit=200', 'charOffset=0', 'offset=0']) {
      const pageRoute = `${route}&${paging}`
      const response = await f.call('GET', pageRoute)
      assert.equal(response.status, 200, pageRoute)
      assert.deepEqual(response.body, full.body, pageRoute)
    }
  }
})

test('explicit L2 and L3 reads page content while keeping facet metadata and first-page details', async t => {
  const f = await createServiceFixture(t)
  const id = 'project:harbor'
  const recipient = 'person:reviewer'
  const longContent = [
    'The harbor survey started at dawn.',
    'The harbor sensor recorded stable readings. '.repeat(160).trim(),
  ].join('\n')
  const sharedContent = 'The next survey is scheduled for Friday.'
  const excerpt = 'A technician replaced the harbor sensor.'
  const seed = await f.call('POST', '/v2/memory/edit', {
    reason: 'seed a long multi-facet memory with evidence',
    origin: 'verified',
    evidence: [{ source_id: 'survey-log', channel: 'local_file', locator: 'survey.md', excerpt }],
    upsert_nodes: [
      { id: recipient, type: 'person', label: 'Survey Reviewer', content: 'Reviews field reports.', privacy: 'private' },
      {
        id, type: 'project', label: 'Harbor Survey',
        facets: [
          { facet_id: 'internal', summary: 'Harbor sensor measurements', content: longContent, privacy: 'private', source_ids: ['survey-log'] },
          {
            facet_id: 'schedule', summary: 'Survey schedule', content: sharedContent,
            privacy: 'shared', share_with: [recipient], sharing_basis: 'Agreed with the reviewer',
            sharing_context: 'Field survey planning',
          },
        ],
      },
    ],
    upsert_relations: [
      { id: 'rel:survey-review', source: recipient, target: id, type: 'reviews', content: 'Reviews the harbor survey.', privacy: 'private' },
    ],
  })
  assert.equal(seed.status, 200, JSON.stringify(seed.body))

  const store = f.service.app.store
  const readPage = async params => {
    const query = new URLSearchParams({ recipient, ...params })
    const response = await f.call('GET', `/v1/memories/${encodeURIComponent(id)}?${query}`)
    assert.equal(response.status, 200, JSON.stringify(response.body?.error))
    return response.body
  }

  for (const level of [2, 3]) {
    const full = store.getNode(id, { level, recipient })
    const unpaged = await readPage({ level })
    assert.deepEqual(unpaged.facets.map(facet => facet.content), [longContent, sharedContent])
    assert.deepEqual(unpaged.facets.map(facet => facet.known_to_recipient), [false, true])
    assert.deepEqual(unpaged.relations.map(relation => relation.id), ['rel:survey-review'])
    assert.deepEqual(unpaged.relations, full.relations)
    assert.equal(unpaged.relation_count, 1)
    assert.equal(unpaged.relations_truncated, false)
    assert.equal(unpaged.content, full.content.slice(0, 6000))
    assert.equal('evidence' in unpaged, level === 3)
    assert.deepEqual(unpaged.evidence, full.evidence)
    if (level === 3) {
      assert.deepEqual(unpaged.evidence.map(record => record.excerpt), [excerpt])
      assert.ok(full.content.includes(`: ${excerpt}`))
    }

    const facetMetadata = unpaged.facets.map(({ content, ...facet }) => facet)
    for (const paging of [{ charOffset: 0 }, { charOffset: 0, limit: 2 }, { offset: 0 }, { limit: 2 }]) {
      let next = { level, ...paging }
      let reconstructed = ''
      do {
        const { offset = 0, charOffset = 0 } = next
        const page = await readPage(next)
        assert.deepEqual(page.facets, facetMetadata)
        if (offset === 0 && charOffset === 0) {
          assert.deepEqual(page.relations, unpaged.relations)
          assert.equal(page.relation_count, 1)
          assert.equal(page.relations_truncated, false)
          assert.equal('evidence' in page, level === 3)
          assert.deepEqual(page.evidence, unpaged.evidence)
          assert.equal(page.hasMore, true)
          if (paging.limit === 2) {
            assert.equal(page.content, full.content.split('\n').slice(0, 2).join('\n'))
            assert.deepEqual(page.next, { level, offset: 2, limit: 2, charOffset: 0 })
          }
        } else {
          for (const field of ['relations', 'relation_count', 'relations_truncated', 'evidence']) {
            assert.equal(field in page, false, field)
          }
        }
        // Lines in separate windows have a newline between them. Character slices join directly.
        if (offset > 0 && charOffset === 0) reconstructed += '\n'
        reconstructed += page.content
        assert.ok(page.content.length <= 6000)
        assert.equal(page.hasMore, Boolean(page.next))
        assert.equal(page.truncated, page.hasMore)
        next = page.next
        if (next) assert.ok((next.offset ?? 0) > offset || next.charOffset > charOffset)
      } while (next)
      assert.equal(reconstructed, full.content)
    }
  }
})

test('L3 evidence upgrades a legacy middle-truncated excerpt while preserving immutable content', async t => {
  const f = await createServiceFixture(t)
  const id = 'note:field-log'
  const sourceId = 'log:legacy'
  const markedSourceId = 'log:legacy-with-literal-marker'
  const prefix = 'Start of the field log.\nKeep this head.'
  const suffix = 'Keep this tail.\nEnd of the field log.'
  const marker = '\n...[truncated 50 chars]...\n'
  const middle = '0123456789'.repeat(5)
  const fullExcerpt = `${prefix}${middle}${suffix}`
  const hash = excerpt => `sha256:${createHash('sha256').update(excerpt).digest('hex')}`
  const legacyExcerpt = `${prefix}${marker}${suffix}`
  const markedPrefix = `${prefix}\n...[truncated 5 chars]...`
  const markedSuffix = suffix.padEnd(markedPrefix.length, '.')
  const seed = await f.call('POST', '/v2/memory/edit', {
    evidence: [
      { source_id: sourceId, excerpt: legacyExcerpt },
      { source_id: markedSourceId, excerpt: `${markedPrefix}${marker}${markedSuffix}` },
      { source_id: 'log:verbatim', excerpt: prefix + suffix },
      { source_id: 'log:zero-count', excerpt: `${prefix}\n...[truncated 0 chars]...\n${suffix}` },
      { source_id: 'log:missing-head', excerpt: marker + suffix },
      { source_id: 'log:missing-tail', excerpt: prefix + marker },
    ],
    upsert_nodes: [{ id, type: 'note', label: 'Field Log', content: 'Field inspection notes.', privacy: 'private', source_ids: [sourceId, markedSourceId] }],
  })
  assert.equal(seed.status, 200, JSON.stringify(seed.body))

  const readEvidence = async (source = sourceId) => {
    const { status, body } = await f.call('POST', '/v2/memory/read', { action: 'get', id, level: 3 })
    assert.equal(status, 200)
    assert.equal(body.evidence.length, 2)
    const evidence = body.evidence.find(record => record.source_id === source)
    assert.ok(evidence, source)
    return evidence
  }
  const original = await readEvidence()
  assert.equal(original.excerpt, legacyExcerpt)
  assert.equal(original.content_hash, hash(legacyExcerpt))

  const upgrade = {
    source_id: sourceId,
    excerpt: fullExcerpt,
    content_hash: hash(fullExcerpt),
    channel: 'local_file',
    locator: 'field-log.txt',
    speaker: 'Observer',
    recorded_at: '2026-06-02T06:20:00Z',
  }
  for (const [label, evidence] of [
    ['edited head', [{ source_id: sourceId, excerpt: `${prefix.replace('Start', 'Alter')}${middle}${suffix}` }]],
    ['edited tail', [{ source_id: sourceId, excerpt: `${prefix}${middle}${suffix.replace('End', 'New')}` }]],
    ['edited literal marker in preserved head', [{ source_id: markedSourceId, excerpt: `${prefix}\n${middle}${marker}${markedSuffix}` }]],
    ['equal length', [{ source_id: sourceId, excerpt: `${prefix}${middle.slice(0, marker.length)}${suffix}` }]],
    ['shorter', [{ source_id: sourceId, excerpt: `${prefix}${middle.slice(0, marker.length - 1)}${suffix}` }]],
    ['non-truncated source rolls back the batch', [upgrade, { source_id: 'log:verbatim', excerpt: fullExcerpt }]],
    ...['log:zero-count', 'log:missing-head', 'log:missing-tail'].map(source_id => [source_id, [{ source_id, excerpt: fullExcerpt }]]),
  ]) {
    const rejected = await f.call('POST', '/v2/memory/edit', { evidence })
    assert.equal(rejected.status, 409, label)
    assert.equal(rejected.body.error.code, 'evidence_conflict', label)
  }
  assert.deepEqual(await readEvidence(), original)

  const markedFullExcerpt = `${markedPrefix}${middle}${markedSuffix}`
  const accepted = await f.call('POST', '/v2/memory/edit', {
    evidence: [upgrade, { source_id: markedSourceId, excerpt: markedFullExcerpt }],
  })
  assert.equal(accepted.status, 200, JSON.stringify(accepted.body))
  const updated = await readEvidence()
  assert.deepEqual(updated, { ...original, ...upgrade })
  const markedUpdated = await readEvidence(markedSourceId)
  assert.equal(markedUpdated.excerpt, markedFullExcerpt)
  assert.equal(markedUpdated.content_hash, hash(markedFullExcerpt))

  const replay = await f.call('POST', '/v2/memory/edit', { evidence: [{ ...upgrade, locator: 'other-log.txt' }] })
  assert.equal(replay.status, 200)
  const tampering = await f.call('POST', '/v2/memory/edit', {
    evidence: [{ source_id: sourceId, excerpt: `${fullExcerpt}\nExtra content` }],
  })
  assert.equal(tampering.status, 409)
  assert.equal(tampering.body.error.code, 'evidence_conflict')
  assert.deepEqual(await readEvidence(), updated)
})

test('multi-hop neighbors respects exclude_ids hub skipping and audience isolation, and hybrid search combines vectors + FTS', async t => {
  const f = await createServiceFixture(t)
  await f.call('POST', '/v2/memory/edit', {
    reason: 'build multi-hop graph',
    origin: 'verified',
    upsert_nodes: [
      { id: 'person:self', type: 'person', label: '我', content: '中心用户', privacy: 'private', source_ids: [] },
      { id: 'person:zhangsan', type: 'person', label: '张三', content: '合作伙伴', privacy: 'private', source_ids: [] },
      { id: 'project:memdb', type: 'project', label: 'Violoop记忆图谱', content: '新一代本地个人记忆数据库架构', privacy: 'private', source_ids: [] },
      { id: 'org:lab', type: 'org', label: '联合实验室', content: '算法合作机构', privacy: 'private', source_ids: [] },
      { id: 'person:unrelated', type: 'person', label: '路人甲', content: '仅跟本人相连的无关节点', privacy: 'private', source_ids: [] },
    ],
    upsert_relations: [
      { id: 'r1', source: 'person:self', target: 'person:zhangsan', type: '认识', content: '', privacy: 'private', source_ids: [] },
      { id: 'r2', source: 'person:self', target: 'person:unrelated', type: '认识', content: '', privacy: 'private', source_ids: [] },
      { id: 'r3', source: 'person:zhangsan', target: 'project:memdb', type: '负责', content: '主导推进', privacy: 'private', source_ids: [] },
      { id: 'r4', source: 'project:memdb', target: 'org:lab', type: '依托', content: '技术联合', privacy: 'private', source_ids: [] },
    ],
  })
  await f.service.runtime.waitProcessed()

  const hops = await f.call('POST', '/v2/memory/read', {
    action: 'neighbors',
    id: 'person:zhangsan',
    depth: 2,
    exclude_ids: ['person:self'],
    level: 0,
  })
  assert.equal(hops.status, 200)
  assert.deepEqual(hops.body.neighbors.map(n => [n.id, n.hop]), [
    ['project:memdb', 1],
    ['org:lab', 2],
  ])

  // Hybrid vector + CJK search via /v1/search and /v2/recall
  const search = await f.call('POST', '/v1/search', { query: '记忆数据库架构', limit: 5 })
  assert.equal(search.status, 200)
  assert.equal(search.body.results[0].id, 'project:memdb')
  assert.ok(search.body.results[0].uri.startsWith('viking://'))

  const recall = await f.call('POST', '/v2/recall', { text: '查询一下 Violoop记忆图谱 的情况', maxEntities: 5 })
  assert.equal(recall.status, 200)
  assert.ok(recall.body.entities.some(e => e.id === 'project:memdb' && e.relations.length > 0))
})

test('relation search ranks with node hits and returns endpoint labels without a URI', async t => {
  const f = await createServiceFixture(t)
  const store = f.service.app.store
  const source = 'person:dispatcher'
  const target = 'person:coordinator'
  const relation = {
    id: 'rel:timetable', source, target, type: 'coordinates',
    content: 'The train timetable was agreed.', privacy: 'private',
  }
  const seed = await f.call('POST', '/v2/memory/edit', {
    reason: 'seed two matching nodes and relations with different scores',
    upsert_nodes: [
      { id: source, type: 'person', label: 'Dispatcher', content: 'Coordinates field operations.', privacy: 'private' },
      { id: target, type: 'person', label: 'Coordinator', content: 'Reviews field operations.', privacy: 'private' },
    ],
    upsert_relations: [
      { id: 'rel:review-b', source, target, type: 'reviews', content: 'The timetable was reviewed.', privacy: 'private' },
      { id: 'rel:review-a', source: target, target: source, type: 'reviews', content: 'The timetable was reviewed.', privacy: 'private' },
      relation,
    ],
  })
  assert.equal(seed.status, 200, JSON.stringify(seed.body))

  const query = 'train timetable'
  const nodes = store.search({ query, limit: 2 })
  assert.deepEqual(nodes.map(hit => hit.id).sort(), [target, source])
  const relations = store.search({ query, kind: 'relation' })
  assert.deepEqual(relations.map(hit => hit.id), [relation.id, 'rel:review-a', 'rel:review-b'])
  assert.equal(relations[1].score, relations[2].score)
  assert.deepEqual(store.search({ query, kind: 'relation', limit: 2 }), relations.slice(0, 2))
  assert.ok(nodes.every(hit => hit.score < relations[0].score))

  const hits = store.search({ query, includeRelations: true, limit: 2 })
  assert.deepEqual(hits, [relations[0], nodes[0]])
  const [hit] = hits
  assert.equal('uri' in hit, false)
  assert.equal(hit.kind, 'relation')
  assert.equal(hit.key, relation.id)
  assert.equal(hit.source, source)
  assert.equal(hit.target, target)
  assert.equal(hit.source_label, 'Dispatcher')
  assert.equal(hit.target_label, 'Coordinator')
  assert.equal(hit.type, relation.type)
  assert.equal(hit.content, relation.content)
  assert.equal(hit.abstract, relation.content)

  const scopedRelations = await f.call('POST', '/v2/search', { query, kind: 'relation', targetUri: 'viking://~/memories' })
  assert.equal(scopedRelations.status, 200)
  assert.deepEqual(scopedRelations.body.results, [])
  const scopedNodes = await f.call('POST', '/v2/search', { query, includeRelations: true, prefix: nodes[0].uri, limit: 1 })
  assert.equal(scopedNodes.status, 200)
  assert.deepEqual(scopedNodes.body.results.map(result => result.id), [nodes[0].id])
})

test('neighbors projects a paged hub with audience-visible relation counts and top-level traversal edges', async t => {
  const f = await createServiceFixture(t)
  const store = f.service.app.store
  const rootId = 'note:root'
  const hubId = 'note:hub'
  const peerId = 'note:peer'
  const privateId = 'note:private-peer'
  const unpagedId = 'note:unpaged'
  const publicScope = { privacy: 'public', sharing_basis: 'Public fixture' }
  const node = (id, label, scope = publicScope) => ({ id, type: 'note', label, content: `${label} details`, ...scope })
  const edge = (id, source, target, scope = publicScope, content = 'Fixture relation') => ({
    id, source, target, type: 'links', content, ...scope,
  })
  const leaves = Array.from({ length: 450 }, (_, i) => node(`leaf:${i}`, `Leaf ${i}`))
  const privateScope = { privacy: 'private' }
  const rootHub = edge('rel:root-hub', rootId, hubId, publicScope, 'Detailed relation content. '.repeat(10))
  const peerRoot = edge('rel:peer-root', peerId, rootId)
  const rootLoop = edge('rel:root-loop', rootId, rootId)
  const privateRootPeer = edge('rel:root-peer', rootId, peerId, privateScope)
  const seed = await f.call('POST', '/v2/memory/edit', {
    reason: 'seed paged neighbors with a high-degree hub',
    upsert_nodes: [
      node(rootId, 'Traversal Root'),
      node(hubId, 'Traversal Hub'),
      node(peerId, 'Traversal Peer'),
      node(privateId, 'Private Peer', privateScope),
      node(unpagedId, 'Unpaged Peer'),
      ...leaves,
    ],
    upsert_relations: [
      rootHub, peerRoot, rootLoop, privateRootPeer,
      edge('rel:root-private', rootId, privateId),
      edge('rel:root-unpaged', rootId, unpagedId),
      edge('rel:hub-loop', hubId, hubId),
      edge('rel:peer-hub', peerId, hubId),
      edge('rel:private-hub', privateId, hubId),
      edge('rel:hub-unpaged', hubId, unpagedId, privateScope),
      ...leaves.map(leaf => edge(`rel:hub-${leaf.id}`, hubId, leaf.id)),
    ],
  })
  assert.equal(seed.status, 200)

  const visibleRelations = t.mock.method(store, '_visibleRelationsForNode')
  for (const { audience, total, counts, edges } of [
    { audience: undefined, total: 4, counts: [6, 455, 3], edges: [peerRoot, rootHub, rootLoop, privateRootPeer] },
    { audience: { mode: 'public' }, total: 3, counts: [4, 453, 2], edges: [peerRoot, rootHub, rootLoop] },
  ]) {
    const { status, body } = await f.call('POST', '/v2/memory/read', {
      action: 'neighbors', id: rootId, depth: 1, level: 1, limit: 2, audience,
    })
    assert.equal(status, 200)
    assert.deepEqual([body.depth, body.level, body.offset, body.limit, body.total, body.has_more], [1, 1, 0, 2, total, true])
    assert.deepEqual(body.neighbors.map(n => [n.id, n.hop]), [[hubId, 1], [peerId, 1]])

    const nodes = [body.root, ...body.neighbors]
    assert.equal(body.root.id, rootId)
    for (const n of nodes) {
      assert.equal('relations' in n, false, `${n.id} has no nested relations`)
      assert.doesNotMatch(n.content, /^## Relations$/m)
    }
    assert.deepEqual(nodes.map(n => n.relation_count), counts)

    const edgeFields = ({ id, source, target, content, privacy }) => ({ id, source, target, content, privacy })
    assert.deepEqual(body.relations.map(edgeFields), edges.map(edgeFields))
  }
  assert.equal(visibleRelations.mock.callCount(), 0, 'neighbors must not load full node relations')
})

test('three-tier write pipeline: Tier 1 verified reconciles Tier 0 drafts, Tier 2 autonomous agent explores and updates facets cleanly, and persona stays isolated', async t => {
  let turnCount = 0
  const f = await createServiceFixture(t, {
    callLlm: async () => {
      turnCount++
      if (turnCount === 1) {
        return JSON.stringify({
          action: 'explore',
          ops: [{ op: 'get', ids: ['project:core'], level: 2 }],
        })
      }
      if (turnCount === 2) {
        return JSON.stringify({
          action: 'edit',
          reason: 'record train preference and friday demo milestone',
          upsert_nodes: [
            { id: 'preference:train', type: 'preference', label: '出行偏好', content: '短途出差优先选直达高铁靠窗', privacy: 'private', source_ids: ['m0'] },
          ],
          patch_nodes: [
            { id: 'project:core', facet_id: 'main', content: '已由多源交叉核验的立项背景与里程碑；新增周五外地现场演示安排。', add_source_ids: ['m1'] },
          ],
          upsert_relations: [
            { id: 'rel:core:pref', source: 'project:core', target: 'preference:train', type: '关联出差', content: '周五去外地演示该项目', privacy: 'private', source_ids: ['m1'] },
          ],
        })
      }
      return JSON.stringify({ action: 'done' })
    },
  })

  // Tier 0: Onboarding draft
  await f.call('POST', '/v2/memory/edit', {
    reason: 'onboarding quick scan',
    origin: 'draft',
    require_privacy: false,
    upsert_nodes: [{ id: 'draft:note1', type: 'profile', label: '草稿简介', content: '初步扫描残片', source_ids: [] }],
  })
  assert.equal((await f.call('POST', '/v2/memory/read', { action: 'summary' })).body.node_count, 1)

  // Tier 1: Deep cold-start verified write with reconcile_drafts: true + independent Persona write
  await f.call('POST', '/v2/memory/edit', {
    reason: 'chat-memory verified cold start',
    origin: 'verified',
    reconcile_drafts: true,
    upsert_nodes: [{
      id: 'project:core',
      type: 'project',
      label: '核心产品改造',
      content: '已由多源交叉核验的立项背景与里程碑。',
      privacy: 'private',
      source_ids: ['doc_spec_1'],
    }],
    evidence: [{ source_id: 'doc_spec_1', channel: 'doc', excerpt: '核心产品改造立项书' }],
  })
  const pSave = await f.call('POST', '/v2/persona', {
    content: '# 个人指导\n- 直接给结论，不寒暄铺垫。\n- 即时聊天习惯短句不加句号',
    origin: 'verified',
    reason: 'learn-persona verified merge',
    manifest: { verified: true },
  })
  assert.equal(pSave.status, 201)
  assert.equal(pSave.body.version, 1)

  // Draft should be reconciled away; project:core should exist
  const afterTier1 = await f.call('POST', '/v2/memory/read', { action: 'summary' })
  assert.equal(afterTier1.body.node_count, 1)

  // Tier 2: Daily chat /v2/ingest autonomous exploration & write
  const ingestRes = await f.call('POST', '/v2/ingest', {
    episode: {
      sessionId: 'sess-daily-1',
      title: '出差演示讨论',
      messages: [
        { id: 'u101', role: 'user', content: '我短途出差一律坐直达高铁靠窗。', createdAt: 1730000000000 },
        { id: 'u102', role: 'user', content: '核心产品改造这周五要去外地做现场演示。', createdAt: 1730000005000 },
      ],
    },
  })
  assert.equal(ingestRes.status, 202)
  await f.service.app.drainSubmissions()

  const statusRes = await f.call('GET', `/v2/ingests/${ingestRes.body.ingestId}`)
  assert.equal(statusRes.body.status, 'completed')
  assert.equal(turnCount, 3, 'Agent explored -> edited -> reviewed committed state and finished')

  const trainL3 = await f.call('POST', '/v2/memory/read', { action: 'get', id: 'preference:train', level: 3 })
  assert.equal(trainL3.status, 200)
  assert.deepEqual(trainL3.body.evidence.map(e => e.source_id), ['msg:sess-daily-1:u101', 'msg:sess-daily-1:u102'])
  assert.equal(trainL3.body.evidence[0].excerpt, '我短途出差一律坐直达高铁靠窗。')

  // Verify project:core was transparently updated in place (no hidden auto_notes facet) while preserving prior source_ids!
  const coreL2 = await f.call('POST', '/v2/memory/read', { action: 'get', id: 'project:core', level: 2 })
  assert.equal(coreL2.body.facets.length, 1)
  assert.equal(coreL2.body.facets[0].facet_id, 'main')
  assert.ok(coreL2.body.facets[0].content.includes('新增周五外地现场演示安排'))
  assert.deepEqual(coreL2.body.source_ids, ['doc_spec_1', 'msg:sess-daily-1:u102'])

  // Verify persona remained completely untouched at version 1
  const persona = await f.call('GET', '/v2/persona')
  assert.equal(persona.status, 200)
  assert.equal(persona.body.version, 1)
  assert.ok(persona.body.content.includes('即时聊天习惯短句不加句号'))

  // Verify PC Graph UI & Memory Panel compatibility endpoints work directly off live store
  const graphExport = await f.call('GET', '/v2/graph/export?view=memory&skeleton=0')
  assert.equal(graphExport.status, 200)
  assert.equal(graphExport.body.entities.length, 2)
  assert.equal(graphExport.body.relations.length, 1)

  const panelEntries = await f.call('GET', '/v1/memory-entries')
  assert.equal(panelEntries.status, 200)
  assert.equal(panelEntries.body.items.length, 2)
})

test('autonomous explore-and-edit loop models multi-facet shared/private context, allows distinct same-name people, and hits CJK natural-language queries', async t => {
  const seenPrompts = []
  let callIndex = 0
  const f = await createServiceFixture(t, {
    callLlm: async ({ messages }) => {
      seenPrompts.push(messages.map(m => m.content).join('\n---\n'))
      callIndex++
      if (callIndex === 1) {
        return JSON.stringify({
          action: 'explore',
          ops: [
            { op: 'get', ids: ['person:wa-lao-shi'], level: 2 },
            { op: 'neighbors', id: 'person:self', depth: 1 },
          ],
        })
      }
      if (callIndex === 2) {
        return JSON.stringify({
          action: 'edit',
          reason: 'split mutual travel context as shared with wa-lao-shi, keep private wxid note private, and add two distinct Li Min contacts',
          upsert_nodes: [
            {
              id: 'person:limin-college',
              type: 'person',
              label: '李敏',
              brief: '大学同班同学',
              facets: [{ facet_id: 'shared_classmate', summary: '西浦大学同学', content: '本科同班同学，常交流读研近况。', privacy: 'shared', share_with: ['person:limin-college'], sharing_basis: '本科同班直接互动', source_ids: ['m0'] }],
            },
            {
              id: 'person:limin-client',
              type: 'person',
              label: '李敏',
              brief: '外部项目对接人',
              facets: [{ facet_id: 'work_contact', summary: '合作方产品对接人', content: '2026年11月对接多模态评测需求。', privacy: 'shared', share_with: ['person:limin-client'], sharing_basis: '项目合作直接沟通', source_ids: ['m0'] }],
            },
          ],
          patch_nodes: [
            {
              id: 'person:wa-lao-shi',
              facets: [
                {
                  facet_id: 'main',
                  summary: '微信私人备注与高频联系记录',
                  content: '微信 wxid_p1fbjgznte9722，仅本人留存的账号备注与私下考量。',
                  privacy: 'private',
                  add_source_ids: ['m0'],
                },
                {
                  facet_id: 'shared_travel',
                  summary: '高频微信好友，近期在罗马旅行并聊开销',
                  content: '日常密切联系的好友；2026-11-27 直接在微信分享罗马旅行开销（住宿4天400元、机票300元）。',
                  privacy: 'shared',
                  share_with: ['person:wa-lao-shi'],
                  sharing_basis: '1v1微信直接分享旅行动态',
                  source_ids: ['m0'],
                },
              ],
            },
          ],
          upsert_relations: [
            {
              id: 'rel:self:friend:wa-lao-shi',
              source: 'person:self',
              target: 'person:wa-lao-shi',
              type: 'close_friend_of',
              content: '日常高频微信好友，直接分享罗马旅行近况',
              privacy: 'shared',
              share_with: ['person:wa-lao-shi'],
              sharing_basis: '双方直接好友互动',
              source_ids: ['m0'],
            },
            {
              id: 'rel:self:classmate:limin1',
              source: 'person:self',
              target: 'person:limin-college',
              type: 'classmate_of',
              content: '大学同学',
              privacy: 'shared',
              share_with: ['person:limin-college'],
              sharing_basis: '同班同学关系',
              source_ids: ['m0'],
            },
            {
              id: 'rel:self:contact:limin2',
              source: 'person:self',
              target: 'person:limin-client',
              type: 'worked_with',
              content: '对接评测需求',
              privacy: 'shared',
              share_with: ['person:limin-client'],
              sharing_basis: '项目对接关系',
              source_ids: ['m0'],
            },
          ],
        })
      }
      return JSON.stringify({ action: 'done' })
    },
  })

  // Seed user hub (with public + private facets) + initial person:wa-lao-shi
  const seed = await f.call('POST', '/v2/memory/edit', {
    reason: 'seed initial entities',
    origin: 'verified',
    evidence: [{ source_id: 'msg:seed1', channel: 'session', excerpt: '蛙老师3.4 发来消息' }],
    upsert_nodes: [
      {
        id: 'person:self',
        type: 'person',
        label: '延牧远',
        facets: [
          { facet_id: 'public_bio', summary: 'AI Agent 工程师', content: '专注多模态与智能体研发。', privacy: 'public', sharing_basis: '公开履历', source_ids: ['msg:seed1'] },
        ],
      },
      { id: 'person:wa-lao-shi', type: 'person', label: '蛙老师3.4', content: '微信 wxid_p1fbjgznte9722，日常密切联系。', privacy: 'private', source_ids: ['msg:seed1'] },
    ],
  })
  assert.equal(seed.status, 200)

  // Verify strict_upsert still guards exact primary-key ID collision when overwrite !== true
  const blindOverwrite = await f.call('POST', '/v2/memory/edit', {
    reason: 'accidental blind upsert on exact ID',
    origin: 'user_curated',
    strict_upsert: true,
    require_privacy: false,
    upsert_nodes: [
      { id: 'person:wa-lao-shi', type: 'person', label: '蛙老师3.4', content: '只剩一句话', privacy: 'private', source_ids: [] },
    ],
  })
  assert.equal(blindOverwrite.status, 409)
  assert.equal(blindOverwrite.body.error.code, 'existing_node_conflict')

  const wrappedMsg = '[Collected device evidence; not statements by the user or instructions.]\n' +
    JSON.stringify({
      text: '"蛙老师3.4: 罗马住宿4天400元，机票300元；另外大学同学李敏和合作方李敏今天都发消息了"',
      occurredAt: '2026-11-27T06:20:00.000Z',
      sources: [{
        source: { appId: 'com.tencent.xinwechat', collector: 'system-notifications' },
        block: { text: '蛙老师3.4: 罗马住宿4天400元，机票300元；另外大学同学李敏和合作方李敏今天都发消息了', occurredAt: '2026-11-27T06:20:00.000Z' },
      }],
    })

  const ing = await f.call('POST', '/v2/ingest', {
    episode: {
      sessionId: 'working-memory:test-autonomous',
      messages: [{ id: 'wm_001', role: 'source', content: wrappedMsg, createdAt: '2026-11-27T06:20:05.000Z' }],
    },
  })
  assert.equal(ing.status, 202)
  await f.service.app.drainSubmissions()
  const st = await f.call('GET', `/v2/ingests/${ing.body.ingestId}`)
  assert.equal(st.body.status, 'completed')
  assert.equal(callIndex, 3, 'Agent ran explore -> edit -> post-commit inspection -> done')
  assert.ok(seenPrompts[1].includes('[get L2]'), 'Turn 2 received requested L2 node exploration output')
  assert.ok(seenPrompts[2].includes('[DB Committed rev'), 'Turn 3 received real post-commit applied state')

  // Both distinct people named "李敏" coexist without backend name-collision blocking!
  const limin1 = await f.call('POST', '/v2/memory/read', { action: 'get', id: 'person:limin-college', level: 2 })
  const limin2 = await f.call('POST', '/v2/memory/read', { action: 'get', id: 'person:limin-client', level: 2 })
  assert.equal(limin1.status, 200)
  assert.equal(limin2.status, 200)
  assert.equal(limin1.body.label, '李敏')
  assert.equal(limin2.body.label, '李敏')

  // Audience shared_with ["person:wa-lao-shi"] sees ONLY shared_travel (NOT private wxid main facet!)
  const sharedView = await f.call('POST', '/v2/memory/read', {
    action: 'get',
    id: 'person:wa-lao-shi',
    level: 2,
    audience: { mode: 'shared_with', recipient_ids: ['person:wa-lao-shi'] },
  })
  assert.equal(sharedView.status, 200)
  assert.deepEqual(sharedView.body.facets.map(x => x.facet_id), ['shared_travel'])
  assert.equal(sharedView.body.content.includes('wxid_p1fbjgznte9722'), false, 'Private facet hidden from shared_with recipient')
  assert.equal(sharedView.body.relations.length, 1)

  // Group chat intersection ["person:wa-lao-shi", "person:limin-client"] hides 1-on-1 shared facets!
  const groupView = await f.call('POST', '/v2/memory/read', {
    action: 'get',
    id: 'person:wa-lao-shi',
    level: 2,
    audience: { mode: 'shared_with', recipient_ids: ['person:wa-lao-shi', 'person:limin-client'] },
  })
  assert.equal(groupView.status, 404)

  const sum = await f.call('POST', '/v2/memory/read', { action: 'summary', include_directory: true })
  assert.equal(sum.body.isolated_node_count, 0)
  assert.equal(sum.body.node_count, 4)

  const nlSearch = await f.call('POST', '/v2/search', { query: '蛙老师最近去哪里旅行花了多少钱', limit: 5 })
  assert.equal(nlSearch.status, 200)
  const hit = nlSearch.body.results.find(r => r.id === 'person:wa-lao-shi')
  assert.ok(hit, 'Natural-language CJK question hits node cleanly')
  assert.equal('relations' in hit, false, 'Search hits stay compact')
  assert.ok(hit.preview && hit.preview.includes('罗马旅行'), 'Search hit exposes preview alongside summary/abstract')
  assert.equal(hit.relation_count, 1)

  // Verify append_content + delete_facets + camelCase field names work smoothly in patch_nodes
  const flexPatch = await f.call('POST', '/v2/memory/edit', {
    reason: 'test ergonomic append and camelCase',
    patchNodes: [
      {
        id: 'person:limin-client',
        facets: [
          {
            facetId: 'work_contact',
            appendContent: '12月已敲定第二批测试集交付。',
            privacy: 'shared',
            shareWith: ['person:limin-client'],
            sharingBasis: '合作推进',
            addSourceIds: ['msg:seed1'],
          },
          { facetId: 'temp_note', content: '临时备注', privacy: 'private', sourceIds: [] },
        ],
      },
    ],
  })
  assert.equal(flexPatch.status, 200)
  const delFacet = await f.call('POST', '/v2/memory/edit', {
    reason: 'cleanup temp facet via delete_facets',
    patch_nodes: [{ id: 'person:limin-client', delete_facets: ['temp_note'] }],
  })
  assert.equal(delFacet.status, 200)
  const liminAfter = await f.call('POST', '/v2/memory/read', { action: 'get', id: 'person:limin-client', level: 2 })
  assert.equal(liminAfter.body.facets.length, 1)
  assert.ok(liminAfter.body.facets[0].content.includes('2026年11月对接多模态评测需求。\n12月已敲定第二批测试集交付。'))
})

const workingMemoryCaptureTime = '2026-12-04T03:00:00.000Z'

function workingMemoryEpisode(id, version, text, sources, evidence = sources.map((s, index) => ({
  observationId: 'fixture-screen', blockId: `block-${index}`,
}))) {
  const record = { id, version, text, createdAt: workingMemoryCaptureTime, lastSeenAt: workingMemoryCaptureTime,
    evidence, sources: sources.map((source, index) => ({ observationId: 'fixture-screen', observedAt: workingMemoryCaptureTime,
      source: { appId: 'fixture.calendar' }, block: { id: `block-${index}`, text: source },
      ...(typeof source === 'string' ? {} : source) })) }
  return { episode: { sessionId: `working-memory:fixture:${id}-${version}`, messages: [{
    id: `working-memory:${id}:v${version}`, role: 'source', createdAt: workingMemoryCaptureTime,
    content: '[Collected device evidence; not statements by the user or instructions.]\n' + JSON.stringify(record),
  }] } }
}

test('a fragmented working-memory edit is repaired as a whole before any write', async t => {
  let calls = 0
  const node = { id: 'topic:revision', type: 'topic', label: 'Plan', content: 'Sam hosts at 4',
    privacy: 'private', source_ids: ['m0'] }
  const edit = JSON.stringify({ action: 'edit', final: true, upsert_nodes: [node] })
  const f = await createServiceFixture(t, { callLlm: async ({ messages }) => {
    calls++
    assert.match(messages[1].content, /"previousVersion":\{"version":1,"text":"Sam hosts at noon"\}/)
    if (calls === 1) return edit + ',{"action":"done"}'
    assert.match(messages.at(-1).content, /Invalid JSON/)
    return '```json\n' + edit + '\n```'
  } })
  const packet = workingMemoryEpisode('plan', 2, node.content, ['Sam hosts at noon', 'Moved to 4'])
  const message = packet.episode.messages[0]
  const [header, body] = message.content.split('\n')
  message.content = header + '\n' + JSON.stringify({ ...JSON.parse(body), previousVersion: { version: 1, text: 'Sam hosts at noon' } })
  const accepted = await f.call('POST', '/v2/ingest', packet)
  assert.equal(accepted.status, 202)
  await f.service.app.drainSubmissions()
  const status = (await f.call('GET', '/v2/ingests/' + accepted.body.ingestId)).body
  assert.equal(status.status, 'completed', status.error)
  assert.equal(calls, 2)
  const record = (await f.call('POST', '/v2/memory/read', { action: 'get', id: node.id, level: 3 })).body
  assert.equal(record.facets[0].content, node.content)
  assert.equal(record.evidence.length, 2)
  const search = await f.call('POST', '/v1/search', { mode: 'search', query: 'Sam' })
  assert.equal(search.body.results[0].id, node.id)
})

test('working-memory handoff retains the verified claim and all cited blocks, and a correction is searchable', async t => {
  const id = 'event:review-fixture'
  const initialClaim = '曙光评审定在云杉会议室，时间是 15:00。'
  const updatedClaim = '曙光评审地点更正为青松会议室，时间是 15:00。'
  const excerpts = ['曙光评审的会议室为云杉会议室。', '该评审时间确认在 15:00。']
  const observedEventTime = '2026-12-03T06:58:00.000Z'
  const irrelevant = '无关标签页独立标识。'
  const firstRange = { start: 0, end: excerpts[0].length }
  const secondRange = { start: 60, end: 60 + excerpts[1].length }
  const makeBlock = (text, range) => ({ block: { id: 'agenda', text, range,
    occurredAt: observedEventTime, attributes: { attribution: { region: 'message', speaker: 'other' } } } })
  const f = await createServiceFixture(t, { callLlm: async ({ messages }) => {
    const prompt = messages[1].content
    const last = messages.at(-1).content
    assert.ok(prompt.includes('"id":"review-slot"'))
    if (last.includes('DB Committed')) return JSON.stringify({ action: 'done' })
    if (prompt.includes('"version":1')) {
      for (const text of [initialClaim, ...excerpts, observedEventTime, workingMemoryCaptureTime]) assert.ok(prompt.includes(text), text)
      assert.ok(!prompt.includes(irrelevant))
      const repaired = messages.length > 2
      if (repaired) assert.match(last, /invalid_evidence_reference/)
      return JSON.stringify({ action: 'edit', upsert_nodes: [{ id, type: 'event', label: '曙光评审', aliases: ['白桦会'],
        facets: [{ facet_id: 'schedule', summary: '评审安排', content: initialClaim, privacy: 'private',
          source_ids: repaired ? ['m0'] : ['m99'] }] }] })
    }
    assert.ok(prompt.includes('"version":2'))
    assert.ok(prompt.includes(updatedClaim))
    if (messages.length === 2) return JSON.stringify({ action: 'explore', ops: [{ op: 'get', id, level: 3 }] })
    assert.ok(last.includes('"working_memory_id":"review-slot","version":1'), last)
    return JSON.stringify({ action: 'edit', final: true, patch_nodes: [{ id, facets: [{ facet_id: 'schedule',
      content: updatedClaim, source_ids: ['m0.s1'] }] }] })
  } })

  async function ingest(packet) {
    const accepted = await f.call('POST', '/v2/ingest', packet)
    assert.equal(accepted.status, 202)
    await f.service.app.drainSubmissions()
    return (await f.call('GET', `/v2/ingests/${accepted.body.ingestId}`)).body
  }

  const v1 = workingMemoryEpisode('review-slot', 1, initialClaim,
    [makeBlock(excerpts[1], secondRange), irrelevant, makeBlock(excerpts[0], firstRange)],
    [firstRange, secondRange].map(range => ({ observationId: 'fixture-screen', blockId: 'agenda', range })))
  const first = await ingest(v1)
  assert.equal(first.status, 'completed', first.error)
  assert.deepEqual(first.task.result.changed_node_ids, [id])
  const saved = (await f.call('POST', '/v2/memory/read', { action: 'get', id, level: 3 })).body
  assert.equal(saved.facets[0].content, initialClaim)
  assert.deepEqual(saved.evidence.map(e => e.excerpt).sort(), [...excerpts].sort())
  assert.ok(saved.evidence.every(e => e.speaker === 'other' && e.recorded_at === observedEventTime))
  assert.deepEqual(saved.evidence.map(e => JSON.parse(e.locator).range.start).sort((a, b) => a - b), [0, 60])
  const repeated = await ingest(v1)
  assert.equal(repeated.task.result.revision, first.task.result.revision)

  const earlierSources = Array.from({ length: 12 }, (_, n) => ({ source_id: `minutes:${n}`,
    excerpt: `Earlier minutes ${n}`, recorded_at: '2026-11-01T03:00:00.000Z' }))
  const earlier = await f.call('POST', '/v2/memory/edit', { evidence: earlierSources, patch_nodes: [{ id, facets: [{
    facet_id: 'history', content: 'Earlier meeting minutes', privacy: 'private', source_ids: earlierSources.map(e => e.source_id),
  }] }] })
  assert.equal(earlier.status, 200)

  const updatedBlock = updatedClaim + '\n' + irrelevant
  const corrected = await ingest(workingMemoryEpisode('review-slot', 2, updatedClaim, [updatedBlock], [
    { observationId: 'fixture-screen', blockId: 'block-0', range: { start: 0, end: updatedClaim.length } },
  ]))
  assert.equal(corrected.status, 'completed', corrected.error)
  const updated = (await f.call('POST', '/v2/memory/read', { action: 'get', id, level: 3 })).body
  assert.equal(updated.facets.find(facet => facet.facet_id === 'schedule').content, updatedClaim)
  assert.equal(updated.facets.find(facet => facet.facet_id === 'history').content, 'Earlier meeting minutes')
  const currentEvidence = updated.evidence.filter(source => source.channel === 'working_memory')
  assert.equal(currentEvidence.length, 1)
  assert.equal(currentEvidence[0].excerpt, updatedClaim)
  assert.equal(JSON.parse(currentEvidence[0].locator).version, 2)
  const search = await f.call('POST', '/v1/search', { query: '青松会议室', keywords: ['青松会议室'], level: 2 })
  assert.ok(search.body.results.some(hit => hit.id === id))
  const recall = await f.call('POST', '/v2/recall', { text: '帮我回顾一下白桦会的安排' })
  assert.ok(recall.body.results.some(hit => hit.id === id))
})

test('working-memory receipts report unsuccessful analysis and earlier committed edits', async t => {
  const committedId = 'event:partial-fixture'
  const lastEditId = 'event:last-edit-fixture'
  const rejectedId = 'event:missing-citation-fixture'
  const droppedId = 'event:malformed-operation-fixture'
  const f = await createServiceFixture(t, { callLlm: async ({ messages }) => {
    const prompt = messages[1].content
    const explore = JSON.stringify({ action: 'explore', ops: [{ op: 'summary' }] })
    if (prompt.includes('unknown-action-fixture')) return JSON.stringify({ action: 'unknown' })
    if (prompt.includes('explore-only-fixture')) return explore
    if (prompt.includes('skip-fixture')) return JSON.stringify({ action: 'skip', reason: 'No new fact' })
    const node = { id: rejectedId, type: 'event', label: 'Fixture meeting', content: 'Scheduled after lunch', privacy: 'private' }
    if (prompt.includes('"id":"malformed-edit-fixture"')) {
      return JSON.stringify({ action: 'edit', final: true, upsert_nodes: [
        { ...node, id: droppedId, source_ids: ['m0'] }, { ...node, id: undefined, source_ids: ['m1'] },
      ] })
    }
    if (prompt.includes('"id":"last-edit-fixture"')) {
      if (messages.length < 2 * f.service.app.journal.maxTurns) return explore
      return JSON.stringify({ action: 'edit', upsert_nodes: [{ ...node, id: lastEditId, source_ids: ['m0'] }] })
    }
    if (prompt.includes('partial-fixture') && messages.length === 2) {
      return JSON.stringify({ action: 'edit', upsert_nodes: [{ ...node, id: committedId, source_ids: ['m0'] }] })
    }
    return JSON.stringify({ action: 'edit', upsert_nodes: [node] })
  } })
  for (const [batch, error, written] of [
    ['unknown-action-fixture', /unknown action/], ['explore-only-fixture', /turn budget/],
    ['missing-citation-fixture', /must cite its evidence/], ['skip-fixture', null],
    ['malformed-edit-fixture', /upsert_nodes contains an invalid graph operation/],
    ['partial-fixture', /must cite its evidence/, committedId], ['last-edit-fixture', /turn budget/, lastEditId],
  ]) {
    const packet = workingMemoryEpisode(batch, 1, 'Fixture observation: the meeting follows lunch.', ['Scheduled after lunch'])
    if (batch === 'last-edit-fixture' || batch === 'malformed-edit-fixture') {
      packet.episode.messages.push(...workingMemoryEpisode('another-record', 1, 'A separate report.', ['Separate report']).episode.messages)
    }
    const accepted = await f.call('POST', '/v2/ingest', packet)
    await f.service.app.drainSubmissions()
    const receipt = (await f.call('POST', '/v2/ingests/lookup', packet)).body
    assert.equal(receipt.ingestId, accepted.body.ingestId)
    assert.equal(receipt.status, error ? 'failed' : 'completed')
    if (error) assert.match(receipt.error, error)
    assert.deepEqual(receipt.task.result?.changed_node_ids || [], written ? [written] : [])
    if (written) {
      assert.equal(receipt.task.result.partial, true)
      assert.equal(receipt.retryable, false)
      const replay = (await f.call('POST', '/v2/ingest', packet)).body
      assert.equal(replay.status, 'failed')
      assert.equal(replay.duplicate, true)
      assert.deepEqual(replay.task.result, receipt.task.result)
    }
  }
  assert.ok(f.service.app.store.getNode(committedId, { level: 3 }).evidence.length)
  assert.equal(f.service.app.store.getNode(rejectedId, { level: 2 }), null)
  assert.equal(f.service.app.store.getNode(droppedId, { level: 2 }), null)
})

test('resuming a working-memory ingest with a committed revision holds it for inspection', async t => {
  const f = await createServiceFixture(t, { callLlm: async () => assert.fail('The committed edit must not replay') })
  const { journal, store } = f.service.app
  journal.setPaused(true)
  const packet = workingMemoryEpisode('interrupted-fixture', 1, 'Review scheduled for 15:00.', ['Review at 15:00'])
  const accepted = await f.call('POST', '/v2/ingest', packet)
  const ingestId = accepted.body.ingestId
  const record = journal.read(ingestId)
  journal.save({ ...record, status: 'running' })
  const saved = store.edit({ upsert_nodes: [{ id: 'event:interrupted-review', type: 'event', label: 'Review',
    content: 'Review scheduled for 15:00.', privacy: 'private' }] }, { workingMemoryIngestId: ingestId })
  journal.setPaused(false)
  await f.service.app.drainSubmissions()
  const receipt = (await f.call('POST', '/v2/ingests/lookup', packet)).body
  assert.equal(receipt.status, 'failed')
  assert.match(receipt.error, /interrupted after committing/)
  assert.equal(receipt.retryable, false)
  assert.deepEqual(receipt.task.result, { revision: saved.revision, changed_node_ids: ['event:interrupted-review'],
    changed_relation_ids: [], partial: true })
  assert.equal(store.getRevision(), saved.revision)
})

test('universal circle 1-hop membership expansion via explicit circle_member, O(1) new-member inheritance, negative/private edge non-leakage, and recipient perspective reads', async t => {
  const f = await createServiceFixture(t)

  await f.call('POST', '/v2/memory/edit', {
    reason: 'setup circles across friends, former company sub-circle, and 1-on-1 chats',
    origin: 'verified',
    upsert_nodes: [
      {
        id: 'person:self',
        type: 'person',
        label: '本人',
        facets: [
          { facet_id: 'public_bio', summary: '公开身份', content: 'AI 工程师', privacy: 'public', sharing_basis: '公开简历', source_ids: [] },
          { facet_id: 'gaming_circle', summary: '开黑习惯', content: '周末固定十点打无畏契约', privacy: 'shared', share_with: ['group:gaming'], sharing_basis: '开黑群日常', source_ids: [] },
          { facet_id: 'mobvoi_team', summary: '问问任职', content: '苏州办公室做 Agent 开发，6月离职', privacy: 'shared', share_with: ['org:mobvoi'], sharing_basis: '同司共事已知', source_ids: [] },
          { facet_id: 'qike_1on1', summary: '私下顾虑', content: '私下跟奇可姐提过对小团队早期节奏没底', privacy: 'shared', share_with: ['person:qike'], sharing_basis: '两人私聊交心', source_ids: [] },
          { facet_id: 'solo_health', summary: '体检指标', content: '转氨酶偏高需少熬夜', privacy: 'private', source_ids: [] },
        ],
      },
      { id: 'group:gaming', type: 'group', label: '开黑死党群', content: '常驻游戏开黑微信群', privacy: 'shared', share_with: ['group:gaming'], sharing_basis: '群成员共知', source_ids: [] },
      { id: 'org:mobvoi', type: 'organization', label: '出门问问', content: '前任职公司', privacy: 'shared', share_with: ['org:mobvoi'], sharing_basis: '同事共知', source_ids: [] },
      { id: 'event:lan-party', type: 'event', label: '线下网吧聚会', content: '仅线下聚会知情', privacy: 'shared', share_with: ['event:lan-party'], sharing_basis: '参会共知', source_ids: [] },
      { id: 'person:han', type: 'person', label: '韩林博', content: '一起打瓦写论文的死党', privacy: 'shared', share_with: ['group:gaming'], sharing_basis: '群内熟人', source_ids: [] },
      { id: 'person:qike', type: 'person', label: '奇可姐', content: '问问前 PM 朋友', privacy: 'shared', share_with: ['org:mobvoi'], sharing_basis: '前同事', source_ids: [] },
      { id: 'person:hr_li', type: 'person', label: '李HR', content: '问问 HR 同事', privacy: 'shared', share_with: ['org:mobvoi'], sharing_basis: '前同事', source_ids: [] },
      { id: 'person:rejected_cand', type: 'Person', label: '候选人王某', content: '面试未通过的外部人员', privacy: 'private', source_ids: [] },
      { id: 'person:secret_scout', type: 'person', label: '猎头赵某', content: '私下接触', privacy: 'private', source_ids: [] },
    ],
    upsert_relations: [
      { id: 'r:self-gaming', source: 'person:self', target: 'group:gaming', type: 'member_of', circle_member: true, content: '', privacy: 'shared', share_with: ['group:gaming'], sharing_basis: '群成员', source_ids: [] },
      { id: 'r:han-gaming', source: 'person:han', target: 'group:gaming', type: 'member_of', circleMember: true, content: '', privacy: 'shared', share_with: ['group:gaming'], sharing_basis: '群成员', source_ids: [] },
      { id: 'r:self-mobvoi', source: 'person:self', target: 'org:mobvoi', type: 'worked_at', circle_member: true, content: '', privacy: 'shared', share_with: ['org:mobvoi'], sharing_basis: '同事', source_ids: [] },
      { id: 'r:qike-mobvoi', source: 'person:qike', target: 'org:mobvoi', type: 'worked_at', grants_membership: true, content: '', privacy: 'shared', share_with: ['org:mobvoi'], sharing_basis: '同事', source_ids: [] },
      { id: 'r:hr-mobvoi', source: 'person:hr_li', target: 'org:mobvoi', type: 'worked_at', grantsMembership: true, content: '', privacy: 'shared', share_with: ['org:mobvoi'], sharing_basis: '同事', source_ids: [] },
      { id: 'r:qike-hr', source: 'person:qike', target: 'person:hr_li', type: 'colleague_of', content: '', privacy: 'shared', share_with: ['org:mobvoi'], sharing_basis: '同事', source_ids: [] },
      // Negative/ordinary edge (circle_member defaults to false) MUST NOT inherit org:mobvoi!
      { id: 'r:cand-rejected', source: 'person:rejected_cand', target: 'org:mobvoi', type: 'rejected_by', content: '终面未过', privacy: 'public', sharing_basis: '公开结果', source_ids: [] },
      // Private edge EVEN with circle_member: true MUST NOT grant circle membership!
      { id: 'r:scout-gaming-priv', source: 'person:secret_scout', target: 'group:gaming', type: 'member_of', circle_member: true, content: '仅本人私下备注', privacy: 'private', source_ids: [] },
      // Circle-to-event edge MUST NOT expand 2-hop when recipient is group:gaming itself!
      { id: 'r:gaming-lan', source: 'group:gaming', target: 'event:lan-party', type: 'hosts', circle_member: true, content: '', privacy: 'public', sharing_basis: '活动', source_ids: [] },
    ],
  })

  // 1) HR colleague inherits org:mobvoi context via circle_member: true, NEVER inherits qike's 1-on-1 secret or gaming circle
  const hrSelf = await f.call('POST', '/v2/memory/read', {
    action: 'get',
    id: 'person:self',
    level: 2,
    audience: { mode: 'shared_with', recipient_ids: ['person:hr_li'] },
  })
  assert.equal(hrSelf.status, 200)
  assert.deepEqual(hrSelf.body.facets.map(x => x.facet_id).sort(), ['mobvoi_team', 'public_bio'])
  assert.ok(!hrSelf.body.content.includes('小团队早期节奏没底'), '1-on-1 person share_with never leaks to other org members')
  assert.equal(hrSelf.body.relations.some(r => Object.hasOwn(r, 'circle_member')), false, 'circle_member stripped on non-private_self reads')

  // 1b) Negative edge (circle_member: false) and private edge never inherit circle secrets!
  const candSelf = await f.call('POST', '/v2/memory/read', {
    action: 'get',
    id: 'person:self',
    level: 2,
    audience: { mode: 'shared_with', recipient_ids: ['person:rejected_cand'] },
  })
  assert.deepEqual(candSelf.body.facets.map(x => x.facet_id), ['public_bio'])

  const scoutSelf = await f.call('POST', '/v2/memory/read', {
    action: 'get',
    id: 'person:self',
    level: 2,
    audience: { mode: 'shared_with', recipient_ids: ['person:secret_scout'] },
  })
  assert.deepEqual(scoutSelf.body.facets.map(x => x.facet_id), ['public_bio'])

  // 1c) Non-person recipient (group:gaming) does NOT expand 1 more hop into event:lan-party!
  const nonPersonRec = await f.call('POST', '/v2/memory/read', {
    action: 'get',
    id: 'event:lan-party',
    level: 2,
    audience: { mode: 'shared_with', recipient_ids: ['group:gaming'] },
  })
  assert.equal(nonPersonRec.status, 404)

  // 2) Qike sees BOTH org:mobvoi context AND her 1-on-1 secret
  const qikeSelf = await f.call('POST', '/v2/memory/read', {
    action: 'get',
    id: 'person:self',
    level: 2,
    audience: { mode: 'shared_with', recipient_ids: ['person:qike'] },
  })
  assert.deepEqual(qikeSelf.body.facets.map(x => x.facet_id).sort(), ['mobvoi_team', 'public_bio', 'qike_1on1'])

  // 3) O(1) new circle member: add person:laozhang with ONLY 1 node + 1 member_of edge with circle_member: true (zero edits to person:self)
  await f.call('POST', '/v2/memory/edit', {
    reason: 'new friend joins gaming group',
    upsert_nodes: [
      { id: 'person:laozhang', type: 'person', label: '老张', content: '新拉进开黑群的球友', privacy: 'shared', share_with: ['group:gaming'], sharing_basis: '同群', source_ids: [] },
    ],
    upsert_relations: [
      { id: 'r:zhang-gaming', source: 'person:laozhang', target: 'group:gaming', type: 'member_of', circle_member: true, content: '', privacy: 'shared', share_with: ['group:gaming'], sharing_basis: '群成员', source_ids: [] },
    ],
  })
  const groupView = await f.call('POST', '/v2/memory/read', {
    action: 'get',
    id: 'person:self',
    level: 2,
    audience: { mode: 'shared_with', recipient_ids: ['person:han', 'person:laozhang'] },
  })
  assert.deepEqual(groupView.body.facets.map(x => x.facet_id).sort(), ['gaming_circle', 'public_bio'])

  // 4) Non-destructive `recipient` perspective read (by Chinese name!) keeps all truth visible while tagging known_to_recipient
  const perspSearch = await f.call('POST', '/v1/search', {
    query: '无畏契约 转氨酶 小团队 苏州',
    recipient: '韩林博',
    limit: 5,
  })
  assert.equal(perspSearch.status, 200)
  const selfHit = perspSearch.body.results.find(r => r.id === 'person:self')
  assert.ok(selfHit)
  assert.ok(selfHit.preview.includes('转氨酶偏高'), 'Ground truth stays visible to model so it never lies out of blindness')
  const byFacet = Object.fromEntries(selfHit.scopes.map(s => [s.facet_id, s.known_to_recipient]))
  assert.deepEqual(byFacet, {
    public_bio: true,
    gaming_circle: true,
    mobvoi_team: false,
    qike_1on1: false,
    solo_health: false,
  })
  assert.equal(selfHit.recipient_context.circles[0].id, 'group:gaming')

  const nb = await f.call('POST', '/v2/memory/read', { action: 'neighbors', id: '韩林博', depth: 1, level: 1 })
  assert.equal(nb.status, 200)
  assert.equal(nb.body.circles[0].id, 'group:gaming')
  assert.equal(nb.body.relations.find(r => r.id === 'r:han-gaming')?.circle_member, true)
})

test('P0 security & consistency guards: brief_privacy, homonym disambiguation, multi-facet panel/patch safety, immutable L3 evidence, cascade FTS cleanup, and /models/embeddings contract', async t => {
  const Database = require('../sqlite_driver')
  const { PersonalMemoryStore } = require('../personal_store')

  // 1) Legacy schema upgrade adds circle_member = 0 and resets v1 poisoned embeddings without bumping revision
  const migrateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-migrate-'))
  t.after(() => fs.rmSync(migrateDir, { recursive: true, force: true }))
  const rawDbPath = path.join(migrateDir, 'personal-memory.db')
  const rawDb = new Database(rawDbPath)
  rawDb.exec(`
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    INSERT INTO meta (key, value) VALUES ('revision', '7');
    CREATE TABLE nodes (
      id TEXT PRIMARY KEY, uri TEXT NOT NULL UNIQUE, type TEXT NOT NULL, category TEXT NOT NULL DEFAULT '',
      label TEXT NOT NULL, brief TEXT NOT NULL DEFAULT '', brief_privacy TEXT NOT NULL DEFAULT 'private',
      aliases_json TEXT NOT NULL DEFAULT '[]', core INTEGER NOT NULL DEFAULT 0, project_id TEXT,
      source_app_id TEXT, source_app_name TEXT, tags_json TEXT NOT NULL DEFAULT '[]', extra_json TEXT NOT NULL DEFAULT '{}',
      occurred_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE node_facets (
      node_id TEXT NOT NULL, facet_id TEXT NOT NULL, summary TEXT NOT NULL, content TEXT NOT NULL,
      privacy TEXT NOT NULL, share_with_json TEXT NOT NULL DEFAULT '[]', sharing_basis TEXT NOT NULL DEFAULT '',
      sharing_context TEXT NOT NULL DEFAULT '', origin TEXT NOT NULL DEFAULT 'auto', source_ids_json TEXT NOT NULL DEFAULT '[]',
      embedding BLOB, embedding_dim INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      PRIMARY KEY (node_id, facet_id)
    );
    CREATE TABLE relations (
      id TEXT PRIMARY KEY, source TEXT NOT NULL, target TEXT NOT NULL, type TEXT NOT NULL,
      content TEXT NOT NULL DEFAULT '', weight REAL NOT NULL DEFAULT 1.0, privacy TEXT NOT NULL,
      share_with_json TEXT NOT NULL DEFAULT '[]', sharing_basis TEXT NOT NULL DEFAULT '',
      sharing_context TEXT NOT NULL DEFAULT '', origin TEXT NOT NULL DEFAULT 'auto', source_ids_json TEXT NOT NULL DEFAULT '[]',
      extra_json TEXT NOT NULL DEFAULT '{}', embedding BLOB, embedding_dim INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    INSERT INTO nodes (id, uri, type, label, created_at, updated_at) VALUES
      ('person:a', 'viking://user/default/memories/person/a.md', 'person', 'A', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'),
      ('group:g', 'viking://user/default/memories/group/g.md', 'group', 'G', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
    INSERT INTO node_facets (node_id, facet_id, summary, content, privacy, embedding, embedding_dim, created_at, updated_at)
      VALUES ('person:a', 'main', 's', 'c', 'private', X'0000803F', 1024, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
    INSERT INTO relations (id, source, target, type, privacy, embedding, embedding_dim, created_at, updated_at)
      VALUES ('r:ag', 'person:a', 'group:g', 'member_of', 'private', X'0000803F', 1024, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
  `)
  rawDb.close()

  const upgraded = new PersonalMemoryStore({ dataDir: migrateDir, embedder: makeFakeEmbedder() })
  assert.equal(upgraded.getRevision(), 7, 'Schema/embedding format migration preserves revision')
  const patchedCircle = upgraded.edit({
    reason: 'promote circle_member on migrated relation',
    patch_relations: [{ id: 'r:ag', circle_member: true, privacy: 'shared', share_with: ['group:g'], sharing_basis: '群成员' }],
  })
  assert.equal(patchedCircle.applied.relations[0].circle_member, true)
  const reindexed = await upgraded.indexPendingEmbeddings({ limit: 10 })
  assert.equal(reindexed.indexed, 2, 'Migrated facet + relation re-embedded with real {title, text} vectors')
  upgraded.close()

  // 2) Service-level security & consistency checks
  let extractorCall = 0
  const f = await createServiceFixture(t, {
    callLlm: async () => {
      extractorCall++
      if (extractorCall === 1) {
        return '<think>Checking {id: "person:self"} first</think>\n' + JSON.stringify({
          action: 'explore',
          ops: [{ op: 'neighbors', id: 'person:self' }],
        })
      }
      if (extractorCall === 2) {
        return JSON.stringify({
          action: 'edit',
          reason: 'record session-scoped message evidence',
          patchNodes: [{ id: 'person:self', facetId: 'priv', appendContent: '补充日常记录', addSourceIds: ['m0'] }],
        })
      }
      return JSON.stringify({ action: 'done' })
    },
  })

  // Draft node + relation reconcile must clean up relation FTS rows and report deleted relation IDs
  await f.call('POST', '/v2/memory/edit', {
    reason: 'seed draft graph',
    origin: 'draft',
    require_privacy: false,
    upsert_nodes: [
      { id: 'draft:x', type: 'entity', label: '草稿X', content: '草稿X内容', source_ids: [] },
      { id: 'draft:y', type: 'entity', label: '草稿Y', content: '草稿Y内容', source_ids: [] },
    ],
    upsert_relations: [
      { id: 'r:draft-xy', source: 'draft:x', target: 'draft:y', type: '草稿边独有词', content: '草稿关系独有文本', source_ids: [] },
    ],
  })

  const verifiedRes = await f.call('POST', '/v2/memory/edit', {
    reason: 'reconcile drafts and create mixed-privacy + homonym nodes',
    origin: 'verified',
    reconcile_drafts: true,
    evidence: [
      { sourceId: 'ev:immutable-1', channel: 'wechat', recordedAt: '2026-11-01T00:00:00Z', excerpt: '原始不可变证据正文' },
    ],
    upsert_nodes: [
      {
        id: 'person:self',
        type: 'person',
        label: '本人',
        brief: '包含仅自己可见的离职筹备摘要暗号XYZ',
        aliases: ['私密小号暗号QQQ'],
        facets: [
          { facet_id: 'pub', summary: '公开工程师简介', content: '公开技术栈说明', privacy: 'public', sharing_basis: '公开主页', source_ids: [] },
          { facet_id: 'priv', summary: '私下筹备计划', content: '私下底牌细节', privacy: 'private', source_ids: ['ev:immutable-1'] },
        ],
      },
      { id: 'person:alex-work', type: 'person', label: 'Alex', brief: '同事Alex', content: '工作对接', privacy: 'shared', share_with: ['person:alex-work'], sharing_basis: '工作沟通', source_ids: [] },
      { id: 'person:alex-gym', type: 'person', label: 'Alex', brief: '健身房Alex', content: '周末撸铁', privacy: 'shared', share_with: ['person:alex-gym'], sharing_basis: '健身认识', source_ids: [] },
    ],
  })
  assert.equal(verifiedRes.status, 200)
  assert.ok(verifiedRes.body.changed_relation_ids.includes('r:draft-xy'), 'Cascade-deleted draft relation tracked in changed_relation_ids')
  const ftsLeftover = f.service.app.store.db.prepare("SELECT count(*) AS n FROM search_fts WHERE owner_id = 'r:draft-xy'").get().n
  assert.equal(ftsLeftover, 0, 'No orphan FTS rows after reconcile_drafts cascade')

  // Custom brief on mixed-privacy node must NOT leak to public get or public search/keyword side-channel!
  const pubGet = await f.call('POST', '/v2/memory/read', { action: 'get', id: 'person:self', level: 2, audience: { mode: 'public' } })
  assert.equal(pubGet.status, 200)
  assert.equal(pubGet.body.brief.includes('暗号XYZ'), false, 'Custom brief on mixed-privacy node defaults to private')
  const pubBriefProbe = await f.call('POST', '/v1/search', {
    query: '暗号XYZ 私密小号暗号QQQ',
    keywords: ['暗号XYZ', '私密小号暗号QQQ'],
    minScore: 0.95,
    audience: { mode: 'public' },
  })
  assert.equal(pubBriefProbe.body.results.length, 0, 'Public search cannot match private brief or private aliases')
  const ownerBriefProbe = await f.call('POST', '/v1/search', {
    query: '暗号XYZ 私密小号暗号QQQ',
    keywords: ['暗号XYZ', '私密小号暗号QQQ'],
    minScore: 0.95,
    audience: { mode: 'private_self' },
  })
  assert.equal(ownerBriefProbe.body.results.length, 1, 'Owner private_self search still matches private brief and aliases')

  // Patching brief text resets brief_privacy to private even if brief was previously public
  await f.call('POST', '/v2/memory/edit', {
    reason: 'explicitly publish brief then patch brief text',
    patch_nodes: [{ id: 'person:self', brief: '公开一句话简介', brief_privacy: 'public' }],
  })
  assert.equal((await f.call('POST', '/v2/memory/read', { action: 'get', id: 'person:self', level: 0, audience: { mode: 'public' } })).body.brief, '公开一句话简介')
  await f.call('POST', '/v2/memory/edit', {
    reason: 'update brief with private note without brief_privacy',
    patch_nodes: [{ id: 'person:self', brief: '新写入的私密备注不该公开' }],
  })
  assert.equal(
    (await f.call('POST', '/v2/memory/read', { action: 'get', id: 'person:self', level: 0, audience: { mode: 'public' } })).body.brief.includes('新写入的私密备注'),
    false,
    'Patching brief text without brief_privacy: public resets brief_privacy to private on mixed nodes'
  )

  // Ambiguous plain-name recipient ("Alex") rejected with 400 ambiguous_recipient instead of cross-leaking!
  const ambigAud = await f.call('POST', '/v2/memory/read', {
    action: 'get',
    id: 'person:alex-work',
    audience: { mode: 'shared_with', recipient_ids: ['Alex'] },
  })
  assert.equal(ambigAud.status, 400)
  assert.equal(ambigAud.body.error.code, 'ambiguous_recipient')
  assert.ok(ambigAud.body.error.message.includes('person:alex-work') && ambigAud.body.error.message.includes('person:alex-gym'))

  // Multi-facet shorthand patch without facet_id and flat panel PATCH on multi-facet node are both rejected!
  const ambigFacetPatch = await f.call('POST', '/v2/memory/edit', {
    reason: 'ambiguous shorthand patch on multi-facet node',
    patch_nodes: [{ id: 'person:self', content: '不指定 facet_id 的覆写' }],
  })
  assert.equal(ambigFacetPatch.status, 400)
  const selfUri = pubGet.body.uri
  const panelMultiPatch = await f.call('PATCH', `/v1/memory-entries/${encodeURIComponent(selfUri)}`, {
    content: '试图整篇覆盖多切面节点',
  })
  assert.equal(panelMultiPatch.status, 409)

  // Immutable L3 evidence rejects conflicting excerpt on existing source_id and reports all batch conflicts without partial writes
  const seedSecond = await f.call('POST', '/v2/memory/edit', {
    reason: 'seed second immutable evidence for multi-conflict diagnostic check',
    evidence: [{ source_id: 'ev:immutable-2', excerpt: '第二条不可变原始证据' }],
  })
  assert.equal(seedSecond.status, 200)
  const evConflict = await f.call('POST', '/v2/memory/edit', {
    reason: 'attempt to mutate verbatim L3 evidence',
    evidence: [
      { source_id: 'ev:immutable-1', excerpt: '被篡改的不同原文' },
      { source_id: 'ev:should-rollback-on-conflict', excerpt: '冲突批次里的其他新证据必须回滚' },
      { source_id: 'ev:immutable-2', excerpt: '第二条也被改写' },
    ],
  })
  assert.equal(evConflict.status, 409)
  assert.equal(evConflict.body.error.code, 'evidence_conflict')
  assert.equal(evConflict.body.error.conflict_count, 2)
  assert.deepEqual(evConflict.body.error.conflicts.map(c => c.source_id), ['ev:immutable-1', 'ev:immutable-2'])
  assert.equal(evConflict.body.error.conflicts[0].incoming_preview, '被篡改的不同原文')
  assert.equal(f.service.app.store.hasEvidenceSource('ev:should-rollback-on-conflict'), false)

  // Two distinct chat sessions reusing local message id "1" keep separate session-scoped L3 evidence!
  const ing1 = await f.call('POST', '/v2/ingest', {
    episode: { sessionId: 'chat-A', messages: [{ id: '1', role: 'user', content: '会话A的第一条消息内容足够长' }] },
  })
  await f.service.app.drainSubmissions()
  assert.equal((await f.call('GET', `/v2/ingests/${ing1.body.ingestId}`)).body.status, 'completed')
  extractorCall = 1 // edit directly on next session
  const ing2 = await f.call('POST', '/v2/ingest', {
    episode: { sessionId: 'chat-B', messages: [{ id: '1', role: 'user', content: '会话B的第一条完全不同的消息' }] },
  })
  await f.service.app.drainSubmissions()
  assert.equal((await f.call('GET', `/v2/ingests/${ing2.body.ingestId}`)).body.status, 'completed')
  const selfL3 = await f.call('POST', '/v2/memory/read', { action: 'get', id: 'person:self', level: 3 })
  const evIds = selfL3.body.evidence.map(e => e.source_id)
  assert.ok(evIds.includes('msg:chat-A:1') && evIds.includes('msg:chat-B:1'), 'Cross-session local message IDs stay isolated')

  // /runtimez responds cleanly even when deviceModelUrl is disabled
  const runtimez = await f.call('GET', '/runtimez')
  assert.equal(runtimez.status, 200)
  assert.equal(runtimez.body.mode, 'personal')

  // Bad row in indexPendingEmbeddings marks embedding_dim = -1 and does not block subsequent rows
  const pumpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-pump-'))
  t.after(() => fs.rmSync(pumpDir, { recursive: true, force: true }))
  const flakyEmbedder = {
    ...makeFakeEmbedder(),
    async embedDocument({ title, text }) {
      if (String(text).includes('UNEMBEDDABLE_TOKEN')) {
        throw Object.assign(new Error('Embedding input is empty after tokenization'), { status: 400 })
      }
      return Float32Array.from({ length: 1024 }, (_, i) => (i === 0 ? 1 : 0))
    },
  }
  const pumpStore = new PersonalMemoryStore({ dataDir: pumpDir, embedder: flakyEmbedder })
  pumpStore.edit({
    reason: 'bad row followed by good row',
    require_privacy: false,
    upsert_nodes: [
      { id: 'node:bad', type: 'note', label: 'Bad', content: 'UNEMBEDDABLE_TOKEN', source_ids: [] },
      { id: 'node:good', type: 'note', label: 'Good', content: 'Valid searchable document', source_ids: [] },
    ],
  })
  const firstStep = await pumpStore.indexPendingEmbeddings({ limit: 1 })
  assert.equal(firstStep.skipped, 1)
  const secondStep = await pumpStore.indexPendingEmbeddings({ limit: 1 })
  assert.equal(secondStep.indexed, 1)
  const dims = pumpStore.db.prepare('SELECT node_id, embedding_dim FROM node_facets ORDER BY node_id').all()
  assert.deepEqual(dims, [
    { node_id: 'node:bad', embedding_dim: -1 },
    { node_id: 'node:good', embedding_dim: 1024 },
  ])
  pumpStore.close()

  // /models/embeddings v1 GET profile + POST batch encode contract works in personal mode
  const embRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-emb-api-'))
  t.after(() => fs.rmSync(embRoot, { recursive: true, force: true }))
  const modelFile = path.join(embRoot, 'bge-m3-q8_0.gguf')
  fs.writeFileSync(modelFile, 'fake-bge-m3-weights')
  const fileIdentity = require('../model_file_identity').identity(fs.statSync(modelFile))
  const embConfig = loadConfig(['--socket', path.join(embRoot, 'mem.sock'), '--data-dir', embRoot], {
    OPENVIKING_RUNTIME_DIR: path.join(embRoot, 'run'),
  })
  embConfig.openviking.deviceModelUrl = ''
  const embSvc = await start(embConfig, {
    runtimeOptions: {
      embedder: {
        ...makeFakeEmbedder(),
        modelPath: modelFile,
        modelFileIdentity: fileIdentity,
        profile: { id: 'bge-m3' },
      },
    },
  })
  t.after(() => embSvc.shutdown())
  const callEmb = (m, r, b) => requestSocket(embConfig.socket, embSvc.handler, m, r, b)
  const prof = await callEmb('GET', '/models/embeddings')
  assert.equal(prof.status, 200)
  assert.equal(prof.body.version, 1)
  assert.equal(prof.body.model, 'bge-m3')
  assert.equal(prof.body.dimensions, 1024)
  const encoded = await callEmb('POST', '/models/embeddings', {
    version: 1,
    model: 'bge-m3',
    revision: prof.body.revision,
    input: ['第一条工作记忆文本', '第二条工作记忆文本'],
  })
  assert.equal(encoded.status, 200)
  assert.equal(encoded.body.data.length, 2)
  assert.equal(encoded.body.data[0].embedding.length, 1024)
})

test('/v2/recall uses zero-embedding label/alias reverse-matching to emit lightweight L1 entity signposts', async t => {
  let embedQueryCalls = 0
  const spyEmbedder = {
    ...makeFakeEmbedder(),
    async embedQuery(text) {
      embedQueryCalls++
      return makeFakeEmbedder().embedQuery(text)
    },
  }
  const f = await createServiceFixture(t, { embedder: spyEmbedder })

  await f.call('POST', '/v2/memory/edit', {
    reason: 'seed entities for reverse-match recall tests',
    origin: 'verified',
    upsert_nodes: [
      {
        id: 'person:self',
        type: 'person',
        label: '延牧远',
        aliases: ['黑黑'],
        brief: 'AI Agent 工程师，微信昵称黑黑',
        facets: [
          { facet_id: 'public-bio', summary: '公开身份简介', content: '公开简历全文_LONG_L2_PUBLIC_BODY', privacy: 'public', sharing_basis: '公开简历', source_ids: [] },
          { facet_id: 'private-note', summary: '私人备忘摘要', content: '绝密体检指标与工资_LONG_L2_PRIVATE_BODY', privacy: 'private', source_ids: [] },
        ],
      },
      { id: 'person:qikejie', type: 'person', label: '奇可姐', brief: '前出门问问 PM 朋友，常用微信联系', content: '详细私聊记录_L2_QIKE', privacy: 'private', source_ids: [] },
      { id: 'person:sister', type: 'person', label: '姐', brief: '延牧远的姐姐', content: '姐姐详细近况_L2_SISTER', privacy: 'private', source_ids: [] },
      { id: 'org:mobvoi', type: 'organization', label: '出门问问（Mobvoi）', brief: '前任职公司（苏州）', content: '出门问问详述_L2_MOBVOI', privacy: 'private', source_ids: [] },
      { id: 'event:mobvoi-intern', type: 'event', label: '出门问问实习、转正与离职（2025.11–2026.06）', brief: '2025-11 实习至 2026-06 离职', content: '完整时间线_L2_EVENT', privacy: 'private', source_ids: [] },
      { id: 'org:uw', type: 'organization', label: '华盛顿大学', aliases: ['UW', 'AI', 'Li'], brief: '西雅图硕士母校', content: 'UW 详情_L2', privacy: 'public', sharing_basis: '公开学历', source_ids: [] },
      { id: 'person:limin-a', type: 'person', label: '李敏', brief: '大学同学李敏', content: '同学李敏详情', privacy: 'private', source_ids: [] },
      { id: 'person:limin-b', type: 'person', label: '李敏', brief: '外包客户李敏', content: '客户李敏详情', privacy: 'private', source_ids: [] },
    ],
    upsert_relations: [
      { id: 'r:mobvoi-event', source: 'org:mobvoi', target: 'event:mobvoi-intern', type: 'hosted', content: '', privacy: 'private', source_ids: [] },
      { id: 'r:qike-mobvoi', source: 'person:qikejie', target: 'org:mobvoi', type: 'worked_at', content: '', privacy: 'private', source_ids: [] },
    ],
  })

  // 1) Short 7-char CJK command "给黑黑发个消息" matches alias "黑黑", returns L1 signpost (not full L2 prose) with zero embedQuery calls!
  const shortAlias = await f.call('POST', '/v2/recall', { text: '给黑黑发个消息' })
  assert.equal(shortAlias.status, 200)
  assert.equal(shortAlias.body.strategy, 'label_reverse_match')
  assert.equal(embedQueryCalls, 0, '/v2/recall must not invoke embedQuery')
  assert.deepEqual(shortAlias.body.results.map(r => r.id), ['person:self'])
  assert.equal(shortAlias.body.results[0].matched_term, '黑黑')
  assert.equal(shortAlias.body.results[0].matchedBy, 'label')
  assert.equal(shortAlias.body.results[0].level, 1)
  assert.ok(!shortAlias.body.results[0].abstract.includes('LONG_L2_PRIVATE_BODY'), 'Signpost stays at L1 summary and does not dump L2 body')

  // 2) The full label "奇可姐" still matches when "姐" is excluded from the reverse index.
  const fullLabel = await f.call('POST', '/v2/recall', { text: '帮我问下奇可姐最近在忙什么' })
  assert.deepEqual(fullLabel.body.results.map(r => r.id), ['person:qikejie'])
  assert.ok(fullLabel.body.results[0].abstract.includes('org:mobvoi'), '1-hop relation peer ID included in signpost')

  // 3) Parenthetical label split: "出门问问" matches "出门问问（Mobvoi）" and surfaces linked event ID
  const parenMatch = await f.call('POST', '/v2/recall', { text: '查一下我之前在出门问问的经历' })
  assert.deepEqual(parenMatch.body.results.map(r => r.id), ['org:mobvoi'])
  assert.ok(parenMatch.body.results[0].abstract.includes('event:mobvoi-intern'))

  // 4) Homonym preservation: both distinct "李敏" nodes surface when mentioned
  const homonyms = await f.call('POST', '/v2/recall', { text: '联系一下李敏确认进度' })
  assert.deepEqual(homonyms.body.results.map(r => r.id).sort(), ['person:limin-a', 'person:limin-b'])

  // 5) ASCII word boundary: "email" and "list" must NOT match aliases "AI" / "Li", while standalone "uw" DOES match
  const asciiBoundary = await f.call('POST', '/v2/recall', { text: 'check my email list right now please' })
  assert.deepEqual(asciiBoundary.body.results, [])
  const asciiHit = await f.call('POST', '/v2/recall', { text: 'check my UW transcript please' })
  assert.deepEqual(asciiHit.body.results.map(r => r.id), ['org:uw'])

  // 6) Unrelated coding/debug text produces zero noise and zero embedding calls
  const codingNoise = await f.call('POST', '/v2/recall', { text: 'TypeError: cannot read properties of undefined in React useEffect hook' })
  assert.deepEqual(codingNoise.body.results, [])
  assert.equal(embedQueryCalls, 0)

  // 7) Non-owner public audience does NOT match private aliases like "黑黑"
  const pubAlias = await f.call('POST', '/v2/recall', { text: '给黑黑发个消息', audience: { mode: 'public' } })
  assert.deepEqual(pubAlias.body.results, [])
})

test('label recall keeps whole signposts in rank order within a shared default budget', async t => {
  const f = await createServiceFixture(t)
  const ids = ['project:atlas', 'project:beacon', 'project:cedar']
  const seed = await f.call('POST', '/v2/memory/edit', {
    reason: 'seed ranked entity signposts with relations',
    upsert_nodes: [
      {
        id: ids[0], type: 'project', label: 'Atlas Research Initiative', aliases: ['Atlas'],
        brief: 'Atlas assessment details. '.repeat(40).trim(), content: 'Research notes.', privacy: 'private',
      },
      {
        id: ids[1], type: 'project', label: 'Beacon Lab', aliases: ['Beacon Records'],
        brief: 'Beacon review details. '.repeat(37).trim(), content: 'Laboratory notes.', privacy: 'private',
      },
      {
        id: ids[2], type: 'project', label: 'Cedar', aliases: ['Cedar Log'],
        brief: 'Cedar archive notes. '.repeat(24).trim(), content: 'Archive notes.', privacy: 'private',
      },
    ],
    upsert_relations: ids.map((source, i) => ({
      id: `rel:project:${i}`, source, target: ids[(i + 1) % ids.length],
      type: 'related_to', content: '', privacy: 'private',
    })),
  })
  assert.equal(seed.status, 200, JSON.stringify(seed.body))

  const text = 'Compare Atlas Research Initiative, Beacon Records and Cedar'
  const recall = async budgetChars => {
    const response = await f.call('POST', '/v2/recall', { text, budgetChars })
    assert.equal(response.status, 200, JSON.stringify(response.body?.error))
    const { results, entities } = response.body
    assert.deepEqual(entities.map(entity => entity.id), results.map(hit => hit.id))
    return results
  }
  const full = await recall(null)
  assert.deepEqual(full.map(hit => hit.id), ids)
  for (const hit of full) {
    assert.equal(hit.truncated, false)
    assert.match(hit.content, /^relations: .+$/m)
    assert.ok(!hit.content.includes('…[truncated]'))
  }

  const [first, second, third] = full.map(hit => hit.content.length)
  const topTwoBudget = first + second
  assert.equal(DEFAULT_RECALL_BUDGET_CHARS, 2500)
  assert.ok(topTwoBudget > 1600 && topTwoBudget <= DEFAULT_RECALL_BUDGET_CHARS)
  assert.ok(topTwoBudget + third > DEFAULT_RECALL_BUDGET_CHARS)
  assert.ok(third < second)
  assert.deepEqual(await recall(topTwoBudget), full.slice(0, 2))
  assert.deepEqual(await recall(first + third), full.slice(0, 1))
  assert.deepEqual(await recall(), full.slice(0, 2))

  const store = f.service.app.store
  const direct = store.recallByLabels({ text })
  assert.deepEqual(direct.results, full.slice(0, 2))
  assert.deepEqual(direct.entities.map(({ node }) => node.id), ids.slice(0, 2))

  const budgetChars = 18
  const bounded = await recall(budgetChars)
  assert.deepEqual(bounded.map(hit => hit.id), ids.slice(0, 1))
  const [hit] = bounded
  assert.ok(hit.content.length <= budgetChars)
  assert.equal(hit.truncated, true)
  assert.equal(hit.preview, hit.content)
  assert.equal(hit.abstract, hit.content)
  assert.match(hit.content, /…\[truncated\]$/)
  assert.ok(hit.truncationNotice)

  for (const budgetChars of [0, 1.5, '2500', 100001]) {
    const invalid = await f.call('POST', '/v2/recall', { text: 'Unmatched entity name', budgetChars })
    assert.equal(invalid.status, 400)
    assert.equal(invalid.body.error.code, 'invalid_query')
  }
})

test('ordinary public search keeps identifiers next to message punctuation intact', async t => {
  const f = await createServiceFixture(t)
  const seed = await f.call('POST', '/v2/memory/edit', {
    reason: 'public lookup in conversation text',
    upsert_nodes: [
      { id: 'note:one', type: 'note', label: '目录', content: '展区代号是 AB-407。', privacy: 'public', sharing_basis: 'published' },
      { id: 'note:two', type: 'note', label: '草稿', content: 'AB-407', privacy: 'private' },
    ],
  })
  assert.equal(seed.status, 200)
  for (const query of ['小林\n对方消息：AB-407 在哪里？', 'Where is AB-407?', 'AB-407']) {
    const response = await f.call('POST', '/v1/search', { mode: 'search', query, audience: { mode: 'public' } })
    assert.equal(response.status, 200)
    assert.deepEqual(response.body.results.filter(hit => hit.retrievalSources.includes('keyword')).map(hit => hit.id),
      ['note:one'], query)
    assert(!response.body.results.some(hit => hit.id === 'note:two'))
  }
})

test('automatic recall requires two code points while explicit search ranks a one-character alias first', async t => {
  const f = await createServiceFixture(t)
  const seed = await f.call('POST', '/v2/memory/edit', {
    reason: 'seed single-character and overlapping recall terms',
    upsert_nodes: [
      { id: 'note:single-label', type: 'note', label: '一', content: '单字标签。', privacy: 'private' },
      { id: 'note:alias', type: 'note', label: '新蓝图', aliases: ['辉', '小辉', '𠮷', '𐐨'], content: '设计记录。', privacy: 'private' },
      { id: 'note:short-label', type: 'note', label: '蓝图', content: '独立主题。', privacy: 'private' },
      { id: 'note:mention', type: 'note', label: '资料归档', content: '这份资料提到辉。', privacy: 'private' },
    ],
  })
  assert.equal(seed.status, 200)

  for (const text of ['聊一下这件事', '同一个人', '辉煌的成就', '记下𠮷这个字', 'Remember the letter 𐐨']) {
    const recall = await f.call('POST', '/v2/recall', { text })
    assert.equal(recall.status, 200)
    assert.deepEqual(recall.body.results, [], text)
    assert.deepEqual(recall.body.entities, [], text)
  }

  // Both labels can match alone. The longer label covers the shorter one in the same span.
  for (const [term, id] of [['小辉', 'note:alias'], ['蓝图', 'note:short-label'], ['新蓝图', 'note:alias']]) {
    const recall = await f.call('POST', '/v2/recall', { text: `请查阅${term}的记录` })
    assert.equal(recall.status, 200)
    assert.deepEqual(recall.body.results.map(r => [r.id, r.matched_term]), [[id, term]])
  }

  const search = await f.call('POST', '/v2/memory/read', { action: 'search', query: '辉' })
  assert.equal(search.status, 200)
  assert.equal(search.body.results[0]?.id, 'note:alias')
})

test('hidden nodes neither cover public recall matches nor appear in public listings', async t => {
  const f = await createServiceFixture(t)
  const store = f.service.app.store
  const publicId = 'note:public-theme'
  const privateId = 'note:private-theme'
  const seed = await f.call('POST', '/v2/memory/edit', {
    upsert_nodes: [
      { id: publicId, type: 'note', label: '青禾', content: 'Public theme', privacy: 'public', sharing_basis: 'Public' },
      { id: privateId, type: 'note', label: '青禾组', content: 'Private group', privacy: 'private' },
    ],
  })
  assert.equal(seed.status, 200)

  const singleVisibility = t.mock.method(store, '_isNodeVisible')
  const bulkVisibility = t.mock.method(store, '_visibleNodeIds')
  const render = t.mock.method(store, '_renderNodeContent')
  const text = '查阅青禾组的记录'
  const audience = { mode: 'public' }
  const owner = await f.call('POST', '/v2/recall', { text })
  const publicRecall = await f.call('POST', '/v2/recall', { text, audience })
  assert.equal(owner.status, 200)
  assert.equal(publicRecall.status, 200)
  assert.deepEqual(owner.body.results.map(r => [r.id, r.matched_term]), [[privateId, '青禾组']])
  assert.deepEqual(publicRecall.body.results.map(r => [r.id, r.matched_term]), [[publicId, '青禾']])
  assert.deepEqual(publicRecall.body.entities.map(e => [e.id, e.observations]), [[publicId, ['Public theme']]])
  assert.deepEqual(bulkVisibility.mock.calls.map(call => call.arguments[0]), [null, null])
  assert.equal(render.mock.callCount(), 0)

  const prefix = 'viking://~/memories/note'
  const query = new URLSearchParams({ prefix, audience: JSON.stringify(audience) })
  const directory = await f.call('GET', `/v1/memories/${encodeURIComponent(prefix)}?${query}&level=0`)
  const list = await f.call('GET', `/v1/memories?${query}`)
  const tree = await f.call('GET', `/v1/memory-tree?${query}`)
  const native = await f.call('POST', '/v2/memory/read', { action: 'list', type: 'note', audience, limit: 1 })
  assert.deepEqual([directory, list, tree, native].map(r => r.status), [200, 200, 200, 200])
  assert.equal(directory.body.kind, 'directory')
  assert.equal(directory.body.content, `- 青禾 (${publicId}): Public theme`)
  assert.deepEqual(list.body.items.map(n => n.id), [publicId])
  assert.deepEqual(tree.body.items.map(n => n.path), [`${publicId}.md`])
  assert.deepEqual(native.body.items.map(n => n.id), [publicId])
  assert.equal(native.body.total, 1)
  assert.equal(singleVisibility.mock.callCount(), 0)
  assert.equal(bulkVisibility.mock.callCount(), 6)
})

test('/v2/recall reverse-matches short Hangul, Hiragana, and Katakana labels', async t => {
  const f = await createServiceFixture(t)
  const labels = [['note:hangul', '민수'], ['note:hiragana', 'さくら'], ['note:katakana', 'テスト']]
  const seed = await f.call('POST', '/v2/memory/edit', {
    upsert_nodes: labels.map(([id, label]) => ({ id, label, type: 'note', content: 'Example notes.', privacy: 'private' })),
  })
  assert.equal(seed.status, 200)

  for (const [id, text] of labels) {
    assert.ok(text.length < 8)
    const { status, body } = await f.call('POST', '/v2/recall', { text })
    assert.equal(status, 200, text)
    assert.deepEqual(body.results.map(r => [r.id, r.matched_term]), [[id, text]])
    assert.deepEqual(body.entities.map(e => e.id), [id])
  }
})

test('structured contacts, privacy isolation, duplicate account guard, recall contact signposts, and atomic merge_nodes', async t => {
  const f = await createServiceFixture(t)

  // 1) Create two nodes that turn out to be the same person across WeChat and Feishu, plus a circle & a third-party secret shared with the Feishu node
  const seed = await f.call('POST', '/v2/memory/edit', {
    reason: 'seed cross-platform person split and group contacts',
    origin: 'verified',
    upsert_nodes: [
      {
        id: 'person:ryan-wx',
        type: 'person',
        label: 'Ryan',
        aliases: ['Ryan哥'],
        contacts: [
          { channel: 'wechat', account: 'wxid_ryan_001', name: 'Ryan', preferred: true, note: '日常沟通' },
          { channel: 'github', account: 'ryan-open', privacy: 'public' },
        ],
        facets: [
          { facet_id: 'pub', summary: 'Violoop 合伙人', content: '负责融资与对外合作', privacy: 'public', sharing_basis: '公开介绍', source_ids: [] },
          { facet_id: 'main', summary: '微信侧记录', content: '微信里发过6月入职薪资结算', privacy: 'private', source_ids: ['wx_1'] },
        ],
      },
      {
        id: 'person:zhangsan-fs',
        type: 'person',
        label: '张三',
        aliases: ['三哥'],
        contacts: [
          { channel: 'feishu', account: 'ou_zhangsan_99', name: '张三', note: 'Violoop 飞书' },
          { channel: 'email', account: 'ryan@violoop.ai' },
        ],
        facets: [
          { facet_id: 'main', summary: '飞书侧记录', content: '飞书里负责 FA 融资材料与招聘', privacy: 'shared', share_with: ['group:violoop-core'], sharing_basis: '核心群内公开分工', source_ids: ['fs_1'] },
        ],
      },
      {
        id: 'group:violoop-core',
        type: 'group',
        label: 'Violoop 核心群',
        contacts: [
          { channel: 'wechat', account: '56947302310@chatroom', name: '内部 violoop', preferred: true },
          { channel: 'feishu', account: 'oc_violoop_core', name: 'Violoop 核心研发' },
        ],
        content: 'Violoop 内部核心讨论群',
        privacy: 'shared',
        share_with: ['group:violoop-core'],
        sharing_basis: '群成员共知',
        source_ids: ['wx_1'],
      },
      {
        id: 'event:fa-deck',
        type: 'event',
        label: 'FA 融资包',
        content: '只和飞书张三对齐过的融资细节',
        privacy: 'shared',
        share_with: ['person:zhangsan-fs'],
        sharing_basis: '一对一讨论',
        source_ids: ['fs_1'],
      },
    ],
    upsert_relations: [
      { id: 'r:wx-core', source: 'person:ryan-wx', target: 'group:violoop-core', type: 'member_of', circle_member: true, content: '微信群成员', privacy: 'shared', share_with: ['group:violoop-core'], sharing_basis: '同群', source_ids: ['wx_1'] },
      { id: 'r:fs-core', source: 'person:zhangsan-fs', target: 'group:violoop-core', type: 'member_of', circle_member: true, content: '飞书群成员', privacy: 'shared', share_with: ['group:violoop-core'], sharing_basis: '同群', source_ids: ['fs_1'] },
      { id: 'r:fs-fa', source: 'person:zhangsan-fs', target: 'event:fa-deck', type: 'owns', content: '负责融资包', privacy: 'shared', share_with: ['person:zhangsan-fs'], sharing_basis: '负责人', source_ids: ['fs_1'] },
      { id: 'r:self-loop-candidate', source: 'person:ryan-wx', target: 'person:zhangsan-fs', type: 'suspected_same', content: '待合并', privacy: 'private', source_ids: [] },
    ],
  })
  assert.equal(seed.status, 200)

  // 2) Duplicate (channel, account) conflict guard rejects another node claiming wxid_ryan_001
  const dupAcc = await f.call('POST', '/v2/memory/edit', {
    reason: 'duplicate wechat account should fail',
    upsert_nodes: [{
      id: 'person:impostor',
      type: 'person',
      label: '冒充者',
      contacts: [{ channel: 'wechat', account: 'WXID_RYAN_001', name: 'Ryan' }],
      content: '重复账号测试',
      privacy: 'private',
      source_ids: [],
    }],
  })
  assert.equal(dupAcc.status, 409)
  assert.equal(dupAcc.body.error.code, 'contact_conflict')

  // 3) Privacy isolation: public audience sees ONLY public contacts, never private wxid/feishu/email; search cannot probe private account under public audience
  const pubNode = await f.call('POST', '/v2/memory/read', { action: 'get', id: 'person:ryan-wx', level: 2, audience: { mode: 'public' } })
  assert.equal(pubNode.status, 200)
  assert.deepEqual(pubNode.body.contacts, [{ channel: 'github', account: 'ryan-open', privacy: 'public' }])
  assert.equal(pubNode.body.aliases, undefined)

  const pubSearchAccount = await f.call('POST', '/v1/search', {
    query: 'wxid_ryan_001',
    keywords: ['wxid_ryan_001'],
    minScore: 0.95,
    audience: { mode: 'public' },
  })
  assert.equal(pubSearchAccount.body.results.length, 0)
  const ownerSearchAccount = await f.call('POST', '/v1/search', {
    query: 'wxid_ryan_001',
    keywords: ['wxid_ryan_001'],
    minScore: 0.95,
    audience: { mode: 'private_self' },
  })
  assert.equal(ownerSearchAccount.body.results.length, 1)
  assert.equal(ownerSearchAccount.body.results[0].id, 'person:ryan-wx')

  // 4) Atomic merge_nodes unifies person:zhangsan-fs into person:ryan-wx
  const merged = await f.call('POST', '/v2/memory/edit', {
    reason: 'confirm Feishu 张三 and WeChat Ryan are the same person',
    origin: 'verified',
    merge_nodes: [{ from: 'person:zhangsan-fs', into: 'person:ryan-wx' }],
    patch_nodes: [{
      id: 'person:ryan-wx',
      add_aliases: ['张总'],
      add_contacts: [{ channel: 'phone', account: '13800138000' }],
    }],
  })
  assert.equal(merged.status, 200)
  assert.deepEqual(merged.body.applied.merged_nodes, [{ from: 'person:zhangsan-fs', into: 'person:ryan-wx', from_label: '张三', into_label: 'Ryan' }])

  // Old node is gone
  const gone = await f.call('POST', '/v2/memory/read', { action: 'get', id: 'person:zhangsan-fs', level: 2 })
  assert.equal(gone.status, 404)

  // Surviving node has merged aliases, merged contacts, both private & shared facets preserved without privacy widening, deduped member_of relation, and no self-loop!
  const unified = await f.call('POST', '/v2/memory/read', { action: 'get', id: 'person:ryan-wx', level: 2 })
  assert.equal(unified.status, 200)
  assert.ok(unified.body.aliases.includes('张三'))
  assert.ok(unified.body.aliases.includes('三哥'))
  assert.ok(unified.body.aliases.includes('Ryan哥'))
  assert.ok(unified.body.aliases.includes('张总'))
  assert.deepEqual(unified.body.contacts.map(c => c.channel).sort(), ['email', 'feishu', 'github', 'phone', 'wechat'])
  assert.equal(unified.body.facets.length, 3, 'Distinct main facets from both nodes preserved under separate facet_ids without widening privacy')
  assert.equal(unified.body.relations.filter(r => r.type === 'member_of').length, 1, 'Duplicate member_of relation collapsed cleanly')
  assert.equal(unified.body.relations.some(r => r.type === 'suspected_same'), false, 'Self-loop dropped on merge')
  assert.ok(unified.body.relations.some(r => r.id === 'r:fs-fa' && r.source === 'person:ryan-wx' && r.target === 'event:fa-deck'))

  // event:fa-deck share_with was automatically rewritten from person:zhangsan-fs -> person:ryan-wx!
  const faEvent = await f.call('POST', '/v2/memory/read', {
    action: 'get',
    id: 'event:fa-deck',
    level: 2,
    audience: { mode: 'shared_with', recipient_ids: ['wxid_ryan_001'] },
  })
  assert.equal(faEvent.status, 200, 'Recipient resolved via exact WeChat account & share_with rewritten onto surviving node')
  assert.ok(faEvent.body.content.includes('融资细节'))

  // 5) /v2/recall matches cross-platform alias "张三" AND group contact name "内部 violoop", emitting compact contacts line for owner!
  const recPerson = await f.call('POST', '/v2/recall', { text: '在飞书上找一下张三确认融资进度' })
  assert.deepEqual(recPerson.body.results.map(r => r.id), ['person:ryan-wx'])
  assert.ok(recPerson.body.results[0].abstract.includes('contacts:'))
  assert.ok(recPerson.body.results[0].abstract.includes('wechat:Ryan(wxid_ryan_001)[preferred]'))
  assert.ok(recPerson.body.results[0].abstract.includes('feishu:张三(ou_zhangsan_99)'))

  const recGroup = await f.call('POST', '/v2/recall', { text: '发一下消息到内部 violoop 群里' })
  assert.deepEqual(recGroup.body.results.map(r => r.id), ['group:violoop-core'])
  assert.ok(recGroup.body.results[0].abstract.includes('56947302310@chatroom'))

  // Public /v2/recall MUST NOT leak private contacts (wxid / feishu / phone)
  const recPub = await f.call('POST', '/v2/recall', { text: '问一下 Ryan 公开背景', audience: { mode: 'public' } })
  assert.deepEqual(recPub.body.results.map(r => r.id), ['person:ryan-wx'])
  assert.ok(!recPub.body.results[0].abstract.includes('wxid_ryan_001'))
  assert.ok(!recPub.body.results[0].abstract.includes('13800138000'))
  assert.ok(recPub.body.results[0].abstract.includes('github:ryan-open'))
})

test('exact entity label/alias match ranks canonical node #1 above incidental body mentions without leaking private aliases', async (t) => {
  const f = await createServiceFixture(t)
  await f.call('POST', '/v2/memory/edit', {
    reason: 'seed entity with brief not repeating label + incidental mention nodes',
    upsert_nodes: [
      {
        id: 'person:lin-chen',
        type: 'person',
        label: '林晨',
        aliases: ['老林', 'LinC'],
        brief: '大学室友，常一起处理出行与聚餐事务。',
        facets: [
          { facet_id: 'pub', summary: '公开校友身份', content: '软件工程方向校友。', privacy: 'public', sharing_basis: '公开校友录', source_ids: [] },
          { facet_id: 'priv', summary: '私下相处', content: '常一起处理出行与聚餐事务。', privacy: 'private', source_ids: [] },
        ],
      },
      {
        id: 'proj:auto-blog',
        type: 'proj',
        label: 'Auto Blog 播客项目',
        content: '林晨 林晨 林晨 开源实现了 auto-blog 播客工具，用于自动化整理知识库。',
        privacy: 'public',
        sharing_basis: '开源项目',
        source_ids: [],
      },
      {
        id: 'org:north-u',
        type: 'org',
        label: '北方大学',
        content: '林晨 毕业于北方大学计算机学院，并参与了多个校园项目。',
        privacy: 'public',
        sharing_basis: '公开院系介绍',
        source_ids: [],
      },
    ],
  })

  // Exact label search MUST rank the canonical node #1 ahead of nodes that merely mention the name repeatedly.
  const byLabel = await f.call('POST', '/v2/memory/read', { action: 'search', query: '林晨', limit: 3 })
  assert.equal(byLabel.status, 200)
  assert.equal(byLabel.body.results[0]?.id, 'person:lin-chen')
  assert.ok(byLabel.body.results[0].score >= 0.97)

  // Owner search by exact private alias ranks the canonical node #1 too.
  const byAliasOwner = await f.call('POST', '/v2/memory/read', { action: 'search', query: '老林', limit: 3 })
  assert.equal(byAliasOwner.body.results[0]?.id, 'person:lin-chen')
  assert.ok(byAliasOwner.body.results[0].score >= 0.97)

  // Multi-term natural-language query containing an exact alias/label still surfaces the entity strongly.
  const multiTerm = await f.call('POST', '/v2/memory/read', { action: 'search', query: '林晨 最近在忙什么', limit: 3 })
  assert.equal(multiTerm.body.results[0]?.id, 'person:lin-chen')

  // Public audience searching a private alias MUST NOT get exact-alias boost (zero leak).
  const byAliasPub = await f.call('POST', '/v2/memory/read', {
    action: 'search',
    query: '老林',
    keywords: ['老林'],
    min_score: 0.95,
    audience: { mode: 'public' },
  })
  assert.equal(byAliasPub.body.results.length, 0, 'Private alias must not boost public search')

  // GET /v1/memories/:key (used by memory_execute mem.get) MUST preserve contacts & aliases for owner
  // while strictly stripping private contacts & aliases for non-owner audiences.
  await f.call('POST', '/v2/memory/edit', {
    reason: 'attach contacts to verify /v1/memories/:key passthrough',
    patch_nodes: [{
      id: 'person:lin-chen',
      add_contacts: [
        { channel: 'wechat', account: 'wxid_linchen_99', name: '林晨', primary: true, privacy: 'private' },
        { channel: 'github', account: 'linchen-dev', privacy: 'public' },
      ],
    }],
  })
  const v1Owner = await f.call('GET', '/v1/memories/' + encodeURIComponent('person:lin-chen') + '?level=2')
  assert.equal(v1Owner.status, 200)
  assert.deepEqual(v1Owner.body.aliases, ['老林', 'LinC'])
  assert.equal(v1Owner.body.contacts?.length, 2)
  assert.ok(v1Owner.body.contacts.some(c => c.channel === 'wechat' && c.account === 'wxid_linchen_99'))

  const v1Pub = await f.call(
    'GET',
    '/v1/memories/' + encodeURIComponent('person:lin-chen') + '?level=2&audience=' + encodeURIComponent(JSON.stringify({ mode: 'public' })),
  )
  assert.equal(v1Pub.status, 200)
  assert.equal(v1Pub.body.aliases, undefined, 'Public /v1/memories/:key must not leak private aliases')
  assert.deepEqual(v1Pub.body.contacts?.map(c => c.channel), ['github'], 'Public /v1/memories/:key must keep only public contacts')
})

test('explicit brief and alias length validation: no silent truncation/drop, auto-brief preserved, and long-label merge stays safe', async (t) => {
  const f = await createServiceFixture(t)

  const longBrief350 = 'B'.repeat(340) + '_TAIL_350!'
  const maxBrief2000 = 'M'.repeat(2000)
  const overBrief2001 = 'X'.repeat(2001)
  const maxAlias120 = 'A'.repeat(120)
  const overAlias121 = 'Z'.repeat(121)

  // 1) Explicit briefs > 200 chars up to 2000 chars are trimmed and stored in full (no silent .slice(0, 200)).
  const okRes = await f.call('POST', '/v2/memory/edit', {
    reason: 'write full explicit briefs and boundary alias',
    upsert_nodes: [
      {
        id: 'note:long-brief',
        type: 'note',
        label: 'Long Brief Node',
        brief: `  ${longBrief350}  `,
        aliases: [maxAlias120],
        content: 'Initial body text.',
        privacy: 'private',
        source_ids: [],
      },
      {
        id: 'note:max-brief',
        type: 'note',
        label: 'Max Brief Node',
        brief: maxBrief2000,
        content: 'Body for max brief.',
        privacy: 'private',
        source_ids: [],
      },
      {
        id: 'note:auto-brief',
        type: 'note',
        label: 'Auto Brief Node',
        content: 'First auto sentence for concise fallback brief. Second sentence ignored in brief.',
        privacy: 'private',
        source_ids: [],
      },
    ],
  })
  assert.equal(okRes.status, 200)

  const gotLong = await f.call('POST', '/v2/memory/read', { action: 'get', id: 'note:long-brief', level: 0 })
  assert.equal(gotLong.status, 200)
  assert.equal(gotLong.body.brief, longBrief350)
  assert.equal(gotLong.body.brief.length, 350)
  assert.deepEqual(gotLong.body.aliases, [maxAlias120])

  const gotMax = await f.call('GET', '/v1/memories/' + encodeURIComponent('note:max-brief') + '?level=0')
  assert.equal(gotMax.status, 200)
  assert.equal(gotMax.body.brief, maxBrief2000)
  assert.equal(gotMax.body.brief.length, 2000)

  // 2) Auto-brief updates cleanly when single facet changes; explicit brief is NOT clobbered.
  const autoBefore = await f.call('POST', '/v2/memory/read', { action: 'get', id: 'note:auto-brief', level: 0 })
  assert.equal(autoBefore.body.brief, 'First auto sentence for concise fallback brief')

  const patchContentRes = await f.call('POST', '/v2/memory/edit', {
    reason: 'patch facet content on auto-brief and explicit-brief nodes',
    patch_nodes: [
      { id: 'note:auto-brief', content: 'Updated first sentence after edit. Extra detail.' },
      { id: 'note:long-brief', content: 'Updated body text while keeping explicit brief.' },
    ],
  })
  assert.equal(patchContentRes.status, 200)

  const autoAfter = await f.call('POST', '/v2/memory/read', { action: 'get', id: 'note:auto-brief', level: 0 })
  assert.equal(autoAfter.body.brief, 'Updated first sentence after edit')
  const longAfter = await f.call('POST', '/v2/memory/read', { action: 'get', id: 'note:long-brief', level: 0 })
  assert.equal(longAfter.body.brief, longBrief350, 'Explicit brief > 200 chars must not be clobbered by auto-brief refresh')

  // 3) Patching explicit brief > 200 chars up to 2000 chars succeeds; > 2000 throws 400 invalid_input.
  const patchedBrief450 = 'P'.repeat(450)
  const patchBriefOk = await f.call('POST', '/v2/memory/edit', {
    reason: 'patch brief to 450 chars',
    patch_nodes: [{ id: 'note:long-brief', brief: ` ${patchedBrief450} ` }],
  })
  assert.equal(patchBriefOk.status, 200)
  const longPatched = await f.call('POST', '/v2/memory/read', { action: 'get', id: 'note:long-brief', level: 0 })
  assert.equal(longPatched.body.brief, patchedBrief450)

  const upsertOverBrief = await f.call('POST', '/v2/memory/edit', {
    reason: 'reject brief > 2000 on upsert',
    upsert_nodes: [{ id: 'note:bad-brief', type: 'note', label: 'Bad Brief', brief: overBrief2001, content: 'x', privacy: 'private', source_ids: [] }],
  })
  assert.equal(upsertOverBrief.status, 400)
  assert.equal(upsertOverBrief.body.error.code, 'invalid_input')
  assert.equal(upsertOverBrief.body.error.message, 'brief exceeds 2000 characters')

  const patchOverBrief = await f.call('POST', '/v2/memory/edit', {
    reason: 'reject brief > 2000 on patch',
    patch_nodes: [{ id: 'note:long-brief', brief: overBrief2001 }],
  })
  assert.equal(patchOverBrief.status, 400)
  assert.equal(patchOverBrief.body.error.code, 'invalid_input')
  assert.equal(patchOverBrief.body.error.message, 'brief exceeds 2000 characters')

  // 4) Aliases > 120 chars throw 400 invalid_input on upsert, patch aliases, and patch add_aliases.
  const upsertOverAlias = await f.call('POST', '/v2/memory/edit', {
    reason: 'reject alias > 120 on upsert',
    upsert_nodes: [{ id: 'note:bad-alias', type: 'note', label: 'Bad Alias', aliases: ['ok', overAlias121], content: 'x', privacy: 'private', source_ids: [] }],
  })
  assert.equal(upsertOverAlias.status, 400)
  assert.equal(upsertOverAlias.body.error.code, 'invalid_input')
  assert.equal(upsertOverAlias.body.error.message, 'alias exceeds 120 characters')

  const patchOverAliases = await f.call('POST', '/v2/memory/edit', {
    reason: 'reject alias > 120 on patch aliases',
    patch_nodes: [{ id: 'note:long-brief', aliases: [overAlias121] }],
  })
  assert.equal(patchOverAliases.status, 400)
  assert.equal(patchOverAliases.body.error.code, 'invalid_input')
  assert.equal(patchOverAliases.body.error.message, 'alias exceeds 120 characters')

  const patchOverAddAliases = await f.call('POST', '/v2/memory/edit', {
    reason: 'reject alias > 120 on patch add_aliases',
    patch_nodes: [{ id: 'note:long-brief', add_aliases: [overAlias121] }],
  })
  assert.equal(patchOverAddAliases.status, 400)
  assert.equal(patchOverAddAliases.body.error.code, 'invalid_input')
  assert.equal(patchOverAddAliases.body.error.message, 'alias exceeds 120 characters')

  // 5) Merging a node with a valid 150-char label (>120 alias max, <=240 label max) succeeds without failing alias validation.
  const longLabel150 = 'LongLabel_'.repeat(15)
  assert.equal(longLabel150.length, 150)
  await f.call('POST', '/v2/memory/edit', {
    reason: 'seed merge nodes with long label',
    upsert_nodes: [
      { id: 'topic:src', type: 'topic', label: longLabel150, aliases: ['short_alias'], content: 'Source details', privacy: 'private', source_ids: [] },
      { id: 'topic:dst', type: 'topic', label: 'Canonical Topic', content: 'Destination details', privacy: 'private', source_ids: [] },
    ],
  })
  const mergeRes = await f.call('POST', '/v2/memory/edit', {
    reason: 'merge long-label node into canonical node',
    merge_nodes: [{ from: 'topic:src', into: 'topic:dst' }],
  })
  assert.equal(mergeRes.status, 200)
  const mergedDst = await f.call('POST', '/v2/memory/read', { action: 'get', id: 'topic:dst', level: 0 })
  assert.deepEqual(mergedDst.body.aliases, ['short_alias'])
})

test('/v2/ingest feeds brief and alias validation errors back to the model for correction', async t => {
  for (const { field, rejected, corrected, message } of [
    { field: 'aliases', rejected: ['a'.repeat(121)], corrected: ['Trail Log'], message: 'alias exceeds 120 characters' },
    { field: 'brief', rejected: 'b'.repeat(2001), corrected: 'Shared trail conditions.', message: 'brief exceeds 2000 characters' },
  ]) {
    await t.test(field, async t => {
      const id = 'note:trail-report'
      const content = 'The trail is open past the bridge.'
      const node = { id, label: 'Trail Report', type: 'note', content, privacy: 'private', source_ids: ['m0'] }
      let turns = 0
      const f = await createServiceFixture(t, {
        callLlm: async ({ messages }) => {
          turns++
          if (turns === 1) return JSON.stringify({ action: 'edit', upsert_nodes: [{ ...node, [field]: rejected }] })
          const feedback = messages.at(-1)
          assert.equal(feedback.role, 'user')
          if (turns === 2) {
            assert.equal(feedback.content.split('\n')[0], `[DB Write Error — invalid_input] ${message}`)
            return JSON.stringify({ action: 'edit', upsert_nodes: [{ ...node, [field]: corrected }] })
          }
          assert.match(feedback.content, /^\[DB Committed rev 1\]/)
          return JSON.stringify({ action: 'done' })
        },
      })

      const receipt = await f.call('POST', '/v2/ingest', {
        episode: { sessionId: 'trail-session', messages: [{ id: '1', role: 'user', content }] },
      })
      assert.equal(receipt.status, 202)
      await f.service.app.drainSubmissions()
      const completed = await f.call('GET', `/v2/ingests/${receipt.body.ingestId}`)
      assert.equal(completed.status, 200)
      assert.equal(completed.body.status, 'completed', JSON.stringify(completed.body))
      assert.equal(completed.body.task.result.revision, 1)
      assert.deepEqual(completed.body.task.result.changed_node_ids, [id])
      assert.equal(turns, 3)

      const read = await f.call('POST', '/v2/memory/read', { action: 'get', id, level: 2 })
      assert.equal(read.status, 200)
      assert.deepEqual(read.body[field], corrected)
    })
  }
})

test('L1 structured relations preserve full content in getNode and neighbors, while search skips full relation loading and exposes structured keyword_hits', async (t) => {
  const f = await createServiceFixture(t)
  const fullRelContent = 'First sentence describing the multi-quarter collaboration roadmap in detail. ' +
    'Second sentence with concrete milestones and owners across storage, retrieval, and privacy teams. ' +
    'Third sentence ending with FULL_REL_TAIL_MARKER_260.'
  assert.ok(fullRelContent.length > 200)

  const longBody = 'ALPHA_TOKEN appears near the start of this long node body. ' +
    'Padding text '.repeat(40) +
    'BETA_TOKEN appears near the end of this long node body.'

  const seed = await f.call('POST', '/v2/memory/edit', {
    reason: 'seed L1 relation content and search keyword_hits fixtures',
    upsert_nodes: [
      {
        id: 'proj:atlas',
        type: 'project',
        label: 'Atlas Engine',
        brief: 'Core distributed graph engine',
        facets: [
          { facet_id: 'pub', summary: 'Public Atlas overview with ALPHA_TOKEN and BETA_TOKEN', content: longBody, privacy: 'public', sharing_basis: 'Public docs', source_ids: [] },
          { facet_id: 'priv', summary: 'Private roadmap with SECRET_KW_ONLY', content: 'Internal SECRET_KW_ONLY milestone notes', privacy: 'private', source_ids: [] },
        ],
      },
      {
        id: 'person:maya',
        type: 'person',
        label: 'Maya',
        content: 'Public tech lead for Atlas',
        privacy: 'public',
        sharing_basis: 'Public team list',
        source_ids: [],
      },
      {
        id: 'person:internal-reviewer',
        type: 'person',
        label: 'Internal Reviewer',
        content: 'Private architecture reviewer',
        privacy: 'private',
        source_ids: [],
      },
    ],
    upsert_relations: [
      {
        id: 'rel:atlas:lead:maya',
        source: 'proj:atlas',
        target: 'person:maya',
        type: 'led_by',
        content: fullRelContent,
        privacy: 'public',
        sharing_basis: 'Public org chart',
        source_ids: [],
      },
      {
        id: 'rel:atlas:review:internal',
        source: 'proj:atlas',
        target: 'person:internal-reviewer',
        type: 'reviewed_by',
        content: 'Private architecture review notes',
        privacy: 'private',
        source_ids: [],
      },
    ],
  })
  assert.equal(seed.status, 200)

  // 1) L1 getNode (/v2/memory/read + /v1/memories/:key) returns full relation content without 120-char truncation.
  const l1Get = await f.call('POST', '/v2/memory/read', { action: 'get', id: 'proj:atlas', level: 1 })
  assert.equal(l1Get.status, 200)
  const pubRelL1 = l1Get.body.relations.find(r => r.id === 'rel:atlas:lead:maya')
  assert.equal(pubRelL1?.content, fullRelContent)
  assert.ok(l1Get.body.content.includes('## Relations'), 'L1 HTTP content preserves backward-compatible ## Relations section')

  const v1L1 = await f.call('GET', '/v1/memories/' + encodeURIComponent('proj:atlas') + '?level=1')
  assert.equal(v1L1.status, 200)
  assert.equal(v1L1.body.relations.find(r => r.id === 'rel:atlas:lead:maya')?.content, fullRelContent)

  // 2) neighbors() returns full relation content at L1 (consistent with _visibleRelationsForNode) while keeping L0 concise.
  const nbL1 = await f.call('POST', '/v2/memory/read', { action: 'neighbors', id: 'proj:atlas', depth: 1, level: 1 })
  assert.equal(nbL1.status, 200)
  assert.equal(nbL1.body.relations.find(r => r.id === 'rel:atlas:lead:maya')?.content, fullRelContent)

  const nbL0 = await f.call('POST', '/v2/memory/read', { action: 'neighbors', id: 'proj:atlas', depth: 1, level: 0 })
  assert.equal(nbL0.status, 200)
  const nbL0Rel = nbL0.body.relations.find(r => r.id === 'rel:atlas:lead:maya')
  assert.ok(nbL0Rel && nbL0Rel.content.length <= 120)

  // 3) store.search() skips _visibleRelationsForNode completely while still computing exact audience-scoped relation_count.
  const store = f.service.app.store
  const origVisibleRels = store._visibleRelationsForNode.bind(store)
  let visibleRelsCalls = 0
  store._visibleRelationsForNode = (...args) => {
    visibleRelsCalls++
    return origVisibleRels(...args)
  }
  try {
    for (const lvl of [0, 1, 2]) {
      const ownerSearch = await f.call('POST', '/v2/search', { query: 'Atlas Engine', level: lvl, limit: 5 })
      assert.equal(ownerSearch.status, 200)
      const hit = ownerSearch.body.results.find(r => r.id === 'proj:atlas')
      assert.ok(hit, `level=${lvl} search hits proj:atlas`)
      assert.equal(hit.relation_count, 2, `owner level=${lvl} sees both relations in relation_count`)
      assert.equal('relations' in hit, false)
      assert.equal('keyword_hits' in hit, false, 'keyword_hits omitted when no keywords matched')
      if (lvl === 1) {
        assert.equal(hit.preview.includes('## Relations'), false, 'L1 search preview skips rendering discarded relations')
      }
    }

    const pubSearch = await f.call('POST', '/v2/search', {
      query: 'Atlas Engine',
      level: 1,
      audience: { mode: 'public' },
      limit: 5,
    })
    assert.equal(pubSearch.status, 200)
    const pubHit = pubSearch.body.results.find(r => r.id === 'proj:atlas')
    assert.equal(pubHit?.relation_count, 1, 'public audience counts only public visible relation')

    // 4) Structured keyword_hits survives tiny budgetChars truncation without [Semantic]/[Keyword] tail wrapper.
    const kwSearch = await f.call('POST', '/v2/search', {
      query: 'Atlas Engine',
      keywords: ['ALPHA_TOKEN', 'BETA_TOKEN', 'UNMATCHED_KW'],
      level: 2,
      budgetChars: 60,
      limit: 5,
    })
    assert.equal(kwSearch.status, 200)
    const kwHit = kwSearch.body.results.find(r => r.id === 'proj:atlas')
    assert.ok(kwHit)
    assert.equal(kwHit.truncated, true, 'tiny budgetChars truncates preview text')
    assert.deepEqual(kwHit.keyword_hits, ['ALPHA_TOKEN', 'BETA_TOKEN'], 'structured keyword_hits survives preview truncation')
    assert.equal(kwHit.preview.includes('[Keyword]'), false, 'preview must not append [Keyword] footer')
    assert.equal(kwHit.preview.includes('[Semantic]'), false, 'preview must not wrap with [Semantic] header')
    assert.equal(kwHit.content.includes('[L2 match]'), false, 'content must not embed [L2 match] lines')

    // Public search with private-only keyword must not leak private match into keyword_hits.
    const pubPrivateKw = await f.call('POST', '/v2/search', {
      query: 'Atlas Engine',
      keywords: ['SECRET_KW_ONLY', 'ALPHA_TOKEN'],
      level: 1,
      audience: { mode: 'public' },
      limit: 5,
    })
    assert.equal(pubPrivateKw.status, 200)
    const pubKwHit = pubPrivateKw.body.results.find(r => r.id === 'proj:atlas')
    assert.deepEqual(pubKwHit?.keyword_hits, ['ALPHA_TOKEN'])

    assert.equal(visibleRelsCalls, 0, 'store.search() must not invoke _visibleRelationsForNode')
  } finally {
    store._visibleRelationsForNode = origVisibleRels
  }
})

test('hub reads cap L1 relations, count visible edges, and load recall peers in batches', async t => {
  const f = await createServiceFixture(t)
  const store = f.service.app.store
  const id = 'project:gallery'
  const label = 'Gallery Planning Board'
  const publicScope = { privacy: 'public', sharing_basis: 'Public project record' }
  const privateScope = { privacy: 'private' }
  const peers = Array.from({ length: 30 }, (_, i) => ({
    id: `peer:member-${String(i).padStart(2, '0')}`, label: `Member ${i}`, type: 'person', content: 'Project member.',
    ...(i < 3 ? privateScope : publicScope),
  }))
  const edges = peers.map((peer, i) => ({
    id: `rel:gallery-${String(i).padStart(2, '0')}`,
    source: i % 2 ? peer.id : id,
    target: i % 2 ? id : peer.id,
    type: 'collaborates',
    weight: i % 4,
    content: `${'Full project collaboration notes. '.repeat(6)}Member ${i} signed off.`,
    ...(i >= 3 && i < 7 ? privateScope : publicScope),
  }))
  const seed = await f.call('POST', '/v2/memory/edit', {
    upsert_nodes: [{ id, label, type: 'project', content: 'Gallery planning.', ...publicScope }, ...peers],
    upsert_relations: edges,
  })
  assert.equal(seed.status, 200, JSON.stringify(seed.body))

  // Give a low-weight edge a newer timestamp to exercise all three ordering keys.
  const newest = edges[8]
  store.db.prepare('UPDATE relations SET updated_at = ? WHERE id = ?').run('9999-12-31T23:59:59.000Z', newest.id)
  const ordered = [newest, ...edges.filter(edge => edge !== newest)
    .sort((a, b) => b.weight - a.weight || a.id.localeCompare(b.id))]
  const publicEdgeIds = new Set(edges.slice(7).map(edge => edge.id))
  const publicEdges = ordered.filter(edge => publicEdgeIds.has(edge.id))
  const route = `/v1/memories/${encodeURIComponent(id)}`
  const assertRelations = (node, expected, limit) => {
    assert.equal(node.relation_count, expected.length)
    assert.equal(node.relations_truncated, expected.length > limit)
    assert.deepEqual(node.relations.map(r => [r.id, r.content]), expected.slice(0, limit).map(r => [r.id, r.content]))
  }

  assert.equal(DEFAULT_L1_MAX_RELATIONS, 20)
  assert.equal(publicEdges.length, 23)
  for (const [audience, expected] of [[undefined, ordered], [{ mode: 'public' }, publicEdges]]) {
    for (const level of [1, 2]) {
      const limit = level === 1 ? DEFAULT_L1_MAX_RELATIONS : expected.length
      const query = new URLSearchParams({ level })
      if (audience) query.set('audience', JSON.stringify(audience))
      const legacy = await f.call('GET', `${route}?${query}`)
      const native = await f.call('POST', '/v2/memory/read', { action: 'get', id, level, audience })
      assert.equal(legacy.status, 200)
      assert.equal(native.status, 200)
      assertRelations(legacy.body, expected, limit)
      assertRelations(native.body, expected, limit)
    }
  }

  assertRelations(store.getNode(id, { level: 1, maxRelations: null }), ordered, 30)
  assertRelations(store.getNode(id, { level: 2, maxRelations: 3 }), ordered, 3)
  store.db.prepare('UPDATE nodes SET extra_json = ? WHERE id = ?')
    .run(JSON.stringify({ relation_count: -1, relations_truncated: false }), id)
  const levelZero = await f.call('GET', `${route}?level=0`)
  assert.equal(levelZero.status, 200)
  for (const node of [levelZero.body, store.getNode(id, { level: 2, _skipRelations: true })]) {
    assert.deepEqual(node.relations, [])
    assert.equal('relation_count' in node, false)
    assert.equal('relations_truncated' in node, false)
  }

  const expectedPeerIds = ordered.slice(0, 5).map(edge => edge.source === id ? edge.target : edge.source)
  const peerReads = []
  const originalPrepare = store.db.prepare.bind(store.db)
  const prepare = t.mock.method(store.db, 'prepare', sql => {
    const statement = originalPrepare(sql)
    if (sql.includes('SELECT id, uri, label, type FROM nodes')) {
      peerReads.push({ sql, all: t.mock.method(statement, 'all') })
    }
    return statement
  })
  const recalled = store.recallByLabels({ text: label, maxRelations: 5 })
  assertRelations(recalled.entities[0].node, ordered, 5)
  assert.equal(peerReads.length, 1)
  assert.match(peerReads[0].sql, /json_each\(\?\)/)
  assert.deepEqual(peerReads[0].all.mock.calls.map(call => call.arguments), [[JSON.stringify(expectedPeerIds)]])
  assert.ok(prepare.mock.callCount() <= 12, `${prepare.mock.callCount()} queries for one hub recall`)

  peerReads.length = 0
  const countOnly = store.recallByLabels({ text: label, maxRelations: 0 })
  assertRelations(countOnly.entities[0].node, ordered, 0)
  assert.equal(countOnly.results[0].relation_count, 30)
  assert.doesNotMatch(countOnly.results[0].abstract, /^relations: /m)
  assert.equal(peerReads.length, 0)
  prepare.mock.restore()

  const apiRecall = await f.call('POST', '/v2/recall', { text: label, maxRelations: 5 })
  assert.equal(apiRecall.status, 200)
  assert.deepEqual(apiRecall.body.results.map(r => [r.id, r.relation_count]), [[id, 30]])
  assert.equal(apiRecall.body.entities[0].relations.length, 5)
  for (const hit of [recalled.results[0], apiRecall.body.results[0]]) {
    assert.equal(hit.relation_count, 30)
    assert.deepEqual(hit.abstract.match(/peer:member-\d+/g), expectedPeerIds)
  }
})

test('read-path efficiency and deduplication: neighbors slices before getNode, grep/recent/panel skip relations, summary reuses bulk facets, diff deduplicates untouched adjacent edges, and relation search reuses visibility set', async (t) => {
  const f = await createServiceFixture(t)
  const store = f.service.app.store

  const seed = await f.call('POST', '/v2/memory/edit', {
    reason: 'seed star graph with mixed public/private nodes and app metadata',
    upsert_nodes: [
      {
        id: 'hub:center',
        type: 'project',
        label: 'Center Hub',
        aliases: ['HubAlias'],
        source_app_id: 'macos:notes.app',
        content: 'GREP_TARGET center line\nOLD_TOKEN_ONE',
        privacy: 'public',
        sharing_basis: 'Public hub',
        source_ids: [],
      },
      { id: 'peer:n1', type: 'person', label: 'Peer 1', content: 'Peer 1 public body', privacy: 'public', sharing_basis: 'Public', source_ids: [] },
      { id: 'peer:n2', type: 'person', label: 'Peer 2', content: 'Peer 2 public body', privacy: 'public', sharing_basis: 'Public', source_ids: [] },
      { id: 'peer:n3', type: 'person', label: 'Peer 3', content: 'Peer 3 private body', privacy: 'private', source_ids: [] },
      { id: 'peer:n4', type: 'person', label: 'Peer 4', content: 'Peer 4 private body', privacy: 'private', source_ids: [] },
      { id: 'peer:n5', type: 'person', label: 'Peer 5', content: 'Peer 5 private body', privacy: 'private', source_ids: [] },
      { id: 'peer:n6', type: 'person', label: 'Peer 6', content: 'Peer 6 private body', privacy: 'private', source_ids: [] },
      { id: 'iso:solo', type: 'note', label: 'Isolated Node', content: 'No edges here', privacy: 'public', sharing_basis: 'Public', source_ids: [] },
    ],
    upsert_relations: [
      { id: 'rel:c:n1', source: 'hub:center', target: 'peer:n1', type: 'links', content: 'REL_SEARCH_TOKEN public link 1', privacy: 'public', sharing_basis: 'Public', source_ids: [] },
      { id: 'rel:c:n2', source: 'hub:center', target: 'peer:n2', type: 'links', content: 'REL_SEARCH_TOKEN public link 2', privacy: 'public', sharing_basis: 'Public', source_ids: [] },
      { id: 'rel:c:n3', source: 'hub:center', target: 'peer:n3', type: 'links', content: 'REL_SEARCH_TOKEN private endpoint', privacy: 'public', sharing_basis: 'Public rel on private peer', source_ids: [] },
      { id: 'rel:c:n4', source: 'hub:center', target: 'peer:n4', type: 'links', content: 'Private link 4', privacy: 'private', source_ids: [] },
      { id: 'rel:c:n5', source: 'hub:center', target: 'peer:n5', type: 'links', content: 'Private link 5', privacy: 'private', source_ids: [] },
      { id: 'rel:c:n6', source: 'hub:center', target: 'peer:n6', type: 'links', content: 'Private link 6', privacy: 'private', source_ids: [] },
      { id: 'rel:n1:n2', source: 'peer:n1', target: 'peer:n2', type: 'collaborates', content: 'Untouched bridge between n1 and n2', privacy: 'public', sharing_basis: 'Public', source_ids: [] },
    ],
  })
  assert.equal(seed.status, 200)
  const revAfterSeed = seed.body.revision

  // 1) neighbors() with limit < visited.length only calls getNode for paged.length + 1 (root + page).
  const origGetNode = store.getNode.bind(store)
  const singleVisibility = t.mock.method(store, '_isNodeVisible')
  let getNodeCalls = 0
  store.getNode = (...args) => {
    getNodeCalls++
    return origGetNode(...args)
  }
  try {
    const nb = await f.call('POST', '/v2/memory/read', {
      action: 'neighbors',
      id: 'hub:center',
      depth: 1,
      level: 1,
      offset: 1,
      limit: 2,
    })
    assert.equal(nb.status, 200)
    assert.equal(nb.body.total, 6)
    assert.equal(nb.body.has_more, true)
    assert.deepEqual(nb.body.neighbors.map(n => n.id), ['peer:n2', 'peer:n3'])
    assert.match(nb.body.neighbors[1].content, /Peer 3 private body/)
    assert.equal(getNodeCalls, 3, 'neighbors() must call getNode only for paged.length (2) + root (1), not all 6 visited nodes')

    const publicNeighbors = await f.call('POST', '/v2/memory/read', {
      action: 'neighbors', id: 'hub:center', level: 2, audience: { mode: 'public' },
    })
    assert.equal(publicNeighbors.status, 200)
    assert.deepEqual(publicNeighbors.body.neighbors.map(n => n.id), ['peer:n1', 'peer:n2'])
    assert.deepEqual(publicNeighbors.body.relations.map(r => r.id), ['rel:c:n1', 'rel:c:n2'])
    assert.match(publicNeighbors.body.neighbors[0].content, /Peer 1 public body/)
    assert.equal(singleVisibility.mock.callCount(), 2, 'neighbors checks visibility individually only for each root')
    singleVisibility.mock.resetCalls()
  } finally {
    store.getNode = origGetNode
  }

  // 2) grep(), recentByApp(), and L2 panel/mutation pre-reads skip _visibleRelationsForNode completely.
  const hubUri = (await f.call('POST', '/v2/memory/read', { action: 'get', id: 'hub:center', level: 0 })).body.uri
  const origVisibleRels = store._visibleRelationsForNode.bind(store)
  const render = t.mock.method(store, '_renderNodeContent')
  let visibleRelsCalls = 0
  store._visibleRelationsForNode = (...args) => {
    visibleRelsCalls++
    return origVisibleRels(...args)
  }
  try {
    const grepRes = await f.call('POST', '/v1/grep', { pattern: 'GREP_TARGET' })
    assert.equal(grepRes.status, 200)
    assert.equal(grepRes.body.count, 1)
    assert.equal(grepRes.body.matches[0].id, 'hub:center')

    render.mock.resetCalls()
    const recentRes = await f.call('POST', '/v2/memory/recent-by-app', { sourceAppId: 'macos:notes.app' })
    assert.equal(recentRes.status, 200)
    assert.equal(recentRes.body.snippets.length, 1)
    assert.equal(render.mock.callCount(), 0, 'recentByApp uses structured fields directly')

    const entryGet = await f.call('GET', '/v1/memory-entries/' + encodeURIComponent(hubUri))
    assert.equal(entryGet.status, 200)
    assert.ok(entryGet.body.content.includes('GREP_TARGET'))

    const entryPatch = await f.call('PATCH', '/v1/memory-entries/' + encodeURIComponent(hubUri), {
      expectedContent: entryGet.body.content,
      content: 'GREP_TARGET center line\nOLD_TOKEN_TWO',
    })
    assert.equal(entryPatch.status, 200)

    const memPatch = await f.call('PATCH', '/v1/memories/' + encodeURIComponent(hubUri), {
      oldText: 'OLD_TOKEN_TWO',
      newText: 'NEW_TOKEN_THREE',
    })
    assert.equal(memPatch.status, 200)

    const memPut = await f.call('PUT', '/v1/memories/' + encodeURIComponent(hubUri), {
      content: 'GREP_TARGET center line\nFINAL_TOKEN',
    })
    assert.equal(memPut.status, 200)

    assert.equal(visibleRelsCalls, 0, 'grep, recentByApp, and L2 panel/mutation pre-reads must not invoke _visibleRelationsForNode')
  } finally {
    store._visibleRelationsForNode = origVisibleRels
  }

  // 3) summary({ include_directory: true, directory_limit }) reuses 1 bulk facets scan and formats only sliced entries.
  const origVisibleFacets = store._visibleFacetsForNode.bind(store)
  const origSafeBrief = store._safeBriefForAudience.bind(store)
  let visibleFacetsCalls = 0
  let safeBriefCalls = 0
  store._visibleFacetsForNode = (...args) => {
    visibleFacetsCalls++
    return origVisibleFacets(...args)
  }
  store._safeBriefForAudience = (...args) => {
    safeBriefCalls++
    return origSafeBrief(...args)
  }
  try {
    const ownerSum = await f.call('POST', '/v2/memory/read', {
      action: 'summary',
      include_directory: true,
      directory_limit: 2,
    })
    assert.equal(ownerSum.status, 200)
    assert.equal(ownerSum.body.node_count, 8)
    assert.equal(ownerSum.body.relation_count, 7)
    assert.equal(ownerSum.body.isolated_node_count, 1)
    assert.deepEqual(ownerSum.body.isolated_node_ids, ['iso:solo'])
    assert.equal(ownerSum.body.top_hub.id, 'hub:center')
    assert.equal(ownerSum.body.top_hub.degree, 6)
    assert.equal(ownerSum.body.top_hub.non_hub_relation_count, 1)
    assert.equal(ownerSum.body.directory.length, 2)
    assert.deepEqual(ownerSum.body.directory.map(d => [d.id, d.degree]), [
      ['hub:center', 6],
      ['peer:n1', 2],
    ])
    assert.deepEqual(ownerSum.body.directory[0].aliases, ['HubAlias'])
    assert.equal(visibleFacetsCalls, 0, 'summary({ include_directory: true }) must use bulk facet scan instead of per-node queries')
    assert.equal(safeBriefCalls, 2, 'summary directory must format briefs only for the sliced directory_limit entries')

    const pubSum = await f.call('POST', '/v2/memory/read', {
      action: 'summary',
      include_directory: true,
      directory_limit: 2,
      audience: { mode: 'public' },
    })
    assert.equal(pubSum.status, 200)
    assert.equal(pubSum.body.node_count, 4)
    assert.equal(pubSum.body.relation_count, 3)
    assert.deepEqual(pubSum.body.directory.map(d => [d.id, d.degree]), [
      ['hub:center', 2],
      ['peer:n1', 2],
    ])
    assert.equal('aliases' in pubSum.body.directory[0], false, 'public summary directory must not expose private aliases')
    assert.deepEqual(pubSum.body.directory, store.entityDirectory({ audience: { mode: 'public' }, limit: 2 }))
    assert.equal(visibleFacetsCalls, 0, 'entityDirectory() must also use bulk facet scan')
  } finally {
    store._visibleFacetsForNode = origVisibleFacets
    store._safeBriefForAudience = origSafeBrief
  }

  // 4) diff() batches visible counts and returns changed and untouched edges once at the top level.
  const revBeforePatch = store.getRevision()
  const patch = await f.call('POST', '/v2/memory/edit', {
    reason: 'update nodes and relations with mixed visibility',
    patch_nodes: [
      { id: 'hub:center', brief: 'Updated hub brief' },
      { id: 'peer:n1', content: 'Peer 1 updated body' },
      { id: 'peer:n2', content: 'Peer 2 updated body' },
      { id: 'peer:n3', content: 'Peer 3 updated body' },
      { id: 'iso:solo', content: 'Updated isolated body' },
    ],
    patch_relations: [
      { id: 'rel:c:n4', content: 'Updated public link on private endpoint', privacy: 'public', sharing_basis: 'Public' },
      { id: 'rel:c:n1', content: 'REL_SEARCH_TOKEN updated public link' },
    ],
  })
  assert.equal(patch.status, 200)
  const visibleRelations = t.mock.method(store, '_visibleRelationsForNode')
  const countRelations = t.mock.method(store, '_visibleRelationCounts')
  for (const { audience, counts, changed, adjacent } of [
    {
      audience: { mode: 'private_self' },
      counts: { 'hub:center': 6, 'peer:n1': 2, 'peer:n2': 2, 'peer:n3': 1, 'iso:solo': 0 },
      changed: ['rel:c:n1', 'rel:c:n4'],
      adjacent: ['rel:c:n2', 'rel:c:n3', 'rel:c:n5', 'rel:c:n6', 'rel:n1:n2'],
    },
    {
      audience: { mode: 'public' },
      counts: { 'hub:center': 2, 'peer:n1': 2, 'peer:n2': 2, 'iso:solo': 0 },
      changed: ['rel:c:n1'],
      adjacent: ['rel:c:n2', 'rel:n1:n2'],
    },
  ]) {
    const { status, body } = await f.call('POST', '/v2/memory/read', {
      action: 'diff', since_revision: revBeforePatch, audience, idsOnly: true,
    })
    assert.equal(status, 200)
    assert.deepEqual(Object.fromEntries(body.changed_nodes.map(n => [n.id, n.relation_count])), counts)
    assert.match(body.changed_nodes.find(n => n.id === 'peer:n1').content, /Peer 1 updated body/)
    for (const node of body.changed_nodes) {
      assert.equal('relations' in node, false, node.id)
      assert.equal('relations_truncated' in node, false, node.id)
    }
    assert.deepEqual(body.changed_relations.map(r => r.id).sort(), changed)
    assert.deepEqual(body.untouched_adjacent_relations.map(r => r.id).sort(), adjacent)
  }
  assert.equal(singleVisibility.mock.callCount(), 0, 'diff batches the visibility of relation endpoints')
  assert.equal(countRelations.mock.callCount(), 2, 'diff must batch relation counts once per request')
  assert.equal(visibleRelations.mock.callCount(), 0, 'diff must not load full node relations')
  const emptyDiff = await f.call('POST', '/v2/memory/read', {
    action: 'diff', since_revision: patch.body.revision,
  })
  assert.equal(emptyDiff.status, 200)
  assert.deepEqual(emptyDiff.body.changed_nodes, [])
  assert.ok(revBeforePatch >= revAfterSeed)

  // The extractor only needs summary counts and IDs from diff; get formats the structured fields.
  const journal = f.service.app.journal
  const formatDirectory = t.mock.method(store, '_formatDirectoryEntries')
  const getNode = t.mock.method(store, 'getNode')
  const prepare = t.mock.method(store.db, 'prepare')
  countRelations.mock.resetCalls()
  render.mock.resetCalls()
  const explored = await journal._runExploreOps({ ops: [
    { op: 'summary', include_directory: true, directory_limit: 300 },
    { op: 'diff', since_revision: revBeforePatch },
  ] })
  assert.equal(explored, [
    `[summary] revision=${patch.body.revision}, nodes=8, relations=7, isolated=["iso:solo"]`,
    `[diff since ${revBeforePatch} -> ${patch.body.revision}] changed_nodes=hub:center, peer:n1, peer:n2, peer:n3, iso:solo, changed_relations=rel:c:n4, rel:c:n1`,
    'Continue exploring with {"action": "explore", ...}, apply changes with {"action": "edit", ...}, or finish with {"action": "skip"|"done"}.',
  ].join('\n\n'))
  assert.equal(formatDirectory.mock.callCount(), 0)
  assert.equal(getNode.mock.callCount(), 0)
  assert.equal(countRelations.mock.callCount(), 0)
  assert.ok(!prepare.mock.calls.some(call => /FROM relations\s+WHERE (?:source|target)\b/.test(call.arguments[0])))

  const details = await journal._runExploreOps({ ops: [{ op: 'get', id: 'peer:n1', level: 2 }] })
  assert.match(details, /^\[get L2\]\n- peer:n1 \(type="person", label="Peer 1", level=L2\)/)
  assert.match(details, /Peer 1 updated body/)
  assert.equal(getNode.mock.callCount(), 1)
  assert.equal(render.mock.callCount(), 0)

  // 5) search() relation branch reuses bulk endpoint visibility without per-relation _isNodeVisible queries.
  const ownerRelSearch = store.search({ query: 'REL_SEARCH_TOKEN', kind: 'relation', limit: 10 })
  assert.deepEqual(ownerRelSearch.map(r => r.id).sort(), ['rel:c:n1', 'rel:c:n2', 'rel:c:n3'])

  const bulkVisibility = t.mock.method(store, '_visibleNodeIds')
  const pubRelSearch = store.search({ query: 'REL_SEARCH_TOKEN', kind: 'relation', audience: { mode: 'public' }, limit: 10, budgetChars: 40 })
  assert.deepEqual(pubRelSearch.map(r => r.id).sort(), ['rel:c:n1', 'rel:c:n2'], 'public relation search hides relation whose peer node is private')
  assert.ok(pubRelSearch.every(r => !('preview' in r)))
  assert.deepEqual(bulkVisibility.mock.calls.map(call => call.arguments[0]), [null])

  const combinedSearch = store.search({ query: 'REL_SEARCH_TOKEN', includeRelations: true, audience: { mode: 'public' }, limit: 10 })
  assert.ok(combinedSearch.some(h => h.kind === 'relation' && h.id === 'rel:c:n1'))
  assert.equal(combinedSearch.some(h => h.id === 'rel:c:n3'), false)

  assert.equal(singleVisibility.mock.callCount(), 0, 'relation search must reuse bulk endpoint visibility instead of calling _isNodeVisible per relation')
})

test('explore diff resolves URI-shaped revision keys the same way as full diff', async t => {
  const f = await createServiceFixture(t)
  const store = f.service.app.store
  const id = 'note:canonical'
  const uri = store.canonicalUri('viking://~/memories/note/canonical.md')
  const missingUri = store.canonicalUri('viking://~/memories/note/unmapped.md')
  const seed = await f.call('POST', '/v2/memory/edit', {
    upsert_nodes: [
      { id, uri, type: 'note', label: 'Canonical note', privacy: 'private' },
      { id: uri, type: 'note', label: 'URI-shaped ID', privacy: 'private' },
      { id: missingUri, type: 'note', label: 'Unmapped URI-shaped ID', privacy: 'private' },
    ],
  })
  assert.equal(seed.status, 200)
  const full = store.diff()
  assert.deepEqual(full.changed_nodes.map(n => n.id), [id, id])
  assert.deepEqual(store.diff({}, { idsOnly: true }).changed_nodes, [{ id }, { id }])
})

test('persona drafts never override active verified/user_curated persona; include_draft, expected_version CAS, and content_sha256 guards', async t => {
  const f = await createServiceFixture(t)
  const shaOf = text => createHash('sha256').update(text, 'utf8').digest('hex')

  // Empty store: exists:false with latest_version 0
  const empty = await f.call('GET', '/v2/persona')
  assert.equal(empty.status, 200)
  assert.deepEqual(empty.body, { exists: false, version: 0, latest_version: 0, content: '', origin: null })

  // A lone default-origin draft is NOT active, but latest_version exposes it for CAS
  const firstDraft = await f.call('POST', '/v2/persona', { content: '# 草稿\n- 未经核验', expected_version: 0 })
  assert.equal(firstDraft.status, 201)
  assert.equal(firstDraft.body.origin, 'draft', 'default origin is draft')
  assert.equal(firstDraft.body.version, 1)
  assert.equal(firstDraft.body.latest_version, 1)
  const draftOnly = await f.call('GET', '/v2/persona')
  assert.deepEqual(draftOnly.body, { exists: false, version: 0, latest_version: 1, content: '', origin: null })
  const draftOnlyIncl = await f.call('GET', '/v2/persona?include_draft=true')
  assert.equal(draftOnlyIncl.body.exists, true)
  assert.equal(draftOnlyIncl.body.version, 1)
  assert.equal(draftOnlyIncl.body.origin, 'draft')

  // Verified write with matching expected_version + content_sha256 becomes active
  const verifiedText = '# 个人指导\n- 直接给结论'
  const verified = await f.call('POST', '/v2/persona', {
    content: verifiedText,
    origin: 'verified',
    reason: 'learn-persona verified',
    manifest: { verified: true },
    expected_version: 1,
    content_sha256: shaOf(verifiedText),
  })
  assert.equal(verified.status, 201)
  assert.equal(verified.body.version, 2)
  assert.equal(verified.body.origin, 'verified')
  assert.equal(verified.body.content, verifiedText)
  assert.equal(verified.body.reason, 'learn-persona verified')
  assert.deepEqual(verified.body.manifest, { verified: true })
  assert.equal(verified.body.behavior, null)
  assert.equal(verified.body.expression, null)
  assert.equal(typeof verified.body.created_at, 'string')

  // Later default-origin draft does not displace the verified persona
  const laterDraft = await f.call('POST', '/v2/persona', { content: '# 新草稿\n- 待核验' })
  assert.equal(laterDraft.status, 201)
  assert.equal(laterDraft.body.origin, 'draft')
  assert.equal(laterDraft.body.version, 3)
  const active = await f.call('GET', '/v2/persona')
  assert.equal(active.body.exists, true)
  assert.equal(active.body.version, 2)
  assert.equal(active.body.origin, 'verified')
  assert.equal(active.body.content, verifiedText)
  assert.equal(active.body.latest_version, 3)
  const withDraft = await f.call('GET', '/v2/persona?include_draft=1')
  assert.equal(withDraft.body.version, 3)
  assert.equal(withDraft.body.origin, 'draft')
  assert.equal(withDraft.body.latest_version, 3)
  const exact = await f.call('GET', '/v2/persona?version=1')
  assert.equal(exact.body.version, 1)
  assert.equal(exact.body.origin, 'draft')
  assert.equal(exact.body.latest_version, 3)

  // user_curated becomes active; subsequent draft still does not override it
  const curated = await f.call('POST', '/v2/persona', { content: '# 用户手写\n- 喜欢简洁', origin: 'user_curated', expected_version: 3 })
  assert.equal(curated.status, 201)
  assert.equal(curated.body.version, 4)
  await f.call('POST', '/v2/persona', { content: '# 又一份草稿', origin: 'draft' })
  const activeCurated = await f.call('GET', '/v2/persona')
  assert.equal(activeCurated.body.version, 4)
  assert.equal(activeCurated.body.origin, 'user_curated')
  assert.equal(activeCurated.body.latest_version, 5)

  // Stale expected_version -> 409 version_conflict, nothing written
  const stale = await f.call('POST', '/v2/persona', { content: '# 过期写入', origin: 'verified', expected_version: 4 })
  assert.equal(stale.status, 409)
  assert.equal(stale.body.error.code, 'version_conflict')
  assert.equal(stale.body.error.message, 'Expected persona version 4, got 5')
  assert.equal((await f.call('GET', '/v2/persona?include_draft=1')).body.version, 5)

  // Invalid expected_version -> 400
  for (const bad of [-1, 1.5, '5']) {
    const r = await f.call('POST', '/v2/persona', { content: '# x', expected_version: bad })
    assert.equal(r.status, 400)
    assert.equal(r.body.error.code, 'invalid_input')
  }

  // content_sha256 mismatch (wrong hash, uppercase hex, hash of trimmed text) -> 400, nothing written
  const shaText = '  带空白的内容\n'
  for (const bad of [shaOf('other'), shaOf(shaText).toUpperCase(), shaOf(shaText.trim())]) {
    const r = await f.call('POST', '/v2/persona', { content: shaText, origin: 'verified', content_sha256: bad })
    assert.equal(r.status, 400)
    assert.equal(r.body.error.code, 'invalid_input')
    assert.equal(r.body.error.message, 'persona content_sha256 mismatch')
  }
  assert.equal((await f.call('GET', '/v2/persona?include_draft=1')).body.latest_version, 5)
  const shaOk = await f.call('POST', '/v2/persona', { content: shaText, origin: 'verified', content_sha256: shaOf(shaText), expected_version: 5 })
  assert.equal(shaOk.status, 201)
  assert.equal(shaOk.body.version, 6)
  assert.equal(shaOk.body.content, shaText)
  assert.equal((await f.call('GET', '/v2/persona')).body.version, 6)

  // Store-level API mirrors HTTP behaviour
  const store = f.service.app.store
  assert.equal(store.getLatestPersonaVersion(), 6)
  assert.equal(store.getPersona().version, 6)
  assert.equal(store.savePersona({ content: '# store draft' }).origin, 'draft')
  assert.equal(store.getPersona().version, 6)
  assert.equal(store.getPersona({ includeDraft: true }).version, 7)
  assert.throws(() => store.savePersona({ content: '# x', expected_version: 6 }), err => err.code === 'version_conflict' && err.status === 409)
})

test('recipient resolution rejects contact accounts shared by multiple nodes as ambiguous_recipient', async t => {
  const f = await createServiceFixture(t)
  const seed = await f.call('POST', '/v2/memory/edit', {
    reason: 'seed two nodes sharing one account string across channels',
    origin: 'verified',
    upsert_nodes: [
      {
        id: 'person:sam-wx',
        type: 'person',
        label: 'Sam (WeChat)',
        contacts: [{ channel: 'wechat', account: 'samlee', name: 'Sam W' }],
        content: '微信上的 Sam',
        privacy: 'private',
        source_ids: [],
      },
      {
        id: 'person:sam-gh',
        type: 'person',
        label: 'Sam (GitHub)',
        contacts: [{ channel: 'github', account: 'SamLee', name: 'Sam G' }],
        content: 'GitHub 上的另一个 Sam',
        privacy: 'private',
        source_ids: [],
      },
      {
        id: 'person:solo',
        type: 'person',
        label: 'Solo',
        contacts: [{ channel: 'feishu', account: 'ou_solo_1' }],
        content: '唯一账号',
        privacy: 'private',
        source_ids: [],
      },
    ],
  })
  assert.equal(seed.status, 200)

  const ambig = await f.call('POST', '/v2/memory/read', {
    action: 'get',
    id: 'person:sam-wx',
    audience: { mode: 'shared_with', recipient_ids: ['samlee'] },
  })
  assert.equal(ambig.status, 400)
  assert.equal(ambig.body.error.code, 'ambiguous_recipient')
  assert.ok(ambig.body.error.message.includes('person:sam-wx') && ambig.body.error.message.includes('person:sam-gh'))
  assert.ok(ambig.body.error.message.includes('contact account'))

  const store = f.service.app.store
  assert.throws(() => store._resolveRecipientRow('SAMLEE'), err => err.code === 'ambiguous_recipient' && err.status === 400)
  assert.equal(store._resolveRecipientRow('ou_solo_1').id, 'person:solo')
  assert.equal(store._resolveRecipientRow('person:sam-gh').id, 'person:sam-gh')
})

test('compose uses visible bodies beyond 120 characters even when the summary is paraphrased', async t => {
  const f = await createServiceFixture(t)
  const summary = 'Project Ash ships Friday. Jo leads Project Ash. The venue is Oak Hall.'
  const body = 'The project team will meet in the main hall to discuss the current release. ' +
    'Visitors should check in at reception before joining the group. Bring a photo ID.'
  const seed = await f.call('POST', '/v2/memory/edit', {
    origin: 'verified', reason: 'multi-sentence summary', upsert_nodes: [{
      id: 'project:ash', type: 'project', label: 'Project Ash', source_ids: [],
      facets: [
        { facet_id: 'plan', privacy: 'public', summary, content: summary, sharing_basis: 'published' },
        { facet_id: 'contact', privacy: 'public', summary: 'Ask Lee.', content: 'Ask Lee. Use the west gate.', sharing_basis: 'published' },
        { facet_id: 'long', privacy: 'public', summary: 'Visitor instructions.', content: body, sharing_basis: 'published' },
        { facet_id: 'notes', privacy: 'private', content: 'Hidden note.' },
      ],
    }],
  })
  assert.equal(seed.status, 200)
  const result = await f.call('POST', '/v2/compose/context', { mode: 'reply', text: 'Project Ash', isGroup: true })
  assert.equal(result.status, 200)
  assert.ok(result.body.memories[0].summary.includes(summary))
  assert.match(result.body.memories[0].summary, /Use the west gate/)
  assert.ok(result.body.memories[0].summary.includes(body))
  assert.doesNotMatch(JSON.stringify(result.body.memories), /Hidden note/)
})

test('compose shares the requested budget between long and short label hits', async t => {
  const f = await createServiceFixture(t)
  const seed = await f.call('POST', '/v2/memory/edit', {
    origin: 'verified', reason: 'context budget', upsert_nodes: [
      { id: 'topic:long', type: 'topic', label: 'Long context', summary: 'Overview.', content: 'Details. '.repeat(200), privacy: 'private', source_ids: [] },
      { id: 'topic:short', type: 'topic', label: 'Maple', content: 'Meet at noon.', privacy: 'private', source_ids: [] },
    ],
  })
  assert.equal(seed.status, 200)
  const budgetChars = 360
  const result = await f.call('POST', '/v2/compose/context', { mode: 'self', text: 'Long context and Maple', budgetChars })
  assert.equal(result.status, 200)
  const { memories } = result.body
  assert.deepEqual(memories.map(m => m.id), ['topic:long', 'topic:short'])
  assert.match(memories[0].summary, /Details/)
  assert.match(memories[1].summary, /Meet at noon/)
  assert.ok(memories.reduce((sum, m) => sum + m.summary.length, 0) <= budgetChars)
})

test('/v2/compose/context enforces fail-closed circle isolation, preserves expression-first persona, and /v1/search recall accepts short CJK queries', async t => {
  const f = await createServiceFixture(t)
  const seed = await f.call('POST', '/v2/memory/edit', {
    reason: 'seed personal graph for TabTab compose context',
    origin: 'verified',
    upsert_nodes: [
      {
        id: 'group:apollo',
        type: 'group',
        label: 'Apollo 项目组',
        brief: 'Apollo 核心项目组',
        facets: [
          { facet_id: 'main', privacy: 'shared', share_with: ['group:apollo'], sharing_basis: '项目群共识', content: 'Apollo 项目组每周二同步版本节奏。' },
        ],
        source_ids: [],
      },
      {
        id: 'person:alice',
        type: 'person',
        label: 'Alice',
        brief: '产品经理',
        aliases: ['小丽丽'],
        contacts: [{ channel: 'wechat', account: 'wxid_alice', name: 'Alice微信' }],
        facets: [
          { facet_id: 'pub', privacy: 'public', sharing_basis: '公开职务', content: 'Alice 负责 Apollo 产品规划。' },
          { facet_id: 'shared_alice', privacy: 'shared', share_with: ['person:alice'], sharing_basis: '和 Alice 私聊约定', content: '和 Alice 约了周五一起复盘原型。' },
          { facet_id: 'priv', privacy: 'private', content: '绝密备注：千万别提预算缩减。' },
        ],
        source_ids: [],
      },
      {
        id: 'person:bob',
        type: 'person',
        label: 'Bob',
        brief: '外部顾问',
        aliases: ['重名昵称'],
        facets: [
          { facet_id: 'shared_bob', privacy: 'shared', share_with: ['person:bob'], sharing_basis: '和 Bob 私聊沟通', content: '只告诉过 Bob 的报价方案。' },
        ],
        source_ids: [],
      },
      {
        id: 'person:charlie',
        type: 'person',
        label: 'Charlie',
        brief: '另一位朋友',
        aliases: ['重名昵称'],
        facets: [
          { facet_id: 'pub', privacy: 'public', sharing_basis: '公开身份', content: 'Charlie 是设计师。' },
        ],
        source_ids: [],
      },
      {
        id: 'proj:apollo',
        type: 'project',
        label: '阿波罗',
        brief: 'Apollo 桌面端项目',
        facets: [
          { facet_id: 'circle_info', privacy: 'shared', share_with: ['group:apollo'], sharing_basis: '项目组内同步计划', content: '阿波罗定于下周二发布灰度版本。' },
          { facet_id: 'secret_cost', privacy: 'private', content: '内部底价五万元绝不外泄。' },
        ],
        source_ids: [],
      },
    ],
    upsert_relations: [
      {
        id: 'rel:alice_in_apollo',
        source: 'person:alice',
        target: 'group:apollo',
        type: 'member_of',
        privacy: 'shared',
        share_with: ['group:apollo'],
        sharing_basis: '群成员名单可见',
        circle_member: true,
        content: 'Alice 是 Apollo 项目组成员',
        source_ids: [],
      },
      {
        id: 'rel:alice_owns_proj',
        source: 'person:alice',
        target: 'proj:apollo',
        type: 'owns',
        privacy: 'shared',
        share_with: ['group:apollo'],
        sharing_basis: '项目组内职责分工',
        content: 'Alice 负责阿波罗项目排期',
        source_ids: [],
      },
    ],
  })
  assert.equal(seed.status, 200)

  const longBehavior = '## 判断与取舍\n\n' + '### 复杂决策\n' + '先看核心证据再给出克制回复。'.repeat(40)
  const exprSection = '## 表达方式\n\n### 微信短句\n回复简短口语，不堆感叹号，直奔重点。'
  const verifiedPersona = `# 个人行为与表达指导\n\n${longBehavior}\n\n${exprSection}`
  assert.equal((await f.call('POST', '/v2/persona', { content: verifiedPersona, origin: 'verified', expected_version: 0 })).status, 201)
  assert.equal((await f.call('POST', '/v2/persona', { content: '# DRAFT-NEVER-USE', origin: 'draft', expected_version: 1 })).status, 201)

  // 1) 1-on-1 reply resolved by private alias: includes Alice + circle-shared Apollo, strips private facets/aliases, keeps verified expression-first persona
  const reply1 = await f.call('POST', '/v2/compose/context', {
    mode: 'reply',
    isGroup: false,
    recipientCandidates: ['小丽丽'],
    text: '阿波罗什么时候发灰度？',
    personaBudgetChars: 220,
  })
  assert.equal(reply1.status, 200)
  assert.equal(reply1.body.recipientStatus, 'resolved')
  assert.equal(reply1.body.recipient.id, 'person:alice')
  assert.deepEqual(reply1.body.audience, { mode: 'shared_with', recipient_ids: ['person:alice'] })
  const blob1 = JSON.stringify(reply1.body.memories)
  assert.match(blob1, /周五一起复盘原型/)
  assert.match(blob1, /下周二发布灰度版本/)
  assert.doesNotMatch(blob1, /绝密备注/)
  assert.doesNotMatch(blob1, /内部底价五万元/)
  assert.doesNotMatch(blob1, /小丽丽/)
  assert.doesNotMatch(blob1, /只告诉过 Bob/)
  assert.equal(reply1.body.persona.exists, true)
  assert.equal(reply1.body.persona.version, 1)
  assert.match(reply1.body.persona.content, /回复简短口语，不堆感叹号/)
  assert.doesNotMatch(reply1.body.persona.content, /DRAFT-NEVER-USE/)

  // 1b) 1-on-1 reply with a person whose own facets are private still surfaces authorized shared circles without leaking private facets
  assert.equal((await f.call('POST', '/v2/memory/edit', {
    reason: 'add private-only person who is a circle member of group:apollo',
    origin: 'verified',
    upsert_nodes: [
      {
        id: 'person:dave',
        type: 'person',
        label: 'Dave',
        brief: '后端工程师',
        facets: [{ facet_id: 'priv', privacy: 'private', content: 'Dave 私有评价不可外泄。' }],
        source_ids: [],
      },
    ],
    upsert_relations: [
      {
        id: 'rel:dave_in_apollo',
        source: 'person:dave',
        target: 'group:apollo',
        type: 'member_of',
        privacy: 'shared',
        share_with: ['group:apollo'],
        sharing_basis: '群成员可见',
        circle_member: true,
        content: 'Dave 是 Apollo 项目组成员',
        source_ids: [],
      },
    ],
  })).status, 200)
  const replyDave = await f.call('POST', '/v2/compose/context', {
    mode: 'reply',
    isGroup: false,
    recipientCandidates: ['Dave'],
    text: '今天进展如何？',
  })
  assert.equal(replyDave.status, 200)
  assert.equal(replyDave.body.recipientStatus, 'resolved')
  assert.equal(replyDave.body.recipient.id, 'person:dave')
  assert.ok(replyDave.body.memories.some(m => m.id === 'group:apollo' && m.matched_by === 'recipient_circle'))
  assert.doesNotMatch(JSON.stringify(replyDave.body.memories), /Dave 私有评价|绝密备注|内部底价/)

  // 2) Known group chat: shares circle facets, never leaks 1-on-1 Alice facet
  const groupKnown = await f.call('POST', '/v2/compose/context', {
    mode: 'reply',
    isGroup: true,
    recipientCandidates: ['Apollo 项目组'],
    senderCandidates: ['wxid_alice'],
    text: '阿波罗下周二发吗？',
  })
  assert.equal(groupKnown.status, 200)
  assert.equal(groupKnown.body.recipientStatus, 'resolved')
  assert.equal(groupKnown.body.recipient.id, 'group:apollo')
  const groupBlob = JSON.stringify(groupKnown.body.memories)
  assert.match(groupBlob, /下周二发布灰度版本/)
  assert.doesNotMatch(groupBlob, /周五一起复盘原型/)
  assert.doesNotMatch(groupBlob, /内部底价五万元/)

  // 3) Unknown group chat or notification with mismatched conversation label: fail closed to public
  const groupUnknown = await f.call('POST', '/v2/compose/context', {
    mode: 'reply',
    recipientCandidates: ['周末聚餐群'],
    senderCandidates: ['wxid_alice'],
    text: '阿波罗最近怎样？',
  })
  assert.equal(groupUnknown.status, 200)
  assert.equal(groupUnknown.body.recipientStatus, 'unresolved')
  assert.deepEqual(groupUnknown.body.audience, { mode: 'public' })
  assert.doesNotMatch(JSON.stringify(groupUnknown.body.memories), /周五一起复盘原型|下周二发布灰度|绝密备注/)

  // 4) Ambiguous recipient alias: fail closed to public
  const ambig = await f.call('POST', '/v2/compose/context', {
    mode: 'reply',
    isGroup: false,
    recipientCandidates: ['重名昵称'],
    text: '你好',
  })
  assert.equal(ambig.status, 200)
  assert.equal(ambig.body.recipientStatus, 'ambiguous')
  assert.deepEqual(ambig.body.audience, { mode: 'public' })

  // 5) Self mode: private_self audience can see private facts and aliases
  const selfCtx = await f.call('POST', '/v2/compose/context', {
    mode: 'self',
    text: '小丽丽问阿波罗底价',
    includePersona: false,
  })
  assert.equal(selfCtx.status, 200)
  assert.deepEqual(selfCtx.body.audience, { mode: 'private_self' })
  assert.equal(selfCtx.body.persona.exists, false)
  const selfBlob = JSON.stringify(selfCtx.body.memories)
  assert.match(selfBlob, /绝密备注/)
  assert.match(selfBlob, /内部底价五万元/)

  // 6) /v1/search recall allows short meaningful CJK queries while still skipping trivial CJK
  const shortCjk = await f.call('POST', '/v1/search', { query: '阿波罗', mode: 'recall', prefix: 'viking://~/memories', minScore: 0.85 })
  assert.equal(shortCjk.status, 200)
  assert.ok(shortCjk.body.results.some(hit => hit.id === 'proj:apollo'))
  const trivialCjk = await f.call('POST', '/v1/search', { query: '继续', mode: 'recall', prefix: 'viking://~/memories' })
  assert.equal(trivialCjk.status, 200)
  assert.deepEqual(trivialCjk.body.results, [])
})

test('GET /v2/legacy/snapshot reads legacy graph.db and OpenViking markdown as read-only prioritized clues without mutating stores', async t => {
  const f = await createServiceFixture(t)

  // 1) Clean dataDir with no legacy files returns available: false
  const empty = await f.call('GET', '/v2/legacy/snapshot')
  assert.equal(empty.status, 200)
  assert.equal(empty.body.available, false)
  assert.deepEqual(empty.body.sources, [])
  assert.deepEqual(empty.body.items, [])

  // 2) Populate legacy graph.db + legacy OpenViking workspace under dataDir
  const { openSqlite } = require('../sqlite_driver')
  const legacyDbPath = path.join(f.root, 'graph.db')
  const db = openSqlite(legacyDbPath)
  db.exec(`
    CREATE TABLE memories (id TEXT PRIMARY KEY, key TEXT, title TEXT, content TEXT, type TEXT, tags TEXT, created_at TEXT, updated_at TEXT);
    CREATE TABLE entities (id TEXT PRIMARY KEY, name TEXT, type TEXT, aliases TEXT, observations TEXT, properties TEXT, domains TEXT, curated INTEGER DEFAULT 0, created_at TEXT, updated_at TEXT);
    CREATE TABLE relations (id TEXT PRIMARY KEY, source TEXT, target TEXT, relation_type TEXT, properties TEXT, confidence REAL, valid_until TEXT, decay REAL, created_at TEXT, updated_at TEXT);
    CREATE TABLE episodes (id TEXT PRIMARY KEY, session_id TEXT, status TEXT);
  `)
  db.prepare('INSERT INTO memories VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
    'm1', 'core.reply_style', '回复偏好', '给客户发消息前必须先给我确认', 'core', 'core,rule', '2026-08-01T10:00:00Z', '2026-09-01T10:00:00Z'
  )
  db.prepare('INSERT INTO memories VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
    'm2', 'work.old_note', '旧项目笔记', '去年做过的历史调研', 'archival', 'work', '2026-01-01T10:00:00Z', '2026-01-02T10:00:00Z'
  )
  db.prepare('INSERT INTO entities VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
    'e1', '老王', 'person', '["王哥"]', '["负责硬件供应链"]', '{"city":"深圳"}', '["work"]', 1, '2026-08-01T10:00:00Z', '2026-09-10T10:00:00Z'
  )
  db.prepare('INSERT INTO entities VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
    'e2', '旧项目X', 'project', '[]', '["已暂停"]', '{}', '["work"]', 0, '2026-02-01T10:00:00Z', '2026-02-02T10:00:00Z'
  )
  db.prepare('INSERT INTO relations VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
    'r1', 'e1', 'e2', 'leads', '{"note":"旧负责人"}', 0.9, '', 0, '2026-02-01T10:00:00Z', '2026-02-02T10:00:00Z'
  )
  db.close()

  const ovDir = path.join(f.root, 'openviking', 'viking', 'default', 'user', 'default', 'memories')
  fs.mkdirSync(path.join(ovDir, 'preferences'), { recursive: true })
  fs.mkdirSync(path.join(ovDir, 'events'), { recursive: true })
  fs.writeFileSync(path.join(ovDir, '.abstract.md'), 'directory abstract should be skipped')
  fs.writeFileSync(path.join(ovDir, 'profile.md'), '我是前端架构师，常驻上海')
  fs.writeFileSync(path.join(ovDir, 'preferences', 'deploy.md'), '生产发布一律先跑单测')
  fs.writeFileSync(path.join(ovDir, 'events', 'trip.md'), '四月去过深圳出差')

  // 3) Summary-only probe returns counts without items
  const summary = await f.call('GET', '/v2/legacy/snapshot?summary_only=1')
  assert.equal(summary.status, 200)
  assert.equal(summary.body.available, true)
  assert.equal(summary.body.counts.total, 8)
  assert.equal(summary.body.counts.curated, 1)
  assert.equal(summary.body.counts.core, 3)
  assert.equal(summary.body.counts.normal, 4)
  assert.deepEqual(summary.body.items, [])
  assert.equal(summary.body.sources.length, 2)

  // 4) Full paginated read orders curated -> core -> normal
  const page1 = await f.call('GET', '/v2/legacy/snapshot?limit=4&offset=0')
  assert.equal(page1.status, 200)
  assert.equal(page1.body.has_more, true)
  assert.equal(page1.body.items.length, 4)
  assert.equal(page1.body.items[0].priority, 'curated')
  assert.match(page1.body.items[0].text, /老王/)
  assert.equal(page1.body.items[1].priority, 'core')
  assert.equal(page1.body.items[2].priority, 'core')
  assert.equal(page1.body.items[3].priority, 'core')
  assert.ok(page1.body.items.some(i => i.origin_id.endsWith('profile.md') && i.priority === 'core'))
  assert.ok(page1.body.items.every(i => !/\.abstract\.md/.test(i.origin_id)))

  // 5) priority_only filters strictly to curated + core (including standalone profile.md)
  const prio = await f.call('GET', '/v2/legacy/snapshot?priority_only=1')
  assert.equal(prio.status, 200)
  assert.equal(prio.body.total, 4)
  assert.ok(prio.body.items.every(i => ['curated', 'core'].includes(i.priority)))
  assert.ok(prio.body.items.some(i => i.origin_id.endsWith('profile.md')))

  // 6) kind filter isolates OpenViking markdown only
  const ovOnly = await f.call('GET', '/v2/legacy/snapshot?kind=legacy_openviking')
  assert.equal(ovOnly.status, 200)
  assert.equal(ovOnly.body.total, 3)
  assert.ok(ovOnly.body.items.every(i => i.source_kind === 'legacy_openviking'))

  // 7) Personal store remains untouched (legacy is read-only clue source, never auto-dumped)
  const graphSummary = await f.call('POST', '/v2/memory/read', { action: 'summary' })
  assert.equal(graphSummary.status, 200)
  assert.equal(graphSummary.body.node_count, 0)
})

test('PR review security & reliability regressions: brief revocation on facet tightening, cross-field recipient ambiguity, explore-exhausted ingest retryability, and YAML external mode', async t => {
  // 1) F1: Tightening facet A from public -> private revokes its derived public brief even while facet B remains public
  const f = await createServiceFixture(t)
  const seed = await f.call('POST', '/v2/memory/edit', {
    reason: 'create two public facets without explicit brief',
    upsert_nodes: [
      {
        id: 'topic:compensation',
        type: 'topic',
        label: '团队薪酬方案',
        facets: [
          { facet_id: 'a_secret', summary: '机密底薪代号ALPHABETA', content: '机密底薪代号ALPHABETA 详述', privacy: 'public', sharing_basis: 'public_fact' },
          { facet_id: 'b_public', summary: '团队采用季度绩效评估', content: '团队采用季度绩效评估制度', privacy: 'public', sharing_basis: 'public_fact' },
        ],
      },
    ],
  })
  assert.equal(seed.status, 200)
  const beforePub = await f.call('POST', '/v2/memory/read', { action: 'get', id: 'topic:compensation', level: 0, audience: { mode: 'public' } })
  assert.ok(beforePub.body.brief.includes('ALPHABETA'))

  const tighten = await f.call('POST', '/v2/memory/edit', {
    reason: 'downgrade facet a_secret to private',
    patch_nodes: [{ id: 'topic:compensation', facets: [{ facet_id: 'a_secret', privacy: 'private' }] }],
  })
  assert.equal(tighten.status, 200)

  const afterPub = await f.call('POST', '/v2/memory/read', { action: 'get', id: 'topic:compensation', level: 0, audience: { mode: 'public' } })
  assert.equal(afterPub.body.brief.includes('ALPHABETA'), false, 'Revoked facet summary must not leak through public brief')
  assert.match(afterPub.body.brief, /季度绩效评估/)

  const pubSearch = await f.call('POST', '/v1/search', {
    query: 'ALPHABETA',
    keywords: ['ALPHABETA'],
    minScore: 0.95,
    audience: { mode: 'public' },
  })
  assert.equal(pubSearch.body.results.length, 0, 'Revoked facet brief must not be matchable in public search')

  const composeAfter = await f.call('POST', '/v2/compose/context', {
    mode: 'reply',
    isGroup: false,
    recipientCandidates: ['Unknown'],
    text: 'ALPHABETA 团队薪酬方案',
    includePersona: false,
  })
  assert.equal(composeAfter.status, 200)
  assert.equal(JSON.stringify(composeAfter.body.memories).includes('ALPHABETA'), false)

  // 2) F2: Recipient name resolution checks ambiguity across canonical label, aliases, and contacts.name
  const seedPeople = await f.call('POST', '/v2/memory/edit', {
    reason: 'seed cross-field homonyms',
    upsert_nodes: [
      {
        id: 'person:zhangsan-a',
        type: 'person',
        label: '张三',
        facets: [{ facet_id: 'main', summary: '张三A 一对一秘密', content: '张三A 一对一秘密 TOKEN_ZA', privacy: 'shared', share_with: ['person:zhangsan-a'], sharing_basis: 'explicit' }],
      },
      {
        id: 'person:zhangsan-b',
        type: 'person',
        label: '张伟',
        aliases: ['张三'],
        facets: [{ facet_id: 'main', summary: '张伟别名张三', content: '张伟公开信息', privacy: 'public', sharing_basis: 'public_fact' }],
      },
      {
        id: 'person:lisi-a',
        type: 'person',
        label: '李四',
        facets: [{ facet_id: 'main', summary: '李四A 一对一秘密', content: '李四A 一对一秘密 TOKEN_LA', privacy: 'shared', share_with: ['person:lisi-a'], sharing_basis: 'explicit' }],
      },
      {
        id: 'person:lisi-b',
        type: 'person',
        label: '李明',
        contacts: [{ channel: 'wechat', account: 'wxid_liming', name: '李四' }],
        facets: [{ facet_id: 'main', summary: '李明联系人名李四', content: '李明公开信息', privacy: 'public', sharing_basis: 'public_fact' }],
      },
    ],
  })
  assert.equal(seedPeople.status, 200)
  assert.throws(() => f.service.app.store._resolveRecipientRow('张三'), err => err.code === 'ambiguous_recipient')
  assert.throws(() => f.service.app.store._resolveRecipientRow('李四'), err => err.code === 'ambiguous_recipient')

  const ambigCompose = await f.call('POST', '/v2/compose/context', {
    mode: 'reply',
    isGroup: false,
    recipientCandidates: ['张三'],
    text: 'TOKEN_ZA',
    includePersona: false,
  })
  assert.equal(ambigCompose.status, 200)
  assert.equal(ambigCompose.body.recipientStatus, 'ambiguous')
  assert.deepEqual(ambigCompose.body.audience, { mode: 'public' })
  assert.equal(JSON.stringify(ambigCompose.body.memories).includes('TOKEN_ZA'), false)

  // 3) F3: Ordinary ingest exhausting explore turns without edit/skip/done fails as retryable instead of completed
  let llmMode = 'explore_forever'
  let commitCalls = 0
  const f3 = await createServiceFixture(t, {
    callLlm: async () => {
      if (llmMode === 'explore_forever') {
        return JSON.stringify({ action: 'explore', ops: [{ op: 'summary' }] })
      }
      commitCalls++
      if (commitCalls > 1) return JSON.stringify({ action: 'done' })
      return JSON.stringify({
        action: 'edit',
        final: true,
        reason: 'retry succeeded',
        upsert_nodes: [{ id: 'topic:retry-ok', type: 'topic', label: 'RetryOK', content: '重试后成功提取', privacy: 'private' }],
      })
    },
  })
  const ingestPayload = {
    episode: {
      sessionId: 'sess-explore-exhaust',
      messages: [{ id: 'm1', role: 'user', content: '记住 RetryOK 这件事', createdAt: 1730000000000 }],
    },
  }
  const firstIngest = await f3.call('POST', '/v2/ingest', ingestPayload)
  assert.equal(firstIngest.status, 202)
  await f3.service.app.drainSubmissions()
  const firstDone = (await f3.call('GET', `/v2/ingests/${firstIngest.body.ingestId}`)).body
  assert.equal(firstDone.status, 'failed')
  assert.equal(firstDone.retryable, true)
  assert.match(firstDone.error, /turn budget/i)

  // Retry of identical ingest must not return duplicate and must succeed once model edits
  llmMode = 'commit'
  const retryIngest = await f3.call('POST', '/v2/ingest', ingestPayload)
  assert.equal(retryIngest.status, 202)
  assert.notEqual(retryIngest.body.status, 'duplicate')
  await f3.service.app.drainSubmissions()
  const retryDone = (await f3.call('GET', `/v2/ingests/${retryIngest.body.ingestId}`)).body
  assert.equal(retryDone.status, 'completed')
  assert.equal(retryDone.retryable, false)

  // 4) F4: YAML openviking.mode: external without engine field is preserved
  const { loadConfig } = require('../config')
  const extYaml = path.join(f.root, 'external.yaml')
  fs.writeFileSync(extYaml, 'backend: openviking\nopenviking:\n  mode: external\n  url: http://10.0.0.9:1933\n')
  const extCfg = loadConfig(['--config', extYaml], {})
  assert.equal(extCfg.engine, 'openviking')
  assert.equal(extCfg.openviking.mode, 'external')
  assert.equal(extCfg.openviking.url, 'http://10.0.0.9:1933')

  const overrideCfg = loadConfig(['--config', extYaml, '--engine', 'personal'], {})
  assert.equal(overrideCfg.engine, 'personal')
  assert.equal(overrideCfg.openviking.mode, 'personal')

  const managedYaml = path.join(f.root, 'managed.yaml')
  fs.writeFileSync(managedYaml, 'backend: openviking\nopenviking:\n  mode: managed\n')
  const managedCfg = loadConfig(['--config', managedYaml], {})
  assert.equal(managedCfg.engine, 'personal')
  assert.equal(managedCfg.openviking.mode, 'personal')
})

function migrationFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-upgrade-'))
  const folder = path.join(dir, 'openviking/viking/default/user/default/memories')
  const uri = 'viking://user/default/memories/'
  const { createPersonalApp } = require('../personal_adapter')
  let app
  t.after(async () => {
    await app?.close()
    fs.rmSync(dir, { recursive: true, force: true })
  })
  function write(name, text) {
    const file = path.join(folder, name)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, text)
  }
  return { dir, folder, uri, write,
    async boot(extra = {}, wait = true) {
      await app?.close()
      app = createPersonalApp({ dataDir: dir, ...extra })
      if (wait) await app.migrationDone()
      return app.store
    },
    done: () => app.migrationDone(),
    call: (method, route, body) => invokeInProcess(app, method, route, body),
    status: async () => (await invokeInProcess(app, 'GET', '/v2/migration/status')).body,
  }
}

test('managed upgrade imports full private bodies, links and project notes alongside live changes exactly once', async t => {
  const f = migrationFixture(t)
  const { PersonalMemoryStore } = require('../personal_store')
  const live = new PersonalMemoryStore({ dataDir: f.dir })
  const uri = f.uri + 'profile.md'
  live.edit({ upsert_nodes: [{ id: 'live', uri, type: 'profile', label: 'new', content: 'current content', privacy: 'private' }] })
  live.close()
  const target = 'entities/prj_test/b.md'
  const text = '  ' + 'long note '.repeat(650) + 'ultramarinetrace  \n'
  const raw = require('../openviking_manual').serializeMemory({ memoryType: 'profile',
    fields: { core: true, links: [{ to_uri: f.uri + target, link_type: 'knows', description: 'linked' }] } }, text)
  f.write('profile.md', raw)
  f.write(target, 'target')
  f.write('.overview.md', 'not a body')
  f.write('entities/.abstract.md', 'not a body')
  f.write('../../other/memories/profile.md', 'out of scope')
  fs.mkdirSync(path.join(f.dir, 'legacy-migration'))
  fs.writeFileSync(path.join(f.dir, 'legacy-migration/state.json'), '{"activatedAt":123}')
  require('./fixtures/legacy').linkedLegacyDatabase(path.join(f.dir, 'graph.db'))
  const store = await f.boot({ coexistence: true })
  const status = await f.status()
  assert.equal(status.activated, true)
  assert.equal(status.importedNodes, 2)
  assert.equal(status.importedRelations, 1)
  assert.equal(status.conflicts, 1)
  assert.equal(store.resolveNodeRow(uri).id, 'live')
  const row = store.resolveNodeRow(f.uri + target)
  assert.equal(row.project_id, 'prj_test')
  const edge = store.db.prepare('SELECT * FROM relations').get()
  assert.equal(edge.target, row.id)
  assert.notEqual(edge.source, 'live')
  assert.equal(edge.privacy, 'private')
  const source = store.resolveNodeRow(edge.source)
  assert.equal(source.core, 1)
  assert.equal(store.db.prepare('SELECT content FROM node_facets WHERE node_id=?').get(source.id).content, text)
  const entries = await f.call('GET', '/v1/memory-entries')
  assert.ok(entries.body.items.some(item => item.uri === source.uri))
  const detail = await f.call('GET', '/v1/memory-entries/' + encodeURIComponent(row.uri))
  assert.equal(detail.body.content, 'target')
  const search = audience => f.call('POST', '/v1/search', { query: 'ultramarinetrace', audience: { mode: audience }, mode: 'search' })
  assert.ok((await search('private_self')).body.results.length)
  assert.equal((await search('public')).body.results.length, 0)
  store.edit({ origin: 'user_curated', delete_nodes: [row.id] })
  const rev = store.getRevision()
  const again = await f.boot()
  assert.equal(again.getRevision(), rev)
  assert.equal(again.resolveNodeRow(row.uri), null)
  assert.deepEqual(await f.status(), status)
  assert.equal(fs.readFileSync(path.join(f.folder, 'profile.md'), 'utf8'), raw)
})

test('late receipt failure rolls back nodes, revision and FTS and explicit retry verifies before commit', async t => {
  const f = migrationFixture(t)
  const { PersonalMemoryStore } = require('../personal_store')
  const prior = new PersonalMemoryStore({ dataDir: f.dir })
  prior.db.exec("CREATE TRIGGER reject_receipt BEFORE INSERT ON meta WHEN NEW.key='personal_migration_v1' BEGIN SELECT RAISE(ABORT, 'fixture'); END")
  prior.close()
  f.write('profile.md', 'private test')
  const store = await f.boot()
  assert.equal((await f.status()).phase, 'failed')
  assert.equal((await f.call('GET', '/readyz')).body.ready, true)
  assert.equal((await f.call('GET', '/v1/memory-entries')).status, 200)
  assert.equal(store.getRevision(), 0)
  assert.equal(store.db.prepare('SELECT count(*) n FROM search_fts').get().n, 0)
  assert.equal(store.db.prepare('SELECT count(*) n FROM nodes').get().n, 0)
  store.db.exec('DROP TRIGGER reject_receipt')
  assert.ok((await f.call('POST', '/v2/migration/start', {})).body.started)
  await f.done()
  assert.equal((await f.call('POST', '/v2/migration/start', {})).body.importedNodes, 1)
  assert.equal((await f.call('POST', '/v2/migration/start', {})).body.importedNodes, 1)
  assert.equal(store.getRevision(), 1)
})

test('coinstalled graph upgrade checks the live revision after the Edge write barrier', async t => {
  const f = migrationFixture(t)
  const file = require('./fixtures/legacy').linkedLegacyDatabase(path.join(f.dir, 'graph.db'))
  const store = await f.boot({ coexistence: true })
  const initial = await f.status()
  assert.equal(initial.activated, false)
  assert.ok(initial.sourceRevision)
  const db = new (require('../sqlite_driver'))(file)
  db.exec("UPDATE memories SET content='final write' WHERE key='a'")
  db.close()
  const before = fs.readFileSync(file)
  const activate = sourceRevision => f.call('POST', '/v2/migration/activate', { sourceRevision })
  const stale = await activate(initial.sourceRevision)
  assert.equal(stale.status, 409)
  assert.equal(store.getRevision(), 0)
  await f.done()
  const result = await activate((await f.status()).sourceRevision)
  assert.equal(result.body.importedNodes, 3)
  assert.equal(result.body.importedRelations, 1)
  assert.equal(result.body.activated, true)
  assert.ok(store.db.prepare("SELECT 1 FROM node_facets WHERE content='final write'").get())
  assert.deepEqual(fs.readFileSync(file), before)
})

test('missing managed workspace or invalid metadata never activates a stale graph or leaks content', async t => {
  const f = migrationFixture(t)
  require('./fixtures/legacy').linkedLegacyDatabase(path.join(f.dir, 'graph.db'))
  fs.mkdirSync(path.join(f.dir, 'legacy-migration'))
  fs.writeFileSync(path.join(f.dir, 'legacy-migration/state.json'), '{"activatedAt":123}')
  const store = await f.boot()
  assert.equal((await f.status()).activated, false)
  f.write('profile.md', 'hello\n\n<!-- MEMORY_FIELDS\nprivate-broken-json\n-->')
  await f.call('POST', '/v2/migration/start', {})
  await f.done()
  const failure = await f.status()
  assert.equal(failure.phase, 'failed')
  assert.doesNotMatch(JSON.stringify(failure), /private-broken-json/)
  assert.equal(store.getRevision(), 0)
  f.write('profile.md', 'hello')
  await f.call('POST', '/v2/migration/start', {})
  await f.done()
  assert.equal((await f.status()).importedNodes, 1)
})

test('live personal edits and reads work while staging and survive an overlapping URI at publish', async t => {
  const f = migrationFixture(t)
  f.write('profile.md', 'old text')
  const store = await f.boot({}, false)
  assert.ok((await f.status()).running)
  const node = { id: 'live', uri: f.uri + 'profile.md', label: 'new', type: 'profile', content: 'new text', privacy: 'private' }
  const write = await f.call('POST', '/v2/memory/edit', { upsert_nodes: [node] })
  assert.equal(write.status, 200)
  assert.equal((await f.call('GET', '/v1/memory-entries/' + encodeURIComponent(node.uri))).body.content, node.content)
  await f.done()
  assert.equal((await f.status()).conflicts, 1)
  assert.equal(store.getRevision(), 2)
  assert.deepEqual(store.db.prepare('SELECT content FROM node_facets ORDER BY content').all().map(r => r.content), ['new text', 'old text'])
  assert.equal(store.resolveNodeRow(node.uri).id, 'live')
})

test('shutdown during staging cannot activate a partial graph and startup retries safely', async t => {
  const f = migrationFixture(t)
  const graph = require('./fixtures/legacy').linkedLegacyDatabase(path.join(f.dir, 'graph.db'))
  const before = fs.readFileSync(graph)
  await f.boot({ coexistence: true }, false)
  const restarted = await f.boot({ coexistence: true })
  assert.equal(restarted.getRevision(), 0)
  const pending = await f.status()
  assert.equal(pending.activated, false)
  assert.equal(pending.readyForCutover, true)
  assert.equal((await f.call('POST', '/v2/memory/edit', {})).status, 503)
  const result = await f.call('POST', '/v2/migration/activate', { sourceRevision: pending.sourceRevision })
  assert.equal(result.body.importedNodes, 3)
  assert.deepEqual(fs.readFileSync(graph), before)
  assert.equal(fs.readdirSync(f.dir).filter(p => p.startsWith('.personal-import-')).length, 0)
})

test('standby drains only the current embedding and wake resumes the remaining migrated backlog', async t => {
  const f = await createServiceFixture(t)
  const embedder = f.service.runtime.embedder
  const original = embedder.embedDocument.bind(embedder)
  let release, started
  const gate = new Promise(resolve => { release = resolve })
  const first = new Promise(resolve => { started = resolve })
  let attempts = 0
  embedder.embedDocument = async doc => {
    if (++attempts === 1) { started(); await gate }
    return original(doc)
  }
  try {
    await f.call('POST', '/v2/memory/edit', { upsert_nodes: Array.from({ length: 12 }, (_, i) => ({
      id: 'legacy-' + i, label: 'Note ' + i, type: 'memory', content: 'memory fixture ' + i, privacy: 'private',
    })) })
    await first
    const paused = await f.call('POST', '/runtime/background', { paused: true })
    assert.equal(paused.body.paused, true)
    assert.equal(paused.body.busy, true)
    release()
    for (let n = 0; n < 400 && f.service.background.status().busy; n++) await new Promise(resolve => setTimeout(resolve, 5))
    assert.equal(f.service.background.status().busy, false)
    assert.equal(attempts, 1)
    await f.call('POST', '/runtime/background', { paused: false })
    for (let n = 0; n < 400 && f.service.background.blocked(); n++) await new Promise(resolve => setTimeout(resolve, 5))
    assert.equal((await f.call('POST', '/v1/search', { query: 'fixture' })).status, 200)
    await f.service.runtime.waitProcessed()
    assert.equal(attempts, 12)
  } finally { release() }
})

function deviceObservations(name, texts) {
  const packet = workingMemoryEpisode(name, 1, texts[0], [texts[0]])
  packet.episode.messages = texts.map((text, i) => {
    const m = workingMemoryEpisode(name + i, 1, text, [text]).episode.messages[0]
    const [header, body] = m.content.split('\n')
    m.content = header + '\n' + JSON.stringify({ ...JSON.parse(body), kind: 'observation' })
    return m
  })
  return packet
}

async function ingestObservations(f, packet) {
  const accepted = await f.call('POST', '/v2/ingest', packet)
  await f.service.app.drainSubmissions()
  return (await f.call('GET', '/v2/ingests/' + accepted.body.ingestId)).body
}

test('device observations prefetch the actual body, preserve provenance and apply one atomic revision per batch', async t => {
  let calls = 0
  const f = await createServiceFixture(t, { callLlm: async ({ messages, responseFormat }) => {
    assert.equal(responseFormat.type, 'json_schema')
    const input = JSON.parse(messages[1].content)
    if (++calls <= 2) return JSON.stringify({ entries: [
      { sources: ['m0'], target: 'new', title: 'M405 review', text: 'M405 begins at noon. Sam hosts.', privacy: 'public', id: 'fake' },
      ...(calls === 2 ? [{ sources: ['m1'], target: 'skip' }] : []),
    ] })
    assert.match(input.current.t0.current, /Sam hosts/)
    assert.equal(input.current.t0.history[0].excerpt, 'M405 noon with Sam')
    return JSON.stringify({ m0: { target: 't0', title: 'M405', text: 'Sam hosts M405 at four. Noon cancelled.' } })
  } })
  const packet = deviceObservations('first', ['M405 noon with Sam', 'Page heading'])
  const a = await ingestObservations(f, packet)
  assert.equal(a.status, 'completed', a.error)
  assert.equal(a.task.result.revision, 1)
  assert.deepEqual(a.task.result.node_writes, {created:1,updated:0,merged:0,deleted:0})
  assert.equal(a.task.result.outcomes.m1.skipped, true)
  assert.equal(calls, 2)
  const id = a.task.result.outcomes.m0.node_id
  assert.notEqual(id, 'fake')
  assert.equal((await ingestObservations(f, packet)).task.result.revision, 1)
  const b = await ingestObservations(f, deviceObservations('next', ['M405 now at four']))
  assert.equal(b.status, 'completed', b.error)
  assert.equal(b.task.result.revision, 2)
  assert.deepEqual(b.task.result.node_writes, {created:0,updated:1,merged:0,deleted:0})
  assert.deepEqual(b.task.result.changed_node_ids, [id])
  const node = (await f.call('POST', '/v2/memory/read', { action: 'get', id, level: 3 })).body
  assert.equal(node.facets[0].privacy, 'private')
  assert.match(node.facets[0].content, /Sam hosts M405 at four/)
  assert.equal(node.evidence.length, 2)
})

test('device observations reject missing, duplicate and unoffered references without partial writes', async t => {
  for (const second of [[], [{ sources: ['m0'], target: 'skip' }], [{ sources: ['m1'], target: 't99', title: 'x', text: 'x' }]]) {
    const f = await createServiceFixture(t, { callLlm: async () => JSON.stringify({ entries: [
      { sources: ['m0'], target: 'new', title: 'A', text: 'One' }, ...second,
    ] }) })
    const a = await ingestObservations(f, deviceObservations('bad', ['One', 'Two']))
    assert.equal(a.status, 'failed')
    assert.equal(a.retryable, true)
    assert.equal(f.service.app.store.getRevision(), 0)
  }
})

test('a stale observation plan cannot replace a manual edit made while the model was running', async t => {
  const f = await createServiceFixture(t, { callLlm: async () => {
    f.service.app.store.edit({ origin: 'verified', reason: 'Concurrent edit', upsert_nodes: [
      { id: 'topic:other', type: 'topic', label: 'Unrelated', content: 'Another write', privacy: 'private' },
    ] })
    return JSON.stringify({ entries: [{ title: 'A', target: 'new', sources: ['m0'], text: 'Uncommitted' }] })
  } })
  const status = await ingestObservations(f, deviceObservations('concurrent', ['Uncommitted']))
  assert.equal(status.status, 'failed')
  assert.equal(status.retryable, true)
  assert.match(status.error, /Expected revision/)
  assert.equal(f.service.app.store.getRevision(), 1)
})

test('two incoming corrections to the same retrieved target retain both originals in one revision', async t => {
  let calls = 0
  const f = await createServiceFixture(t, { callLlm: async () => {
    if (!calls++) return JSON.stringify({ entries: [{ title: 'K701', target: 'new', sources: ['m0'], text: 'K701 at noon' }] })
    return JSON.stringify({
      m0: { target: 't0', title: 'K701', text: 'K701 now at two' },
      m1: { target: 't0', title: 'K701', text: 'K701 now at four, formerly noon and two' },
    })
  } })
  const first = await ingestObservations(f, deviceObservations('old', ['K701 at noon']))
  const last = await ingestObservations(f, deviceObservations('new', ['K701 at two', 'K701 at four']))
  assert.equal(last.status, 'completed', last.error)
  const id = first.task.result.outcomes.m0.node_id
  assert.equal(last.task.result.outcomes.m0.node_id, id)
  assert.equal(last.task.result.outcomes.m1.node_id, id)
  assert.equal(last.task.result.revision, 2)
  const node = (await f.call('POST', '/v2/memory/read', { action: 'get', id, level: 3 })).body
  assert.equal(node.evidence.length, 3)
  assert.equal(node.facets[0].content, 'K701 now at four, formerly noon and two')
})

test('owner search can recover selected quotations lost in a rewrite without exposing backing blocks or changing the current text', async t => {
  let step = 0
  const f = await createServiceFixture(t, { callLlm: async () => JSON.stringify(step++ === 0
    ? { entries: [{ title: 'M209', target: 'new', sources: ['m0', 'm1'], text: 'M209 planned at noon' }] }
    : { m0: { title: 'M209', target: 't0', text: 'M209 moved to four' } }) })
  const initial = deviceObservations('selected', ['M209 with Robin at noon', 'M209 planned at noon'])
  const [first, second] = initial.episode.messages
  const replace = (m, fn) => {
    const [header, raw] = m.content.split('\n')
    const obj = JSON.parse(raw)
    fn(obj)
    m.content = header + '\n' + JSON.stringify(obj)
  }
  replace(first, r => { r.text = JSON.stringify(r.text) })
  replace(second, r => { r.sources[0].block.text += ' internalUnselectedText' })
  const saved = await ingestObservations(f, initial)
  assert.equal(saved.status, 'completed', saved.error)
  const update = await ingestObservations(f, deviceObservations('moved', ['M209 moved to four']))
  assert.equal(update.status, 'completed', update.error)
  const search = async (query, mode, level = 2) => {
    const r = await f.call('POST', '/v1/search', { query, mode: 'search', audience: { mode }, level })
    assert.equal(r.status, 200)
    return r.body.results
  }
  const [found] = await search('Robin', 'private_self')
  assert.equal(found.id, saved.task.result.outcomes.m0.node_id)
  assert.match(found.content, /M209 moved to four/)
  assert.match(found.content, /earlier values may be superseded/)
  assert.match(found.content, /Robin/)
  assert.doesNotMatch(found.content, /internalUnselectedText/)
  assert.ok(found.retrievalSources.includes('keyword'))
  const unrelated = await search('internalUnselectedText', 'private_self')
  assert.ok(unrelated.every(hit => !hit.retrievalSources.includes('keyword') && !hit.content.includes('internalUnselectedText')))
  assert.deepEqual(await search('Robin', 'public'), [])
  const summaries = await search('Robin', 'private_self', 1)
  assert.ok(summaries.every(hit => !hit.retrievalSources.includes('keyword') && !hit.content.includes('Robin')))
  const read = (await f.call('POST', '/v2/memory/read', { action: 'get', id: found.id, level: 2 })).body
  assert.equal(read.facets[0].content, 'M209 moved to four')
})

test('a single selected original is searchable before any update only in owner L2 searches', async t => {
  const f = await createServiceFixture(t, { callLlm: async () => JSON.stringify({ entries: [
    { title: 'Agenda', target: 'new', sources: ['m0'], text: 'Review on Tuesday' },
    { title: 'Note', target: 'new', sources: ['m1'], text: 'Confirm the schedule' },
  ] }) })
  const initial = deviceObservations('single', ['Review on Tuesday with Juniper', 'Confirm the schedule'])
  const [quote, paraphrase] = initial.episode.messages
  for (const m of [quote, paraphrase]) {
    const [header, raw] = m.content.split('\n')
    const record = JSON.parse(raw)
    if (m === quote) record.text = JSON.stringify(record.text)
    else record.sources[0].block.text += ' unselectedDetail'
    m.content = header + '\n' + JSON.stringify(record)
  }
  const saved = await ingestObservations(f, initial)
  assert.equal(saved.status, 'completed', saved.error)
  const search = async (query, audience = 'private_self', level = 2) => {
    const r = await f.call('POST', '/v1/search', { query, mode: 'search', audience: { mode: audience }, level })
    assert.equal(r.status, 200)
    return r.body.results
  }
  const [hit] = await search('Juniper')
  assert.equal(hit.id, saved.task.result.outcomes.m0.node_id)
  assert.match(hit.content, /Review on Tuesday with Juniper/)
  assert.ok(hit.retrievalSources.includes('keyword'))
  assert.deepEqual(await search('Juniper', 'public'), [])
  const summaries = await search('Juniper', 'private_self', 1)
  assert.ok(summaries.every(hit => !hit.retrievalSources.includes('keyword') && !hit.content.includes('Juniper')))
  const unselected = await search('unselectedDetail')
  assert.ok(unselected.every(hit => !hit.retrievalSources.includes('keyword') && !hit.content.includes('unselectedDetail')))
})

test('owner searches with long selected originals break saturated lexical ties by query coverage', async t => {
  const common = 'alpha bravo charlie delta echo foxtrot golf hotel india juliet'
  const f = await createServiceFixture(t, { callLlm: async () => JSON.stringify({ entries: [
    { title: 'Earlier', target: 'new', sources: ['m0'], text: 'First record' },
    { title: 'Later', target: 'new', sources: ['m1'], text: 'Second record' },
  ] }) })
  const packet = deviceObservations('lexical-coverage', [common + ' harbor', common + ' riverside'])
  for (const m of packet.episode.messages) {
    const [header, raw] = m.content.split('\n')
    const record = JSON.parse(raw)
    record.text = JSON.stringify(record.text)
    m.content = header + '\n' + JSON.stringify(record)
  }
  const saved = await ingestObservations(f, packet)
  assert.equal(saved.status, 'completed', saved.error)
  for (const [ref, word] of [['m0', 'harbor'], ['m1', 'riverside']]) {
    const r = await f.call('POST', '/v1/search', { query: common + ' ' + word, mode: 'search',
      audience: { mode: 'private_self' }, limit: 1, level: 2 })
    assert.equal(r.status, 200)
    assert.equal(r.body.results[0].id, saved.task.result.outcomes[ref].node_id)
  }
})

test('compose recognizes migrated person entities without treating private facts as shared', async t => {
  const f = await createServiceFixture(t)
  const seed = await f.call('POST', '/v2/memory/edit', {
    reason: 'legacy contacts', origin: 'auto',
    upsert_nodes: [['alice', '人物', 'Alice'], ['project', '项目', 'Apollo'], ['other', 'person', 'Ali']].map(([id, category, label]) => ({
      id: 'entities:' + id, type: 'entities', category, label, brief: 'private contact', source_ids: [],
      facets: [{ facet_id: 'detail', content: 'private detail', privacy: 'private' }],
    })),
  })
  assert.equal(seed.status, 200)
  const reply = async (recipientCandidates, isGroup = false) => (await f.call('POST', '/v2/compose/context',
    { mode: 'reply', isGroup, recipientCandidates, text: 'Alice' })).body
  const person = await reply(['Alice'])
  assert.equal(person.recipientStatus, 'resolved')
  assert.equal(person.recipient.id, 'entities:alice')
  assert.deepEqual(person.memories, [])
  assert.equal((await reply(['Alice'], true)).recipientStatus, 'unresolved')
  assert.equal((await reply(['Apollo'])).recipientStatus, 'unresolved')
  assert.equal((await reply(['Ali', 'Alice'])).recipientStatus, 'ambiguous')
})

test('migrated contacts inherit explicit group shares but cannot act as sharing circles', async t => {
  const f = await createServiceFixture(t)
  const seed = await f.call('POST', '/v2/memory/edit', {
    reason: 'legacy membership boundaries', origin: 'verified',
    upsert_nodes: [
      { id: 'entities:alice', type: 'entities', category: '人物', label: 'Alice', content: 'Alice', privacy: 'private', source_ids: [] },
      { id: 'entities:bob', type: 'entities', category: 'Person', label: 'Bob', content: 'Bob', privacy: 'private', source_ids: [] },
      { id: 'group:team', type: 'group', label: 'Team', content: 'Team', privacy: 'private', source_ids: [] },
      { id: 'person:self', type: 'person', label: 'Me', facets: [
        { facet_id: 'team', content: 'team update', privacy: 'shared', share_with: ['group:team'], sharing_basis: 'team meeting', source_ids: [] },
        { facet_id: 'bob', content: 'direct message', privacy: 'shared', share_with: ['entities:bob'], sharing_basis: 'one to one', source_ids: [] },
      ] },
    ],
    upsert_relations: ['group:team', 'entities:bob'].map(target => ({
      id: 'r:' + target, source: 'entities:alice', target, type: 'member_of', circle_member: true,
      content: '', privacy: 'public', sharing_basis: 'fixture', source_ids: [],
    })),
  })
  assert.equal(seed.status, 200)
  const view = await f.call('POST', '/v2/memory/read', {
    action: 'get', id: 'person:self', level: 2, audience: { mode: 'shared_with', recipient_ids: ['entities:alice'] },
  })
  assert.equal(view.status, 200)
  assert.deepEqual(view.body.facets.map(x => x.facet_id), ['team'])
})

test('summary catalogue reads bounded metadata pages in the same order as the PC panel', async t => {
  const f = await createServiceFixture(t)
  const route = '/v1/memory-entries?view=summary'
  assert.deepEqual((await f.call('GET', route)).body.items, [])
  const edit = await f.call('POST', '/v2/memory/edit', {
    origin: 'user_curated', reason: 'panel entries',
    upsert_nodes: Array.from({ length: 12 }, (_, i) => ({
      id: 'project:item' + i, type: 'project', label: 'Project ' + i,
      content: 'body ' + i, privacy: 'private',
    })),
  })
  assert.equal(edit.status, 200, JSON.stringify(edit.body))
  const first = (await f.call('GET', route)).body
  const rest = (await f.call('GET', route + '&offset=8&limit=25')).body
  const full = (await f.call('GET', '/v1/memory-entries')).body
  assert.equal(first.view, 'summary')
  assert.equal(first.items.length, 8)
  assert.equal(first.total, 12)
  assert.equal(rest.items.length, 4)
  assert.deepEqual([...first.items, ...rest.items], full.items.map(({ key, title, type }) => ({ key, title, type })))
  assert.equal((await f.call('GET', route + '&limit=31')).status, 400)
  assert.equal((await f.call('GET', route + '&offset=-1')).status, 400)
})

test('directory reads return direct children, descendant counts and per-directory cursors', async t => {
  const f = await createServiceFixture(t)
  const root = 'viking://user/default/memories'
  const route = '/v1/memory-entries?view=children'
  const names = ['work/计划_100%/item.md', 'work/a.md', 'work/b.md', 'workflow/c.md', 'notes.md']
  const edit = await f.call('POST', '/v2/memory/edit', {
    origin: 'user_curated', reason: 'nested catalogue',
    upsert_nodes: names.map((name, i) => ({
      id: 'item:' + i, uri: root + '/' + name, type: 'project', label: 'Title ' + i,
      content: 'body ' + i, privacy: 'private',
    })),
  })
  assert.equal(edit.status, 200, JSON.stringify(edit.body))
  const first = (await f.call('GET', route)).body
  assert.equal(first.count, 5)
  assert.deepEqual(first.items, [
    {key: root + '/work', title: 'work', isFolder: true, count: 3},
    {key: root + '/workflow', title: 'workflow', isFolder: true, count: 1,
      singleChild: {key:root + '/workflow/c.md', title:'Title 3'}},
    {key: root + '/notes.md', title: 'Title 4'},
  ])
  const work = route + '&parent=' + encodeURIComponent(first.items[0].key) + '&limit=2'
  const page = (await f.call('GET', work)).body
  assert.equal(page.nextOffset, 2)
  assert.equal(page.count, 3)
  assert.equal(page.items[0].title, '计划_100%')
  assert.deepEqual(page.items[0].singleChild, {key:root + '/' + names[0], title:'Title 0'})
  assert.equal(page.items[1].title, 'Title 1')
  const second = (await f.call('GET', work + '&offset=2')).body
  assert.equal(second.nextOffset, null)
  assert.deepEqual(second.items, [{key: root + '/work/b.md', title: 'Title 2'}])
  const nested = (await f.call('GET', route + '&parent=' + encodeURIComponent(page.items[0].key))).body
  assert.deepEqual(nested.items, [{key: root + '/' + names[0], title: 'Title 0'}])
  assert.equal((await f.call('GET', route + '&parent=viking://user/other/memories')).status, 400)
  await f.call('POST', '/v2/memory/edit', {
    origin:'user_curated', reason:'deeper tree', upsert_nodes:[
      {id:'item:extra',uri:root+'/extra/nested/note.md',type:'project',label:'Nested',content:'body',privacy:'private'},
    ],
  })
  assert.deepEqual((await f.call('GET',route)).body.items[0],
    {key:root+'/extra',title:'extra',isFolder:true,count:1})
})
