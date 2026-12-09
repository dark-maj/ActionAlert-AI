(() => {
  const CARD_ID = "actionalert-ai-card";
  const CACHE_STORAGE_KEY = "aaEmailCache";
  const MAX_CACHE_ENTRIES = 100;
  const CATEGORY_LABELS = {
    domain_expiry: "Domain Expiry",
    billing: "Billing",
    security: "Security",
    deadline: "Deadline",
    meeting: "Meeting",
    other: "Urgent"
  };
  const cache = new Map();
  const batchCache = new Map();
  let cacheLoaded = false;
  let debounceTimer = null;
  let lastKey = null;
  let batchInFlight = false;

  async function loadCache() {
    if (cacheLoaded) return;
    cacheLoaded = true;
    try {
      const stored = await chrome.storage.local.get({ [CACHE_STORAGE_KEY]: [] });
      for (const [k, v] of stored[CACHE_STORAGE_KEY]) {
        cache.set(k, v);
      }
    } catch (_) {
      // Fall back to in-memory cache if storage is unavailable.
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

  function getOpenedEmail() {
    const subjectEl = document.querySelector("h2.hP");
    const bodyEls = document.querySelectorAll(".a3s.aiL, .a3s");
    const bodyEl = bodyEls.length ? bodyEls[bodyEls.length - 1] : null;

    if (!subjectEl || !bodyEl) return null;

    const subject = (subjectEl.innerText || "").trim();
    const body = (bodyEl.innerText || "").trim();
    if (!subject && !body) return null;

    return { subject, body, anchorEl: bodyEl };
  }

  function buildCard(state, payload, onRetry) {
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

      if ((state === "urgent" || state === "ready") && payload.onFeedback) {
        const fbBtn = document.createElement("button");
        fbBtn.type = "button";
        fbBtn.className = "aa-feedback-btn";
        const targetLabel = payload.label === "urgent" ? "not_urgent" : "urgent";
        fbBtn.textContent = targetLabel === "urgent" ? "Mark Urgent" : "Mark Not Urgent";
        fbBtn.addEventListener("click", () => {
          fbBtn.disabled = true;
          fbBtn.textContent = "Saved ✓";
          payload.onFeedback(targetLabel);
        });
        btnGroup.appendChild(fbBtn);
      }

      const retryBtn = document.createElement("button");
      retryBtn.type = "button";
      retryBtn.className = "aa-retry";
      retryBtn.textContent = "Re-analyze";
      retryBtn.addEventListener("click", onRetry);
      btnGroup.appendChild(retryBtn);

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
        return card;
      }

      if (payload.deadline) {
        const deadlineEl = document.createElement("div");
        deadlineEl.className = "aa-deadline";
        deadlineEl.textContent = `Deadline: ${payload.deadline}`;
        card.appendChild(deadlineEl);
      }

      if (Array.isArray(payload.actions) && payload.actions.length > 0) {
        const list = document.createElement("ul");
        list.className = "aa-actions";
        for (const item of payload.actions) {
          const li = document.createElement("li");
          li.textContent = item;
          list.appendChild(li);
        }
        card.appendChild(list);
      }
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
      chrome.runtime.sendMessage(msg, (resp) => {
        if (chrome.runtime.lastError) {
          resolve({ ok: false, error: chrome.runtime.lastError.message });
        } else {
          resolve(resp || { ok: false, error: "No response" });
        }
      });
    });
  }

  async function analyzeCurrentEmail(force = false) {
    await loadCache();
    const email = getOpenedEmail();
    if (!email) return;

    const key = `${email.subject}::${email.body.slice(0, 300)}`;
    if (!force && key === lastKey && document.getElementById(CARD_ID)) {
      return;
    }
    lastKey = key;

    const retry = () => analyzeCurrentEmail(true);
    const makeFeedbackHandler = (predictedLabel) => (correctLabel) => {
      sendMsg({
        type: "SUBMIT_FEEDBACK",
        text: `${email.subject} ${email.body}`.trim().slice(0, 2000),
        predicted_label: predictedLabel,
        correct_label: correctLabel
      });
    };

    if (!force && cache.has(key)) {
      const cached = cache.get(key);
      const state = cached.label === "urgent" ? "urgent" : "ready";
      renderCard(email.anchorEl, state, { ...cached, onFeedback: makeFeedbackHandler(cached.label) }, retry);
      return;
    }

    renderCard(email.anchorEl, "loading", {}, retry);

    const payload = { subject: email.subject, body: email.body.slice(0, 6000) };
    let quickResp = await sendMsg({ type: "CLASSIFY_QUICK", ...payload });

    // Graceful fallback if the server hasn't deployed /classify/quick yet.
    if (!quickResp.ok && quickResp.status === 404) {
      const fullResp = await sendMsg({ type: "CLASSIFY_EMAIL", ...payload });
      if (!fullResp.ok) {
        renderCard(email.anchorEl, "error", { error: fullResp.error }, retry);
        return;
      }
      saveToCache(key, fullResp.data);
      const state = fullResp.data.label === "urgent" ? "urgent" : "ready";
      renderCard(email.anchorEl, state, { ...fullResp.data, onFeedback: makeFeedbackHandler(fullResp.data.label) }, retry);
      return;
    }

    if (!quickResp.ok) {
      renderCard(email.anchorEl, "error", { error: quickResp.error || "Classification failed" }, retry);
      return;
    }

    const { label, confidence } = quickResp.data;
    const onFeedback = makeFeedbackHandler(label);

    if (label !== "urgent") {
      const finalData = { label, confidence, deadline: null, actions: [], category: null };
      saveToCache(key, finalData);
      renderCard(email.anchorEl, "ready", { ...finalData, onFeedback }, retry);
      return;
    }

    // Instant UI: show URGENT badge immediately while Gemini extracts details.
    renderCard(email.anchorEl, "urgent", { label, confidence, extracting: true, onFeedback }, retry);

    const extractResp = await sendMsg({ type: "EXTRACT_DETAILS", ...payload });
    const details = extractResp.ok
      ? extractResp.data
      : { deadline: null, actions: [], category: null };
    const finalData = { label, confidence, ...details };
    saveToCache(key, finalData);
    renderCard(email.anchorEl, "urgent", { ...finalData, onFeedback }, retry);
  }

  function applyInboxPill(containerEl, result) {
    if (!result || result.label !== "urgent") return;
    if (containerEl.querySelector(".aa-inbox-pill")) return;

    const pill = document.createElement("span");
    pill.className = "aa-inbox-pill";
    pill.textContent = "URGENT";
    pill.title = `ActionAlert AI: ${Math.round(result.confidence * 100)}% urgent`;
    containerEl.prepend(pill);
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

      const key = `${subject}::${snippet.slice(0, 160)}`;
      if (batchCache.has(key)) {
        applyInboxPill(pillTarget, batchCache.get(key));
        continue;
      }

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
        if (chrome.runtime.lastError || !resp || !resp.ok || !resp.data || !Array.isArray(resp.data.results)) {
          console.warn("[ActionAlert AI] Batch classify failed:", chrome.runtime.lastError || resp);
          for (const p of pending) delete p.row.dataset.aaPending;
          return;
        }
        resp.data.results.forEach((res, idx) => {
          const item = pending[idx];
          if (!item) return;
          batchCache.set(item.key, res);
          applyInboxPill(item.pillTarget, res);
        });
      }
    );
  }

  function scheduleCheck() {
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      analyzeCurrentEmail(false);
      scanInboxRows();
    }, 350);
  }

  const observer = new MutationObserver(scheduleCheck);
  observer.observe(document.body, { childList: true, subtree: true });
  window.addEventListener("hashchange", scheduleCheck);
  chrome.runtime.sendMessage({ type: "WARM_UP" }, () => void chrome.runtime.lastError);
  scheduleCheck();
})();

