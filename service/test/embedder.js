const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const http = require('node:http')
const os = require('node:os')
const path = require('node:path')
const { once } = require('node:events')
const { spawn } = require('node:child_process')
const readline = require('node:readline')
const { setTimeout: delay } = require('node:timers/promises')
const { registerHooks } = require('node:module')
const { loadConfig } = require('../config')
const { Embedder } = require('../embedder')
const { EmbeddingSelection } = require('../embedding_selection')
const { startModelGateway } = require('../model_gateway')
const { createEmbeddingApi } = require('../embedding_api')

async function listen(t, handler) {
  const server = http.createServer(handler)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)) })
  return 'http://127.0.0.1:' + server.address().port
}

const health = { embedding: { ready: true, dimensions: 1024, revision: 'edge-v1', max_tokens: 512, max_input_chars: 800 } }

test('automatic VLA11 routing keeps local memory until RKNN produces a usable vector', async t => {
  let hardwareReady = false
  let sample = null
  let localLoads = 0
  let localSuspends = 0
  const primary = { ensureLoaded: async () => hardwareReady, embedDocument: async () => sample }
  const local = {
    resume: async () => {}, ensureLoaded: async () => { localLoads++; return true },
    suspend: async () => { localSuspends++ },
  }
  const config = loadConfig([], { VIOLOOP_BOARD_PROFILE: 'VLA11' }).embedding
  assert.equal(config.useLocalUntilReady, true)
  assert.equal(loadConfig([], {
    VIOLOOP_BOARD_PROFILE: 'VLA11', VIOLOOP_MEM_EMBED_BACKEND: 'edge-llm',
  }).embedding.useLocalUntilReady, false)
  const selection = new EmbeddingSelection(config, { primary, local })
  t.after(() => selection.suspend())
  await selection.resume()
  assert.equal(await selection.refresh(), true)
  assert.equal(selection.active, local)
  assert.equal(localLoads, 1)

  hardwareReady = true
  await selection.refresh()
  assert.equal(selection.active, local)
  const batch = selection.acquire()
  sample = new Float32Array(1024).fill(1)
  await selection.refresh()
  assert.equal(selection.active, primary)
  assert.equal(batch.embedder, local)
  assert.equal(selection.acquire().embedder, primary)
  assert.equal(localSuspends, 0)
  batch.release()
  assert.equal(selection.active, primary)
  assert.equal(localSuspends, 1)

  hardwareReady = false
  assert.equal(await selection.refresh(), true)
  assert.equal(selection.active, local)
})

test('a CPU request during the first hardware probe is drained and cleaned up', async t => {
  let suspends = 0
  const primary = {
    ensureLoaded: async () => true,
    embedDocument: async () => new Float32Array(1024).fill(1),
  }
  const local = { resume: async () => {}, suspend: async () => { suspends++ } }
  const selection = new EmbeddingSelection({ useLocalUntilReady: true }, { primary, local })
  await selection.resume()
  t.after(() => selection.suspend())
  const batch = selection.acquire()
  await selection.refresh()
  assert.equal(selection.active, primary)
  assert.equal(suspends, 0)
  batch.release()
  assert.equal(selection.active, primary)
  assert.equal(suspends, 1)
})
const embedding = { data: [{ embedding: Array(1024).fill(0.25) }], revision: 'edge-v1', truncated: true,
  usage: { prompt_tokens: 8, total_tokens: 8 } }

test('Edge configuration defaults, inference, precedence and URL validation', () => {
  const config = env => loadConfig([], env).embedding
  assert.equal(config({}).backend, 'local')
  assert.equal(config({ VIOLOOP_MEM_EMBED_BACKEND: 'edge-llm' }).edgeUrl, 'http://127.0.0.1:8000')
  assert.equal(config({ VIOLOOP_MEM_EMBED_URL: 'http://localhost:9000' }).backend, 'edge-llm')
  assert.equal(config({ VIOLOOP_MEM_EMBED_BACKEND: 'local', VIOLOOP_MEM_EMBED_URL: 'http://localhost' }).backend, 'local')
  for (const url of ['file:///etc', 'https://key@localhost', 'https://localhost/?key=x', 'https://localhost/#x'])
    assert.throws(() => config({ VIOLOOP_MEM_EMBED_URL: url }))
})

