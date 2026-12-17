'use strict';

/**
 * Local SQLite persistence (Electron main process only).
 *
 * The app used to keep its BotRix widget URL / private `bid` session id in a
 * plaintext `.env` file and its window state in a loose JSON file. Both now
 * live in a single SQLite database under the Electron userData directory:
 *
 *   - `app_state`  — one row of sanitized window/chat preferences (no secrets)
 *   - `secrets`    — sensitive values encrypted at rest with the OS keystore
 *                    (Electron safeStorage: DPAPI on Windows, Keychain on
 *                    macOS, libsecret/kwallet on Linux). Only ciphertext is
 *                    ever written to disk; plaintext never touches SQLite.
 *
 * Uses Node's built-in `node:sqlite` (DatabaseSync), which ships with
 * Electron 44's Node 24 runtime — no native npm dependency to rebuild.
 */

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const SCHEMA_VERSION = 1;

/** @type {DatabaseSync | null} */
let db = null;
/** @type {{ isAvailable(): boolean, encrypt(text: string): string, decrypt(data: string): string } | null} */
let cryptor = null;

function ensureDb() {
  if (!db) throw new Error('Database is not initialized.');
  return db;
}

/**
 * Open (or create) the database and run schema migrations.
 * @param {string} dbPath Absolute file path, or ':memory:' for tests.
 * @param {{ isAvailable(): boolean, encrypt(text: string): string, decrypt(data: string): string }} encryptor
 */
function initDatabase(dbPath, encryptor) {
  closeDatabase();
  cryptor = encryptor || null;
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  db = new DatabaseSync(dbPath);
  // Overwrite deleted content in the DB file instead of leaving stale bytes.
  db.exec('PRAGMA secure_delete = ON;');
  migrate();
  if (dbPath !== ':memory:') {
    try {
      fs.chmodSync(dbPath, 0o600);
    } catch {
      /* best-effort on platforms without POSIX permissions */
    }
  }
  return db;
}

