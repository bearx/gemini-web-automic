const GEMINI_URL = 'https://gemini.google.com/*';
const SETTINGS_KEY = 'geminiWebAutomaticSettings';
const DEFAULT_SETTINGS = {
  autoAllow: true,
  autoContinue: true,
  continueText: '继续',
  sendQueue: [],
};

async function ensureSettings() {
  const stored = await chrome.storage.local.get(SETTINGS_KEY);
  const current = stored[SETTINGS_KEY];
  if (!current || typeof current !== 'object') {
    await chrome.storage.local.set({ [SETTINGS_KEY]: { ...DEFAULT_SETTINGS } });
  }
}

async function injectContentScripts(tabs) {
  await Promise.all(
    tabs.map(async (tab) => {
      if (tab.id == null) return;
      try {
        await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          files: ['content.js'],
        });
      } catch (error) {
        console.warn('[Gemini Web Automatic] Could not inject into tab', tab.id, error);
      }
    }),
  );
}

chrome.runtime.onInstalled.addListener(async () => {
  await ensureSettings();
  const tabs = await chrome.tabs.query({ url: GEMINI_URL });
  await injectContentScripts(tabs);
});
