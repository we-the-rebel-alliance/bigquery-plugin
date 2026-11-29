// Mermaid reads its theme from the page's colour scheme and follows a switch without a reload.
const scheme = () => (document.body.getAttribute("data-md-color-scheme") === "slate" ? "dark" : "default");

const render = () => {
  if (typeof mermaid === "undefined") return;
  mermaid.initialize({ startOnLoad: false, theme: scheme() });
  mermaid.run({ querySelector: ".mermaid" });
};

document.addEventListener("DOMContentLoaded", render);
const observer = new MutationObserver(render);
observer.observe(document.body, { attributes: true, attributeFilter: ["data-md-color-scheme"] });
