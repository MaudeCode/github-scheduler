// The installed client offers this protocol to the served page. Older sites retain their navigation.
window.schedulerDuo = {
  version: 1,
  nativeFilters: true,
  publish(state) { window.webkit.messageHandlers.schedulerRail.postMessage(state); },
};
