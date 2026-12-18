(() => {
  'use strict';

  if (window.__geminiWebAutomaticLoaded) return;
  window.__geminiWebAutomaticLoaded = true;

  // Transition guard: old separate extensions may still be active in this tab until reload.
  if (document.getElementById('gemini-auto-continue-hud')) {
    console.info(
      '[Gemini Web Automatic] legacy automation is active in this tab; reload the page to hand over to the merged extension',
    );
    return;
  }

  const LOG_PREFIX = '[Gemini Web Automatic]';
  const SETTINGS_KEY = 'geminiWebAutomaticSettings';
  const STATE_KEY = 'geminiWebAutomaticState';
  const HUD_ID = 'gemini-web-automatic-hud';
  const DEFAULT_CONTINUE_TEXT = '继续';
  const MAX_CONTINUE_TEXT_LEN = 500;
  const MAX_QUEUE_LEN = 50;
  const DEFAULT_SETTINGS = Object.freeze({
    autoAllow: true,
    autoContinue: true,
    continueText: DEFAULT_CONTINUE_TEXT,
    sendQueue: [],
  });
  const IDLE_GRACE_MS = 12000;
  const MIN_SEND_INTERVAL_MS = 5 * 60 * 1000;
  const MAX_AUTO_SENDS = 30;
  const POLL_MS = 1000;
  const SEND_VERIFY_MS = 6000;
  const SEND_RETRY_MS = 3000;
  const LOCK_ATTR = 'data-gemini-web-automatic-lock';
  const LOCK_TTL_MS = 20000;

  const PRIMARY_SELECTOR = 'button[data-test-id^="confirmation-primary-button"]';
  const ALLOW_LABELS = new Set(['始终允许', 'always allow', '永遠允許']);

  const INCOMPLETE_RE =
    /工具调用次数|次数.{0,4}用满|调用次数.{0,8}(?:上限|用满)|尚未(?:完成|部署|验证|重启|测试|结束)|还未(?:完成|部署|验证|重启|测试)|还没有(?:完成|部署|验证|重启|测试)|未完成|未部署|未验证|未重启|未测试|待完成|待验证|待部署|待重启|待测试|仍需|还需要|剩余|接下来|下一阶段|下一步|下一轮|需要继续|请(?:回复|说|输入).{0,6}继续|回复.{0,4}继续|tool call limit|reached the (?:tool )?limit|not yet complete|to be continued/i;

  const DONE_RE =
    /(?:全部|所有|各项|所有修改|任务|修改|验证|部署|修复|问题).{0,12}(?:已完成|已全部完成|全部完成|均已完成|都已完成|全部通过|均已通过|全部修复|已修复并|已完成并)|已完成(?:全部|所有)|全部完成|任务完成|无需继续|大功告成|all done|fully completed|completed successfully|task complete/i;

  const USAGE_LIMIT_RE =
    /You['’]ve reached your usage limit|reached your usage limit|usage limit reached|Some features aren['’]t available until your limit resets|Limit reached\s*[·•]?\s*Resets|已达到.{0,6}(?:使用|用量)?上限|使用上限已(?:达到|用尽)|用量上限已(?:达到|用尽)|使用次数已(?:用完|用尽)|额度已用完|配额已用完|等待.{0,6}(?:额度|用量|限制)恢复/i;

  let settings = { ...DEFAULT_SETTINGS };
  let stateStore = { conversations: {} };
  let currentKey = normalizeUrl(location.href);
  let knownAllowBubbleKeys = null;
  let idleSince = null;
  let sending = false;
  let ticking = false;
  let scanScheduled = false;
  let ranSinceLastSend = false;
  let lastAttemptAt = 0;
  let retryTurnKey = null;
  let statusText = '待机';
  let hud = null;
  const clickedAllow = new WeakSet();

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const normalize = (value) => (value || '').replace(/\s+/g, ' ').trim();

  function normalizeUrl(value) {
    try {
      const url = new URL(value, location.href);
      return url.origin + url.pathname.replace(/\/+$/, '');
    } catch {
      return '';
    }
  }

  function normalizeSendText(value) {
    const text = normalize(typeof value === 'string' ? value : '');
    return (text || DEFAULT_CONTINUE_TEXT).slice(0, MAX_CONTINUE_TEXT_LEN);
  }

  function normalizeQueueText(value) {
    return normalize(typeof value === 'string' ? value : '').slice(0, MAX_CONTINUE_TEXT_LEN);
  }

  function normalizeSendQueue(raw) {
    if (!Array.isArray(raw)) return [];
    return raw.map(normalizeQueueText).filter(Boolean).slice(0, MAX_QUEUE_LEN);
  }

  function normalizeSettings(raw) {
    const base = raw && typeof raw === 'object' ? raw : {};
    return {
      autoAllow: base.autoAllow !== false,
      autoContinue: base.autoContinue !== false,
      continueText: normalizeSendText(base.continueText),
      sendQueue: normalizeSendQueue(base.sendQueue),
    };
  }

  function getNextSendText() {
    return settings.sendQueue.length ? settings.sendQueue[0] : settings.continueText;
  }

  function persistSettings(next = settings) {
    return chrome.storage.local.set({ [SETTINGS_KEY]: next }).catch((error) => {
      console.warn(`${LOG_PREFIX} Could not save settings:`, error);
    });
  }

  function normalizeState(raw) {
    const base = raw && typeof raw === 'object' ? raw : {};
    const conversations =
      base.conversations && typeof base.conversations === 'object'
        ? { ...base.conversations }
        : {};
    return { ...base, conversations };
  }

  function defaultConvState() {
    return {
      sentCount: 0,
      lastExchangeId: null,
      lastOutcome: null,
      isTask: false,
      updatedAt: 0,
    };
  }

  function getConvState(key = currentKey) {
    return stateStore.conversations[key] || null;
  }

  async function saveConvState(key, patch) {
    const previous = getConvState(key) || defaultConvState();
    const next = { ...previous, ...patch, updatedAt: Date.now() };
    stateStore = {
      ...stateStore,
      conversations: { ...stateStore.conversations, [key]: next },
    };
    await chrome.storage.local.set({ [STATE_KEY]: stateStore });
  }

  async function markTask(key, reason) {
    const existing = getConvState(key);
    if (existing?.isTask) return;
    await saveConvState(key, { isTask: true });
    console.info(`${LOG_PREFIX} Marked ${key} as a task conversation (${reason})`);
  }

  async function resetSentCounts() {
    const conversations = { ...stateStore.conversations };
    let changed = false;
    for (const key of Object.keys(conversations)) {
      const entry = conversations[key];
      if (entry && (entry.sentCount || 0) > 0) {
        conversations[key] = { ...entry, sentCount: 0 };
        changed = true;
      }
    }
    if (!changed) return;
    stateStore = { ...stateStore, conversations };
    await chrome.storage.local.set({ [STATE_KEY]: stateStore });
  }

  const CONVERSATION_CONTENT_SELECTOR =
    'section[data-test-id="model-response"], [data-test-id="model-response"], [data-testid="model-response"], [data-testid="user-prompt-bubble"], [data-test-id="user-prompt-bubble"]';

  function isConversationContent(el) {
    return Boolean(el?.closest?.(CONVERSATION_CONTENT_SELECTOR));
  }

  function isVisibleTextNode(node) {
    const el = node.parentElement;
    if (!el) return false;
    const tag = el.tagName;
    if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT' || tag === 'TEMPLATE') {
      return false;
    }
    if (isConversationContent(el) || !isVisible(el)) return false;
    const range = document.createRange();
    range.selectNodeContents(node);
    const rect = range.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function isUsageLimitVisible() {
    for (const selector of [
      '[data-test-id="inline-upgrade-banner"]',
      '[data-test-id="inline-upgrade-banner-title"]',
    ]) {
      const banner = document.querySelector(selector);
      if (banner && isVisible(banner) && !isConversationContent(banner)) return true;
    }
    if (!document.body) return false;
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      const text = normalize(node.nodeValue || '');
      if (!text || !USAGE_LIMIT_RE.test(text)) continue;
      if (isVisibleTextNode(node)) return true;
    }
    return false;
  }

  function formatRemaining(ms) {
    const totalSeconds = Math.max(0, Math.ceil(ms / 1000));
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    return `${minutes}:${String(seconds).padStart(2, '0')}`;
  }

  function isVisible(el) {
    if (!el || !el.isConnected) return false;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return false;
    const style = getComputedStyle(el);
    return style.display !== 'none' && style.visibility !== 'hidden' && style.opacity !== '0';
  }

  function visibleButtonByText(pattern) {
    for (const button of document.querySelectorAll('button')) {
      if (!isVisible(button)) continue;
      const text = normalize(button.innerText || button.getAttribute('aria-label') || '');
      if (pattern.test(text)) return button;
    }
    return null;
  }

  // ---------------------------------------------------------------------------
  // Feature 1: auto-allow MCP confirmations
  // ---------------------------------------------------------------------------

  function isAllowButtonActionable(button) {
    if (!button.isConnected || clickedAllow.has(button)) return false;
    if (button.dataset.geminiWebAutomaticClicked === '1') return false;
    if (button.disabled || button.getAttribute('aria-disabled') === 'true') return false;
    if (button.getAttribute('aria-hidden') === 'true') return false;
    return isVisible(button);
  }

  function promptSummary(button) {
    let node = button.parentElement;
    for (let depth = 0; node && depth < 10; depth += 1) {
      const text = (node.innerText || '').replace(/\s+/g, ' ').trim();
      if (text.length > 40) {
        const beforeChoices = text
          .split(/\s*(?:不允许|允许一次|始终允许|Don't allow|Allow once|Always allow)\s*/i)[0]
          .trim();
        return (beforeChoices || text).slice(0, 120);
      }
      node = node.parentElement;
    }
    return 'MCP permission prompt';
  }

  function scanConfirmations() {
    if (!settings.autoAllow) return;

    for (const button of document.querySelectorAll(PRIMARY_SELECTOR)) {
      if (!isAllowButtonActionable(button)) continue;
      const label = normalize(button.textContent).toLowerCase();
      if (!ALLOW_LABELS.has(label)) continue;

      button.dataset.geminiWebAutomaticClicked = '1';
      clickedAllow.add(button);
      markTask(currentKey, 'mcp-confirmation').catch(() => {});

      const summary = promptSummary(button);
      try {
        button.click();
        console.info(`${LOG_PREFIX} Clicked "${label}" for: ${summary}`);
      } catch (error) {
        console.warn(`${LOG_PREFIX} Failed to click "${label}":`, error);
      }
    }
  }

  function scheduleScan() {
    if (scanScheduled) return;
    scanScheduled = true;
    setTimeout(() => {
      scanScheduled = false;
      scanConfirmations();
    }, 80);
  }

  // ---------------------------------------------------------------------------
  // Feature 2: auto-continue after a task stops
  // ---------------------------------------------------------------------------

  function getChatState() {
    const editor = document.querySelector(
      'div[contenteditable="true"][data-test-id="prompt-input"]',
    );
    const isChatPage = Boolean(editor);

    const stopButton =
      [...document.querySelectorAll('button[data-test-id="stop-button"]')].find(isVisible) ||
      null;
    const answerNow = visibleButtonByText(/^(Answer now|立即回答|现在回答|马上回答)$/i);
    const running = isChatPage && Boolean(stopButton || answerNow);

    const pendingConfirmation = [
      ...document.querySelectorAll('button[data-test-id^="confirmation-primary-button"]'),
    ].some(
      (button) =>
        isVisible(button) &&
        !button.disabled &&
        button.getAttribute('aria-disabled') !== 'true',
    );

    const exchange = document.querySelector('[data-testid="latest-turn-exchange"]');
    const exchangeId = exchange?.id || '';
    const scope = exchange || document;
    const responses = [...scope.querySelectorAll('section[data-test-id="model-response"]')];
    const replyText = responses.map((el) => el.innerText || '').join('\n').trim();
    const lastResponse = responses[responses.length - 1];
    const responseUid = lastResponse?.getAttribute('data-ve-uid') || '';
    const turnKey = exchangeId || (responseUid ? `uid:${responseUid}` : '');

    const inputText = normalize(editor?.innerText || '');
    const form = editor?.closest('form') || null;
    const sendButton =
      [...document.querySelectorAll('button[data-test-id="send-button"]')].find(
        (button) =>
          isVisible(button) &&
          !button.disabled &&
          button.getAttribute('aria-disabled') !== 'true' &&
          (!form || button.closest('form') === form),
      ) || null;

    return {
      isChatPage,
      running,
      pendingConfirmation,
      exchangeId,
      turnKey,
      replyText,
      editor,
      inputText,
      sendButton,
    };
  }

  function collectAllowBubbleKeys() {
    const keys = new Set();
    for (const el of document.querySelectorAll('[data-testid="user-prompt-bubble"]')) {
      const text = normalize(el.innerText || el.textContent || '').toLowerCase();
      if (!ALLOW_LABELS.has(text)) continue;
      const uid = el.getAttribute('data-ve-uid');
      if (uid) keys.add(uid);
      const exchange = el.closest('[data-testid="latest-turn-exchange"]');
      if (exchange?.id) keys.add(`ex:${exchange.id}`);
    }
    return keys;
  }

  function detectNewAllowBubble() {
    const keys = collectAllowBubbleKeys();
    if (knownAllowBubbleKeys === null) {
      knownAllowBubbleKeys = keys;
      return false;
    }
    let isNew = false;
    for (const key of keys) {
      if (!knownAllowBubbleKeys.has(key)) {
        knownAllowBubbleKeys.add(key);
        isNew = true;
      }
    }
    return isNew;
  }

  function hasMcpEvidence() {
    if (document.querySelector(PRIMARY_SELECTOR)) return true;
    for (const el of document.querySelectorAll('[data-testid="user-prompt-bubble"]')) {
      const text = normalize(el.innerText || el.textContent || '').toLowerCase();
      if (ALLOW_LABELS.has(text)) return true;
    }
    return false;
  }

  // ---------------------------------------------------------------------------
  // On-page control panel
  // ---------------------------------------------------------------------------

  function ensureHud() {
    if (hud) {
      if (!hud.host.isConnected) {
        (document.body || document.documentElement).appendChild(hud.host);
      }
      return hud;
    }

    const host = document.createElement('div');
    host.id = HUD_ID;
    host.style.cssText =
      'all: initial; position: fixed !important; top: 10px !important; right: 14px !important; z-index: 2147483647 !important; display: block !important;';

    const root = host.attachShadow({ mode: 'open' });
    const style = document.createElement('style');
    style.textContent = `
      .panel {
        width: 248px;
        box-sizing: border-box;
        padding: 9px 11px 10px;
        border-radius: 12px;
        background: rgba(32, 33, 36, 0.93);
        color: #fff;
        font: 12px/1.35 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Noto Sans SC", sans-serif;
        box-shadow: 0 4px 14px rgba(0, 0, 0, 0.28);
      }
      .head {
        display: flex;
        align-items: baseline;
        justify-content: space-between;
        gap: 8px;
        margin-bottom: 4px;
      }
      .title { font-size: 12px; font-weight: 600; letter-spacing: 0.1px; }
      .count { font-size: 10px; opacity: 0.65; white-space: nowrap; }
      .status {
        display: flex;
        align-items: center;
        gap: 5px;
        margin-bottom: 8px;
        font-size: 11px;
        opacity: 0.82;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      .status::before {
        content: "";
        width: 6px;
        height: 6px;
        border-radius: 50%;
        background: #34a853;
        flex: 0 0 auto;
      }
      .status.running::before { background: #8ab4f8; }
      .status.off::before { background: #9aa0a6; }
      .row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
        padding: 4px 0;
        font-size: 11.5px;
      }
      .row + .row { border-top: 1px solid rgba(255, 255, 255, 0.08); margin-top: 3px; padding-top: 7px; }
      .sw {
        all: unset;
        position: relative;
        flex: 0 0 auto;
        width: 30px;
        height: 17px;
        border-radius: 999px;
        background: rgba(255, 255, 255, 0.25);
        cursor: pointer;
        transition: background 0.15s ease;
      }
      .sw .knob {
        position: absolute;
        top: 2px;
        left: 2px;
        width: 13px;
        height: 13px;
        border-radius: 50%;
        background: #fff;
        transition: transform 0.15s ease;
      }
      .sw[aria-checked="true"] { background: #8ab4f8; }
      .sw[aria-checked="true"] .knob { transform: translateX(13px); }
      .sw:focus-visible { outline: 1px solid rgba(255, 255, 255, 0.75); outline-offset: 2px; }
      .send-row {
        display: flex;
        align-items: center;
        gap: 8px;
        margin-top: 3px;
        padding-top: 7px;
        border-top: 1px solid rgba(255, 255, 255, 0.08);
        font-size: 11.5px;
      }
      .send-row label { flex: 0 0 auto; }
      .send-input {
        all: unset;
        flex: 1 1 auto;
        min-width: 0;
        box-sizing: border-box;
        padding: 3px 6px;
        border-radius: 6px;
        background: rgba(255, 255, 255, 0.14);
        color: #fff;
        font: inherit;
      }
      .send-input:focus { outline: 1px solid rgba(255, 255, 255, 0.65); }
      .queue {
        margin-top: 4px;
        padding-top: 7px;
        border-top: 1px solid rgba(255, 255, 255, 0.08);
        font-size: 11.5px;
      }
      .queue-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 6px;
        margin-bottom: 5px;
      }
      .queue-title { flex: 1 1 auto; }
      .queue-count { opacity: 0.65; font-size: 10px; }
      .mini-btn {
        all: unset;
        cursor: pointer;
        padding: 1px 6px;
        border-radius: 5px;
        background: rgba(255, 255, 255, 0.14);
        font-size: 10.5px;
      }
      .mini-btn:hover { background: rgba(255, 255, 255, 0.24); }
      .mini-btn:disabled { opacity: 0.4; cursor: default; }
      .mini-btn:focus-visible { outline: 1px solid rgba(255, 255, 255, 0.75); outline-offset: 1px; }
      .queue-add {
        display: flex;
        align-items: center;
        gap: 5px;
      }
      .queue-input {
        all: unset;
        flex: 1 1 auto;
        min-width: 0;
        box-sizing: border-box;
        padding: 3px 6px;
        border-radius: 6px;
        background: rgba(255, 255, 255, 0.14);
        color: #fff;
        font: inherit;
      }
      .queue-input:focus { outline: 1px solid rgba(255, 255, 255, 0.65); }
      .queue-list {
        list-style: none;
        margin: 6px 0 0;
        padding: 0;
        display: grid;
        gap: 4px;
        max-height: 120px;
        overflow-y: auto;
      }
      .queue-item {
        display: flex;
        align-items: center;
        gap: 6px;
        padding: 3px 6px;
        border-radius: 6px;
        background: rgba(255, 255, 255, 0.08);
      }
      .queue-item-text {
        flex: 1 1 auto;
        min-width: 0;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      .queue-item-remove {
        all: unset;
        cursor: pointer;
        opacity: 0.7;
        font-size: 12px;
        line-height: 1;
        padding: 0 2px;
      }
      .queue-item-remove:hover { opacity: 1; }
      .queue-empty { opacity: 0.55; font-size: 10.5px; padding: 2px 0; }
    `;

    const panel = document.createElement('div');
    panel.className = 'panel';

    const head = document.createElement('div');
    head.className = 'head';
    const title = document.createElement('span');
    title.className = 'title';
    title.textContent = 'Gemini Web Automatic';
    const count = document.createElement('span');
    count.className = 'count';
    head.append(title, count);

    const status = document.createElement('div');
    status.className = 'status';

    function makeRow(labelText, key) {
      const row = document.createElement('div');
      row.className = 'row';
      const label = document.createElement('span');
      label.textContent = labelText;
      const sw = document.createElement('button');
      sw.type = 'button';
      sw.className = 'sw';
      sw.setAttribute('role', 'switch');
      sw.setAttribute('aria-label', labelText);
      sw.dataset.key = key;
      const knob = document.createElement('span');
      knob.className = 'knob';
      sw.append(knob);
      sw.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        toggleSetting(key);
      });
      row.append(label, sw);
      return { row, sw };
    }

    const allowRow = makeRow('自动允许 MCP 确认', 'autoAllow');
    const continueRow = makeRow('任务停止后自动继续', 'autoContinue');

    const sendRow = document.createElement('div');
    sendRow.className = 'send-row';
    const sendLabel = document.createElement('label');
    sendLabel.textContent = '发送内容';
    const sendInput = document.createElement('input');
    sendInput.type = 'text';
    sendInput.className = 'send-input';
    sendInput.maxLength = MAX_CONTINUE_TEXT_LEN;
    sendInput.placeholder = DEFAULT_CONTINUE_TEXT;
    sendInput.setAttribute('aria-label', '自动继续发送内容');
    sendInput.value = settings.continueText;
    const commitSendText = () => {
      const next = normalizeSendText(sendInput.value);
      sendInput.value = next;
      if (next === settings.continueText) return;
      settings = { ...settings, continueText: next };
      chrome.storage.local.set({ [SETTINGS_KEY]: settings }).catch((error) => {
        console.warn(`${LOG_PREFIX} Could not save settings:`, error);
      });
    };
    sendInput.addEventListener('change', commitSendText);
    sendInput.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter') return;
      event.preventDefault();
      commitSendText();
      sendInput.blur();
    });
    sendRow.append(sendLabel, sendInput);

    const queueSection = document.createElement('div');
    queueSection.className = 'queue';
    const queueHead = document.createElement('div');
    queueHead.className = 'queue-head';
    const queueTitle = document.createElement('span');
    queueTitle.className = 'queue-title';
    queueTitle.textContent = '发送队列';
    const queueCount = document.createElement('span');
    queueCount.className = 'queue-count';
    const queueClear = document.createElement('button');
    queueClear.type = 'button';
    queueClear.className = 'mini-btn';
    queueClear.textContent = '清空';
    queueClear.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      updateSendQueue([]);
    });
    queueHead.append(queueTitle, queueCount, queueClear);

    const queueAddRow = document.createElement('div');
    queueAddRow.className = 'queue-add';
    const queueInput = document.createElement('input');
    queueInput.type = 'text';
    queueInput.className = 'queue-input';
    queueInput.maxLength = MAX_CONTINUE_TEXT_LEN;
    queueInput.placeholder = '添加队列消息…';
    queueInput.setAttribute('aria-label', '添加发送队列消息');
    const queueAddBtn = document.createElement('button');
    queueAddBtn.type = 'button';
    queueAddBtn.className = 'mini-btn';
    queueAddBtn.textContent = '添加';
    const addQueueItem = () => {
      const text = normalizeQueueText(queueInput.value);
      if (!text) return;
      if (settings.sendQueue.length >= MAX_QUEUE_LEN) {
        statusText = `队列最多 ${MAX_QUEUE_LEN} 条`;
        renderHud(getChatState());
        return;
      }
      queueInput.value = '';
      updateSendQueue([...settings.sendQueue, text]);
    };
    queueAddBtn.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      addQueueItem();
    });
    queueInput.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter') return;
      event.preventDefault();
      addQueueItem();
    });
    queueAddRow.append(queueInput, queueAddBtn);

    const queueList = document.createElement('ol');
    queueList.className = 'queue-list';
    queueSection.append(queueHead, queueAddRow, queueList);

    panel.append(head, status, allowRow.row, continueRow.row, sendRow, queueSection);
    root.append(style, panel);
    (document.body || document.documentElement).appendChild(host);

    hud = {
      host,
      count,
      status,
      allowSwitch: allowRow.sw,
      continueSwitch: continueRow.sw,
      sendInput,
      queueCount,
      queueClear,
      queueList,
      queueSignature: null,
    };
    return hud;
  }

  function removeHud() {
    if (hud?.host?.isConnected) hud.host.remove();
  }

  function renderHud(chatState) {
    if (!document.body) return;
    const h = ensureHud();
    const state = getConvState();
    const running = Boolean(chatState?.running);

    const queueActive = settings.sendQueue.length > 0;
    const active = settings.autoContinue || queueActive;
    h.count.textContent = `已发 ${state?.sentCount || 0} 次`;
    h.status.textContent = active ? statusText || '待机' : '自动继续已关闭';
    h.status.className =
      'status' +
      (!active ? ' off' : running ? ' running' : '');
    h.allowSwitch.setAttribute('aria-checked', String(settings.autoAllow));
    h.continueSwitch.setAttribute('aria-checked', String(settings.autoContinue));
    const shadowRoot = h.sendInput.getRootNode();
    if (shadowRoot.activeElement !== h.sendInput && h.sendInput.value !== settings.continueText) {
      h.sendInput.value = settings.continueText;
    }
    renderHudQueue(h);
  }

  function updateSendQueue(nextQueue) {
    settings = { ...settings, sendQueue: normalizeSendQueue(nextQueue) };
    renderHud(getChatState());
    persistSettings(settings);
  }

  function renderHudQueue(h) {
    const queue = settings.sendQueue;
    h.queueCount.textContent = queue.length ? `（${queue.length}）` : '';
    h.queueClear.disabled = queue.length === 0;
    const signature = `${queue.join('\u0000')}\u0001${settings.continueText}\u0001${settings.autoContinue}`;
    if (h.queueSignature === signature) return;
    h.queueSignature = signature;
    h.queueList.textContent = '';
    if (!queue.length) {
      const empty = document.createElement('li');
      empty.className = 'queue-empty';
      empty.textContent = settings.autoContinue
        ? `为空，将发送“${settings.continueText}”`
        : '为空（自动继续已关闭）';
      h.queueList.append(empty);
      return;
    }
    queue.forEach((text, index) => {
      const item = document.createElement('li');
      item.className = 'queue-item';
      const label = document.createElement('span');
      label.className = 'queue-item-text';
      label.textContent = index === 0 ? `▶ ${text}` : text;
      label.title = text;
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'queue-item-remove';
      remove.textContent = '×';
      remove.title = '移出队列';
      remove.setAttribute('aria-label', `移除队列消息 ${index + 1}`);
      remove.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        updateSendQueue(settings.sendQueue.filter((_, i) => i !== index));
      });
      item.append(label, remove);
      h.queueList.append(item);
    });
  }

  function toggleSetting(key) {
    const next = { ...settings, [key]: !settings[key] };
    settings = next;

    if (key === 'autoContinue') {
      idleSince = null;
      statusText = next.autoContinue || settings.sendQueue.length ? '待机' : '已关闭';
      if (next.autoContinue) resetSentCounts().catch(() => {});
    }

    renderHud(getChatState());
    chrome.storage.local.set({ [SETTINGS_KEY]: next }).catch((error) => {
      console.warn(`${LOG_PREFIX} Could not save settings:`, error);
    });

    if (key === 'autoAllow' && next.autoAllow) scanConfirmations();
    if (key === 'autoContinue' && next.autoContinue) safeTick();
  }

  // ---------------------------------------------------------------------------
  // Sending the configured continue text
  // ---------------------------------------------------------------------------

  async function attemptSend(initialState, turnKey, alreadyFilled) {
    const lockNow = Date.now();
    const rawLock = document.documentElement.getAttribute(LOCK_ATTR);
    if (rawLock && lockNow - Number(rawLock) < LOCK_TTL_MS) return;

    document.documentElement.setAttribute(LOCK_ATTR, String(lockNow));
    sending = true;
    lastAttemptAt = lockNow;
    retryTurnKey = turnKey;

    try {
      const state = getChatState();
      const fromQueue = settings.sendQueue.length > 0;
      if (!state.isChatPage || (!fromQueue && !settings.autoContinue)) return;
      if (state.running || state.pendingConfirmation) return;
      if (!state.editor) return;

      const sendText = getNextSendText();
      if (!alreadyFilled) {
        if (state.inputText) return;
        state.editor.focus();
        const execOk = document.execCommand('insertText', false, sendText);
        if (!execOk) {
          statusText = '输入失败';
          console.warn(`${LOG_PREFIX} Could not write into prompt input`);
          return;
        }

        let sendButton = null;
        for (let i = 0; i < 25; i += 1) {
          await sleep(120);
          const current = getChatState();
          if (current.running) return;
          if (current.sendButton) {
            sendButton = current.sendButton;
            break;
          }
        }

        if (!sendButton) {
          statusText = '未找到发送按钮，稍后重试';
          console.warn(`${LOG_PREFIX} Send button not found`);
          return;
        }
        if (getChatState().inputText !== sendText) return;

        statusText = `正在发送“${sendText}”…`;
        renderHud(getChatState());
        sendButton.click();
      } else {
        statusText = `重试发送“${sendText}”…`;
        renderHud(state);
        state.sendButton.click();
      }

      const startExchangeId = initialState.exchangeId;
      let verified = false;
      for (let i = 0; i < Math.ceil(SEND_VERIFY_MS / 150); i += 1) {
        await sleep(150);
        const current = getChatState();
        if (current.running || current.exchangeId !== startExchangeId || !current.inputText) {
          verified = true;
          break;
        }
      }

      if (verified) {
        retryTurnKey = null;
        idleSince = null;
        ranSinceLastSend = false;
        if (fromQueue && settings.sendQueue[0] === sendText) {
          settings = { ...settings, sendQueue: settings.sendQueue.slice(1) };
          await persistSettings(settings);
        }
        const remaining = settings.sendQueue.length;
        statusText = remaining
          ? `已发送“${sendText}”，队列剩余 ${remaining} 条`
          : `已发送“${sendText}”`;
        const previous = getConvState() || defaultConvState();
        await saveConvState(currentKey, {
          sentCount: (previous.sentCount || 0) + 1,
          lastExchangeId: turnKey,
          lastSentAt: Date.now(),
          lastOutcome: 'sent',
          isTask: true,
        });
        console.info(`${LOG_PREFIX} Sent "${sendText}" for stopped turn ${turnKey} in ${currentKey}`);
      } else {
        statusText = '发送结果未确认，稍后重试';
        console.warn(`${LOG_PREFIX} Send could not be confirmed for turn ${turnKey}`);
      }
    } catch (error) {
      statusText = '发送异常，稍后重试';
      console.warn(`${LOG_PREFIX} Send error:`, error);
    } finally {
      sending = false;
      if (document.documentElement.getAttribute(LOCK_ATTR) === String(lockNow)) {
        document.documentElement.removeAttribute(LOCK_ATTR);
      }
      renderHud(getChatState());
    }
  }

  async function tick() {
    const pageKey = normalizeUrl(location.href);
    if (pageKey !== currentKey) {
      currentKey = pageKey;
      idleSince = null;
      retryTurnKey = null;
      ranSinceLastSend = false;
      knownAllowBubbleKeys = collectAllowBubbleKeys();
    }

    scanConfirmations();

    const state = getChatState();
    const now = Date.now();

    if (state.isChatPage) {
      const newAllowBubble = detectNewAllowBubble();
      if (
        !getConvState()?.isTask &&
        (newAllowBubble || state.pendingConfirmation || hasMcpEvidence())
      ) {
        await markTask(currentKey, 'mcp');
      }
    }

    const hasQueue = settings.sendQueue.length > 0;
    if (!hasQueue && !settings.autoContinue) {
      idleSince = null;
      statusText = '已关闭';
      renderHud(state);
      return;
    }

    if (isUsageLimitVisible()) {
      idleSince = null;
      statusText = '已达用量上限，等待恢复';
      renderHud(state);
      return;
    }

    if (!state.isChatPage) {
      idleSince = null;
      statusText = '等待对话页';
      renderHud(state);
      return;
    }

    if (sending) return;

    if (state.running) {
      ranSinceLastSend = true;
    }

    if (state.running) {
      idleSince = null;
      statusText = '任务运行中';
      renderHud(state);
      return;
    }

    if (state.pendingConfirmation) {
      idleSince = now;
      statusText = '等待权限确认';
      renderHud(state);
      return;
    }

    if (idleSince == null) idleSince = now;
    const idleFor = now - idleSince;

    const conv = getConvState() || defaultConvState();
    const turnKey = state.turnKey;

    if (!hasQueue && (conv.sentCount || 0) >= MAX_AUTO_SENDS) {
      statusText = `已达 ${MAX_AUTO_SENDS} 次上限`;
      renderHud(state);
      return;
    }

    if (!turnKey) {
      statusText = '等待会话标识';
      renderHud(state);
      return;
    }

    if (!hasQueue && conv.lastExchangeId === turnKey && !ranSinceLastSend) {
      statusText =
        conv.lastOutcome === 'complete'
          ? '疑似已完成，不继续'
          : conv.lastOutcome === 'ordinary'
            ? '普通对话，不继续'
            : '本轮已处理';
      renderHud(state);
      return;
    }

    if (state.inputText) {
      if (
        state.inputText === getNextSendText() &&
        state.sendButton &&
        retryTurnKey === turnKey &&
        now - lastAttemptAt >= SEND_RETRY_MS
      ) {
        await attemptSend(state, turnKey, true);
        return;
      }
      statusText = '输入框非空，暂不发送';
      renderHud(state);
      return;
    }

    if (!state.editor) {
      statusText = '未找到输入框';
      renderHud(state);
      return;
    }

    const looksIncomplete = INCOMPLETE_RE.test(state.replyText);
    const looksDone = DONE_RE.test(state.replyText);

    if (!hasQueue && !looksIncomplete && looksDone) {
      if (idleFor >= IDLE_GRACE_MS) {
        await saveConvState(currentKey, {
          lastExchangeId: turnKey,
          lastOutcome: 'complete',
        });
      }
      statusText = '疑似已完成，不继续';
      renderHud(state);
      return;
    }

    if (!hasQueue && !conv.isTask && !looksIncomplete) {
      if (idleFor >= IDLE_GRACE_MS) {
        await saveConvState(currentKey, {
          lastExchangeId: turnKey,
          lastOutcome: 'ordinary',
        });
      }
      statusText = '普通对话，不继续';
      renderHud(state);
      return;
    }

    if (conv.lastSentAt && now - conv.lastSentAt < MIN_SEND_INTERVAL_MS) {
      const remaining = MIN_SEND_INTERVAL_MS - (now - conv.lastSentAt);
      statusText = `冷却中，${formatRemaining(remaining)} 后可继续`;
      renderHud(state);
      return;
    }

    if (idleFor < IDLE_GRACE_MS) {
      statusText = `已停止，${Math.ceil((IDLE_GRACE_MS - idleFor) / 1000)} 秒后继续`;
      renderHud(state);
      return;
    }

    await attemptSend(state, turnKey, false);
  }

  async function safeTick() {
    if (ticking || sending) return;
    ticking = true;
    try {
      await tick();
    } catch (error) {
      console.warn(`${LOG_PREFIX} Tick error:`, error);
    } finally {
      ticking = false;
    }
  }

  function applySettings(next) {
    const previous = settings;
    settings = normalizeSettings(next);

    if (previous.autoContinue !== settings.autoContinue) {
      idleSince = null;
      statusText = settings.autoContinue || settings.sendQueue.length ? '待机' : '已关闭';
      if (settings.autoContinue) resetSentCounts().catch(() => {});
    }

    if (settings.autoAllow) scanConfirmations();
    renderHud(getChatState());

    if (settings.autoContinue && previous.autoContinue !== true) {
      safeTick();
    }
  }

  async function init() {
    try {
      const stored = await chrome.storage.local.get([SETTINGS_KEY, STATE_KEY]);
      settings = normalizeSettings(stored[SETTINGS_KEY]);
      stateStore = normalizeState(stored[STATE_KEY]);
    } catch (error) {
      settings = { ...DEFAULT_SETTINGS };
      stateStore = { conversations: {} };
      console.warn(`${LOG_PREFIX} Could not read stored settings:`, error);
    }

    knownAllowBubbleKeys = collectAllowBubbleKeys();

    chrome.storage.onChanged.addListener((changes, areaName) => {
      if (areaName !== 'local') return;
      if (changes[SETTINGS_KEY]) {
        applySettings(changes[SETTINGS_KEY].newValue);
      }
      if (changes[STATE_KEY]) {
        stateStore = normalizeState(changes[STATE_KEY].newValue);
        renderHud(getChatState());
      }
    });

    const observer = new MutationObserver(scheduleScan);
    observer.observe(document.documentElement, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ['disabled', 'aria-disabled', 'aria-hidden'],
    });

    setInterval(() => {
      safeTick();
    }, POLL_MS);

    renderHud(getChatState());
    scanConfirmations();
    safeTick();
    console.info(`${LOG_PREFIX} loaded on ${location.host}${location.pathname}`);
  }

  init();
})();
