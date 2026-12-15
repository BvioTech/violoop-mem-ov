const {test} = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const {loadConfig} = require('../config')
const {Embedder} = require('../embedder')

test('installed upgrades discover old memory read-only; isolated data and explicit sources stay scoped', t => {
  const exists = fs.existsSync.bind(fs)
  const old = '/var/lib/violoop-mem/graph.db'
  const local = '/var/lib/violoop-mem-ov/graph.db'
  let localExists = false
  t.mock.method(fs, 'existsSync', file => file === old || (file === local ? localExists : exists(file)))
  const args = ['--config', path.join(__dirname, '../../deploy/qmd.yaml.default'), '--data-dir', '/var/lib/violoop-mem-ov']
  assert.equal(loadConfig(args, {}).openviking.legacySourceFile, old)
  assert.equal(loadConfig(args, {VIOLOOP_LEGACY_MEMORY_DB: '/operator/source.db'}).openviking.legacySourceFile, '/operator/source.db')
  localExists = true
  assert.equal(loadConfig(args, {}).openviking.legacySourceFile, old)
  assert.equal(loadConfig(args, {}).openviking.coexistence, true)
  assert.equal(loadConfig(['--data-dir', '/isolated/test'], {}).openviking.legacySourceFile, '/isolated/test/graph.db')
})

test('device embedding controls are parsed and invalid values are rejected', () => {
  const cfg = loadConfig([], {VIOLOOP_MEM_EMBEDDING_THREADS: '4', VIOLOOP_MEM_CPU_ONLY: 'true'})
  const embedder = new Embedder(cfg.embedding)
  assert.equal(embedder.threads, 4)
  assert.equal(embedder.cpuOnly, true)
  for (const threads of [0, 4.5, 257, 'invalid']) assert.throws(() => new Embedder({threads}), RangeError)
  assert.throws(() => loadConfig([], {VIOLOOP_MEM_CPU_ONLY: 'invalid'}), TypeError)
})

test('new and legacy services have distinct debug ports, preserving socket-first operation', () => {
  const unit = fs.readFileSync(path.join(__dirname, '../../deploy/violoop-mem-ov.service'), 'utf8')
  assert.match(unit, /--socket \/run\/violoop-mem-ov\/violoop-mem-ov.sock/)
  assert.match(unit, /--http-port 7701/)
  assert.match(unit, /Environment=VIOLOOP_MEM_EMBEDDING_THREADS=4/)
  assert.ok(unit.includes('EnvironmentFile=-/etc/violoop/board-profile\nEnvironmentFile=-/etc/violoop-mem-ov/openviking.env\n'))
})

function upgradeFixture(t) {
  const root = fs.mkdtempSync(path.join(require('os').tmpdir(), 'ov-upgrade-'))
  t.after(() => fs.rmSync(root, {recursive: true, force: true}))
  const yaml = path.join(root, 'qmd.yaml')
  fs.writeFileSync(yaml, 'backend: openviking\nopenviking:\n  mode: managed\n')
  const options = ['--config', yaml, '--data-dir', root]
  const read = (env = {}, args = []) => loadConfig([...options, ...args], env)
  const old = path.join(root, 'openviking', 'viking', 'default', 'user', 'default', 'memories')
  return { root, yaml, read, seed() {
    fs.mkdirSync(old, {recursive: true})
    fs.writeFileSync(path.join(old, 'profile.md'), 'prior memory')
  }}
}

test('upgrade retains the managed workspace before and after an empty 0.0.20 boot', t => {
  const {root, read, seed, yaml} = upgradeFixture(t)
  assert.equal(read().engine, 'personal')
  seed()
  assert.equal(read().openviking.mode, 'managed')
  assert.equal(read().engine, 'openviking')
  const {PersonalMemoryStore} = require('../personal_store')
  new PersonalMemoryStore({dataDir:root}).close()
  const file = path.join(root, 'personal-memory.db')
  const before = fs.readFileSync(file)
  assert.equal(read().openviking.mode, 'managed')
  assert.deepEqual(fs.readFileSync(file), before)
  assert.equal(read({OPENVIKING_MODE:'personal'}).openviking.mode, 'personal')
  assert.equal(read({}, ['--engine','personal']).openviking.mode, 'personal')
  fs.writeFileSync(yaml, 'engine: personal\n')
  assert.equal(read().openviking.mode, 'personal')
  fs.writeFileSync(yaml, '')
  assert.equal(read().openviking.mode, 'managed')
  assert.equal(read({OPENVIKING_MODE:'external'}).openviking.mode, 'external')
})

test('a written, unreadable or unknown personal database is never treated as empty', t => {
  const {root, read, seed} = upgradeFixture(t)
  seed()
  const {PersonalMemoryStore} = require('../personal_store')
  const store = new PersonalMemoryStore({dataDir:root})
  try {
    store.db.prepare("UPDATE meta SET value='4' WHERE key='revision'").run()
    assert.equal(read().openviking.mode, 'personal')
    store.db.prepare("UPDATE meta SET value='0' WHERE key='revision'").run()
    store.db.exec("INSERT INTO nodes(id,uri,type,label,created_at,updated_at) VALUES ('a','u','person','a','1','1')")
    assert.equal(read().openviking.mode, 'personal')
  } finally { store.close() }
  fs.writeFileSync(path.join(root, 'personal-memory.db'), 'unknown format')
  assert.equal(read().openviking.mode, 'personal')
})

test('legacy graph and migration state are recognized without scanning unrelated data', t => {
  const {root, read} = upgradeFixture(t)
  fs.mkdirSync(path.join(root, 'legacy-migration'))
  fs.writeFileSync(path.join(root, 'legacy-migration', 'state.json'), '{}')
  assert.equal(read().openviking.mode, 'managed')
  assert.equal(read({VIOLOOP_MEM_ENGINE:'personal'}).openviking.mode, 'personal')
})
