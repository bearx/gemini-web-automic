const SETTINGS_KEY = 'geminiWebAutomaticSettings';
const DEFAULT_SETTINGS = { autoAllow: true, autoContinue: true };

const allowToggle = document.getElementById('autoAllow');
const continueToggle = document.getElementById('autoContinue');

function normalizeSettings(raw) {
  const base = raw && typeof raw === 'object' ? raw : {};
  return {
    autoAllow: base.autoAllow !== false,
    autoContinue: base.autoContinue !== false,
  };
}

function render(next) {
  const current = normalizeSettings(next);
  allowToggle.checked = current.autoAllow;
  continueToggle.checked = current.autoContinue;
}

function save() {
  chrome.storage.local.set({
    [SETTINGS_KEY]: {
      autoAllow: allowToggle.checked,
      autoContinue: continueToggle.checked,
    },
  });
}

allowToggle.addEventListener('change', save);
continueToggle.addEventListener('change', save);

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== 'local' || !changes[SETTINGS_KEY]) return;
  render(changes[SETTINGS_KEY].newValue);
});

chrome.storage.local
  .get(SETTINGS_KEY)
  .then((stored) => render(stored[SETTINGS_KEY] || DEFAULT_SETTINGS))
  .catch(() => render(DEFAULT_SETTINGS));
