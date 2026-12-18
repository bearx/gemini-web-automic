const SETTINGS_KEY = 'geminiWebAutomaticSettings';
const DEFAULT_CONTINUE_TEXT = '继续';
const MAX_CONTINUE_TEXT_LEN = 500;
const MAX_QUEUE_LEN = 50;
const DEFAULT_SETTINGS = {
  autoAllow: true,
  autoContinue: true,
  continueText: DEFAULT_CONTINUE_TEXT,
  sendQueue: [],
};

const allowToggle = document.getElementById('autoAllow');
const continueToggle = document.getElementById('autoContinue');
const continueTextInput = document.getElementById('continueText');
const queueInput = document.getElementById('queueInput');
const queueAddBtn = document.getElementById('queueAdd');
const queueClearBtn = document.getElementById('queueClear');
const queueCount = document.getElementById('queueCount');
const queueList = document.getElementById('queueList');

let sendQueue = [];

function normalizeSendText(value) {
  const text = (typeof value === 'string' ? value : '').replace(/\s+/g, ' ').trim();
  return (text || DEFAULT_CONTINUE_TEXT).slice(0, MAX_CONTINUE_TEXT_LEN);
}

function normalizeQueueText(value) {
  return (typeof value === 'string' ? value : '').replace(/\s+/g, ' ').trim().slice(0, MAX_CONTINUE_TEXT_LEN);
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

function render(next) {
  const current = normalizeSettings(next);
  allowToggle.checked = current.autoAllow;
  continueToggle.checked = current.autoContinue;
  if (document.activeElement !== continueTextInput) {
    continueTextInput.value = current.continueText;
  }
  sendQueue = current.sendQueue;
  renderQueue();
}

function renderQueue() {
  queueCount.textContent = sendQueue.length ? `${sendQueue.length} 条` : '';
  queueClearBtn.disabled = sendQueue.length === 0;
  queueList.textContent = '';
  if (!sendQueue.length) {
    const empty = document.createElement('li');
    empty.className = 'queue-empty';
    empty.textContent = '队列为空，自动继续时使用上面的发送内容';
    queueList.append(empty);
    return;
  }
  sendQueue.forEach((text, index) => {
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
    remove.addEventListener('click', () => {
      sendQueue = sendQueue.filter((_, i) => i !== index);
      renderQueue();
      save();
    });
    item.append(label, remove);
    queueList.append(item);
  });
}

function save() {
  chrome.storage.local.set({
    [SETTINGS_KEY]: {
      autoAllow: allowToggle.checked,
      autoContinue: continueToggle.checked,
      continueText: normalizeSendText(continueTextInput.value),
      sendQueue: normalizeSendQueue(sendQueue),
    },
  });
}

function addQueueItem() {
  const text = normalizeQueueText(queueInput.value);
  if (!text) return;
  if (sendQueue.length >= MAX_QUEUE_LEN) return;
  queueInput.value = '';
  sendQueue = [...sendQueue, text];
  renderQueue();
  save();
}

allowToggle.addEventListener('change', save);
continueToggle.addEventListener('change', save);
continueTextInput.addEventListener('input', save);
continueTextInput.addEventListener('change', () => {
  continueTextInput.value = normalizeSendText(continueTextInput.value);
  save();
});
queueAddBtn.addEventListener('click', addQueueItem);
queueInput.addEventListener('keydown', (event) => {
  if (event.key !== 'Enter') return;
  event.preventDefault();
  addQueueItem();
});
queueClearBtn.addEventListener('click', () => {
  sendQueue = [];
  renderQueue();
  save();
});

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== 'local' || !changes[SETTINGS_KEY]) return;
  render(changes[SETTINGS_KEY].newValue);
});

chrome.storage.local
  .get(SETTINGS_KEY)
  .then((stored) => render(stored[SETTINGS_KEY] || DEFAULT_SETTINGS))
  .catch(() => render(DEFAULT_SETTINGS));
