'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  normalizeWidgetUrl,
  extractBid,
  widgetOrigin,
  parseLegacyEnvWidgetUrl,
  isBotrixHost,
} = require('../electron/widget-url');

test('accepts a valid https BotRix widget URL and drops the fragment', () => {
  const res = normalizeWidgetUrl(
    ' https://botrix.live/widget/chat/?bid=abc123#frag ',
  );
  assert.equal(res.error, undefined);
  assert.equal(res.url, 'https://botrix.live/widget/chat/?bid=abc123');
});

test('requires https and a bid on BotRix hosts', () => {
  assert.match(normalizeWidgetUrl('http://botrix.live/widget/chat/?bid=x').error, /https/);
  assert.match(normalizeWidgetUrl('https://botrix.live/widget/chat/').error, /bid/);
  assert.match(normalizeWidgetUrl('not a url').error, /valid URL/);
  assert.match(
    normalizeWidgetUrl('https://user:pass@botrix.live/widget/chat/?bid=x').error,
    /credentials/,
  );
  assert.match(normalizeWidgetUrl(123).error, /text/);
});

test('allows non-BotRix https widget URLs without a bid', () => {
  const res = normalizeWidgetUrl('https://example.com/overlay/chat');
  assert.equal(res.error, undefined);
  assert.equal(res.url, 'https://example.com/overlay/chat');
});

test('whitespace/empty input means clear the stored URL', () => {
  assert.deepEqual(normalizeWidgetUrl(''), { url: null });
  assert.deepEqual(normalizeWidgetUrl('   '), { url: null });
  assert.deepEqual(normalizeWidgetUrl(null), { url: null });
  assert.deepEqual(normalizeWidgetUrl(undefined), { url: null });
});

test('extractBid decodes query params and ignores malformed URLs', () => {
  assert.equal(
    extractBid('https://botrix.live/widget/chat/?foo=1&bid=a%20b&x=2'),
    'a b',
  );
  assert.equal(extractBid('https://botrix.live/widget/chat/?bid='), null);
  assert.equal(extractBid('https://botrix.live/widget/chat/'), null);
  assert.equal(extractBid('nonsense'), null);
  assert.equal(extractBid(null), null);
});

test('widgetOrigin returns the URL origin only', () => {
  assert.equal(widgetOrigin('https://botrix.live/widget/chat/?bid=x'), 'https://botrix.live');
  assert.equal(widgetOrigin('bad'), null);
  assert.equal(widgetOrigin(null), null);
});

test('isBotrixHost matches botrix.live and subdomains only', () => {
  assert.equal(isBotrixHost('botrix.live'), true);
  assert.equal(isBotrixHost('www.botrix.live'), true);
  assert.equal(isBotrixHost('notbotrix.live'), false);
  assert.equal(isBotrixHost('botrix.live.evil.com'), false);
});

test('parseLegacyEnvWidgetUrl parses plain and quoted values', () => {
  assert.equal(
    parseLegacyEnvWidgetUrl('# c\nBOTRIX_WIDGET_URL=https://botrix.live/widget/chat/?bid=x\n'),
    'https://botrix.live/widget/chat/?bid=x',
  );
  assert.equal(
    parseLegacyEnvWidgetUrl('BOTRIX_WIDGET_URL="https://botrix.live/w?bid=y"'),
    'https://botrix.live/w?bid=y',
  );
  assert.equal(parseLegacyEnvWidgetUrl("BOTRIX_WIDGET_URL='https://a/b'"), 'https://a/b');
  assert.equal(parseLegacyEnvWidgetUrl('OTHER=1'), null);
  assert.equal(parseLegacyEnvWidgetUrl(null), null);
});
