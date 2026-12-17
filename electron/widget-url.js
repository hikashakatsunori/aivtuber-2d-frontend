'use strict';

/**
 * Pure helpers for validating and parsing the chat widget URL (BotRix's
 * multistream widget). Kept dependency-free so they can be unit-tested under
 * plain Node as well as used by the Electron main process.
 */

const BOTRIX_HOST_RE = /(^|\.)botrix\.live$/i;

function isBotrixHost(hostname) {
  return typeof hostname === 'string' && BOTRIX_HOST_RE.test(hostname);
}

/**
 * Validate + normalize a user-provided widget URL.
 * Empty input means "clear the stored URL".
 * @param {unknown} raw
 * @returns {{ url: string | null, error?: string }}
 */
function normalizeWidgetUrl(raw) {
  if (raw === null || raw === undefined) return { url: null };
  if (typeof raw !== 'string') return { error: 'Widget URL must be text.' };
  const trimmed = raw.trim();
  if (!trimmed) return { url: null };
  if (trimmed.length > 4096) return { error: 'Widget URL is too long.' };

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { error: 'Enter a valid URL.' };
  }
  if (parsed.protocol !== 'https:') {
    return { error: 'Widget URL must start with https://' };
  }
  if (!parsed.hostname) return { error: 'Widget URL is missing a host.' };
  if (parsed.username || parsed.password) {
    return { error: 'Widget URL must not contain credentials.' };
  }
  if (isBotrixHost(parsed.hostname)) {
    const bid = (parsed.searchParams.get('bid') || '').trim();
    if (!bid) return { error: 'BotRix widget URL is missing its bid parameter.' };
  }
  // A fragment is never meaningful for the widget; drop it so two equivalent
  // URLs normalize identically.
  parsed.hash = '';
  return { url: parsed.toString() };
}

/** Extract the BotRix session id (`bid`) from a widget URL, if present. */
function extractBid(url) {
  if (!url || typeof url !== 'string') return null;
  try {
    const parsed = new URL(url);
    const bid = parsed.searchParams.get('bid');
    return bid && bid.trim() ? bid.trim() : null;
  } catch {
    return null;
  }
}

/** Origin of a configured widget URL, used to identify its iframe. */
function widgetOrigin(url) {
  if (!url || typeof url !== 'string') return null;
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

/** Parse the one legacy `.env` line the old config system supported. */
function parseLegacyEnvWidgetUrl(text) {
  if (typeof text !== 'string') return null;
  const m = text.match(/^\s*BOTRIX_WIDGET_URL\s*=\s*(.*?)\s*$/m);
  if (!m) return null;
  let value = m[1].trim();
  if (
    value.length >= 2 &&
    ((value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'")))
  ) {
    value = value.slice(1, -1).trim();
  }
  return value || null;
}

module.exports = {
  isBotrixHost,
  normalizeWidgetUrl,
  extractBid,
  widgetOrigin,
  parseLegacyEnvWidgetUrl,
};
