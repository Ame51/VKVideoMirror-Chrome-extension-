// VK Video Mirror — popup script
const STORAGE_KEY = 'mirrorEnabled';

const toggle = document.getElementById('toggle');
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
  chrome.storage.local.get([STORAGE_KEY], (res) => {
    const enabled = !!res[STORAGE_KEY];
    toggle.checked = enabled;
    setStatus(enabled, onVkVideo);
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
