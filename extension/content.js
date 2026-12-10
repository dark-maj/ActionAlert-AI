(() => {
  const CARD_ID = "actionalert-ai-card";
  const CACHE_STORAGE_KEY = "aaEmailCache";
  const TODO_STORAGE_KEY = "aaTodos";
  const MAX_CACHE_ENTRIES = 100;
  const MAX_TODO_ENTRIES = 200;
  const INBOX_URGENT_THRESHOLD = 0.58;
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
  const subjectVerdicts = new Map();
  let todoState = {};
  let senderRules = { urgent: [], ignore: [] };
  let cacheLoaded = false;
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

  function normalizeSubject(subject) {
    return (subject || "").replace(/^URGENT\s*/i, "").trim().toLowerCase();
  }

  function normalizeRules(raw) {
    const clean = (list) =>
      Array.from(new Set((Array.isArray(list) ? list : []).map((r) => String(r).trim().toLowerCase()).filter(Boolean)));
    return { urgent: clean(raw && raw.urgent), ignore: clean(raw && raw.ignore) };
  }

  async function loadCache() {
    if (cacheLoaded) return;
    cacheLoaded = true;
    try {
      const stored = await chrome.storage.local.get({ [CACHE_STORAGE_KEY]: [], [TODO_STORAGE_KEY]: {} });
      for (const [k, v] of stored[CACHE_STORAGE_KEY]) {
        cache.set(k, v);
      }
      todoState = stored[TODO_STORAGE_KEY] || {};
      const synced = await chrome.storage.sync.get({ senderRules: { urgent: [], ignore: [] } });
      senderRules = normalizeRules(synced.senderRules);
    } catch (_) {
      // Fall back to in-memory state if storage is unavailable.
    }
  }

  async function saveToCache(key, value) {
    cache.set(key, value);
    if (cache.size > MAX_CACHE_ENTRIES) {
      const oldestKey = cache.keys().next().value;
      cache.delete(oldestKey);
    }
    try {
      await chrome.storage.local.set({ [CACHE_STORAGE_KEY]: Array.from(cache.entries()) });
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

  function parseDeadline(raw) {
    if (!raw) return null;
    const text = String(raw).trim();
    const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(text);
    // Date-only ISO strings parse as UTC midnight; read them as local dates instead.
    const date = dateOnly ? new Date(`${text}T23:59:00`) : new Date(text);
    if (Number.isNaN(date.getTime())) return null;
    return { date, dateOnly, text };
  }

  function toCalendarUtc(date) {
    return date.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
  }

  function buildCalendarUrl(ctx, payload) {
    const parsed = parseDeadline(payload.deadline);
    const lines = [];
    if (Array.isArray(payload.actions) && payload.actions.length) {
      lines.push("Action items:", ...payload.actions.map((a) => `- ${a}`), "");
    }
    lines.push(`Deadline: ${payload.deadline}`);
    if (ctx.url) lines.push(`Email: ${ctx.url}`);

    const params = new URLSearchParams({
      action: "TEMPLATE",
      text: ctx.subject || "ActionAlert AI deadline",
      details: lines.join("\n")
    });
    if (parsed && parsed.dateOnly) {
      const start = parsed.text.replace(/-/g, "");
      const next = new Date(`${parsed.text}T00:00:00`);
      next.setDate(next.getDate() + 1);
      const end = `${next.getFullYear()}${String(next.getMonth() + 1).padStart(2, "0")}${String(next.getDate()).padStart(2, "0")}`;
      params.set("dates", `${start}/${end}`);
    } else if (parsed) {
      // 30-minute block that ends at the deadline.
      const start = new Date(parsed.date.getTime() - 30 * 60 * 1000);
      params.set("dates", `${toCalendarUtc(start)}/${toCalendarUtc(parsed.date)}`);
    }
    return `https://calendar.google.com/calendar/render?${params.toString()}`;
  }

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

    return { subject, body, sender, anchorEl: bodyEl, url: location.href };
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

    if (payload.deadline) {
      const calLink = document.createElement("a");
      calLink.className = "aa-tool-btn";
      calLink.href = buildCalendarUrl(ctx, payload);
      calLink.target = "_blank";
      calLink.rel = "noopener noreferrer";
      calLink.textContent = "Add to Calendar";
      row.appendChild(calLink);
    }

    const setSnooze = (btn, when) => {
      btn.disabled = true;
      sendMsg({ type: "SNOOZE", when, subject: ctx.subject, deadline: payload.deadline || null, url: ctx.url })
        .then((resp) => {
          btn.textContent = resp.ok ? `Reminder ${formatTime(when)}` : "Snooze failed";
        });
    };

    const snooze1h = makeButton("Snooze 1h", "aa-tool-btn", () => setSnooze(snooze1h, Date.now() + SNOOZE_LEAD_MS));
    row.appendChild(snooze1h);

    const parsed = parseDeadline(payload.deadline);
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

    if (state !== "loading") {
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
          deadlineEl.textContent = `Deadline: ${payload.deadline}`;
          card.appendChild(deadlineEl);
        }
        if (Array.isArray(payload.actions) && payload.actions.length > 0) {
          card.appendChild(buildActionList(ctx, payload.actions));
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
    const email = getOpenedEmail();
    if (!email) return;

    const key = `${email.subject}::${email.body.slice(0, 300)}`;
    if (!force && key === lastKey && document.getElementById(CARD_ID)) {
      return;
    }
    lastKey = key;

    const ctx = { key, subject: email.subject, sender: email.sender, url: email.url };
    const retry = () => analyzeCurrentEmail(true);
    const syncVerdict = (verdict) => {
      const norm = normalizeSubject(email.subject);
      if (norm) {
        subjectVerdicts.set(norm, verdict);
      }
      syncVisibleInboxRows(email.subject, verdict);
    };
    const show = (state, data, extra = {}) =>
      renderCard(email.anchorEl, state, { ...data, ...extra, ctx }, retry);

    const makeFeedbackHandler = (currentData) => (correctLabel) => {
      sendMsg({
        type: "SUBMIT_FEEDBACK",
        text: `${email.subject} ${email.body}`.trim().slice(0, 2000),
        predicted_label: currentData.label,
        correct_label: correctLabel
      });
      const updated = {
        ...currentData,
        label: correctLabel,
        confidence: 1.0,
        deadline: correctLabel === "urgent" ? currentData.deadline : null,
        actions: correctLabel === "urgent" ? currentData.actions : [],
        category: correctLabel === "urgent" ? currentData.category : null
      };
      saveToCache(key, updated);
      syncVerdict(updated);
      const nextState = correctLabel === "urgent" ? "urgent" : "ready";
      show(nextState, updated, { onFeedback: makeFeedbackHandler(updated) });
    };

    const payload = { subject: email.subject, body: email.body.slice(0, 6000) };

    // Sender rules skip the classifier entirely.
    const rule = matchSenderRule(email.sender);
    if (rule && rule.type === "ignore") {
      const muted = { label: "not_urgent", confidence: 1.0, deadline: null, actions: [], category: null };
      syncVerdict(muted);
      show("ready", muted, { rule });
      return;
    }
    if (rule && rule.type === "urgent") {
      const cached = cache.get(key);
      if (!force && cached && cached.label === "urgent" && cached.extracted) {
        const data = { ...cached, confidence: 1.0 };
        syncVerdict(data);
        show("urgent", data, { rule });
        return;
      }
      const base = { label: "urgent", confidence: 1.0, deadline: null, actions: [], category: null };
      syncVerdict(base);
      show("urgent", base, { rule, extracting: true });
      const extractResp = await sendMsg({ type: "EXTRACT_DETAILS", ...payload });
      const details = extractResp.ok ? extractResp.data : {};
      const data = { ...base, ...details, extracted: extractResp.ok };
      saveToCache(key, data);
      if (lastKey === key) show("urgent", data, { rule });
      return;
    }

    if (!force && cache.has(key)) {
      const cached = cache.get(key);
      syncVerdict(cached);
      const state = cached.label === "urgent" ? "urgent" : "ready";
      show(state, cached, { onFeedback: makeFeedbackHandler(cached) });
      return;
    }

    show("loading", {});

    const quickResp = await sendMsg({ type: "CLASSIFY_QUICK", ...payload });

    // Graceful fallback if the server hasn't deployed /classify/quick yet.
    if (!quickResp.ok && quickResp.status === 404) {
      const fullResp = await sendMsg({ type: "CLASSIFY_EMAIL", ...payload });
      if (!fullResp.ok) {
        show("error", { error: fullResp.error });
        return;
      }
      const data = { ...fullResp.data, extracted: true };
      saveToCache(key, data);
      syncVerdict(data);
      const state = data.label === "urgent" ? "urgent" : "ready";
      show(state, data, { onFeedback: makeFeedbackHandler(data) });
      return;
    }

    if (!quickResp.ok) {
      show("error", { error: quickResp.error || "Classification failed" });
      return;
    }

    const { label, confidence } = quickResp.data;

    if (label !== "urgent") {
      const finalData = { label, confidence, deadline: null, actions: [], category: null };
      saveToCache(key, finalData);
      syncVerdict(finalData);
      show("ready", finalData, { onFeedback: makeFeedbackHandler(finalData) });
      return;
    }

    // Instant UI: show URGENT badge immediately while Gemini extracts details.
    const quickData = { label, confidence, deadline: null, actions: [], category: null };
    syncVerdict(quickData);
    show("urgent", quickData, { extracting: true, onFeedback: makeFeedbackHandler(quickData) });

    const extractResp = await sendMsg({ type: "EXTRACT_DETAILS", ...payload });
    const details = extractResp.ok
      ? extractResp.data
      : { deadline: null, actions: [], category: null };
    const finalData = { label, confidence, ...details, extracted: extractResp.ok };
    saveToCache(key, finalData);
    syncVerdict(finalData);
    if (lastKey === key) show("urgent", finalData, { onFeedback: makeFeedbackHandler(finalData) });
  }

  // ---------- Inbox list ----------

  function applyInboxPill(containerEl, result, fromOpenedVerdict = false) {
    const existing = containerEl.querySelector(".aa-inbox-pill");
    const threshold = fromOpenedVerdict ? 0.5 : INBOX_URGENT_THRESHOLD;
    const isUrgent = result && result.label === "urgent" && (result.confidence || 0) >= threshold;

    if (!isUrgent) {
      if (existing) existing.remove();
      return;
    }
    if (existing) return;

    const pill = document.createElement("span");
    pill.className = "aa-inbox-pill";
    pill.textContent = "URGENT";
    pill.title = result.rule
      ? `ActionAlert AI: sender rule (${result.rule})`
      : `ActionAlert AI: ${Math.round(result.confidence * 100)}% urgent`;
    containerEl.prepend(pill);
  }

  function getRowSender(row) {
    const el = row.querySelector(".yW span[email], .zF[email], .yP[email]");
    return el ? (el.getAttribute("email") || "").toLowerCase() : "";
  }

  function syncVisibleInboxRows(subject, verdict) {
    const targetNorm = normalizeSubject(subject);
    if (!targetNorm) return;
    for (const row of document.querySelectorAll("tr.zA")) {
      const subjectEl = row.querySelector(".bog, .bqe, .y6");
      if (!subjectEl) continue;
      if (normalizeSubject(subjectEl.innerText) === targetNorm) {
        const pillTarget = row.querySelector(".y6") || subjectEl;
        applyInboxPill(pillTarget, verdict, true);
      }
    }
  }

  function scanInboxRows() {
    if (batchInFlight) return;
    const rows = Array.from(document.querySelectorAll("tr.zA")).slice(0, 30);
    if (!rows.length) return;

    const pending = [];
    for (const row of rows) {
      const subjectEl = row.querySelector(".bog, .bqe, .y6");
      if (!subjectEl) continue;

      const pillTarget = row.querySelector(".y6") || subjectEl;
      const snippetEl = row.querySelector(".y2");
      const subject = (subjectEl.innerText || "").replace(/^URGENT\s*/, "").trim();
      const snippet = (snippetEl ? snippetEl.innerText : "").trim();
      if (!subject && !snippet) continue;

      // Sender rules decide without any API call.
      const rule = matchSenderRule(getRowSender(row));
      if (rule) {
        const verdict = rule.type === "urgent"
          ? { label: "urgent", confidence: 1.0, rule: rule.rule }
          : { label: "not_urgent", confidence: 1.0 };
        applyInboxPill(pillTarget, verdict, true);
        continue;
      }

      const normSubject = normalizeSubject(subject);
      if (normSubject && subjectVerdicts.has(normSubject)) {
        applyInboxPill(pillTarget, subjectVerdicts.get(normSubject), true);
        continue;
      }

      const key = `${subject}::${snippet.slice(0, 160)}`;
      if (batchCache.has(key)) {
        applyInboxPill(pillTarget, batchCache.get(key), false);
        continue;
      }

      // Server failed recently: rules and cached verdicts still apply, API calls wait.
      if (Date.now() < batchRetryAt) continue;
      if (row.dataset.aaPending === "1") continue;
      row.dataset.aaPending = "1";
      pending.push({ row, pillTarget, key, subject, body: snippet });
    }

    if (!pending.length) return;
    batchInFlight = true;

    chrome.runtime.sendMessage(
      {
        type: "CLASSIFY_BATCH",
        items: pending.map((p) => ({ subject: p.subject, body: p.body }))
      },
      (resp) => {
        batchInFlight = false;
        const runtimeError = chrome.runtime.lastError;
        if (runtimeError || !resp || !resp.ok || !resp.data || !Array.isArray(resp.data.results)) {
          const reason = (runtimeError && runtimeError.message) || (resp && resp.error) || "invalid response";
          const delay = Math.min(BATCH_RETRY_MIN_MS * 2 ** batchFailures, BATCH_RETRY_MAX_MS);
          batchFailures += 1;
          batchRetryAt = Date.now() + delay;
          console.warn(`[ActionAlert AI] Inbox check failed: ${reason}. Retrying in ${Math.round(delay / 1000)}s.`);
          for (const p of pending) delete p.row.dataset.aaPending;
          setTimeout(scheduleCheck, delay + 100);
          return;
        }
        batchFailures = 0;
        batchRetryAt = 0;
        resp.data.results.forEach((res, idx) => {
          const item = pending[idx];
          if (!item) return;
          batchCache.set(item.key, res);
          applyInboxPill(item.pillTarget, res);
        });
      }
    );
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
      analyzeCurrentEmail(false);
      scanInboxRows();
    }, 350);
  }

  // Re-render when rules change (from the card or the popup).
  chrome.storage.onChanged.addListener((changes, area) => {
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
  chrome.runtime.sendMessage({ type: "WARM_UP" }, () => void chrome.runtime.lastError);
  scheduleCheck();
})();
