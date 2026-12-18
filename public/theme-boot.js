// Picks the Control UI theme variant before first paint: <id> is the dark one, <id>-light the light one.
// Mode "system" follows the device (prefers-color-scheme) and live changes; the server sets data-orch-theme / data-orch-mode on <html>.
(() => {
  const root = document.documentElement;
  const id = root.dataset.orchTheme || "manuscript";
  const mode = root.dataset.orchMode || "system";
  const mq = matchMedia("(prefers-color-scheme: light)");
  const apply = () => {
    const light = mode === "light" || (mode === "system" && mq.matches);
    root.dataset.theme = light ? `${id}-light` : id;
    root.style.colorScheme = light ? "light" : "dark";
    paintMeta();
  };
  // The browser/status-bar color follows the page background once the theme sheet is in.
  const paintMeta = () => {
    const m = document.querySelector('meta[name="theme-color"]');
    if (!m || !document.body) return;
    const c = getComputedStyle(document.body).backgroundColor;
    if (c && c !== "rgba(0, 0, 0, 0)") m.setAttribute("content", c);
  };
  apply();
  mq.addEventListener?.("change", apply);
  addEventListener("load", paintMeta);
})();
