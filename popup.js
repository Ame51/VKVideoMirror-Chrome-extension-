// VK Video Mirror — popup script
const STORAGE_KEY = 'mirrorEnabled';
const FILL_KEY = 'fillEnabled';

const toggle = document.getElementById('toggle');
const fillToggle = document.getElementById('fillToggle');
const status = document.getElementById('status');

function setStatus(enabled, onVkVideo) {
  if (!onVkVideo) {
    status.textContent = 'Откройте vkvideo.ru, чтобы применить';
    return;
  }
  status.textContent = enabled ? 'Включено' : 'Выключено';
}

async function getActiveTabIsVkVideo() {
  return new Promise((resolve) => {
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      const tab = tabs && tabs[0];
      resolve(!!(tab && tab.url && /^https:\/\/([^/]+\.)?vkvideo\.ru\//.test(tab.url)));
    });
  });
}

async function init() {
  const onVkVideo = await getActiveTabIsVkVideo();
  chrome.storage.local.get([STORAGE_KEY, FILL_KEY], (res) => {
    const enabled = !!res[STORAGE_KEY];
    toggle.checked = enabled;
    fillToggle.checked = res[FILL_KEY] !== false;
    setStatus(enabled, onVkVideo);
  });

  // Content script сам подхватит изменение через chrome.storage.onChanged.
  fillToggle.addEventListener('change', () => {
    chrome.storage.local.set({ [FILL_KEY]: fillToggle.checked });
  });

  toggle.addEventListener('change', () => {
    const enabled = toggle.checked;
    chrome.storage.local.set({ [STORAGE_KEY]: enabled });
    setStatus(enabled, onVkVideo);

    // Мгновенно применяем к активной вкладке, если это vkvideo.ru
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      const tab = tabs && tabs[0];
      if (tab && tab.id) {
        chrome.tabs.sendMessage(tab.id, { type: 'SET_STATE', enabled }, () => {
          // игнорируем ошибку, если content script ещё не загружен на этой вкладке
          void chrome.runtime.lastError;
        });
      }
    });
  });
}

init();
