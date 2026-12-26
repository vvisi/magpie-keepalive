import { Database } from 'bun:sqlite'
import { chmodSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { initialState } from './schedule.mjs'

// Serializing updates in SQLite also covers the overlap between old and new Bun
// hosts during plugin updates. Never keep a write transaction open across I/O.
export function openStore(directory) {
  const dir = join(directory, 'plugin-data', 'magpie-keepalive')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const file = join(dir, 'state.sqlite')
  const db = new Database(file, { create: true })
  if (process.platform !== 'win32') chmodSync(file, 0o600)
  db.exec(`PRAGMA busy_timeout = 1500;
    CREATE TABLE IF NOT EXISTS state(id INTEGER PRIMARY KEY, value TEXT NOT NULL);`)
  db.query('INSERT OR IGNORE INTO state VALUES(1, ?)').run(JSON.stringify(initialState()))
  const read = db.query('SELECT value FROM state WHERE id = 1')
  const write = db.query('UPDATE state SET value = ? WHERE id = 1')
  const transaction = db.transaction(action => {
    const before = read.get().value
    const state = JSON.parse(before)
    if (state.version !== 1) throw new Error('无法识别保活数据版本。')
    const result = action(state)
    const after = JSON.stringify(state)
    if (before !== after) write.run(after)
    return result
  })
  return { update: action => transaction.immediate(action), close: () => db.close() }
}
