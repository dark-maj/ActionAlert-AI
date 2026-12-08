(() => {
  const CARD_ID = "actionalert-ai-card";
  const CACHE_STORAGE_KEY = "aaEmailCache";
  const MAX_CACHE_ENTRIES = 100;
  const cache = new Map();
  let cacheLoaded = false;
  let debounceTimer = null;
  let lastKey = null;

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
    header.appendChild(titleWrap);

    if (state !== "loading") {
      const retryBtn = document.createElement("button");
      retryBtn.type = "button";
      retryBtn.className = "aa-retry";
      retryBtn.textContent = "Re-analyze";
      retryBtn.addEventListener("click", onRetry);
      header.appendChild(retryBtn);
    }

    card.appendChild(header);

    if (state === "error") {
      const msg = document.createElement("div");
      msg.className = "aa-meta";
      msg.textContent = payload.error || "Could not reach ActionAlert AI.";
      card.appendChild(msg);
      return card;
    }

    if (state === "ready" && payload.label === "urgent") {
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

    if (!force && cache.has(key)) {
      const cached = cache.get(key);
      const state = cached.label === "urgent" ? "urgent" : "ready";
      renderCard(email.anchorEl, state, cached, retry);
      return;
    }

    renderCard(email.anchorEl, "loading", {}, retry);

    chrome.runtime.sendMessage(
      {
        type: "CLASSIFY_EMAIL",
        subject: email.subject,
        body: email.body.slice(0, 6000)
      },
      (resp) => {
        if (chrome.runtime.lastError) {
          renderCard(
            email.anchorEl,
            "error",
            { error: chrome.runtime.lastError.message },
            retry
          );
          return;
        }
        if (!resp || !resp.ok) {
          renderCard(
            email.anchorEl,
            "error",
            { error: (resp && resp.error) || "Classification failed" },
            retry
          );
          return;
        }
        saveToCache(key, resp.data);
        const state = resp.data.label === "urgent" ? "urgent" : "ready";
        renderCard(email.anchorEl, state, resp.data, retry);
      }
    );
  }

  function scheduleCheck() {
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => analyzeCurrentEmail(false), 350);
  }

  const observer = new MutationObserver(scheduleCheck);
  observer.observe(document.body, { childList: true, subtree: true });
  window.addEventListener("hashchange", scheduleCheck);
  chrome.runtime.sendMessage({ type: "WARM_UP" }, () => void chrome.runtime.lastError);
  scheduleCheck();
})();

