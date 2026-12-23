#!/usr/bin/env node
// The device's socket stays here; storage/extraction/retrieval run in OpenViking.
const http = require('http')
const fs = require('fs')
const path = require('path')
const net = require('net')
const { loadConfig } = require('./config')

async function prepareSocket(socketPath) {
  fs.mkdirSync(path.dirname(socketPath), { recursive: true })
  let original
  try { original = fs.lstatSync(socketPath) } catch (err) {
    if (err.code === 'ENOENT') return
    throw err
  }
  if (!original.isSocket()) throw new Error('socket path is not a socket')
  const stale = await new Promise((resolve, reject) => {
    const probe = net.createConnection(socketPath)
    probe.setTimeout(1000, () => probe.destroy(new Error('socket ownership probe timed out')))
    probe.once('connect', () => { probe.destroy(); resolve(false) })
    probe.once('error', err => {
      if (err.code === 'ECONNREFUSED') resolve(true)
      else if (err.code === 'ENOENT') resolve(false)
      else reject(err)
    })
  })
  if (!fs.existsSync(socketPath)) return
  const current = fs.lstatSync(socketPath)
  if (!stale || current.ino !== original.ino || current.dev !== original.dev) {
    throw new Error(`socket already owned by another listener: ${socketPath}`)
  }
  fs.unlinkSync(socketPath)
}

