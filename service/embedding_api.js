// Pure local embedding access over the existing permission-protected socket.
// Reuses the managed gateway's queue; never touches memory storage or migration.
const http = require('http')
const fs = require('fs')
const crypto = require('crypto')
const { readBody } = require('./model_gateway')
const { requestAbort } = require('./request_abort')
const { identity } = require('./model_file_identity')

function createEmbeddingApi({ embedder, acquireEmbedder = () => ({ embedder, release() {} }),
  gatewayUrl, token, pinEmbedder, encode: customEncode, run = task => task() }) {
  let fingerprint = null
  async function describe(embedder) {
    const edge = embedder.backend === 'edge-llm'
    if (edge) await embedder.ensureLoaded()
    const status = embedder.status()
    if (status.state !== 'ready' || status.dim !== 1024 || (!edge && !embedder.modelPath) || embedder.profile?.id !== 'bge-m3')
      throw Object.assign(Error('local_embedding_unavailable'), { status: 503 })
    if (edge) return { version: 1, model: 'bge-m3', dimensions: status.dim, inputFormat: 'plain-v1',
      revision: embedder.revision, maxBatch: 16, maxTokens: embedder.maxTokens, maxInputChars: embedder.maxInputChars }
    const stat = await fs.promises.stat(embedder.modelPath)
    const key = identity(stat)
    if (key !== embedder.modelFileIdentity) throw Object.assign(Error('loaded_embedding_weights_changed'), { status: 503 })
    if (fingerprint?.key !== key) {
      const promise = (async () => {
        const hash = crypto.createHash('sha256')
        for await (const bytes of fs.createReadStream(embedder.modelPath)) hash.update(bytes)
        if (identity(await fs.promises.stat(embedder.modelPath)) !== key) throw Error('embedding_file_changed_during_hash')
        return hash.digest('hex')
      })()
      fingerprint = { key, promise }
      promise.catch(() => { if (fingerprint?.promise === promise) fingerprint = null })
    }
    return { version: 1, model: 'bge-m3', dimensions: 1024, inputFormat: 'plain-v1',
      revision: await fingerprint.promise, maxBatch: 16, maxInputChars: 4000 }
  }
  function encode(input, signal, truncate, lease) {
    return new Promise((resolve, reject) => {
      const payload = Buffer.from(JSON.stringify({
        model: 'bge-m3', input, input_type: 'document', encoding_format: 'float', truncate,
      }))
      const request = http.request(gatewayUrl + '/embeddings', { method: 'POST', signal,
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'content-length': payload.length,
          ...(lease ? { 'x-violoop-embedding-lease': lease } : {}) } }, response => {
        const chunks = []; let size = 0
        response.on('data', chunk => {
          size += chunk.length
          if (size > 4 * 1024 * 1024) request.destroy(Error('embedding_response_too_large'))
          else chunks.push(chunk)
        })
        response.on('error', reject)
        response.on('end', () => {
          const status = response.statusCode
          let body
          try { body = JSON.parse(Buffer.concat(chunks)) } catch { /* Use the status if the body is invalid. */ }
          if (status === 200) {
            if (body) return resolve(body)
            return reject(Error('invalid_embedding_response'))
          }
          const detail = status === 400 || status === 413 ? body?.error : null
          reject(Object.assign(Error(detail?.message || 'local_embedding_failed'), { status, code: detail?.code }))
        })
      })
      request.on('error', reject)
      request.end(payload)
    })
  }
  return async function handle(req, res) {
    const { embedder, release } = acquireEmbedder()
    const edge = embedder.backend === 'edge-llm'
    const reply = (status, value) => { if (!res.destroyed) { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)) } }
    const abort = requestAbort(req, res)
    const timeout = AbortSignal.timeout(edge ? embedder.documentTimeoutMs ?? 120000 : 60000)
    const signal = AbortSignal.any([abort.signal, timeout])
    let pinned
    try {
      if (req.method === 'GET') return reply(200, await describe(embedder))
      if (req.method !== 'POST') return reply(405, { error: 'method_not_allowed' })
      const body = await readBody(req, 300000)
      const profile = await describe(embedder)
      const truncate = edge && body?.truncate !== false
      if ((edge && body?.truncate !== undefined && typeof body.truncate !== 'boolean') || body?.version !== 1 || body.revision !== profile.revision || body.model !== profile.model ||
          !Array.isArray(body.input) || !body.input.length || body.input.length > profile.maxBatch ||
          body.input.some(text => typeof text !== 'string' || !text.trim() || (!truncate && text.length > profile.maxInputChars)))
        return reply(400, { error: 'invalid_embedding_request_or_revision' })
      pinned = pinEmbedder?.(embedder)
      const result = await run(() => customEncode
        ? customEncode(body.input, { signal, truncate, embedder })
        : encode(body.input, signal, truncate, pinned?.id))
      const after = await describe(embedder)
      if (after.revision !== profile.revision || (result.revision != null && result.revision !== profile.revision)) throw Error('embedding_revision_changed')
      return reply(200, { ...result, profile })
    } catch (error) {
      if (error.status === 400 || error.status === 413) {
        return reply(error.status, { error: error.code || 'invalid_embedding_input', message: error.message })
      }
      // Network exceptions can carry URLs/credentials. Return a stable code.
      reply(error.status >= 400 && error.status < 600 ? error.status : 503, { error: 'local_embedding_unavailable' })
    } finally { abort.dispose(); pinned?.release(); release() }
  }
}
module.exports = { createEmbeddingApi }
