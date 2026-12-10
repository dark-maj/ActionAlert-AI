// Helpers used by the Gmail page, the popup, the welcome page and the background worker.
globalThis.AA = (() => {
  const TASKS_KEY = "aaTasks";
  const CONSENT_KEY = "aaConsent";
  const MAX_TASKS = 300;
  const DEFAULT_API_URL = "https://actionalert-ai.onrender.com";
  // Email text is only ever sent to these addresses.
  const ALLOWED_API_URLS = [DEFAULT_API_URL, "http://127.0.0.1:8000", "http://localhost:8000"];
  // basic: check emails at all. ai: send urgent emails to Gemini. improve: share corrections.
  const NO_CONSENT = { basic: false, ai: false, improve: false };

  function normalizeConsent(raw) {
    const c = raw || {};
    const basic = c.basic === true;
    return { basic, ai: basic && c.ai === true, improve: basic && c.improve === true };
  }

  async function getConsent() {
    const stored = await chrome.storage.local.get({ [CONSENT_KEY]: NO_CONSENT });
    return normalizeConsent(stored[CONSENT_KEY]);
  }

  async function setConsent(consent) {
    await chrome.storage.local.set({ [CONSENT_KEY]: normalizeConsent(consent) });
  }

  // Short fingerprint, so saved results don't contain the email's text.
  function hashText(text) {
    let h1 = 0xdeadbeef;
    let h2 = 0x41c6ce57;
    for (let i = 0; i < text.length; i++) {
      const ch = text.charCodeAt(i);
      h1 = Math.imul(h1 ^ ch, 2654435761);
      h2 = Math.imul(h2 ^ ch, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
  }

  // Login codes never need an urgency check, so they never leave the browser.
  function hasLoginCode(text) {
    return /\botp\b|\bone[- ]time (pass(word|code)?|pin|code)\b|\b(verification|login|log-in|sign-in|authentication) code\b|\bpassword reset\b|\breset your password\b/i
      .test(text || "");
  }

  function isGmailUrl(url) {
    return typeof url === "string" && url.startsWith("https://mail.google.com/");
  }

  // ---------- Deadlines and calendar ----------

  function parseDeadline(raw) {
    if (!raw) return null;
    const text = String(raw).trim();
    const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(text);
    // Date-only ISO strings parse as UTC midnight; read them as local dates instead.
    const date = dateOnly ? new Date(`${text}T23:59:00`) : new Date(text);
    if (Number.isNaN(date.getTime())) return null;
    return { date, dateOnly, text };
  }

  function formatDeadline(raw) {
    const parsed = parseDeadline(raw);
    if (!parsed) return raw ? String(raw) : "";
    const day = { weekday: "short", day: "numeric", month: "short", year: "numeric" };
    return parsed.date.toLocaleString([], parsed.dateOnly ? day : { ...day, hour: "numeric", minute: "2-digit" });
  }

  function toCalendarUtc(date) {
    return date.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
  }

  function buildCalendarUrl({ title, deadline, actions, url }) {
    const parsed = parseDeadline(deadline);
    const lines = [];
    if (Array.isArray(actions) && actions.length) {
      lines.push("Action items:", ...actions.map((a) => `- ${a}`), "");
    }
    if (deadline) lines.push(`Deadline: ${formatDeadline(deadline)}`);
    if (url) lines.push(`Email: ${url}`);

    const params = new URLSearchParams({
      action: "TEMPLATE",
      text: title || "ActionAlert AI deadline",
      details: lines.join("\n")
    });
    if (parsed && parsed.dateOnly) {
      const next = new Date(`${parsed.text}T00:00:00`);
      next.setDate(next.getDate() + 1);
      const end = `${next.getFullYear()}${String(next.getMonth() + 1).padStart(2, "0")}${String(next.getDate()).padStart(2, "0")}`;
      params.set("dates", `${parsed.text.replace(/-/g, "")}/${end}`);
    } else if (parsed) {
      // 30-minute block that ends at the deadline.
      const start = new Date(parsed.date.getTime() - 30 * 60 * 1000);
      params.set("dates", `${toCalendarUtc(start)}/${toCalendarUtc(parsed.date)}`);
    }
    return `https://calendar.google.com/calendar/render?${params.toString()}`;
  }

  // ---------- To-do list (kept only in this browser) ----------

  async function getTasks() {
    const stored = await chrome.storage.local.get({ [TASKS_KEY]: [] });
    return Array.isArray(stored[TASKS_KEY]) ? stored[TASKS_KEY] : [];
  }

  async function addTask({ id, title, deadline, actions, url }) {
    const tasks = await getTasks();
    const existing = tasks.find((t) => t.id === id);
    if (existing) {
      // Added from the inbox first, opened later: fill in what we know now.
      existing.deadline = deadline || existing.deadline;
      if (actions && actions.length) existing.actions = actions;
      existing.done = false;
    } else {
      tasks.push({
        id,
        title: (title || "Email").slice(0, 300),
        deadline: deadline || null,
        actions: actions || [],
        url: isGmailUrl(url) ? url : "",
        done: false,
        added: Date.now()
      });
    }
    // Over the limit: drop finished tasks first, oldest first.
    while (tasks.length > MAX_TASKS) {
      const doneIdx = tasks.findIndex((t) => t.done);
      tasks.splice(doneIdx >= 0 ? doneIdx : 0, 1);
    }
    await chrome.storage.local.set({ [TASKS_KEY]: tasks });
  }

  async function setTaskDone(id, done) {
    const tasks = await getTasks();
    const task = tasks.find((t) => t.id === id);
    if (task) task.done = done;
    await chrome.storage.local.set({ [TASKS_KEY]: tasks });
  }

  async function removeTask(id) {
    const tasks = await getTasks();
    await chrome.storage.local.set({ [TASKS_KEY]: tasks.filter((t) => t.id !== id) });
  }

  // Unfinished first, then soonest deadline, then oldest.
  function sortTasks(tasks) {
    const due = (t) => {
      const parsed = parseDeadline(t.deadline);
      return parsed ? parsed.date.getTime() : Number.MAX_SAFE_INTEGER;
    };
    return [...tasks].sort((a, b) => Number(a.done) - Number(b.done) || due(a) - due(b) || a.added - b.added);
  }

  return {
    TASKS_KEY, CONSENT_KEY, DEFAULT_API_URL, ALLOWED_API_URLS, NO_CONSENT,
    normalizeConsent, getConsent, setConsent, hashText, hasLoginCode, isGmailUrl,
    parseDeadline, formatDeadline, buildCalendarUrl,
    getTasks, addTask, setTaskDone, removeTask, sortTasks
  };
})();
