// Keep the most recent page state until the native controller accepts this document.
window.schedulerDuo = (() => {
  let current = 0;
  let latest;
  function send() {
    if (current && latest) window.webkit.messageHandlers.schedulerRail.postMessage({ ...latest, generation: current });
  }
  return {
    version: 1,
    nativeFilters: true,
    activate(generation) {
      if (generation < current) return false;
      if (generation !== current) {
        current = generation;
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
