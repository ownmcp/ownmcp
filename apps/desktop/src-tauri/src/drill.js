(() => {
  const press = WANTED;
  const row = document.querySelector("[data-part=version]");
  const button = row?.querySelector("[data-part=update] button");
  const label = button?.textContent.trim() ?? null;
  const state = { path: location.pathname, words: [...(row?.querySelectorAll("p") ?? [])].map((line) => line.textContent), button: label };
  if (press !== null && label === press && button.ariaDisabled !== "true" && !button.disabled && window.__OWNMCP_DRILL_DONE__ !== true) {
    window.__OWNMCP_DRILL_DONE__ = true;
    button.click();
  }
  return state;
})();
