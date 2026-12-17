'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

const db = require('../electron/db');

function makeCryptor() {
  return {
    isAvailable: () => true,
    encrypt(text) {
      return Buffer.from('enc:' + text, 'utf8').toString('base64');
    },
    decrypt(data) {
      const decoded = Buffer.from(data, 'base64').toString('utf8');
      if (!decoded.startsWith('enc:')) throw new Error('bad ciphertext');
      return decoded.slice(4);
    },
  };
}

function tempDbPath() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aivtuber-db-test-'));
  return { dir, file: path.join(dir, 'aivtuber.db') };
}

test.afterEach(() => {
  db.closeDatabase();
});

test('initializes schema and persists state round-trip', () => {
  const { dir, file } = tempDbPath();
  try {
    db.initDatabase(file, makeCryptor());
    assert.equal(db.loadState(), null);

    db.saveState({
      x: 10,
      y: null,
      w: 630,
      h: 840,
      pinned: false,
      trackMouse: true,
      model: 'Haru/Haru.model3.json',
      scaleMul: 1.25,
      charOffset: { x: -0.5, y: 0.25 },
      chat: { x: 24, y: 24, w: 340, h: 480, pinned: true, transparent: false, open: true },
    });

    const loaded = db.loadState();
    assert.deepEqual(loaded, {
      x: 10,
      y: null,
      w: 630,
      h: 840,
      pinned: false,
      trackMouse: true,
      model: 'Haru/Haru.model3.json',
      scaleMul: 1.25,
      charOffset: { x: -0.5, y: 0.25 },
      chat: { x: 24, y: 24, w: 340, h: 480, pinned: true, transparent: false, open: true },
    });

    // Second write updates the single row rather than inserting another.
    db.saveState({
      ...loaded,
      pinned: true,
      chat: { ...loaded.chat, open: false },
    });
    const updated = db.loadState();
    assert.equal(updated.pinned, true);
    assert.equal(updated.chat.open, false);
  } finally {
    db.closeDatabase();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('encrypts secrets at rest and never writes plaintext to the db file', () => {
  const { dir, file } = tempDbPath();
  try {
    db.initDatabase(file, makeCryptor());
    const secret = 'https://botrix.live/widget/chat/?bid=SUPER_SECRET_BID_12345';
    db.setBotrixWidgetUrl(secret);
    assert.equal(db.hasSecret('botrix_widget_url'), true);
    assert.equal(db.getBotrixWidgetUrl(), secret);
    db.closeDatabase();

    const raw = fs.readFileSync(file);
    assert.equal(raw.includes(Buffer.from('SUPER_SECRET_BID_12345')), false);
    assert.equal(raw.includes(Buffer.from('botrix.live/widget')), false);

    // Reopen and decrypt from disk.
    db.initDatabase(file, makeCryptor());
    assert.equal(db.getBotrixWidgetUrl(), secret);

    // Clearing removes the secret row.
    db.clearBotrixWidgetUrl();
    assert.equal(db.hasSecret('botrix_widget_url'), false);
    assert.equal(db.getBotrixWidgetUrl(), null);
  } finally {
    db.closeDatabase();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('refuses to store a secret when OS encryption is unavailable', () => {
  const { dir, file } = tempDbPath();
  try {
    db.initDatabase(file, {
      isAvailable: () => false,
      encrypt: () => {
        throw new Error('should not be called');
      },
      decrypt: () => '',
    });
    assert.equal(db.canEncrypt(), false);
    assert.throws(
      () => db.setBotrixWidgetUrl('https://botrix.live/widget/chat/?bid=abc'),
      (err) => err.code === 'SECURE_STORAGE_UNAVAILABLE',
    );
    assert.equal(db.hasSecret('botrix_widget_url'), false);
  } finally {
    db.closeDatabase();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('undecryptable ciphertext reads as null instead of throwing', () => {
  const { dir, file } = tempDbPath();
  try {
    db.initDatabase(file, makeCryptor());
    db.setBotrixWidgetUrl('https://botrix.live/widget/chat/?bid=abc');
    // Reopen with a different cryptor whose decrypt fails.
    db.initDatabase(file, {
      isAvailable: () => true,
      encrypt: (t) => t,
      decrypt: () => {
        throw new Error('nope');
      },
    });
    assert.equal(db.getBotrixWidgetUrl(), null);
  } finally {
    db.closeDatabase();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