function migrate() {
  const conn = ensureDb();
  const row = conn.prepare('PRAGMA user_version').get();
  const current = Number(row && row.user_version) || 0;
  if (current < 1) {
    conn.exec(`
      CREATE TABLE IF NOT EXISTS app_state (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        x REAL,
        y REAL,
        w REAL,
        h REAL,
        pinned INTEGER NOT NULL DEFAULT 1,
        track_mouse INTEGER NOT NULL DEFAULT 1,
        model TEXT,
        scale_mul REAL NOT NULL DEFAULT 1,
        char_offset_x REAL NOT NULL DEFAULT 0,
        char_offset_y REAL NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL,
        chat_x REAL,
        chat_y REAL,
        chat_w REAL,
        chat_h REAL,
        chat_pinned INTEGER NOT NULL DEFAULT 1,
        chat_transparent INTEGER NOT NULL DEFAULT 1,
        chat_open INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS secrets (
        key TEXT PRIMARY KEY,
        ciphertext TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);
    conn.exec(`PRAGMA user_version = ${SCHEMA_VERSION};`);
  }
}

function closeDatabase() {
  if (db) {
    try {
      db.close();
    } catch {
      /* already closed */
    }
    db = null;
  }
  cryptor = null;
}

/* ------------------------------------------------------------- app state --- */

const finiteOrNull = (v) => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

const finiteOr = (v, fallback) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
};

const bit = (v) => (v ? 1 : 0);

/** Read the persisted overlay + chat state, or null on first run. */
function loadState() {
  const conn = ensureDb();
  const row = conn.prepare('SELECT * FROM app_state WHERE id = 1').get();
  if (!row) return null;
  return {
    x: finiteOrNull(row.x),
    y: finiteOrNull(row.y),
    w: finiteOrNull(row.w),
    h: finiteOrNull(row.h),
    pinned: Boolean(row.pinned),
    trackMouse: Boolean(row.track_mouse),
    model: typeof row.model === 'string' ? row.model : null,
    scaleMul: finiteOr(row.scale_mul, 1),
    charOffset: {
      x: finiteOr(row.char_offset_x, 0),
      y: finiteOr(row.char_offset_y, 0),
    },
    chat: {
      x: finiteOrNull(row.chat_x),
      y: finiteOrNull(row.chat_y),
      w: finiteOrNull(row.chat_w),
      h: finiteOrNull(row.chat_h),
      pinned: Boolean(row.chat_pinned),
      transparent: Boolean(row.chat_transparent),
      open: Boolean(row.chat_open),
    },
  };
}

/** Upsert the (already sanitized) overlay + chat state. */
function saveState(state) {
  const conn = ensureDb();
  const chat = state.chat && typeof state.chat === 'object' ? state.chat : {};
  const charOffset = state.charOffset && typeof state.charOffset === 'object' ? state.charOffset : {};
  conn
    .prepare(
      `INSERT INTO app_state (
         id, x, y, w, h, pinned, track_mouse, model, scale_mul,
         char_offset_x, char_offset_y, updated_at,
         chat_x, chat_y, chat_w, chat_h, chat_pinned, chat_transparent, chat_open
       ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         x = excluded.x,
         y = excluded.y,
         w = excluded.w,
         h = excluded.h,
         pinned = excluded.pinned,
         track_mouse = excluded.track_mouse,
         model = excluded.model,
         scale_mul = excluded.scale_mul,
         char_offset_x = excluded.char_offset_x,
         char_offset_y = excluded.char_offset_y,
         updated_at = excluded.updated_at,
         chat_x = excluded.chat_x,
         chat_y = excluded.chat_y,
         chat_w = excluded.chat_w,
         chat_h = excluded.chat_h,
         chat_pinned = excluded.chat_pinned,
         chat_transparent = excluded.chat_transparent,
         chat_open = excluded.chat_open`,
    )
    .run(
      finiteOrNull(state.x),
      finiteOrNull(state.y),
      finiteOrNull(state.w),
      finiteOrNull(state.h),
      bit(state.pinned),
      bit(state.trackMouse),
      typeof state.model === 'string' ? state.model : null,
      finiteOr(state.scaleMul, 1),
      finiteOr(charOffset.x, 0),
      finiteOr(charOffset.y, 0),
      Date.now(),
      finiteOrNull(chat.x),
      finiteOrNull(chat.y),
      finiteOrNull(chat.w),
      finiteOrNull(chat.h),
      bit(chat.pinned),
      bit(chat.transparent),
      bit(chat.open),
    );
}

/* --------------------------------------------------------------- secrets --- */

function canEncrypt() {
  try {
    return Boolean(cryptor && cryptor.isAvailable());
  } catch {
    return false;
  }
}

/** Store a secret encrypted with the OS keystore. Throws if encryption is unavailable. */
function setSecret(key, plaintext) {
  const conn = ensureDb();
  const value = String(plaintext ?? '');
  if (!value) {
    deleteSecret(key);
    return;
  }
  if (!canEncrypt()) {
    const err = new Error(
      'OS secure storage is unavailable — cannot save the widget URL encrypted on this system.',
    );
    err.code = 'SECURE_STORAGE_UNAVAILABLE';
    throw err;
  }
  let ciphertext;
  try {
    ciphertext = cryptor.encrypt(value);
  } catch (err) {
    const wrapped = new Error('Failed to encrypt secret: ' + (err && err.message ? err.message : err));
    wrapped.code = 'ENCRYPT_FAILED';
    throw wrapped;
  }
  if (typeof ciphertext !== 'string' || !ciphertext) {
    const err = new Error('Encryption returned no data.');
    err.code = 'ENCRYPT_FAILED';
    throw err;
  }
  conn
    .prepare(
      `INSERT INTO secrets (key, ciphertext, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET ciphertext = excluded.ciphertext, updated_at = excluded.updated_at`,
    )
    .run(key, ciphertext, Date.now());
}

/** Read and decrypt a secret. Returns null when missing or undecryptable. */
function getSecret(key) {
  const conn = ensureDb();
  const row = conn.prepare('SELECT ciphertext FROM secrets WHERE key = ?').get(key);
  if (!row) return null;
  if (!cryptor) return null;
  try {
    const value = cryptor.decrypt(String(row.ciphertext));
    return typeof value === 'string' && value ? value : null;
  } catch (err) {
    console.error(`[db] failed to decrypt secret "${key}":`, err && err.message ? err.message : err);
    return null;
  }
}

function deleteSecret(key) {
  const conn = ensureDb();
  conn.prepare('DELETE FROM secrets WHERE key = ?').run(key);
}

/** True when the encrypted secret row exists (does not decrypt it). */
function hasSecret(key) {
  const conn = ensureDb();
  const row = conn.prepare('SELECT 1 AS found FROM secrets WHERE key = ?').get(key);
  return Boolean(row && row.found);
}

/* ------------------------------------------------------ BotRix widget URL --- */

const BOTRIX_WIDGET_KEY = 'botrix_widget_url';

function getBotrixWidgetUrl() {
  return getSecret(BOTRIX_WIDGET_KEY);
}

function setBotrixWidgetUrl(url) {
  if (!url) {
    deleteSecret(BOTRIX_WIDGET_KEY);
    return;
  }
  setSecret(BOTRIX_WIDGET_KEY, url);
}

function clearBotrixWidgetUrl() {
  deleteSecret(BOTRIX_WIDGET_KEY);
}

module.exports = {
  initDatabase,
  closeDatabase,
  loadState,
  saveState,
  canEncrypt,
  setSecret,
  getSecret,
  deleteSecret,
  hasSecret,
  getBotrixWidgetUrl,
  setBotrixWidgetUrl,
  clearBotrixWidgetUrl,
};