test('only VLA11 defaults to Edge and explicit backend settings take precedence', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'embed-config-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'qmd.yaml')
  const backend = env => loadConfig(['--config', file], env).embedding.backend
  const vla11 = { VIOLOOP_BOARD_PROFILE: 'VLA11' }
  fs.writeFileSync(file, '')
  assert.equal(backend(vla11), 'edge-llm')
  assert.equal(backend({ VIOLOOP_BOARD_PROFILE: ' VLA11 ' }), 'edge-llm')
  assert.equal(backend({ VIOLOOP_BOARD_PROFILE: ' "VLA11" ' }), 'edge-llm')
  assert.equal(backend({ VIOLOOP_BOARD_PROFILE: "'VLA11'" }), 'edge-llm')
  assert.equal(backend({ VIOLOOP_BOARD_PROFILE: 'VLA10' }), 'local')
  assert.equal(backend({}), 'local')
  assert.equal(backend({ ...vla11, VIOLOOP_MEM_EMBED_BACKEND: 'local' }), 'local')

  fs.writeFileSync(file, 'embedding:\n  backend: local\n')
  assert.equal(backend(vla11), 'local')
  assert.equal(backend({ VIOLOOP_BOARD_PROFILE: ' "VLA11" ', VIOLOOP_MEM_EMBED_URL: 'http://localhost' }), 'local')
  assert.equal(backend({ ...vla11, VIOLOOP_MEM_EMBED_BACKEND: 'edge-llm' }), 'edge-llm')
})

test('postinst removes the legacy backend drop-in and leaves backend selection to config', () => {
  const postinst = fs.readFileSync(path.join(__dirname, '../../scripts/deb/postinst.sh'), 'utf8')
  assert.match(postinst, /^\s*rm -f \/etc\/systemd\/system\/\$UNIT\.d\/15-embed-backend\.conf$/m)
  assert.doesNotMatch(postinst, /VIOLOOP_MEM_EMBED_BACKEND=/)
})

test('Edge probes recover after cooldown and never enter native loading', async t => {
  const embedder = new Embedder({ backend: 'edge-llm', edgeApiKey: 'secret', backoffMs: [20] })
  const native = t.mock.method(embedder, '_load', () => assert.fail('native load'))
  const hook = registerHooks({ resolve(specifier, context, next) {
    assert.notEqual(specifier, 'node-llama-cpp')
    return next(specifier, context)
  } })
  t.after(() => hook.deregister())
  let probes = 0, healthy = false, accepting = false
  t.mock.method(global, 'fetch', async (url, options) => {
    assert.equal(options.headers.Authorization, 'Bearer secret')
    if (url.endsWith('/health')) {
      probes++
      return Response.json(healthy ? health : { embedding: { ready: false } })
    }
    if (!accepting) return new Response(null, { status: 503 })
    assert.equal(JSON.parse(options.body).input, '原文')
    return Response.json(embedding)
  })
  assert.equal(await embedder.embedQuery('原文'), null)
  healthy = true
  assert.equal(await embedder.ensureLoaded(), false)
  assert.equal(probes, 1)
  await new Promise(resolve => setTimeout(resolve, 25))
  await assert.rejects(embedder.embedDocument('原文'), { status: 503 })
  assert.equal(embedder.state, 'unavailable')
  accepting = true
  await new Promise(resolve => setTimeout(resolve, 25))
  assert.equal((await embedder.embedQuery('原文')).length, 1024)
  assert.equal(embedder.state, 'ready')
  assert.equal(probes, 3)
  assert.equal(native.mock.callCount(), 0)
})

