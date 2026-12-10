const boxes = ["basic", "ai", "improve"].map((id) => document.getElementById(id));
const [basic, ai, improve] = boxes;
const statusEl = document.getElementById("status");

function sync() {
  // The other two only make sense when checking is on.
  for (const box of [ai, improve]) {
    box.disabled = !basic.checked;
    if (!basic.checked) box.checked = false;
  }
}

AA.getConsent().then((consent) => {
  for (const box of boxes) box.checked = consent[box.id];
  sync();
});
basic.addEventListener("change", sync);

document.getElementById("start").addEventListener("click", async () => {
  if (!basic.checked) {
    statusEl.textContent = "Tick “Check my emails for urgency” to start, or close this page to leave it off.";
    return;
  }
  await AA.setConsent({ basic: true, ai: ai.checked, improve: improve.checked });
  document.getElementById("setup").hidden = true;
  document.getElementById("guide").hidden = false;
  window.scrollTo(0, 0);
});
