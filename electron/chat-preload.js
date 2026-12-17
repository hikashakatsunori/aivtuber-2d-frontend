const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('chatPanel', {
  /** Toggle always-on-top for this window. Returns the new state. */
  togglePin: () => ipcRenderer.invoke('chat:toggle-pin'),
  /** Toggle background transparency. Returns true when now OPAQUE. */
  toggleTransparent: () => ipcRenderer.invoke('chat:toggle-transparent'),
  /** Close the chat panel window. */
  close: () => ipcRenderer.send('chat:close'),

  /** The BotRix multistream widget URL to embed (decrypted from SQLite). */
  getWidgetUrl: () => ipcRenderer.invoke('chat:get-widget-url'),

  /** Validate + save (or clear, with an empty string) the widget URL.
   * Resolves to { ok: true, url } or { ok: false, error }. */
  setWidgetUrl: (url) => ipcRenderer.invoke('chat:set-widget-url', url),

  /** Main process asks the panel to open the widget settings sheet. */
  onOpenSettings: (cb) => {
    const listener = () => cb();
    ipcRenderer.on('chat:open-settings', listener);
    return () => ipcRenderer.removeListener('chat:open-settings', listener);
  },

  /** Viewer counts: { total, twitch, youtube, kick } pushed every ~30s. */
  onViewers: (cb) => {
    const listener = (_e, payload) => cb(payload);
    ipcRenderer.on('chat:viewers', listener);
    return () => ipcRenderer.removeListener('chat:viewers', listener);
  },

  /** Persistent-ish window state for the renderer to restore its UI from. */
  getState: () => ipcRenderer.invoke('chat:get-state'),
});
