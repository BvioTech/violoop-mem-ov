'use strict'

const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const { createEmbeddingQueue } = require('./embedding_queue')
const { EmbeddingSelection } = require('./embedding_selection')
const { readLanguageState, normalizeLanguage } = require('./language_sync')

function groupId(name) {
  const line = fs.readFileSync('/etc/group', 'utf8').split('\n').find(l => l.split(':')[0] === name)
  if (!line) throw new Error(`group does not exist: ${name}`)
  return Number(line.split(':')[2])
}

async function startPersonalRuntime(config, { embedder, localEmbedder } = {}) {
  const selection = new EmbeddingSelection(config.embedding, { primary: embedder, local: localEmbedder })
  const options = config.openviking
  options.outputLanguage = readLanguageState(config.dataDir) || ''
  fs.mkdirSync(options.runtimeDir, { recursive: true, mode: 0o750 })
  fs.mkdirSync(config.dataDir, { recursive: true, mode: 0o700 })

  const token = crypto.randomBytes(32).toString('hex')
  const keyFile = path.join(options.runtimeDir, 'model-gateway.key')
  const keyTemp = `${keyFile}.${process.pid}`
  fs.writeFileSync(keyTemp, token, { mode: 0o640, flag: 'wx' })
  if (config.socketGroup) fs.chownSync(keyTemp, -1, groupId(config.socketGroup))
  fs.renameSync(keyTemp, keyFile)

  const queues = new WeakMap()
  let paused = false
  let stopping = false
  let indexingPaused = false
  let indexingPromise = null
  let repumpRequested = false

  await selection.resume()
  void selection.refresh().catch(error => console.warn('[embedder] readiness check failed:', error.message))

  // Separate queues let new Edge requests proceed while retired CPU work drains.
  function queueFor(selected) {
    let queue = queues.get(selected)
    if (!queue) { queue = createEmbeddingQueue(); queues.set(selected, queue) }
    return queue
  }

  async function withEmbedder(run) {
    const lease = selection.acquire()
    try { return await run(lease.embedder) } finally { lease.release() }
  }

  function scheduleEmbeddingPump(store) {
    if (paused || indexingPaused || stopping || selection.active.enabled === false) return
    if (indexingPromise) {
      repumpRequested = true
      return
    }
    indexingPromise = (async () => {
      try {
        do {
          repumpRequested = false
          while (!paused && !indexingPaused && !stopping && !store.closed) {
            const { indexed = 0, skipped = 0 } = await withEmbedder(selected => queueFor(selected).run(async () => {
              const out = await store.indexPendingEmbeddings({ limit: 1, embedder: selected })
              return { done: true, result: out }
            }, { query: false }))
            if (!indexed && !skipped) break
          }
        } while (repumpRequested && !paused && !indexingPaused && !stopping && !store.closed)
      } catch (err) {
        console.warn('[personal-runtime] background embedding pass skipped:', err?.message || err)
      } finally {
        indexingPromise = null
      }
    })()
  }

  async function embedQuery(text, { signal } = {}) {
    if (paused || selection.active.enabled === false) return null
    try {
      return await withEmbedder(async selected => {
        if (selected.ensureLoaded && !(await selected.ensureLoaded())) return null
        if (selected.backend === 'edge-llm') return selected.embedQuery(text, { signal, truncate: true })
        return queueFor(selected).run(async () => {
          const vec = await selected.embedQuery(text, { signal, truncate: true })
          return { done: true, result: vec }
        }, { query: true, signal })
      })
    } catch {
      return null
    }
  }

  function createDirectEmbeddingApi(runWithBackgroundGate) {
    return require('./embedding_api').createEmbeddingApi({
      acquireEmbedder: () => selection.acquire(),
      run: runWithBackgroundGate,
      encode: (inputs, { signal, truncate, embedder: selected }) => {
        const data = []
        const result = { object: 'list', model: 'bge-m3', data }
        return queueFor(selected).run(async () => {
          const input = inputs[data.length]
          const vec = selected.backend === 'edge-llm'
            ? await selected.embedDocument(input, { signal, truncate })
            : await selected.embedQuery(input, { signal, truncate })
          if (!vec || vec.length !== 1024 || !Array.from(vec).every(Number.isFinite)) {
            throw Object.assign(new Error('BGE embedding unavailable'), { status: 503 })
          }
          const item = { object: 'embedding', index: data.length, embedding: Array.from(vec) }
          if (vec.truncated !== undefined) {
            item.truncated = vec.truncated
            result.truncated = Boolean(result.truncated || vec.truncated)
          }
          if (vec.revision != null) {
            if (result.revision != null && result.revision !== vec.revision) throw Error('Edge revision changed during batch')
            result.revision = vec.revision
          }
          if (vec.usage) {
            result.usage ??= { prompt_tokens: 0, total_tokens: 0 }
            for (const key of Object.keys(result.usage)) result.usage[key] += vec.usage[key] || 0
          }
          data.push(item)
          return { done: data.length === inputs.length, result }
        }, { query: false, signal })
      },
    })
  }

  return {
    mode: 'personal',
    token,
    get embedder() { return selection.active },
    embedQuery,
    scheduleEmbeddingPump,
    // The next unindexed row is durable. Stop scheduling before standby
    // waits for the pump, so wake never queues behind an entire import.
    setIndexingPaused(value) { indexingPaused = Boolean(value) },
    getOutputLanguage: () => options.outputLanguage || '',
    setOutputLanguage(language) {
      options.outputLanguage = normalizeLanguage(language)
    },
    createEmbeddingApi: run => createDirectEmbeddingApi(run),
    async waitProcessed() {
      if (indexingPromise) await indexingPromise
    },
    async suspend() {
      paused = true
      if (indexingPromise) await indexingPromise
      await selection.suspend()
    },
    async resume() {
      await selection.resume()
      await selection.refresh().catch(() => false)
      paused = false
    },
    async embeddingHealth() {
      if (selection.active.state !== 'ready') await selection.refresh()
      return selection.active.status()
    },
    async modelReady() {
      try {
        const url = new URL(options.deviceModelUrl)
        url.pathname = url.pathname.replace(/\/chat\/completions$/, '/ready')
        const response = await fetch(url, {
          headers: { authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(2000),
          redirect: 'error',
        })
        return response.ok && (await response.json()).ready === true
      } catch {
        return false
      }
    },
    status: () => ({
      mode: 'personal',
      engine: 'personal-graph',
      pid: process.pid,
      embedding: selection.active.status(),
    }),
    async stop() {
      stopping = true
      paused = true
      if (indexingPromise) await indexingPromise
      await selection.suspend()
    },
  }
}

module.exports = { startPersonalRuntime }