test('Edge query deadline cancels slow inference without marking the backend down', async t => {
  const embedder = new Embedder({ backend: 'edge-llm' })
  const timeouts = t.mock.method(AbortSignal, 'timeout')
  t.mock.method(global, 'fetch', async (url, { signal, headers }) => {
    if (url.endsWith('/health')) return Response.json(health)
    assert.equal(headers['X-Preempt'], '1')
    await once(signal, 'abort')
    throw signal.reason
  })
  const keepAlive = setInterval(() => {}, 5000)
  t.after(() => clearInterval(keepAlive))
  await assert.rejects(embedder.embedQuery('slow'), { name: 'TimeoutError' })
  assert.deepEqual(timeouts.mock.calls.map(call => call.arguments[0]), [2000, 2000])
  assert.equal(embedder.state, 'ready')
  assert.equal(embedder._active, 0)
})

test('Edge gateway bypasses blocked documents and propagates disconnects and socket profile', { timeout: 5000 }, async t => {
  const entered = Promise.withResolvers(), closed = Promise.withResolvers()
  const requests = []
  const edgeUrl = await listen(t, async (req, res) => {
    if (req.url === '/health') return res.end(JSON.stringify(health))
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks))
    requests.push({ body, headers: req.headers })
    if (body.input === 'blocked') {
      res.once('close', closed.resolve)
      entered.resolve()
    } else res.end(JSON.stringify(embedding))
  })
  const embedder = new Embedder({ backend: 'edge-llm', edgeUrl, edgeApiKey: 'edge-secret' })
  const gateway = await startModelGateway({ embedder, token: 'bridge', deviceUrl: 'http://127.0.0.1' })
  t.after(() => { gateway.server.closeAllConnections(); return new Promise(resolve => gateway.server.close(resolve)) })
  const api = await listen(t, createEmbeddingApi({ embedder, gatewayUrl: gateway.url, token: 'bridge' }))
  const profile = await (await fetch(api)).json()
  assert.equal(profile.revision, 'edge-v1')
  assert.equal(profile.maxTokens, 512)
  assert.equal(profile.maxInputChars, 800)
  const post = (input, input_type, signal) => fetch(gateway.url + '/embeddings', { method: 'POST',
    signal, headers: { Authorization: 'Bearer bridge' }, body: JSON.stringify({ model: 'bge-m3', input, input_type }) })
  const controller = new AbortController()
  const document = post('blocked', 'document', controller.signal)
  await entered.promise
  const queued = post('next', 'document')
  const query = await (await post('query 原文', 'query', AbortSignal.timeout(1000))).json()
  assert.equal(query.revision, 'edge-v1')
  assert.equal(query.truncated, true)
  assert.deepEqual(query.usage, embedding.usage)
  assert.deepEqual(requests.map(r => r.body.input), ['blocked', 'query 原文'])
  assert.equal(requests[0].headers['x-preempt'], undefined)
  assert.equal(requests[1].headers['x-preempt'], '1')
  assert.equal(requests[1].headers.authorization, 'Bearer edge-secret')
  controller.abort()
  await assert.rejects(document, { name: 'AbortError' })
  await closed.promise
  assert.equal((await queued).status, 200)
  const input = '长'.repeat(4000)
  const encoded = await fetch(api, { method: 'POST', body: JSON.stringify({ version: 1, model: 'bge-m3', revision: profile.revision, input: [input] }) })
  assert.equal(encoded.status, 200)
  assert.equal(requests.at(-1).body.truncate, true)
  assert.equal(requests.at(-1).body.input, input)
  await gateway.drain()
  assert.equal(embedder._active, 0)
})

