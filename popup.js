const SETTINGS_KEY = 'geminiWebAutomaticSettings';
const DEFAULT_CONTINUE_TEXT = '继续';
const MAX_CONTINUE_TEXT_LEN = 500;
const DEFAULT_SETTINGS = {
  autoAllow: true,
  autoContinue: true,
  continueText: DEFAULT_CONTINUE_TEXT,
};

const allowToggle = document.getElementById('autoAllow');
const continueToggle = document.getElementById('autoContinue');
const continueTextInput = document.getElementById('continueText');

function normalizeSendText(value) {
  const text = (typeof value === 'string' ? value : '').replace(/\s+/g, ' ').trim();
  return (text || DEFAULT_CONTINUE_TEXT).slice(0, MAX_CONTINUE_TEXT_LEN);
}

function normalizeSettings(raw) {
  const base = raw && typeof raw === 'object' ? raw : {};
  return {
    autoAllow: base.autoAllow !== false,
    autoContinue: base.autoContinue !== false,
    continueText: normalizeSendText(base.continueText),
  };
}

function render(next) {
  const current = normalizeSettings(next);
  allowToggle.checked = current.autoAllow;
  continueToggle.checked = current.autoContinue;
  if (document.activeElement !== continueTextInput) {
    continueTextInput.value = current.continueText;
  }
}

function save() {
  chrome.storage.local.set({
    [SETTINGS_KEY]: {
      autoAllow: allowToggle.checked,
      autoContinue: continueToggle.checked,
      continueText: normalizeSendText(continueTextInput.value),
    },
  });
}

allowToggle.addEventListener('change', save);
continueToggle.addEventListener('change', save);
continueTextInput.addEventListener('input', save);
continueTextInput.addEventListener('change', () => {
  continueTextInput.value = normalizeSendText(continueTextInput.value);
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