async function start(config, { runtimeOptions } = {}) {
  if (config.backend !== 'openviking') throw new Error('this service supports only the openviking backend')
  const requestedMode = config.openviking?.mode || 'personal'
  const mode = runtimeOptions?.spawnProcess && requestedMode === 'personal' ? 'managed' : requestedMode
  if (!['personal', 'managed', 'external'].includes(mode)) {
    throw new Error('Memory runtime mode must be personal, managed or external')
  }
  if (process.platform !== 'win32') await prepareSocket(config.socket)

  let runtime = null
  let client = null
  let app = null
  let background
  let language

  if (mode === 'personal') {
    runtime = await require('./personal_runtime').startPersonalRuntime(config, runtimeOptions)
    client = {
      ready: async () => true,
      migrationReady: async () => runtime.modelReady(),
      waitProcessed: () => runtime.waitProcessed(),
      setOutputLanguage: async value => runtime.setOutputLanguage(value),
    }
    app = require('./personal_adapter').createPersonalApp({
      dataDir: config.dataDir,
      legacyMemoryDir: config.legacyMemoryDir || null,
      ...config.openviking,
      runtime,
      callLlm: runtimeOptions?.callLlm,
    })
    let standbyPaused = false
    let languageHeld = false
    const pauseJobs = app.setPaused.bind(app)
    app.setPaused = paused => { standbyPaused = paused; pauseJobs(standbyPaused || languageHeld) }
    try { background = new (require('./background').BackgroundControl)({ dataDir: config.dataDir, app, client, runtime }) }
    catch (err) { await app.close(); await runtime.stop(); throw err }
    if (config.openviking?.deviceModelUrl) {
      language = new (require('./language_sync').LanguageSync)({
        dataDir: config.dataDir,
        deviceUrl: config.openviking.deviceModelUrl,
        hold(held) {
          // Personal store reads/writes stay available immediately; only sync output language when device reports it.
          languageHeld = false
          if (standbyPaused) pauseJobs(true)
          void held
        },
        async apply(value, cancelled) {
          if (cancelled()) return
          runtime.setOutputLanguage(value)
        },
      })
    }
  } else {
    const { OpenVikingClient } = require('./openviking_client')
    const { createApp } = require('./openviking_adapter')
    runtime = mode === 'managed' ? await require('./openviking_runtime').startRuntime(config, runtimeOptions) : null
    client = new OpenVikingClient({ ...config.openviking, ...(runtime ? { apiKey: runtime.engineKey } : {}) })
    const nativeReady = client.ready.bind(client)
    if (runtime) {
      client.ready = async () => {
        if (!runtime.status().pid || !language?.status().ready) return false
        if (!background?.paused) {
          const { embedder } = runtime
          if (embedder.backend === 'edge-llm' && embedder.state !== 'ready') await embedder.ensureLoaded?.()
          const { state, dim } = embedder.status()
          if (state !== 'ready' || dim !== 1024) return false
        }
        return nativeReady()
      }
      const nativeMigrationReady = client.migrationReady.bind(client)
      client.migrationReady = async () => await nativeMigrationReady() && await runtime.modelReady()
    }
    app = createApp(client, { dataDir: config.dataDir, ...config.openviking })
    if (runtime) {
      let standbyPaused = false; let languageHeld = true
      const pauseMigration = app.setPaused.bind(app)
      app.setPaused = paused => { standbyPaused = paused; pauseMigration(standbyPaused || languageHeld) }
      try { background = new (require('./background').BackgroundControl)({ dataDir: config.dataDir, app, client, runtime }) }
      catch (err) { await app.close(); await runtime.stop(); throw err }
      language = new (require('./language_sync').LanguageSync)({
        dataDir: config.dataDir, deviceUrl: config.openviking.deviceModelUrl,
        hold(held) { languageHeld = held; pauseMigration(standbyPaused || languageHeld) },
        async apply(value, cancelled) {
          while (language.active && !cancelled()) await new Promise(resolve => setTimeout(resolve, 25))
          if (cancelled()) return
          if (!await nativeReady()) throw new Error('OpenViking is not ready for language synchronization')
          await app.drainSubmissions({ isCancelled: cancelled })
          if (cancelled()) return
          await client.waitProcessed()
          if (cancelled()) return
          await client.setOutputLanguage(value)
          runtime.setOutputLanguage(value)
        },
      })
    }
  }
  const embeddings = runtime?.createEmbeddingApi(task => background.run(task))
  const handler = async (req, res) => {
    const route = new URL(req.url, 'http://localhost').pathname.replace(/\/$/, '')
    if (runtime && route === '/health' && req.method === 'GET') {
      try {
        const embedding = await runtime.embeddingHealth()
        const body = JSON.stringify({ embedding: { ...embedding, ready: embedding.state === 'ready' } })
        res.writeHead(200, { 'content-type': 'application/json' })
        return res.end(body)
      } catch {
        res.writeHead(503, { 'content-type': 'application/json' })
        return res.end(JSON.stringify({ embedding: { state: 'unavailable', ready: false } }))
      }
    }
    if (route === '/models/embeddings') {
      if (embeddings) return embeddings(req, res)
      res.writeHead(503, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({ error: 'managed_local_embedding_required' }))
    }
    if (route === '/license') {
      if (req.method !== 'GET') { res.writeHead(405, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ error: { code: 'method_not_allowed', message: 'Method not allowed' } })) }
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({
        license: 'AGPL-3.0',
        notice: 'This service bundles OpenViking (AGPL-3.0, (c) ByteDance). The complete corresponding source for this software, including the exact version you are interacting with, is published at the project URL below as git tags and release source archives; match this installed package\'s version (see /opt/violoop-mem-ov/package.json or `dpkg -s violoop-mem-ov`) to the corresponding tag or release.',
        project: 'https://github.com/BvioTech/violoop-mem-ov',
      }))
    }
    if (route === '/runtime/background') {
      try {
        if (!background) throw Object.assign(new Error('Background control requires managed OpenViking'), { status: 503 })
        let state
        if (req.method === 'GET') state = background.status()
        else if (req.method === 'POST') state = background.setPaused((await require('./model_gateway').readBody(req, 4096))?.paused)
        else throw Object.assign(new Error('Method not allowed'), { status: 405 })
        res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify(state))
      } catch (err) {
        res.writeHead(err.status || 500, { 'content-type': 'application/json' })
        return res.end(JSON.stringify({ error: { code: err.code || 'background_unavailable', message: err.message } }))
      }
    }
    if (runtime && req.method === 'GET' && route === '/runtimez') {
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({ ...runtime.status(), language: language ? language.status() : null }))
    }
    // Read-only browsing, graph display and task receipts remain available.
    // Search uses a model, and writes may schedule native work: gate these
    // before acceptance so standby never cancels a partially written request.
    if (background && ['POST', 'PATCH', 'DELETE'].includes(req.method)
        && !['/v2/ingests/lookup', '/v1/grep', '/v2/memory/read', '/v2/compose/context'].includes(route)) {
      try {
        if (mode === 'personal') return await background.run(() => app(req, res))
        return await language.run(() => background.run(() => app(req, res)))
      }
      catch (err) {
        res.writeHead(err.status || 503, { 'content-type': 'application/json' })
        return res.end(JSON.stringify({ error: { code: err.code || 'background_unavailable', message: err.message } }))
      }
    }
    return app(req, res)
  }
  const socketServer = http.createServer(handler)
  let httpServer = null
  const listen = (server, ...args) => new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(...args, () => { server.removeListener('error', reject); resolve() })
  })
  try {
    await listen(socketServer, config.socket)
    if (process.platform !== 'win32') {
      if (config.socketMode) fs.chmodSync(config.socket, parseInt(String(config.socketMode), 8))
      if (config.socketGroup) {
        const line = fs.readFileSync('/etc/group', 'utf8').split('\n').find(l => l.split(':')[0] === config.socketGroup)
        if (!line) throw new Error(`socket group does not exist: ${config.socketGroup}`)
        fs.chownSync(config.socket, -1, Number(line.split(':')[2]))
      }
    }
    if (config.httpPort) {
      httpServer = http.createServer(handler)
      await listen(httpServer, config.httpPort, config.httpHost)
    }
  } catch (err) {
    await language?.stop()
    await background?.stop()
    await app.close?.()
    socketServer.close()
    if (httpServer) httpServer.close()
    if (runtime) await runtime.stop()
    throw err
  }
  app.resume?.() // Resume receipt monitoring only after this process owns its sockets.
  language?.start()
  if (background?.paused) background.reconcile()
  console.log(`[violoop-mem-ov] OpenViking adapter listening: ${config.socket}`)
  console.log(`[violoop-mem-ov] backend=openviking; adapter state=${config.dataDir}`)
  let shutdownPromise
  const shutdown = () => {
    if (shutdownPromise) return shutdownPromise
    const closingApp = (async () => { await language?.stop(); await background?.stop(); await app.close?.() })()
    const closingServers = [socketServer, httpServer].filter(Boolean).map(server => new Promise((resolve, reject) => {
      server.close(err => err && err.code !== 'ERR_SERVER_NOT_RUNNING' ? reject(err) : resolve())
    }))
    // Keep-alive clients must not keep a systemd stop pending indefinitely.
    const timer = setTimeout(() => {
      socketServer.closeAllConnections()
      if (httpServer) httpServer.closeAllConnections()
    }, 2000)
    timer.unref()
    // A second signal must not terminate Node while Python still owns storage.
    // Keep the force-close timer and signal handlers until every listener and
    // subsystem settles, including when one cleanup fails before sockets drain.
    shutdownPromise = Promise.allSettled([
      closingApp.finally(() => runtime?.stop()), ...closingServers,
    ]).then(results => {
      const failures = results.filter(result => result.status === 'rejected').map(result => result.reason)
      if (failures.length === 1) throw failures[0]
      if (failures.length > 1) throw new AggregateError(failures, 'Multiple errors during shutdown')
    }).finally(() => {
      clearTimeout(timer)
      process.removeListener('SIGTERM', shutdown)
      process.removeListener('SIGINT', shutdown)
    })
    return shutdownPromise
  }
  process.on('SIGTERM', shutdown)
  process.on('SIGINT', shutdown)
  return { app, handler, client, socketServer, httpServer, runtime, background, language, shutdown }
}

if (require.main === module) start(loadConfig()).catch(err => {
  console.error('[violoop-mem-ov] startup failed:', err.message)
  process.exitCode = 1
})
module.exports = { start, createApp: (...args) => require('./openviking_adapter').createApp(...args) }
