// Keep the most recent page state until the native controller accepts this document.
window.schedulerDuo = (() => {
  let current = 0;
  let latest;
  let pendingPosition;
  let restore;
  function restoreOnce() {
    if (!pendingPosition || !restore) return;
    const saved = pendingPosition;
    pendingPosition = undefined;
    restore(saved);
  }
  function send() {
    if (current && latest) window.webkit.messageHandlers.schedulerRail.postMessage({ ...latest, generation: current });
  }
  return {
    version: 1,
    nativeFilters: true,
    set onRestore(callback) { restore = callback; restoreOnce(); },
    savePosition(position) {
      if (current) window.webkit.messageHandlers.schedulerRail.postMessage({ generation: current, position });
    },
    activate(generation, position) {
      if (generation < current) return false;
      if (generation !== current) {
        current = generation;
        pendingPosition = position;
        restoreOnce();
        send();
      }
      return Boolean(latest);
    },
    publish(state) {
      latest = state;
      send();
    },
  };
})();