test('disconnecting from Uvicorn cancels Edge inference and removes queued Python queries', { timeout: 60000 }, async t => {
  const requests = new Map()
  const received = []
  const edgeUrl = await listen(t, async (req, res) => {
    if (req.url === '/health') return res.end(JSON.stringify(health))
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const { input } = JSON.parse(Buffer.concat(chunks))
    received.push(input)
    const record = { method: req.method, path: req.url, preempt: req.headers['x-preempt'], res, aborted: false }
    requests.set(input, record)
    res.once('close', () => { record.aborted = !res.writableFinished })
    if (input.startsWith('follow-up')) res.end(JSON.stringify(embedding))
  })
  const token = 'bridge'
  // Keep the inference deadline well beyond the disconnect assertions.
  const gateway = await startModelGateway({ token, embedder: new Embedder({ backend: 'edge-llm', edgeUrl }),
    deviceUrl: 'http://127.0.0.1', queryTimeoutMs: 30000 })
  t.after(() => { gateway.server.closeAllConnections(); return new Promise(resolve => gateway.server.close(resolve)) })

  const engine = path.resolve(__dirname, '../../engine')
  const child = spawn(loadConfig().openviking.python, [path.join(engine, 'tests/server/search_embedding_server.py'), gateway.url, token], {
    env: { ...process.env, PYTHONPATH: engine, NO_PROXY: '127.0.0.1', no_proxy: '127.0.0.1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const stopped = once(child, 'close')
  t.after(async () => {
    // A Windows venv launcher leaves its child interpreter holding the pipes.
    if (process.platform === 'win32' && child.exitCode === null && child.pid) {
      require('node:child_process').spawnSync('taskkill.exe', ['/T', '/F', '/PID', String(child.pid)], { windowsHide: true })
    } else child.kill()
    await stopped
  })
  const ready = Promise.withResolvers()
  const lines = readline.createInterface({ input: child.stdout })
  lines.on('line', line => { if (line.startsWith('READY ')) ready.resolve(line.slice(6)) })
  let stderr = ''
  child.stderr.on('data', chunk => { stderr += chunk })
  stopped.then(([code]) => ready.reject(Error('Uvicorn exited (' + code + '): ' + stderr)), ready.reject)
  const url = await ready.promise

  async function waitFor(description, condition) {
    const deadline = Date.now() + 3000
    while (!await condition()) {
      assert.ok(Date.now() < deadline, description)
      await delay(10)
    }
  }
  function query(route, input) {
    const controller = new AbortController()
    t.after(() => controller.abort())
    const response = fetch(url + '/api/v1/search/' + route, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: input }), signal: controller.signal,
    })
    return { controller, response }
  }
  async function slots(available, waiting) {
    const state = await (await fetch(url + '/test/query-slots')).json()
    return state.available === available && state.waiting === waiting
  }
  async function checkSuccess(response) {
    const result = await response
    assert.equal(result.status, 200)
    assert.equal((await result.json()).result.dimensions, 1024)
  }
  async function checkEdge(input) {
    await waitFor('Edge should receive ' + input, () => requests.has(input))
    const { method, path, preempt } = requests.get(input)
    assert.deepEqual([method, path, preempt], ['POST', '/v1/embeddings', '1'])
  }

  for (const route of ['find', 'search']) {
    const active = query(route, route)
    const aborted = assert.rejects(active.response, { name: 'AbortError' })
    await checkEdge(route)
    active.controller.abort()
    await aborted
    await waitFor('Edge should see the socket close during inference', () => requests.get(route).aborted)
    await checkSuccess(query(route, 'follow-up-' + route).response)
  }

  const first = query('find', 'first'), second = query('search', 'second')
  await Promise.all([checkEdge('first'), checkEdge('second')])
  const queued = query('search', 'queued')
  const aborted = assert.rejects(queued.response, { name: 'AbortError' })
  await waitFor('Python should queue the third query', () => slots(0, 1))
  queued.controller.abort()
  await aborted
  await waitFor('Python should remove the waiter before releasing either slot', () => slots(0, 0))
  requests.get('first').res.end(JSON.stringify(embedding))
  requests.get('second').res.end(JSON.stringify(embedding))
  await Promise.all([checkSuccess(first.response), checkSuccess(second.response)])
  await waitFor('both Python slots should be free', () => slots(2, 0))
  assert.deepEqual(received.sort(), ['find', 'first', 'follow-up-find', 'follow-up-search', 'search', 'second'])
})

