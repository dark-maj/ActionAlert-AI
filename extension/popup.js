const DEFAULT_API_URL = "https://actionalert-ai.onrender.com";

const apiUrlInput = document.getElementById("apiUrl");
const geminiKeyInput = document.getElementById("geminiKey");
const statusEl = document.getElementById("status");
const testBodyEl = document.getElementById("testBody");
const resultEl = document.getElementById("result");

chrome.storage.sync.get({ apiBaseUrl: DEFAULT_API_URL, geminiApiKey: "" }, (stored) => {
  apiUrlInput.value = stored.apiBaseUrl || DEFAULT_API_URL;
  geminiKeyInput.value = stored.geminiApiKey || "";
});

document.getElementById("saveBtn").addEventListener("click", () => {
  const value = (apiUrlInput.value || DEFAULT_API_URL).trim().replace(/\/+$/, "");
  const geminiApiKey = (geminiKeyInput.value || "").trim();
  chrome.storage.sync.set({ apiBaseUrl: value, geminiApiKey }, () => {
    statusEl.textContent = `Saved settings (${value}).`;
  });
});

document.getElementById("resetBtn").addEventListener("click", () => {
  apiUrlInput.value = DEFAULT_API_URL;
  chrome.storage.sync.set({ apiBaseUrl: DEFAULT_API_URL }, () => {
    statusEl.textContent = "Reset to live Render URL.";
  });
});

document.getElementById("testBtn").addEventListener("click", () => {
  const body = testBodyEl.value.trim();
  if (!body) {
    resultEl.textContent = "Enter some email text first.";
    return;
  }
  resultEl.textContent = "Classifying…";
  chrome.runtime.sendMessage(
    { type: "CLASSIFY_EMAIL", subject: "", body },
    (resp) => {
      if (!resp || !resp.ok) {
        resultEl.textContent = `Error: ${(resp && resp.error) || "Request failed"}`;
        return;
      }
      const d = resp.data;
      const lines = [`Label: ${d.label} (${Math.round(d.confidence * 100)}%)`];
      if (d.deadline) lines.push(`Deadline: ${d.deadline}`);
      if (d.actions && d.actions.length) {
        lines.push("Actions:\n- " + d.actions.join("\n- "));
      }
      resultEl.textContent = lines.join("\n");
    }
  );
});

