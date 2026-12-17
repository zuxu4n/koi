// Fullscreen, with the WebKit prefix handled in one place. Shared by the HUD button and the F key.
// `supported` is false on iPhone Safari (which only allows fullscreen video), so the HUD can hide
// its button there.

const doc = document;
const root = doc.documentElement;

const request = root.requestFullscreen || root.webkitRequestFullscreen;
const exit = doc.exitFullscreen || doc.webkitExitFullscreen;

export const fullscreen = {
  get supported() {
    return !!request && !!exit && (doc.fullscreenEnabled === true || doc.webkitFullscreenEnabled === true);
  },

  get active() {
    return !!(doc.fullscreenElement || doc.webkitFullscreenElement);
  },

  /** Enter or leave fullscreen. Must be called from a user gesture. Never throws. */
  toggle() {
    if (!this.supported) return;
    try {
      const result = this.active ? exit.call(doc) : request.call(root, { navigationUI: 'hide' });
      if (result && typeof result.catch === 'function') result.catch(() => {});
    } catch {
      // Refused (no user gesture, permissions policy…): staying windowed is fine.
    }
  },

  /** Subscribe to changes; returns an unsubscribe function. */
  onChange(fn) {
    doc.addEventListener('fullscreenchange', fn);
    doc.addEventListener('webkitfullscreenchange', fn);
    return () => {
      doc.removeEventListener('fullscreenchange', fn);
      doc.removeEventListener('webkitfullscreenchange', fn);
    };
  },
};
