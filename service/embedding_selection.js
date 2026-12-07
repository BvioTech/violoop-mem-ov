const { Embedder } = require('./embedder')

class EmbeddingSelection {
  constructor(config, { primary = new Embedder(config), local, intervalMs = 10000 } = {}) {
    this.primary = primary
    this.local = config.enabled !== false && config.useLocalUntilReady
      ? local ?? new Embedder({ ...config, backend: 'local' }) : null
    this.active = this.local || this.primary
    this.intervalMs = intervalMs
    this.users = 0
    this.localAwake = false
    this.paused = true
  }

  acquire() {
    const embedder = this.active
    if (!this.local) return { embedder, release() {} }
    this.users++
    // A request can lazily load the CPU model before the first health check.
    if (!this.paused && embedder === this.local) this.localAwake = true
    return { embedder, release: () => {
      this.users--
      this.switchIfIdle()
    } }
  }

  switchIfIdle() {
    // Keep the backend stable from socket profile validation through the
    // last queued response, including the gateway's nested lease.
    if (!this.pending || this.users || this.paused) return
    this.active = this.pending
    this.pending = null
    if (this.active === this.primary && this.localAwake) {
      this.localAwake = false
      void this.local.suspend().catch(error => console.warn('[embedder] local cleanup failed:', error.message))
    }
  }

  async refresh() {
    if (this.paused) return false
    if (!this.local) return this.primary.ensureLoaded?.()
    if (!this.checking) {
      this.checking = this.check().finally(() => { this.checking = null })
    }
    return this.checking
  }

  async check() {
    this.pending = null
    if (await this.primary.ensureLoaded()) {
      if (this.paused) return false
      if (this.active === this.primary) {
        this.pending = this.primary
        this.switchIfIdle()
        return true
      }
      // Health confirms the weights are loaded. A real vector also checks the
      // running RKNN library and proxy can complete an inference.
      const sample = await this.primary.embedDocument('BGE-M3 readiness probe', { timeoutMs: 5000 }).catch(() => null)
      if (this.paused) return false
      if (sample?.length === 1024 && sample.every(Number.isFinite) && sample.some(value => value !== 0)) {
        this.pending = this.primary
        this.switchIfIdle()
        return true
      }
    }
    if (this.paused) return false
    if (!this.localAwake) {
      await this.local.resume()
      if (this.paused) return false
      this.localAwake = true
    }
    this.pending = this.local
    this.switchIfIdle()
    return this.local.ensureLoaded()
  }

  async resume() {
    await this.primary.resume?.()
    if (this.active === this.local) await this.local.resume()
    this.paused = false
    if (this.local && !this.timer) {
      this.timer = setInterval(() => {
        void this.refresh().catch(error => console.warn('[embedder] readiness check failed:', error.message))
      }, this.intervalMs)
      this.timer.unref()
    }
  }

  async suspend() {
    this.paused = true
    this.pending = null
    clearInterval(this.timer)
    this.timer = null
    await this.checking?.catch(() => {})
    await Promise.all([this.primary.suspend?.(), this.local?.suspend()])
    this.localAwake = false
  }
}

module.exports = { EmbeddingSelection }
