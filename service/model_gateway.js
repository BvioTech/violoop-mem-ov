// Private OpenAI-compatible transport for the native OpenViking process.
// Ordinary BGE stays local; tagged legacy migration may use a separate transport.
const { requestAbort } = require('./request_abort')
const http = require('http')
const crypto = require('crypto')
const { gatewayTiming } = require('./migration_timing')
const { createEmbeddingQueue } = require('./embedding_queue')

function authorized(req, token) {
  const actual = Buffer.from(req.headers.authorization || '')
  const expected = Buffer.from(`Bearer ${token}`)
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected)
}
function json(res, status, value) {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(value))
}
async function readBody(req, max = 2 * 1024 * 1024) {
  const chunks = []; let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > max) throw Object.assign(new Error('request too large'), { status: 413 })
    chunks.push(chunk)
  }
  try { return JSON.parse(Buffer.concat(chunks)) } catch {
    throw Object.assign(new Error('invalid JSON'), { status: 400 })
  }
}
async function startModelGateway({ embedder, acquireEmbedder = () => ({ embedder, release() {} }),
  migrationEmbedder = null, token, deviceUrl, port = 0, timingDir, queryConcurrency = 4, queryTimeoutMs = 2000 }) {
  const device = new URL(deviceUrl)
  if (device.protocol !== 'http:' || device.hostname !== '127.0.0.1' || device.username || device.password) {
    throw new Error('device model URL must use HTTP on 127.0.0.1 without credentials')
  }
  let paused = false
  let activeQueries = 0
  let active = 0
  const queues = { local: createEmbeddingQueue(), remote: createEmbeddingQueue() }
  const socketLeases = new Map()
  const server = http.createServer(async (req, res) => {
    if (!authorized(req, token)) return json(res, 403, { error: { message: 'forbidden' } })
    if (paused) return json(res, 503, { error: { message: 'Memory background is paused' } })
    active++
    const abort = requestAbort(req, res)
    let finished = false
    const done = () => { if (!finished) { finished = true; active--; abort.dispose() } }
    res.once('finish', done); res.once('close', done)
    try {
      if (req.method !== 'POST') return json(res, 404, { error: { message: 'not found' } })
      const body = await readBody(req)
      const timing = gatewayTiming(req, timingDir)
      if (req.url === '/v1/embeddings') {
        const inputs = typeof body?.input === 'string' ? [body.input] : body?.input
        const remote = Boolean(migrationEmbedder && req.headers['x-violoop-legacy-migration'] === '1')
        const backend = remote ? 'remote' : 'local'
        const lease = req.headers['x-violoop-embedding-lease']
        const pinned = socketLeases.get(lease)
        if (lease !== undefined && (!pinned || remote)) {
          throw Object.assign(Error('embedding lease expired'), { status: 503 })
        }
        const acquired = remote ? null : acquireEmbedder(pinned)
        const selectedEmbedder = remote ? migrationEmbedder : acquired.embedder
        const edge = selectedEmbedder.backend === 'edge-llm'
        const truncate = body?.truncate !== false
        const queue = queues[backend]
        const query = body?.input_type === 'query'
        const measured = { queueMs: 0, computeMs: 0 }
        const started = Date.now(), requestId = crypto.randomUUID()
        let status = 'ok'
        const data = []
        const inputCount = Array.isArray(inputs) ? inputs.length : 0
        let inputChars = 0
        try {
          if (body?.model !== 'bge-m3' || !inputCount || inputCount > 100
            || inputs.some(s => typeof s !== 'string' || !s.length) || body.encoding_format === 'base64'
            || (body.dimensions && body.dimensions !== 1024)) {
            throw Object.assign(new Error('requires bge-m3, text input and 1024 float dimensions'), { status: 400 })
          }
          inputChars = inputs.reduce((n, text) => n + text.length, 0)
          const queueDone = timing?.stage('bge.gateway_queue', { purpose: timing.purpose, inputCount: inputs.length, backend })
          const result = { object: 'list', model: 'bge-m3', data }
          const step = async () => {
            if (!data.length) queueDone?.()
            const input = inputs[data.length]
            if (res.destroyed) throw Object.assign(new Error('request cancelled'), { status: 499 })
            const done = timing?.stage('bge.compute', { purpose: timing.purpose, inputChars: input.length, backend })
            let vector
            const options = { signal: abort.signal, truncate, ...(edge && query ? { timeoutMs: queryTimeoutMs } : {}) }
            try {
              vector = edge && !query ? await selectedEmbedder.embedDocument(input, options)
                : await selectedEmbedder.embedQuery(input, options)
            } catch (err) { done?.('error'); throw err }
            done?.(vector ? 'ok' : 'unavailable')
            if (!vector || vector.length !== 1024 || !Array.from(vector).every(Number.isFinite)) {
              throw Object.assign(new Error('BGE embedding unavailable'), { status: 503 })
            }
            const item = { object: 'embedding', index: data.length, embedding: Array.from(vector) }
            if (vector.truncated !== undefined) {
              item.truncated = vector.truncated
              result.truncated = Boolean(result.truncated || vector.truncated)
            }
            if (vector.revision != null) {
              if (result.revision != null && result.revision !== vector.revision) throw Error('Edge revision changed during batch')
              result.revision = vector.revision
            }
            if (vector.usage) {
              result.usage ??= { prompt_tokens: 0, total_tokens: 0 }
              for (const key of Object.keys(result.usage)) result.usage[key] += vector.usage[key] || 0
            }
            data.push(item)
            return { done: data.length === inputs.length, result }
          }
          if (edge && query) {
            if (activeQueries >= queryConcurrency) throw Object.assign(Error('embedding queries full'), { status: 429 })
            activeQueries++
            const computeStart = Date.now()
            try {
              while (data.length < inputs.length) await step()
            } finally {
              measured.computeMs = Date.now() - computeStart
              activeQueries--
            }
          } else {
            await queue.run(step, { query, signal: abort.signal, timing: measured })
          }
          if (!res.destroyed) return json(res, 200, result)
        } catch (error) {
          status = error.status || 503; throw error
        }
        finally {
          acquired?.release()
          console.info('[bge.request]', JSON.stringify({ requestId, backend, purpose: query ? 'query' : 'document',
            inputCount, inputChars, embeddingChars: inputChars,
            ...measured, elapsedMs: Date.now() - started, status }))
        }
        return
      }
      if (req.url === '/v1/chat/completions') {
        // Only the native migration provider emits this system-instruction
        // marker. User/source text cannot opt other requests into this route.
        if (body.messages?.some(m => m.role === 'system' && typeof m.content === 'string'
          && m.content.includes('[VIOLOOP_LEGACY_MIGRATION_V1]'))) {
          body.violoop_legacy_migration = true
        }
        // http.request deliberately avoids device's global cloud proxy dispatcher.
        const payload = Buffer.from(JSON.stringify(body))
        const llmDone = timing?.stage('llm.request', { purpose: timing.purpose,
          inputChars: (body.messages || []).reduce((n, m) => n + (typeof m.content === 'string' ? m.content.length : 0), 0) })
        let llmSettled = false
        const finishLlm = (status, fields = {}) => { if (!llmSettled) { llmSettled = true; llmDone?.(status, fields) } }
        const forward = http.request(device, { method: 'POST', headers: {
          authorization: `Bearer ${token}`, 'content-type': 'application/json', 'content-length': payload.length,
          ...Object.fromEntries(['x-violoop-timing-task', 'x-violoop-timing-run'].filter(k =>
            typeof req.headers[k] === 'string' && /^[\w-]{1,128}$/.test(req.headers[k])).map(k => [k, req.headers[k]])),
        } }, upstream => {
          if (timing) {
            const responseChunks = []; let responseBytes = 0
            upstream.on('data', chunk => { responseBytes += chunk.length; if (responseBytes <= 2 * 1024 * 1024) responseChunks.push(chunk) })
            upstream.on('end', () => {
              let metadata = {}
              if (responseBytes <= 2 * 1024 * 1024) try {
                const result = JSON.parse(Buffer.concat(responseChunks))
                const info = require('./model_error').modelError(result.error || {})
                metadata = { model: result.model || info.model, usage: result.usage, finishReason: result.choices?.[0]?.finish_reason,
                  ...(result.error ? { error: info } : {}), ...(result.violoop ? { requestId: result.violoop.request_id } : {}) }
              } catch { /* Timing never changes the response. */ }
              finishLlm(upstream.statusCode === 200 ? 'ok' : 'error', { httpStatus: upstream.statusCode, ...metadata })
            })
            upstream.on('error', () => finishLlm('error'))
          }
          const requestId = upstream.headers['x-request-id']
          res.writeHead(upstream.statusCode, { 'content-type': 'application/json',
            ...(typeof requestId === 'string' && /^[\w-]{1,128}$/.test(requestId) ? { 'x-request-id': requestId } : {}) })
          upstream.pipe(res)
        })
        forward.setTimeout(180000, () => forward.destroy(new Error('device model request timed out')))
        forward.on('error', () => {
          finishLlm('error')
          if (!res.headersSent && !res.destroyed) json(res, 503, { error: { message: 'device model gateway unavailable' } })
          else res.destroy()
        })
        res.on('close', () => { if (!res.writableFinished) { finishLlm('cancelled'); forward.destroy() } })
        forward.end(payload)
        return
      }
      return json(res, 404, { error: { message: 'not found' } })
    } catch (err) {
      if (!res.destroyed) json(res, err.status || 503, {
        error: { message: err.message, ...(err.code ? { code: err.code } : {}) },
      })
    }
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', () => { server.removeListener('error', reject); resolve() })
  })
  return { server, setPaused(value) { paused = value },
    pinEmbedder(embedder) {
      const id = crypto.randomUUID()
      socketLeases.set(id, embedder)
      return { id, release: () => socketLeases.delete(id) }
    },
    async drain() {
    while (active || activeQueries || queues.local.pending || queues.remote.pending) await new Promise(resolve => setTimeout(resolve, 10))
  }, url: `http://127.0.0.1:${server.address().port}/v1` }
}
module.exports = { startModelGateway, authorized, readBody }
