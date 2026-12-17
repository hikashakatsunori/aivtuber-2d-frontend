/**
 * Chat panel renderer: header chrome (heart title, status dot, drag handle,
 * pin / transparency / settings / close buttons, glass + solid themes) with
 * the official BotRix multistream widget embedded where the message list used
 * to be.
 *
 * Why embed: the widget page (the exact URL OBS loads) is BotRix's own
 * display client. It maintains every platform connection — twitch, youtube
 * AND kick — normalizes, styles, and scrolls the messages itself. All three
 * platforms work with zero protocol code on our side, and the panel keeps its
 * native look around it.
 *
 * The widget URL is stored encrypted in the local SQLite database (via the
 * main process / OS keystore) and configured from the settings sheet in this
 * panel — there is no .env file anymore.
 */

const api = window.chatPanel;

const statusEl = document.getElementById('chat-status');
const pinBtn = document.getElementById('btn-pin');
const transparentBtn = document.getElementById('btn-transparent');
const settingsBtn = document.getElementById('btn-settings');
const frame = document.getElementById('chat-frame');
const viewerWrap = document.getElementById('viewer-counts');
const viewerPills = {
  twitch: viewerWrap.querySelector('.vc-twitch .n'),
  youtube: viewerWrap.querySelector('.vc-youtube .n'),
  kick: viewerWrap.querySelector('.vc-kick .n'),
};
const viewerPillEls = {
  twitch: viewerWrap.querySelector('.vc-twitch'),
  youtube: viewerWrap.querySelector('.vc-youtube'),
  kick: viewerWrap.querySelector('.vc-kick'),
};
const settingsPanel = document.getElementById('settings-panel');
const widgetInput = document.getElementById('widget-url-input');
const toggleUrlBtn = document.getElementById('btn-toggle-url');
const saveWidgetBtn = document.getElementById('btn-save-widget');
const cancelSettingsBtn = document.getElementById('btn-cancel-settings');
const clearWidgetBtn = document.getElementById('btn-clear-widget');
const settingsError = document.getElementById('settings-error');

let currentUrl = null;
let frameLoadAbort = null;
let loadWatch = null;

// status line: cosmetic now — the widget manages its own connection; we
// label the source so it's visible at a glance. Built with DOM APIs,
// never innerHTML.
function setStatus(text, live) {
  statusEl.classList.toggle('live', Boolean(live));
  statusEl.replaceChildren();
  const dot = document.createElement('span');
  dot.className = 'dot';
  statusEl.appendChild(dot);
  const label = document.createElement('span');
  label.textContent = text;
  statusEl.appendChild(label);
}

/* ------------------------------------------------------------- settings --- */

function setSettingsError(message) {
  if (message) {
    settingsError.textContent = message;
    settingsError.hidden = false;
  } else {
    settingsError.textContent = '';
    settingsError.hidden = true;
  }
}

function openSettings() {
  setSettingsError('');
  widgetInput.value = currentUrl || '';
  widgetInput.type = 'password';
  toggleUrlBtn.textContent = 'Show';
  clearWidgetBtn.disabled = !currentUrl;
  document.body.classList.add('settings-open');
  settingsPanel.setAttribute('aria-hidden', 'false');
  settingsBtn.classList.add('active');
  // Focus after the panel becomes visible.
  requestAnimationFrame(() => {
    try {
      widgetInput.focus();
      widgetInput.select();
    } catch {
      /* focus is best-effort */
    }
  });
}

function closeSettings() {
  document.body.classList.remove('settings-open');
  settingsPanel.setAttribute('aria-hidden', 'true');
  settingsBtn.classList.remove('active');
  setSettingsError('');
}

/* --------------------------------------------------------- widget iframe --- */

function clearLoadWatch() {
  if (loadWatch) {
    clearTimeout(loadWatch);
    loadWatch = null;
  }
}

/** Apply a validated widget URL (or null/empty to show nothing). Cleans up
 * the previous frame listeners/timers so switching URLs never leaves a stale
 * timeout or lets an old load event flip the status to "live". */
function applyWidgetUrl(url) {
  clearLoadWatch();
  if (frameLoadAbort) {
    frameLoadAbort.abort();
    frameLoadAbort = null;
  }
  currentUrl = typeof url === 'string' && url ? url : null;
  clearWidgetBtn.disabled = !currentUrl;

  if (!currentUrl) {
    frame.src = 'about:blank';
    setStatus('no widget URL configured — open settings to add it', false);
    return;
  }
  let parsed = null;
  try {
    parsed = new URL(currentUrl);
  } catch {
    /* malformed stored config — handled below */
  }
  if (!parsed || parsed.protocol !== 'https:') {
    frame.src = 'about:blank';
    setStatus('widget URL must be https:// — open settings to fix it', false);
    return;
  }

  setStatus('connecting…', false);
  frameLoadAbort = new AbortController();
  const { signal } = frameLoadAbort;
  frame.addEventListener(
    'load',
    () => {
      clearLoadWatch();
      setStatus(`chat widget · ${parsed.hostname}`, true);
    },
    { once: true, signal },
  );
  frame.addEventListener(
    'error',
    () => {
      clearLoadWatch();
      setStatus('widget failed to load — check the widget URL in settings', false);
    },
    { once: true, signal },
  );
  // A load failure (bad bid, widget down, host refuses embedding) can leave
  // the frame blank without firing a useful error — surface it after a grace
  // window instead of showing "connecting…" forever.
  loadWatch = setTimeout(() => {
    loadWatch = null;
    setStatus('widget failed to load — check the widget URL in settings', false);
  }, 15000);

  frame.src = currentUrl;
}

