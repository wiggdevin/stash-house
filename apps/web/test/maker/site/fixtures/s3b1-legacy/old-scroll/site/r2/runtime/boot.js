/* Boot vendored ScrollCraft runtime with zero inline script (CSP script-src 'self' safe). */
(function () {
  if (window.ScrollCraft && typeof window.ScrollCraft.mount === "function") {
    window.ScrollCraft.mount(document);
  }
})();
