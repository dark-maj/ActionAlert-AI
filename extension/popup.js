const $ = (id) => document.getElementById(id);

// ---------- Tabs ----------

function showTab(name) {
  for (const tab of ["Tasks", "Settings"]) {
    $(`tab${tab}`).setAttribute("aria-selected", String(tab === name));
    $(`pane${tab}`).hidden = tab !== name;
  }
}
$("tabTasks").addEventListener("click", () => showTab("Tasks"));
$("tabSettings").addEventListener("click", () => showTab("Settings"));
$("setupBtn").addEventListener("click", () => chrome.tabs.create({ url: chrome.runtime.getURL("welcome.html") }));

// ---------- To-do list ----------

function taskLink(text, href) {
  const a = document.createElement("a");
  a.textContent = text;
  a.href = href;
  a.target = "_blank";
  a.rel = "noopener noreferrer";
  return a;
}

function taskItem(task) {
  const li = document.createElement("li");
  li.classList.toggle("done", task.done);

  const box = document.createElement("input");
  box.type = "checkbox";
  box.checked = task.done;
  box.setAttribute("aria-label", `Done: ${task.title}`);
  box.addEventListener("change", () => AA.setTaskDone(task.id, box.checked));

  const body = document.createElement("div");
  body.className = "task-body";
  const title = document.createElement("div");
  title.className = "task-title";
  title.textContent = task.title;
  body.appendChild(title);

  if (task.deadline) {
    const parsed = AA.parseDeadline(task.deadline);
    const late = !task.done && parsed && parsed.date.getTime() < Date.now();
    const due = document.createElement("div");
    due.className = late ? "task-due late" : "task-due";
    due.textContent = `${late ? "Overdue" : "Due"}: ${AA.formatDeadline(task.deadline)}`;
    body.appendChild(due);
  }

  const links = document.createElement("div");
  links.className = "task-links";
  if (AA.isGmailUrl(task.url)) links.appendChild(taskLink("Open email", task.url));
  links.appendChild(taskLink("Calendar", AA.buildCalendarUrl(task)));
  const remove = document.createElement("button");
  remove.type = "button";
  remove.textContent = "Remove";
  remove.setAttribute("aria-label", `Remove: ${task.title}`);
  remove.addEventListener("click", () => AA.removeTask(task.id));
  links.appendChild(remove);
  body.appendChild(links);

  li.append(box, body);
  return li;
}

async function renderTasks() {
  const tasks = AA.sortTasks(await AA.getTasks());
  $("tasks").replaceChildren(...tasks.map(taskItem));
  $("empty").hidden = tasks.length > 0;
}

$("addForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const title = $("newTask").value.trim();
  if (!title) return;
  $("newTask").value = "";
  await AA.addTask({ id: `own-${crypto.randomUUID()}`, title });
});

// ---------- Settings ----------

function parseRules(text) {
  return Array.from(new Set((text || "").split(/[\n,]+/).map((r) => r.trim().toLowerCase()).filter(Boolean)));
}

function showRules(rules) {
  $("urgentRules").value = ((rules && rules.urgent) || []).join("\n");
  $("ignoreRules").value = ((rules && rules.ignore) || []).join("\n");
}

function syncChoices() {
  for (const id of ["ai", "improve"]) {
    $(id).disabled = !$("basic").checked;
    if (!$("basic").checked) $(id).checked = false;
  }
}
$("basic").addEventListener("change", syncChoices);

async function loadSettings() {
  const consent = await AA.getConsent();
  for (const id of ["basic", "ai", "improve"]) $(id).checked = consent[id];
  syncChoices();
  $("offNotice").hidden = consent.basic;

  const synced = await chrome.storage.sync.get({
    apiBaseUrl: AA.DEFAULT_API_URL,
    senderRules: { urgent: [], ignore: [] }
  });
  const local = await chrome.storage.local.get({ geminiApiKey: "" });
  $("apiUrl").value = synced.apiBaseUrl || AA.DEFAULT_API_URL;
  $("geminiKey").value = local.geminiApiKey;
  showRules(synced.senderRules);
}

$("saveBtn").addEventListener("click", async () => {
  const apiBaseUrl = ($("apiUrl").value || AA.DEFAULT_API_URL).trim().replace(/\/+$/, "");
  if (!AA.ALLOWED_API_URLS.includes(apiBaseUrl)) {
    $("status").textContent = `Not saved. The server address must be one of: ${AA.ALLOWED_API_URLS.join(", ")}`;
    return;
  }
  const urgent = parseRules($("urgentRules").value);
  // A sender listed in both lists stays urgent.
  const ignore = parseRules($("ignoreRules").value).filter((r) => !urgent.includes(r));
  await chrome.storage.sync.set({ apiBaseUrl, senderRules: { urgent, ignore } });
  await chrome.storage.local.set({ geminiApiKey: $("geminiKey").value.trim() });
  await AA.setConsent({ basic: $("basic").checked, ai: $("ai").checked, improve: $("improve").checked });
  $("offNotice").hidden = $("basic").checked;
  $("status").textContent = "Saved.";
});

$("resetBtn").addEventListener("click", async () => {
  $("apiUrl").value = AA.DEFAULT_API_URL;
  await chrome.storage.sync.set({ apiBaseUrl: AA.DEFAULT_API_URL });
  $("status").textContent = "Now using the live server.";
});

$("deleteBtn").addEventListener("click", async () => {
  if (!confirm("Delete your to-do list, reminders, rules and settings from this extension? This can't be undone.")) return;
  // Turn checking off first, so open Gmail tabs stop saving results.
  await AA.setConsent(AA.NO_CONSENT);
  await chrome.alarms.clearAll();
  await chrome.storage.sync.clear();
  await chrome.storage.local.clear();
  await loadSettings();
  $("status").textContent = "Deleted. ActionAlert is now off.";
});

$("testBtn").addEventListener("click", () => {
  const body = $("testBody").value.trim();
  if (!body) {
    $("result").textContent = "Enter some email text first.";
    return;
  }
  $("result").textContent = "Checking…";
  chrome.runtime.sendMessage({ type: "CLASSIFY_QUICK", subject: "", body }, (resp) => {
    const error = chrome.runtime.lastError;
    $("result").textContent = error || !resp || !resp.ok
      ? `Error: ${(resp && resp.error) || "Request failed"}`
      : `${resp.data.label === "urgent" ? "Urgent" : "Not urgent"} (${Math.round(resp.data.confidence * 100)}%)`;
  });
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes[AA.TASKS_KEY]) renderTasks();
  if (area === "sync" && changes.senderRules) showRules(changes.senderRules.newValue);
});

renderTasks();
loadSettings();