// ---- wire buttons ------------------------------------------------------------

pinBtn.addEventListener('click', async () => {
  const on = await api.togglePin(); // invoke() returns a Promise — await it,
  pinBtn.classList.toggle('active', on); // or the button state desyncs
});

transparentBtn.addEventListener('click', async () => {
  const on = await api.toggleTransparent(); // true = transparent OFF (solid)
  document.body.classList.toggle('opaque', on);
  transparentBtn.classList.toggle('active', !on);
});

settingsBtn.addEventListener('click', () => {
  if (document.body.classList.contains('settings-open')) closeSettings();
  else openSettings();
});

cancelSettingsBtn.addEventListener('click', closeSettings);

toggleUrlBtn.addEventListener('click', () => {
  const show = widgetInput.type === 'password';
  widgetInput.type = show ? 'text' : 'password';
  toggleUrlBtn.textContent = show ? 'Hide' : 'Show';
});

saveWidgetBtn.addEventListener('click', async () => {
  setSettingsError('');
  const value = widgetInput.value.trim();
  saveWidgetBtn.disabled = true;
  try {
    const res = await api.setWidgetUrl(value);
    if (!res || !res.ok) {
      setSettingsError((res && res.error) || 'Could not save the widget URL.');
      return;
    }
    applyWidgetUrl(res.url || null);
    closeSettings();
  } catch (err) {
    console.error('[chat] save widget URL failed:', err);
    setSettingsError('Could not save the widget URL.');
  } finally {
    saveWidgetBtn.disabled = false;
  }
});

clearWidgetBtn.addEventListener('click', async () => {
  setSettingsError('');
  if (!currentUrl) return;
  clearWidgetBtn.disabled = true;
  try {
    const res = await api.setWidgetUrl('');
    if (!res || !res.ok) {
      setSettingsError((res && res.error) || 'Could not clear the widget URL.');
      return;
    }
    applyWidgetUrl(null);
    widgetInput.value = '';
    closeSettings();
  } catch (err) {
    console.error('[chat] clear widget URL failed:', err);
    setSettingsError('Could not clear the widget URL.');
  } finally {
    clearWidgetBtn.disabled = !currentUrl;
  }
});

widgetInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    saveWidgetBtn.click();
  }
});

if (api.onOpenSettings) {
  api.onOpenSettings(() => {
    if (!document.body.classList.contains('settings-open')) openSettings();
  });
}

document.getElementById('btn-close').addEventListener('click', () => api.close());

// ---- viewer counts ------------------------------------------------------------
// Pushed from the main process every ~30s (BotRix viewers REST polling).
// One pill per platform behind the title: [icon] count; green when that
// platform has viewers, gray at 0. Counts are textContent — safe updates.

api.onViewers((v) => {
  viewerWrap.style.display = 'inline-flex';
  for (const [platform, numEl, pillEl] of [
    ['twitch', viewerPills.twitch, viewerPillEls.twitch],
    ['youtube', viewerPills.youtube, viewerPillEls.youtube],
    ['kick', viewerPills.kick, viewerPillEls.kick],
  ]) {
    const n = v && Number.isFinite(Number(v[platform])) ? Math.max(0, Number(v[platform])) : 0;
    numEl.textContent = String(n);
    pillEl.classList.toggle('live', n > 0);
  }
});

// ---- initial state ------------------------------------------------------------

(async () => {
  try {
    const st = await api.getState();
    pinBtn.classList.toggle('active', st.pinned);
    document.body.classList.toggle('opaque', !st.transparent);
    transparentBtn.classList.toggle('active', !st.transparent);
  } catch (err) {
    console.error('[chat] failed to load panel state:', err);
  }

  try {
    const url = await api.getWidgetUrl();
    applyWidgetUrl(url);
    // First run / cleared config: open the settings sheet so setting up the
    // widget is immediate instead of showing an empty frame.
    if (!url) openSettings();
  } catch (err) {
    console.error('[chat] failed to read widget URL:', err);
    applyWidgetUrl(null);
    setStatus('could not read widget configuration', false);
  }
})();
