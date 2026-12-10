importScripts("shared.js");

async function getSettings() {
  const { apiBaseUrl, geminiApiKey: syncedKey } = await chrome.storage.sync.get({
    apiBaseUrl: AA.DEFAULT_API_URL,
    geminiApiKey: ""
  });
  let { geminiApiKey } = await chrome.storage.local.get({ geminiApiKey: "" });
  if (syncedKey) {
    // Older versions synced the key to the Google account; keep it on this computer only.
    geminiApiKey = geminiApiKey || syncedKey;
    await chrome.storage.local.set({ geminiApiKey });
    await chrome.storage.sync.remove("geminiApiKey");
  }
  const baseUrl = (apiBaseUrl || "").replace(/\/+$/, "");
  return {
    baseUrl: AA.ALLOWED_API_URLS.includes(baseUrl) ? baseUrl : AA.DEFAULT_API_URL,
    geminiApiKey: (geminiApiKey || "").trim()
  };
}

async function postJson(path, payload, includeGeminiKey = false) {
  const { baseUrl, geminiApiKey } = await getSettings();
  const headers = { "Content-Type": "application/json" };
  if (includeGeminiKey && geminiApiKey) {
    headers["X-Gemini-Api-Key"] = geminiApiKey;
  }

  const response = await fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers,
    body: JSON.stringify(payload)
  });

  if (!response.ok) {
    let detail = `HTTP ${response.status}`;
    try {
      const err = await response.json();
      if (err && err.detail) detail = err.detail;
    } catch (_) {
      // Ignore non-JSON error pages.
    }
    const error = new Error(detail);
    error.status = response.status;
    throw error;
  }

  return await response.json();
}

async function warmUpBackend() {
  if (!(await AA.getConsent()).basic) return;
  const { baseUrl } = await getSettings();
  try {
    await fetch(`${baseUrl}/health`, { method: "GET" });
  } catch (_) {
    // Best-effort warm-up; ignore errors.
  }
}

// ---------- First run and to-do count ----------

chrome.runtime.onInstalled.addListener(async () => {
  updateBadge();
  if (!(await AA.getConsent()).basic) {
    chrome.tabs.create({ url: chrome.runtime.getURL("welcome.html") });
  }
});

async function updateBadge() {
  const open = (await AA.getTasks()).filter((t) => !t.done).length;
  chrome.action.setBadgeBackgroundColor({ color: "#d93025" });
  chrome.action.setBadgeText({ text: open ? String(open) : "" });
}

chrome.runtime.onStartup.addListener(updateBadge);
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes[AA.TASKS_KEY]) updateBadge();
});

// ---------- Snooze reminders (chrome.alarms + notifications) ----------

const SNOOZE_STORAGE_KEY = "aaSnoozes";
const SNOOZE_PREFIX = "aa-snooze:";

async function getSnoozes() {
  const stored = await chrome.storage.local.get({ [SNOOZE_STORAGE_KEY]: {} });
  return stored[SNOOZE_STORAGE_KEY] || {};
}

async function createSnooze({ when, subject, deadline, url }) {
  const whenMs = Number(when);
  if (!Number.isFinite(whenMs)) throw new Error("Invalid reminder time");
  const id = `${SNOOZE_PREFIX}${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const snoozes = await getSnoozes();
  snoozes[id] = { subject: subject || "", deadline: deadline || null, url: url || "", when: whenMs };
  await chrome.storage.local.set({ [SNOOZE_STORAGE_KEY]: snoozes });
  await chrome.alarms.create(id, { when: Math.max(whenMs, Date.now() + 1000) });
  return { id, when: whenMs };
}

async function removeSnooze(id) {
  const snoozes = await getSnoozes();
  const info = snoozes[id];
  delete snoozes[id];
  await chrome.storage.local.set({ [SNOOZE_STORAGE_KEY]: snoozes });
  return info;
}

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (!alarm.name.startsWith(SNOOZE_PREFIX)) return;
  const snoozes = await getSnoozes();
  const info = snoozes[alarm.name];
  if (!info) return;
  chrome.notifications.create(alarm.name, {
    type: "basic",
    iconUrl: chrome.runtime.getURL("icons/icon128.png"),
    title: "ActionAlert AI reminder",
    message: info.deadline ? `${info.subject}\nDeadline: ${info.deadline}` : info.subject || "Snoozed email",
    priority: 2,
    requireInteraction: true
  });
});

chrome.notifications.onClicked.addListener(async (notificationId) => {
  if (!notificationId.startsWith(SNOOZE_PREFIX)) return;
  const info = await removeSnooze(notificationId);
  chrome.notifications.clear(notificationId);
  if (info && info.url && AA.isGmailUrl(info.url)) {
    chrome.tabs.create({ url: info.url });
  }
});

chrome.notifications.onClosed.addListener((notificationId) => {
  if (notificationId.startsWith(SNOOZE_PREFIX)) removeSnooze(notificationId);
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message) return false;

  if (message.type === "WARM_UP") {
    warmUpBackend().then(() => sendResponse({ ok: true }));
    return true;
  }

  if (message.type === "SNOOZE") {
    createSnooze(message)
      .then((data) => sendResponse({ ok: true, data }))
      .catch((err) => sendResponse({ ok: false, error: err.message || "Could not set reminder" }));
    return true;
  }

  // need: which permission the person must have given before this data is sent.
  const email = { subject: (message.subject || "").slice(0, 500), body: (message.body || "").slice(0, 6000) };
  const routes = {
    CLASSIFY_QUICK: { need: "basic", run: () => postJson("/classify/quick", email) },
    CLASSIFY_BATCH: {
      need: "basic",
      run: () =>
        postJson("/classify/batch", {
          items: (message.items || []).slice(0, 50).map((i) => ({
            subject: (i.subject || "").slice(0, 500),
            body: (i.body || "").slice(0, 500)
          }))
        })
    },
    EXTRACT_DETAILS: {
      need: "ai",
      run: () => postJson("/extract", { ...email, date: (message.date || "").slice(0, 100) || null }, true)
    },
    SUBMIT_FEEDBACK: {
      need: "improve",
      run: () =>
        postJson("/feedback", {
          text: (message.text || "").slice(0, 2000),
          predicted_label: message.predicted_label || "",
          correct_label: message.correct_label || ""
        })
    }
  };

  const route = routes[message.type];
  if (!route) return false;

  AA.getConsent()
    .then((consent) => {
      if (!consent[route.need]) throw new Error("This is turned off in ActionAlert settings.");
      return route.run();
    })
    .then((data) => sendResponse({ ok: true, data }))
    .catch((err) =>
      sendResponse({ ok: false, status: err.status || 0, error: err.message || "Request failed" })
    );

  return true; // Keep message channel open for async response.
});
