const LANG = (navigator.language || "").toLowerCase().startsWith("it") ? "it" : "en";
document.documentElement.lang = LANG;
const view = document.getElementById("view");

// el builds an element; text always goes in as text.
function el(tag, props, ...children) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (k.startsWith("on")) e.addEventListener(k.slice(2), v);
    else if (k in e && k !== "list") e[k] = v; else e.setAttribute(k, v);
  }
  e.append(...children.flat().filter((c) => c != null && c !== false));
  return e;
}
function show(...children) { view.replaceChildren(...children.flat().filter(Boolean)); const h = view.querySelector("h1"); if (h) { h.tabIndex = -1; h.focus({ preventScroll: true }); h.style.outline = "none"; } }
// info is a title with a small "i": the bubble opens with the mouse, the keyboard or a tap, and Escape closes it.
let bubbles = 0;
function info(title, body) {
  const id = "info" + ++bubbles;
  const bubble = el("span", { className: "bubble", id, hidden: true }, body);
  const open = (on) => { bubble.hidden = !on; button.setAttribute("aria-expanded", String(on)); };
  const button = el("button", { type: "button", className: "info", "aria-label": T.info + " " + title, "aria-describedby": id, "aria-expanded": "false",
    onfocus: () => open(true), onblur: () => open(false), onclick: () => { button.focus(); open(true); }, onkeydown: (e) => { if (e.key === "Escape") open(false); } }, "i");
  return el("div", { className: "titled", onpointerenter: (e) => { if (e.pointerType === "mouse") open(true); }, onpointerleave: (e) => { if (e.pointerType === "mouse" && document.activeElement !== button) open(false); } }, el("b", {}, title), button, bubble);
}
