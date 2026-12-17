'use strict';

// Login sessions that survive a restart.
//
// express-session keeps sessions in memory by default, so every deploy logged
// everyone out. This keeps them in a small SQLite file on the data volume,
// separate from the main database so it never waits on it.

const path = require('node:path');
const Database = require('better-sqlite3');
const session = require('express-session');

const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_TOUCH_THROTTLE_MS = 30 * 60 * 1000;

class SqliteSessionStore extends session.Store {
  constructor({ dataDir, ttlMs = 30 * DAY_MS, touchThrottleMs = DEFAULT_TOUCH_THROTTLE_MS }) {
    super();
    this.ttlMs = ttlMs;
    this.touchThrottleMs = Math.max(0, Number(touchThrottleMs) || 0);
    this.cache = new Map();
    this.db = new Database(path.join(dataDir, 'sessions.db'));
    this.db.pragma('journal_mode = WAL');
    // Normal sync in WAL avoids synchronous fsync stalls on networked volumes during HTTP responses.
    this.db.pragma('synchronous = NORMAL');
    this.db.pragma('busy_timeout = 1000');
    this.db.exec('CREATE TABLE IF NOT EXISTS sessions (sid TEXT PRIMARY KEY, data TEXT NOT NULL, expires INTEGER NOT NULL)');
    this.getStmt = this.db.prepare('SELECT data, expires FROM sessions WHERE sid = ?');
    this.setStmt = this.db.prepare('INSERT INTO sessions VALUES (?, ?, ?) ON CONFLICT(sid) DO UPDATE SET data = excluded.data, expires = excluded.expires');
    this.touchStmt = this.db.prepare('UPDATE sessions SET expires = ? WHERE sid = ?');
    this.deleteStmt = this.db.prepare('DELETE FROM sessions WHERE sid = ?');
    this.sweep();
    this.timer = setInterval(() => this.sweep(), 6 * 60 * 60 * 1000);
    this.timer.unref();
  }

  sweep() {
    const now = Date.now();
    for (const [sid, entry] of this.cache) {
      if (entry.expires < now) this.cache.delete(sid);
    }
    try { this.db.prepare('DELETE FROM sessions WHERE expires < ?').run(now); } catch { /* next pass */ }
  }

  expiry(sess) {
    const at = sess?.cookie?.expires ? new Date(sess.cookie.expires).getTime() : NaN;
    return Number.isFinite(at) ? at : Date.now() + this.ttlMs;
  }

  get(sid, done) {
    try {
      const now = Date.now();
      const cached = this.cache.get(sid);
      if (cached) {
        if (cached.expires < now) {
          this.cache.delete(sid);
          return done(null, null);
        }
        return done(null, JSON.parse(cached.raw));
      }
      const row = this.getStmt.get(sid);
      if (!row || row.expires < now) return done(null, null);
      this.cache.set(sid, { raw: row.data, expires: row.expires, touchedAt: now });
      done(null, JSON.parse(row.data));
    } catch (err) { done(err); }
  }

  set(sid, sess, done = () => {}) {
    try {
      const raw = JSON.stringify(sess);
      const expires = this.expiry(sess);
      this.setStmt.run(sid, raw, expires);
      this.cache.set(sid, { raw, expires, touchedAt: Date.now() });
      done(null);
    } catch (err) { done(err); }
  }

  touch(sid, sess, done = () => {}) {
    try {
      const now = Date.now();
      const expires = this.expiry(sess);
      const cached = this.cache.get(sid);
      // Sessions have a 30-day TTL; throttling touch writes keeps active logins fresh
      // without triggering synchronous SQLite disk writes on every HTTP response.
      if (cached && this.touchThrottleMs > 0 && now - cached.touchedAt < this.touchThrottleMs) {
        cached.expires = expires;
        return done(null);
      }
      this.touchStmt.run(expires, sid);
      if (cached) {
        cached.expires = expires;
        cached.touchedAt = now;
      }
      done(null);
    } catch (err) { done(err); }
  }

  destroy(sid, done = () => {}) {
    try {
      this.cache.delete(sid);
      this.deleteStmt.run(sid);
      done(null);
    } catch (err) { done(err); }
  }
}

module.exports = { SqliteSessionStore };
