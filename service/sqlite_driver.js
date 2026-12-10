'use strict'

const fs = require('fs')

let BetterSqlite3 = null
try {
  BetterSqlite3 = require('better-sqlite3')
  const probe = new BetterSqlite3(':memory:')
  probe.close()
} catch {
  BetterSqlite3 = null
}

function normalizeRow(row) {
  if (row === undefined || row === null || typeof row !== 'object') return row
  const out = {}
  for (const [key, value] of Object.entries(row)) {
    if (value instanceof Uint8Array && !Buffer.isBuffer(value)) {
      out[key] = Buffer.from(value.buffer, value.byteOffset, value.byteLength)
    } else {
      out[key] = value
    }
  }
  return out
}

class NodeSqliteWrapper {
  constructor(filename, options = {}) {
    if (options.fileMustExist && filename !== ':memory:' && !fs.existsSync(filename)) {
      throw Object.assign(new Error(`Sqlite file does not exist: ${filename}`), { code: 'SQLITE_CANTOPEN' })
    }
    const { DatabaseSync } = require('node:sqlite')
    this._readOnly = Boolean(options.readonly || options.readOnly)
    this._db = this._readOnly ? new DatabaseSync(filename, { readOnly: true }) : new DatabaseSync(filename)
    this._txDepth = 0
    this._closed = false
  }

  exec(sql) {
    this._db.exec(sql)
    return this
  }

  pragma(statement, options = {}) {
    if (options && options.simple) {
      const row = this._db.prepare(`PRAGMA ${statement}`).get()
      return row ? Object.values(row)[0] : undefined
    }
    this._db.exec(`PRAGMA ${statement}`)
    return undefined
  }

  prepare(sql) {
    const stmt = this._db.prepare(sql)
    return {
      run: (...params) => {
        const res = stmt.run(...params)
        return { changes: Number(res.changes ?? 0), lastInsertRowid: res.lastInsertRowid }
      },
      get: (...params) => normalizeRow(stmt.get(...params)),
      all: (...params) => stmt.all(...params).map(normalizeRow),
    }
  }

  transaction(fn) {
    if (typeof fn !== 'function') throw new TypeError('Expected first argument to be a function')
    if (fn.constructor?.name === 'AsyncFunction') {
      throw new TypeError('Transaction function cannot return a promise')
    }
    return (...args) => {
      const depth = this._txDepth++
      const savepoint = `sp_${depth}`
      if (depth === 0) this._db.exec(this._readOnly ? 'BEGIN DEFERRED' : 'BEGIN IMMEDIATE')
      else this._db.exec(`SAVEPOINT ${savepoint}`)
      try {
        const result = fn(...args)
        if (depth === 0) this._db.exec('COMMIT')
        else this._db.exec(`RELEASE ${savepoint}`)
        return result
      } catch (err) {
        try {
          if (depth === 0) this._db.exec('ROLLBACK')
          else this._db.exec(`ROLLBACK TO ${savepoint}; RELEASE ${savepoint}`)
        } catch { /* ignore rollback secondary error */ }
        throw err
      } finally {
        this._txDepth--
      }
    }
  }

  close() {
    if (this._closed) return this
    this._closed = true
    this._db.close()
    return this
  }
}

function openSqlite(filename, options = {}) {
  if (BetterSqlite3) return new BetterSqlite3(filename, options)
  return new NodeSqliteWrapper(filename, options)
}

function Database(filename, options = {}) {
  return openSqlite(filename, options)
}

Database.openSqlite = openSqlite
Database.usingBetterSqlite3 = Boolean(BetterSqlite3)

module.exports = Database