test('gateway pause and drain include disconnected direct queries until inference settles', { timeout: 3000 }, async t => {
  const entered = Promise.withResolvers(), aborted = Promise.withResolvers(), release = Promise.withResolvers()
  const embedder = { backend: 'edge-llm', async embedQuery(text, { signal, timeoutMs }) {
    assert.equal(timeoutMs, 2000)
    signal.addEventListener('abort', aborted.resolve, { once: true })
    entered.resolve()
    await release.promise
    signal.throwIfAborted()
  } }
  const gateway = await startModelGateway({ embedder, token: 'test', deviceUrl: 'http://127.0.0.1', queryConcurrency: 1 })
  t.after(() => { release.resolve(); gateway.server.closeAllConnections(); return new Promise(resolve => gateway.server.close(resolve)) })
  const post = signal => fetch(gateway.url + '/embeddings', { method: 'POST', signal,
    headers: { Authorization: 'Bearer test' }, body: JSON.stringify({ model: 'bge-m3', input_type: 'query', input: 'q' }) })
  const controller = new AbortController()
  const active = post(controller.signal)
  await entered.promise
  assert.equal((await post()).status, 429)
  gateway.setPaused(true)
  assert.equal((await post()).status, 503)
  controller.abort()
  await assert.rejects(active, { name: 'AbortError' })
  await aborted.promise
  let drained = false
  const drain = gateway.drain().then(() => { drained = true })
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(drained, false)
  release.resolve()
  await drain
})

test('managed health contains probe errors and readiness retries a late Edge without a query', async t => {
  const { start } = require('../server')
  let probes = 0, ready = false
  const url = await listen(t, (req, res) => {
    if (req.url === '/ready') return res.end(JSON.stringify({ status: 'ready' }))
    assert.equal(req.url, '/health')
    probes++
    res.end(JSON.stringify({ embedding: { ready, dimensions: 1024 } }))
  })
  const embedder = new Embedder({ backend: 'edge-llm', edgeUrl: url, backoffMs: [3000] })
  const runtime = { embedder, status: () => ({ pid: 1234 }), createEmbeddingApi() {}, stop() {},
    async embeddingHealth() { throw Error('probe failed') } }
  t.mock.method(require('../openviking_runtime'), 'startRuntime', async () => runtime)
  t.mock.method(require('../language_sync').LanguageSync.prototype, 'start', () => {})
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'edge-ready-'))
  const config = loadConfig(['--socket', (process.platform === 'win32' ? `\\\\.\\pipe\\memov-embedder-${process.pid}-${path.basename(dir)}` : path.join(dir, 'mem.sock')), '--data-dir', dir], {
    OPENVIKING_MODE: 'managed',
    OPENVIKING_URL: url,
  })
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const service = await start(config)
  t.after(() => service.shutdown())
  t.mock.method(service.language, 'status', () => ({ ready: true }))

  const get = route => new Promise((resolve, reject) => {
    http.get({ socketPath: config.socket, path: route, agent: false }, async res => {
      try {
        const chunks = []
        for await (const chunk of res) chunks.push(chunk)
        resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks)) })
      } catch (error) { reject(error) }
    }).on('error', reject)
  })
  assert.deepEqual(await get('/health'), { status: 503, body: { embedding: { state: 'unavailable', ready: false } } })
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  assert.equal((await get('/readyz')).status, 503)
  ready = true
  now += 2999
  assert.equal((await get('/readyz')).status, 503)
  assert.equal(probes, 1)
  now++
  assert.equal((await get('/readyz')).status, 200)
  assert.equal((await get('/readyz')).status, 200)
  assert.equal(probes, 2)
})
