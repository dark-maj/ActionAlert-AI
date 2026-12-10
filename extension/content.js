(() => {
  const CARD_ID = "actionalert-ai-card";
  const CACHE_STORAGE_KEY = "aaEmailCache3";
  const TODO_STORAGE_KEY = "aaTodos2";
  const INBOX_STORAGE_KEY = "aaInboxCache2";
  // 1.0 saved email text; 1.1.0 saved results that could disagree with the inbox.
  const OLD_STORAGE_KEYS = ["aaEmailCache", "aaTodos", "aaEmailCache2", "aaInboxCache"];
  // The model learned from short texts. Long emails with footers make it miss urgent
  // ones, so judge urgency on about as much text as Gmail's preview shows.
  const URGENCY_BODY_CHARS = 100;
  const MAX_CACHE_ENTRIES = 100;
  const MAX_TODO_ENTRIES = 200;
  const MAX_INBOX_ENTRIES = 500;
  const MAX_INBOX_ROWS = 50;
  // Below these, the model is guessing: show no tag rather than a wrong one.
  const INBOX_URGENT_THRESHOLD = 0.58;
  const INBOX_NOT_URGENT_THRESHOLD = 0.55;
  const BATCH_RETRY_MIN_MS = 15 * 1000;
  const BATCH_RETRY_MAX_MS = 5 * 60 * 1000;
  const SNOOZE_LEAD_MS = 60 * 60 * 1000;
  const CATEGORY_LABELS = {
    domain_expiry: "Domain Expiry",
    billing: "Billing",
    security: "Security",
    deadline: "Deadline",
    meeting: "Meeting",
    other: "Urgent"
  };
  // Mail providers where muting the whole domain would be far too broad.
  const SHARED_MAIL_DOMAINS = new Set([
    "gmail.com", "googlemail.com", "outlook.com", "hotmail.com", "live.com",
    "yahoo.com", "icloud.com", "me.com", "proton.me", "protonmail.com", "aol.com"
  ]);

  const cache = new Map();
  const batchCache = new Map();
  const openedVerdicts = new Map(); // results and corrections from opened emails
  const inboxResults = new Map(); // what the inbox list showed, so an opened email agrees with it
  let todoState = {};
  let taskIds = new Set();
  let consent = AA.NO_CONSENT;
  let senderRules = { urgent: [], ignore: [] };
  let cacheLoading = null;
  let debounceTimer = null;
  let lastKey = null;
  let batchInFlight = false;
  let batchFailures = 0;
  let batchRetryAt = 0;

  // After the extension is reloaded or updated, the copy already running in an open
  // Gmail tab loses its chrome.* access and every call throws.
  function extensionAlive() {
    try {
      return Boolean(chrome.runtime && chrome.runtime.id);
    } catch (_) {
      return false;
    }
  }

  // Same email in the inbox list and when opened: sender + subject.
  function verdictKey(sender, subject) {
    return AA.hashText(`${(sender || "").toLowerCase()}|${(subject || "").trim().toLowerCase()}`);
  }

  function normalizeRules(raw) {
    const clean = (list) =>
      Array.from(new Set((Array.isArray(list) ? list : []).map((r) => String(r).trim().toLowerCase()).filter(Boolean)));
    return { urgent: clean(raw && raw.urgent), ignore: clean(raw && raw.ignore) };
  }

  function loadCache() {
    if (!cacheLoading) cacheLoading = readStorage();
    return cacheLoading;
  }

  async function readStorage() {
    try {
      consent = await AA.getConsent();
      const stored = await chrome.storage.local.get({
        [CACHE_STORAGE_KEY]: [],
        [TODO_STORAGE_KEY]: {},
        [INBOX_STORAGE_KEY]: { batch: [], opened: [] }
      });
      for (const [k, v] of stored[CACHE_STORAGE_KEY]) cache.set(k, v);
      for (const [k, v] of stored[INBOX_STORAGE_KEY].batch) batchCache.set(k, v);
      for (const [k, v] of stored[INBOX_STORAGE_KEY].opened) openedVerdicts.set(k, v);
      await keepOldCorrections();
      todoState = stored[TODO_STORAGE_KEY] || {};
      taskIds = new Set((await AA.getTasks()).map((t) => t.id));
      const synced = await chrome.storage.sync.get({ senderRules: { urgent: [], ignore: [] } });
      senderRules = normalizeRules(synced.senderRules);
      await chrome.storage.local.remove(OLD_STORAGE_KEYS);
    } catch (_) {
      // Fall back to in-memory state if storage is unavailable.
    }
  }

  // Drop results saved by 1.1.0, but keep the tags the person corrected (confidence 1).
  async function keepOldCorrections() {
    const old = await chrome.storage.local.get({ aaEmailCache2: [], aaInboxCache: { opened: [] } });
    const corrected = ([, v]) => v && v.confidence === 1;
    for (const [k, v] of old.aaEmailCache2.filter(corrected)) cache.set(k, v);
    for (const [k, v] of old.aaInboxCache.opened.filter(corrected)) openedVerdicts.set(k, v);
    if (cache.size) await saveToCache();
    if (openedVerdicts.size) await saveInboxCache();
  }

  // Find results by Gmail's conversation id. Sender + subject is only a fallback, because
  // companies reuse the same subject for different emails.
  function putByEmail(map, email, value) {
    const entry = { ...value, threadId: email.threadId };
    for (const key of [email.threadId, email.emailKey]) {
      if (!key) continue;
      map.delete(key);
      map.set(key, entry);
    }
  }

  function getByEmail(map, email) {
    if (email.threadId && map.has(email.threadId)) return map.get(email.threadId);
    const entry = map.get(email.emailKey);
    return entry && (!email.threadId || !entry.threadId) ? entry : undefined;
  }

  function trimMap(map, max) {
    while (map.size > max) map.delete(map.keys().next().value);
  }

  async function saveToCache(key, value) {
    if (!consent.basic) return;
    if (key) cache.set(key, value);
    trimMap(cache, MAX_CACHE_ENTRIES);
    try {
      await chrome.storage.local.set({ [CACHE_STORAGE_KEY]: Array.from(cache.entries()) });
    } catch (_) {
      // Ignore storage quota errors.
    }
  }

  async function saveInboxCache() {
    if (!consent.basic) return;
    trimMap(batchCache, MAX_INBOX_ENTRIES);
    trimMap(openedVerdicts, MAX_INBOX_ENTRIES);
    try {
      await chrome.storage.local.set({
        [INBOX_STORAGE_KEY]: { batch: Array.from(batchCache.entries()), opened: Array.from(openedVerdicts.entries()) }
      });
    } catch (_) {
      // Ignore storage quota errors.
    }
  }

  async function saveTodo(key, checkedIndexes) {
    delete todoState[key];
    if (checkedIndexes.length) todoState[key] = checkedIndexes;
    const keys = Object.keys(todoState);
    for (const k of keys.slice(0, Math.max(0, keys.length - MAX_TODO_ENTRIES))) {
      delete todoState[k];
    }
    try {
      await chrome.storage.local.set({ [TODO_STORAGE_KEY]: todoState });
    } catch (_) {
      // Ignore storage quota errors.
    }
  }

  // ---------- Sender rules ----------

  function senderMatches(sender, rule) {
    if (!sender || !rule) return false;
    if (rule.endsWith("@")) return sender.startsWith(rule); // e.g. "billing@"
    if (rule.includes("@")) return sender === rule; // full address
    if (!rule.includes(".")) return rule.length >= 3 && sender.includes(rule); // plain word, e.g. "unstop"
    const domain = sender.split("@")[1] || "";
    return domain === rule || domain.endsWith(`.${rule}`); // domain or subdomain
  }

  // "Always urgent" wins over "ignore" so a critical sender is never muted by accident.
  function matchSenderRule(sender) {
    const s = (sender || "").toLowerCase();
    if (!s) return null;
    const urgentRule = senderRules.urgent.find((r) => senderMatches(s, r));
    if (urgentRule) return { type: "urgent", rule: urgentRule };
    const ignoreRule = senderRules.ignore.find((r) => senderMatches(s, r));
    if (ignoreRule) return { type: "ignore", rule: ignoreRule };
    return null;
  }

  function ruleTargetFor(sender) {
    const s = (sender || "").toLowerCase();
    const domain = s.split("@")[1] || "";
    return !domain || SHARED_MAIL_DOMAINS.has(domain) ? s : domain;
  }

  async function updateSenderRules(mutator) {
    try {
      const synced = await chrome.storage.sync.get({ senderRules: { urgent: [], ignore: [] } });
      const next = normalizeRules(synced.senderRules);
      mutator(next);
      await chrome.storage.sync.set({ senderRules: normalizeRules(next) });
    } catch (err) {
      const reason = extensionAlive() ? err.message : "the extension was updated, refresh this Gmail tab";
      console.warn(`[ActionAlert AI] Could not save sender rule: ${reason}`);
    }
  }

  function addSenderRule(type, target) {
    return updateSenderRules((rules) => {
      const other = type === "urgent" ? "ignore" : "urgent";
      rules[other] = rules[other].filter((r) => r !== target);
      rules[type].push(target);
    });
  }

  function removeSenderRule(type, target) {
    return updateSenderRules((rules) => {
      rules[type] = rules[type].filter((r) => r !== target);
    });
  }

  // ---------- Deadlines, calendar, snooze ----------

  function formatTime(ms) {
    return new Date(ms).toLocaleString([], { weekday: "short", hour: "numeric", minute: "2-digit" });
  }

  // ---------- Card rendering ----------

  function makeButton(label, className, onClick) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = className;
    btn.textContent = label;
    btn.addEventListener("click", onClick);
    return btn;
  }

  function getOpenedEmail() {
    const subjectEl = document.querySelector("h2.hP");
    const bodyEls = document.querySelectorAll(".a3s.aiL, .a3s");
    const bodyEl = bodyEls.length ? bodyEls[bodyEls.length - 1] : null;

    if (!subjectEl || !bodyEl) return null;

    const subject = (subjectEl.innerText || "").trim();
    const body = (bodyEl.innerText || "").trim();
    if (!subject && !body) return null;

    // Sender of the last (most recent) message in the thread.
    const senderEls = document.querySelectorAll(".gD[email]");
    const senderEl = senderEls.length ? senderEls[senderEls.length - 1] : null;
    const sender = senderEl ? (senderEl.getAttribute("email") || "").toLowerCase() : "";

    // When the last message was sent, so "tomorrow" can be turned into a real date.
    const dateEls = document.querySelectorAll(".g3[title]");
    const sent = dateEls.length ? dateEls[dateEls.length - 1].getAttribute("title") : "";
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const date = sent ? `${sent} (${zone})` : null;

    const threadId = cleanThreadId(subjectEl.getAttribute("data-legacy-thread-id"));
    return { subject, body, sender, date, threadId, anchorEl: bodyEl, url: threadUrl(threadId) || location.href };
  }

  function cleanThreadId(id) {
    return /^[0-9a-f]+$/i.test(id || "") ? id : "";
  }

  function threadUrl(threadId) {
    return threadId ? `${location.origin}${location.pathname}#all/${threadId}` : "";
  }

  // ctx: { taskId, subject, url }, details: { deadline, actions }
  function makeTaskButton(ctx, details, className, label) {
    const added = () => {
      btn.textContent = "✓ In to-do";
      btn.disabled = true;
    };
    const btn = makeButton(label, className, async () => {
      try {
        await AA.addTask({ id: ctx.taskId, title: ctx.subject, url: ctx.url, ...details });
        taskIds.add(ctx.taskId);
        added();
      } catch (_) {
        btn.textContent = "Refresh Gmail and retry";
      }
    });
    if (taskIds.has(ctx.taskId)) added();
    return btn;
  }

  function makeCalendarLink(ctx, details, className, label) {
    const link = document.createElement("a");
    link.className = className;
    link.href = AA.buildCalendarUrl({ title: ctx.subject, url: ctx.url, ...details });
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.textContent = label;
    return link;
  }

  function buildActionList(ctx, actions) {
    const list = document.createElement("ul");
    list.className = "aa-actions";
    const checked = new Set(todoState[ctx.key] || []);
    actions.forEach((item, idx) => {
      const li = document.createElement("li");
      const label = document.createElement("label");
      label.className = "aa-todo";
      const box = document.createElement("input");
      box.type = "checkbox";
      box.checked = checked.has(idx);
      if (box.checked) li.classList.add("aa-done");
      box.addEventListener("change", () => {
        li.classList.toggle("aa-done", box.checked);
        const now = Array.from(list.querySelectorAll("input[type=checkbox]"))
          .map((el, i) => (el.checked ? i : -1))
          .filter((i) => i >= 0);
        saveTodo(ctx.key, now);
      });
      const text = document.createElement("span");
      text.textContent = item;
      label.append(box, text);
      li.appendChild(label);
      list.appendChild(li);
    });
    return list;
  }

  function buildToolRow(ctx, payload) {
    const row = document.createElement("div");
    row.className = "aa-tools";

    const details = { deadline: payload.deadline || null, actions: payload.actions || [] };
    row.appendChild(makeTaskButton(ctx, details, "aa-tool-btn", "+ Add to to-do"));
    row.appendChild(makeCalendarLink(ctx, details, "aa-tool-btn", "Add to Calendar"));

    const setSnooze = (btn, when) => {
      btn.disabled = true;
      sendMsg({ type: "SNOOZE", when, subject: ctx.subject, deadline: payload.deadline || null, url: ctx.url })
        .then((resp) => {
          btn.textContent = resp.ok ? `Reminder ${formatTime(when)}` : "Snooze failed";
        });
    };

    const snooze1h = makeButton("Snooze 1h", "aa-tool-btn", () => setSnooze(snooze1h, Date.now() + SNOOZE_LEAD_MS));
    row.appendChild(snooze1h);

    const parsed = AA.parseDeadline(payload.deadline);
    if (parsed) {
      const when = parsed.date.getTime() - SNOOZE_LEAD_MS;
      if (when > Date.now() + 60 * 1000) {
        const beforeBtn = makeButton("Remind before deadline", "aa-tool-btn", () => setSnooze(beforeBtn, when));
        beforeBtn.title = `Reminder at ${formatTime(when)}, 1h before the deadline`;
        row.appendChild(beforeBtn);
      }
    }
    return row;
  }

  function buildRuleRow(ctx, payload) {
    const row = document.createElement("div");
    row.className = "aa-rules";
    if (payload.rule) {
      const note = document.createElement("span");
      note.className = "aa-rule-note";
      note.textContent = payload.rule.type === "urgent"
        ? `Always urgent: ${payload.rule.rule}`
        : `Muted: ${payload.rule.rule}`;
      row.appendChild(note);
      row.appendChild(makeButton("Remove rule", "aa-link-btn", () => removeSenderRule(payload.rule.type, payload.rule.rule)));
      return row;
    }
    if (!ctx.sender) return null;
    const target = ruleTargetFor(ctx.sender);
    const urgentBtn = makeButton(`Always urgent: ${target}`, "aa-link-btn", () => addSenderRule("urgent", target));
    const muteBtn = makeButton(`Mute ${target}`, "aa-link-btn", () => addSenderRule("ignore", target));
    row.append(urgentBtn, muteBtn);
    return row;
  }

  function buildCard(state, payload, onRetry) {
    const ctx = payload.ctx || {};
    const card = document.createElement("div");
    card.id = CARD_ID;
    card.className = `aa-card aa-${state}`;

    const header = document.createElement("div");
    header.className = "aa-header";

    const titleWrap = document.createElement("div");
    titleWrap.className = "aa-title-wrap";

    const brand = document.createElement("span");
    brand.className = "aa-brand";
    brand.textContent = "ActionAlert AI";
    titleWrap.appendChild(brand);

    const badge = document.createElement("span");
    badge.className = "aa-badge";
    if (state === "loading") {
      badge.textContent = "Analyzing…";
    } else if (state === "error") {
      badge.textContent = "Unavailable";
    } else if (state === "private") {
      badge.textContent = "Not checked";
    } else if (payload.rule && payload.rule.type === "ignore") {
      badge.textContent = "Muted sender";
    } else if (payload.rule && payload.rule.type === "urgent") {
      badge.textContent = "URGENT · sender rule";
    } else if (payload.label === "urgent") {
      badge.textContent = `URGENT · ${Math.round(payload.confidence * 100)}%`;
    } else {
      badge.textContent = `Not Urgent · ${Math.round(payload.confidence * 100)}%`;
    }
    titleWrap.appendChild(badge);

    if (state === "urgent" && payload.category && payload.category !== "other") {
      const catEl = document.createElement("span");
      catEl.className = "aa-category";
      catEl.textContent = CATEGORY_LABELS[payload.category] || payload.category;
      titleWrap.appendChild(catEl);
    }

    header.appendChild(titleWrap);

    if (state !== "loading" && state !== "private") {
      const btnGroup = document.createElement("div");
      btnGroup.className = "aa-btn-group";

      if ((state === "urgent" || state === "ready") && payload.onFeedback && !payload.rule) {
        const targetLabel = payload.label === "urgent" ? "not_urgent" : "urgent";
        const fbBtn = makeButton(
          targetLabel === "urgent" ? "Mark Urgent" : "Mark Not Urgent",
          "aa-feedback-btn",
          () => {
            fbBtn.disabled = true;
            fbBtn.textContent = "Saved ✓";
            payload.onFeedback(targetLabel);
          }
        );
        btnGroup.appendChild(fbBtn);
      }

      if (!(payload.rule && payload.rule.type === "ignore")) {
        btnGroup.appendChild(makeButton("Re-analyze", "aa-retry", onRetry));
      }

      header.appendChild(btnGroup);
    }

    card.appendChild(header);

    if (state === "error") {
      const msg = document.createElement("div");
      msg.className = "aa-meta";
      msg.textContent = payload.error || "Could not reach ActionAlert AI.";
      card.appendChild(msg);
      return card;
    }

    if (state === "private") {
      const msg = document.createElement("div");
      msg.className = "aa-meta";
      msg.textContent = "This looks like a login code or password email, so it stayed on your computer.";
      card.appendChild(msg);
      return card;
    }

    if (state === "urgent") {
      if (payload.extracting) {
        const loadingMeta = document.createElement("div");
        loadingMeta.className = "aa-meta";
        loadingMeta.textContent = "Extracting deadline & action items…";
        card.appendChild(loadingMeta);
      } else {
        if (payload.deadline) {
          const deadlineEl = document.createElement("div");
          deadlineEl.className = "aa-deadline";
          deadlineEl.textContent = `Deadline: ${AA.formatDeadline(payload.deadline)}`;
          card.appendChild(deadlineEl);
        }
        if (Array.isArray(payload.actions) && payload.actions.length > 0) {
          card.appendChild(buildActionList(ctx, payload.actions));
        }
        if (payload.note) {
          const note = document.createElement("div");
          note.className = "aa-meta";
          note.textContent = payload.note;
          card.appendChild(note);
        }
        card.appendChild(buildToolRow(ctx, payload));
      }
    }

    if (state === "urgent" || state === "ready") {
      const ruleRow = buildRuleRow(ctx, payload);
      if (ruleRow) card.appendChild(ruleRow);
    }

    return card;
  }

  function renderCard(anchorEl, state, payload, onRetry) {
    const existing = document.getElementById(CARD_ID);
    const card = buildCard(state, payload, onRetry);
    if (existing) {
      existing.replaceWith(card);
    } else if (anchorEl.parentElement) {
      anchorEl.parentElement.insertBefore(card, anchorEl);
    }
  }

  function sendMsg(msg) {
    return new Promise((resolve) => {
      const reloaded = { ok: false, error: "The extension was updated. Refresh this Gmail tab." };
      if (!extensionAlive()) {
        resolve(reloaded);
        return;
      }
      try {
        chrome.runtime.sendMessage(msg, (resp) => {
          if (chrome.runtime.lastError) {
            resolve({ ok: false, error: chrome.runtime.lastError.message });
          } else {
            resolve(resp || { ok: false, error: "No response" });
          }
        });
      } catch (_) {
        resolve(reloaded);
      }
    });
  }

  // ---------- Opened email ----------

  async function analyzeCurrentEmail(force = false) {
    await loadCache();
    if (!consent.basic) return;
    const email = getOpenedEmail();
    if (!email) return;

    const key = AA.hashText(`${email.sender}|${email.threadId}|${email.subject}|${email.body}`);
    if (!force && key === lastKey && document.getElementById(CARD_ID)) {
      return;
    }
    lastKey = key;

    const emailKey = verdictKey(email.sender, email.subject);
    const emailRef = { threadId: email.threadId, emailKey };
    const ctx = {
      key,
      taskId: email.threadId || emailKey,
      subject: email.subject,
      sender: email.sender,
      url: email.url
    };
    const retry = () => analyzeCurrentEmail(true);
    const show = (state, data, extra = {}) => {
      // The person may have moved to another email while we waited.
      if (lastKey === key && consent.basic) renderCard(email.anchorEl, state, { ...data, ...extra, ctx }, retry);
    };
    const remember = (data) => {
      saveToCache(key, data);
      putByEmail(openedVerdicts, emailRef, {
        label: data.label, confidence: data.confidence, deadline: data.deadline, actions: data.actions
      });
      saveInboxCache();
      scanInboxRows();
    };

    const payload = { subject: email.subject, body: email.body.slice(0, 6000), date: email.date };
    const noDetails = { deadline: null, actions: [], category: null };
    let step = 0; // goes up when the person corrects the label, so older answers are dropped

    const extraFor = (data, rule) => (rule ? { rule } : { onFeedback: makeFeedbackHandler(data) });

    const showUrgent = async (base, rule) => {
      const mine = ++step;
      if (!consent.ai || (base.extracted && !force)) {
        if (!rule) remember(base);
        const note = consent.ai || base.extracted ? "" : "Finding deadlines is off. You can turn it on in ActionAlert settings.";
        show("urgent", base, { ...extraFor(base, rule), note });
        return;
      }
      // Show the URGENT badge right away while Gemini finds the details.
      show("urgent", base, { ...extraFor(base, rule), extracting: true });
      const resp = await sendMsg({ type: "EXTRACT_DETAILS", ...payload });
      if (mine !== step) return;
      const data = { ...base, ...(resp.ok ? resp.data : {}), extracted: resp.ok };
      if (rule) saveToCache(key, data);
      else remember(data);
      show("urgent", data, { ...extraFor(data, rule), note: resp.ok ? "" : `Could not find the deadline: ${resp.error}` });
    };

    const makeFeedbackHandler = (currentData) => (correctLabel) => {
      step += 1;
      if (consent.improve) {
        sendMsg({
          type: "SUBMIT_FEEDBACK",
          text: `${email.subject} ${email.body}`.trim().slice(0, 2000),
          predicted_label: currentData.label,
          correct_label: correctLabel
        });
      }
      if (correctLabel === "urgent") {
        force = false;
        const updated = { ...currentData, label: "urgent", confidence: 1.0 };
        remember(updated);
        showUrgent(updated, null);
        return;
      }
      const updated = { label: "not_urgent", confidence: 1.0, ...noDetails };
      remember(updated);
      show("ready", updated, extraFor(updated, null));
    };

    // Sender rules skip the classifier entirely.
    const rule = matchSenderRule(email.sender);
    if (rule && rule.type === "ignore") {
      show("ready", { label: "not_urgent", confidence: 1.0, ...noDetails }, { rule });
      return;
    }
    if (AA.hasLoginCode(`${email.subject} ${email.body.slice(0, 600)}`)) {
      show("private", {});
      return;
    }
    const cached = cache.get(key);
    if (rule) {
      const details = cached && cached.label === "urgent" ? cached : noDetails;
      await showUrgent({ ...details, label: "urgent", confidence: 1.0 }, rule);
      return;
    }
    if (!force && cached) {
      if (cached.label === "urgent") await showUrgent(cached, null);
      else show("ready", cached, extraFor(cached, null));
      return;
    }

    // Already tagged in the inbox: show the same answer here.
    let result = getByEmail(inboxResults, emailRef);
    if (!tagFor(result, false)) {
      show("loading", {});
      const quickResp = await sendMsg({
        type: "CLASSIFY_QUICK",
        subject: email.subject,
        body: email.body.replace(/\s+/g, " ").slice(0, URGENCY_BODY_CHARS)
      });
      if (!quickResp.ok) {
        show("error", { error: quickResp.error || "Classification failed" });
        return;
      }
      result = quickResp.data;
    }

    const base = { label: result.label, confidence: result.confidence, ...noDetails };
    if (base.label === "urgent") {
      await showUrgent(base, null);
      return;
    }
    remember(base);
    show("ready", base, extraFor(base, null));
  }

  // ---------- Inbox list ----------

  // "urgent", "not_urgent", "muted" or "" when the model isn't sure enough.
  function tagFor(result, trusted) {
    if (!result) return "";
    if (result.muted) return "muted";
    const confidence = result.confidence || 0;
    if (result.label === "urgent") return trusted || confidence >= INBOX_URGENT_THRESHOLD ? "urgent" : "";
    if (result.label === "not_urgent") return trusted || confidence >= INBOX_NOT_URGENT_THRESHOLD ? "not_urgent" : "";
    return "";
  }

  function applyInboxTag(row, email, result, trusted = false) {
    const target = row.querySelector(".y6") || row.querySelector(".bog");
    if (!target) return;
    const tag = tagFor(result, trusted);
    const existing = target.querySelector(".aa-inbox");
    const state = [tag, email.taskId, taskIds.has(email.taskId), (result && result.deadline) || ""].join("|");
    if (existing && tag && existing.dataset.state === state) return;
    if (existing) existing.remove();
    if (!tag) return;

    const wrap = document.createElement("span");
    wrap.className = "aa-inbox";
    wrap.dataset.state = state;

    const pill = document.createElement("span");
    pill.className = `aa-inbox-pill aa-pill-${tag}`;
    pill.textContent = { urgent: "URGENT", not_urgent: "Not urgent", muted: "Muted" }[tag];
    pill.title = result.rule
      ? `ActionAlert AI: sender rule (${result.rule})`
      : `ActionAlert AI: ${Math.round(result.confidence * 100)}% sure`;
    wrap.appendChild(pill);

    if (tag === "urgent") {
      const details = { deadline: result.deadline || null, actions: result.actions || [] };
      const tools = document.createElement("span");
      tools.className = "aa-inbox-tools";
      const calendar = makeCalendarLink(email, details, "aa-inbox-btn", "Calendar");
      calendar.title = details.deadline ? "Add to Google Calendar" : "Open the email first to fill in its deadline";
      tools.append(makeTaskButton(email, details, "aa-inbox-btn", "+ To-do"), calendar);
      // Clicking these must not also open the email.
      for (const type of ["mousedown", "mouseup", "click"]) {
        tools.addEventListener(type, (e) => e.stopPropagation());
      }
      wrap.appendChild(tools);
    }
    target.prepend(wrap);
  }

  function readInboxRow(row) {
    const subjectEl = row.querySelector(".bog") || row.querySelector(".bqe") || row.querySelector(".y6");
    if (!subjectEl) return null;
    let subject = subjectEl.innerText || "";
    const ours = subjectEl.querySelector(".aa-inbox");
    if (ours) subject = subject.replace(ours.innerText, "");
    subject = subject.trim();
    const snippetEl = row.querySelector(".y2");
    const snippet = ((snippetEl && snippetEl.innerText) || "").trim();
    if (!subject && !snippet) return null;

    const senderEls = row.querySelectorAll(".yW span[email]");
    const senderEl = senderEls[senderEls.length - 1];
    const sender = senderEl ? (senderEl.getAttribute("email") || "").toLowerCase() : "";
    const threadEl = row.querySelector("[data-legacy-thread-id]");
    const threadId = cleanThreadId(threadEl && threadEl.getAttribute("data-legacy-thread-id"));
    const emailKey = verdictKey(sender, subject);
    return { subject, snippet, sender, threadId, emailKey, taskId: threadId || emailKey, url: threadUrl(threadId) };
  }

  function scanInboxRows() {
    if (!consent.basic) return;
    // Gmail keeps other tabs' rows in the page, hidden: only look at what's on screen.
    const rows = Array.from(document.querySelectorAll("tr.zA"))
      .filter((row) => row.offsetParent !== null)
      .slice(0, MAX_INBOX_ROWS);

    const pending = new Map();
    for (const row of rows) {
      const email = readInboxRow(row);
      if (!email) continue;

      // Sender rules decide without any API call.
      const rule = matchSenderRule(email.sender);
      const opened = getByEmail(openedVerdicts, email);
      if (rule) {
        applyInboxTag(row, email, rule.type === "urgent"
          ? { ...opened, label: "urgent", confidence: 1.0, rule: rule.rule }
          : { label: "not_urgent", confidence: 1.0, rule: rule.rule, muted: true }, true);
        continue;
      }
      if (AA.hasLoginCode(`${email.subject} ${email.snippet}`)) {
        applyInboxTag(row, email, null);
        continue;
      }
      if (opened) {
        applyInboxTag(row, email, opened, true);
        continue;
      }
      const key = AA.hashText(`${email.sender}|${email.subject}|${email.snippet.slice(0, 160)}`);
      applyInboxTag(row, email, batchCache.get(key) || null);
      if (batchCache.has(key)) putByEmail(inboxResults, email, batchCache.get(key));
      else pending.set(key, { subject: email.subject, body: email.snippet });
    }

    // Server failed recently: rules and saved results still apply, API calls wait.
    if (!pending.size || batchInFlight || Date.now() < batchRetryAt) return;
    batchInFlight = true;
    const keys = Array.from(pending.keys());
    sendMsg({ type: "CLASSIFY_BATCH", items: Array.from(pending.values()) }).then((resp) => {
      batchInFlight = false;
      if (!extensionAlive() || !consent.basic) return;
      if (!resp.ok || !resp.data || !Array.isArray(resp.data.results)) {
        const delay = Math.min(BATCH_RETRY_MIN_MS * 2 ** batchFailures, BATCH_RETRY_MAX_MS);
        batchFailures += 1;
        batchRetryAt = Date.now() + delay;
        console.warn(`[ActionAlert AI] Inbox check failed: ${resp.error || "invalid response"}. Retrying in ${Math.round(delay / 1000)}s.`);
        setTimeout(scheduleCheck, delay + 100);
        return;
      }
      batchFailures = 0;
      batchRetryAt = 0;
      keys.forEach((key, idx) => batchCache.set(key, resp.data.results[idx] || { label: "", confidence: 0 }));
      saveInboxCache();
      scanInboxRows();
    });
  }

  function removeOurUi() {
    document.querySelectorAll(`#${CARD_ID}, .aa-inbox`).forEach((el) => el.remove());
  }

  function stopWatching() {
    observer.disconnect();
    window.removeEventListener("hashchange", scheduleCheck);
  }

  function scheduleCheck() {
    if (debounceTimer) return;
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      if (!extensionAlive()) {
        stopWatching();
        return;
      }
      loadCache().then(() => {
        analyzeCurrentEmail(false);
        scanInboxRows();
      });
    }, 350);
  }

  // Re-render when settings, rules or the to-do list change.
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && changes[AA.CONSENT_KEY]) {
      consent = AA.normalizeConsent(changes[AA.CONSENT_KEY].newValue);
      lastKey = null;
      if (!consent.basic) {
        // Turned off or data deleted: forget everything held in this tab.
        for (const map of [cache, batchCache, openedVerdicts, inboxResults]) map.clear();
        todoState = {};
        removeOurUi();
      }
      scheduleCheck();
    }
    if (area === "local" && changes[AA.TASKS_KEY]) {
      taskIds = new Set((changes[AA.TASKS_KEY].newValue || []).map((t) => t.id));
      lastKey = null;
      scheduleCheck();
    }
    if (area === "sync" && changes.apiBaseUrl) {
      // New backend: try it right away instead of waiting out the old one's delay.
      batchFailures = 0;
      batchRetryAt = 0;
      scheduleCheck();
    }
    if (area === "sync" && changes.senderRules) {
      senderRules = normalizeRules(changes.senderRules.newValue);
      lastKey = null;
      scheduleCheck();
    }
  });

  const observer = new MutationObserver(scheduleCheck);
  observer.observe(document.body, { childList: true, subtree: true });
  window.addEventListener("hashchange", scheduleCheck);
  sendMsg({ type: "WARM_UP" });
  scheduleCheck();
})();
