// VK Video Mirror — content script
// Отзеркаливает <video> на vkvideo.ru и добавляет кнопку-переключатель поверх плеера.
//
// Важно: vkvideo.ru — SPA на React. Если вставлять кнопку и стили прямо внутрь
// DOM-дерева плеера, React при своих ре-рендерах (а они происходят очень часто,
// на каждый timeupdate/ресайз/поворот) удаляет чужие узлы и перезаписывает
// inline-style/class атрибуты обратно к своим значениям. Поэтому:
//  - кнопка живёт в отдельном слое на document.body (вне поддерева React)
//    и позиционируется через getBoundingClientRect + requestAnimationFrame;
//  - переворот видео применяется через inline style с постоянным контролем
//    через MutationObserver — если React стирает transform, мы тут же
//    возвращаем его обратно.

(() => {
  const STORAGE_KEY = 'mirrorEnabled';
  const LOG = '[VK Mirror]';
  const MIRROR_ICON = `
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
      <path d="M12 3v18"/>
      <path d="M17 8l4 4-4 4"/>
      <path d="M7 8l-4 4 4 4"/>
    </svg>`;


  let mirrorEnabled = false;
  // video -> { wrap, btn, styleObserver }
  const registry = new Map();
  const observedShadowRoots = new WeakSet();

  let overlayRoot = null;
  function getOverlayRoot() {
    if (overlayRoot && overlayRoot.isConnected) return overlayRoot;
    overlayRoot = document.createElement('div');
    overlayRoot.id = 'vk-mirror-overlay-root';
    overlayRoot.style.position = 'fixed';
    overlayRoot.style.top = '0';
    overlayRoot.style.left = '0';
    overlayRoot.style.width = '0';
    overlayRoot.style.height = '0';
    overlayRoot.style.pointerEvents = 'none';
    overlayRoot.style.zIndex = '2147483647';
    (document.body || document.documentElement).appendChild(overlayRoot);
    return overlayRoot;
  }

  function getStorage() {
    return new Promise((resolve) => {
      try {
        chrome.storage.local.get([STORAGE_KEY], (res) => resolve(!!res[STORAGE_KEY]));
      } catch (e) {
        resolve(false);
      }
    });
  }

  function setStorage(value) {
    try {
      chrome.storage.local.set({ [STORAGE_KEY]: value });
    } catch (e) {
    }
  }

  // ---- Применение флипа к <video> с постоянным контролем ----

  function enforceMirror(video) {
    const want = mirrorEnabled;
    const current = video.style.getPropertyValue('transform');
    const has = current.includes('scaleX(-1)');
    if (want && !has) {
      video.style.setProperty('transform', 'scaleX(-1)', 'important');
    } else if (!want && has) {
      video.style.removeProperty('transform');
    }
  }

  function attachMirrorGuard(video) {
    const obs = new MutationObserver(() => enforceMirror(video));
    obs.observe(video, { attributes: true, attributeFilter: ['style'] });
    return obs;
  }

  // ---- Кнопка / оверлей ----

  function applyButtonState(entry, enabled) {
    entry.btn.classList.toggle('vk-mirror-active', enabled);
    entry.btn.setAttribute('aria-pressed', String(enabled));
    entry.btn.title = enabled
      ? 'Отзеркаливание видео: включено (нажмите, чтобы выключить)'
      : 'Отзеркаливание видео: выключено (нажмите, чтобы включить)';
  }

  function applyStateToAll(enabled) {
    mirrorEnabled = enabled;
    registry.forEach((entry, video) => {
      enforceMirror(video);
      applyButtonState(entry, enabled);
    });
  }

  function toggleMirror() {
    const next = !mirrorEnabled;
    applyStateToAll(next);
    setStorage(next);
  }

  function registerVideo(video) {
    if (!video || registry.has(video) || !(video instanceof HTMLVideoElement)) return;

    const wrap = document.createElement('div');
    wrap.className = 'vk-mirror-btn-wrap';

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'vk-mirror-btn';
    btn.setAttribute('aria-label', 'Отзеркалить видео');
    btn.innerHTML = MIRROR_ICON;
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      toggleMirror();
    });

    wrap.appendChild(btn);

    const styleObserver = attachMirrorGuard(video);

    const entry = { wrap, btn, styleObserver, video };
    registry.set(video, entry);
    placeButton(entry);
    applyButtonState(entry, mirrorEnabled);
    enforceMirror(video);

  }

  // Позиционирование кнопок поверх реального местоположения <video> на экране.
  function tick() {
    registry.forEach((entry, video) => {
      if (!video.isConnected) {
        entry.wrap.remove();
        entry.styleObserver.disconnect();
        registry.delete(video);
        return;
      }
      const rect = video.getBoundingClientRect();
      const onScreen =
        rect.width > 0 &&
        rect.height > 0 &&
        rect.bottom > 0 &&
        rect.right > 0 &&
        rect.top < window.innerHeight &&
        rect.left < window.innerWidth;

      entry.wrap.style.display = onScreen ? 'block' : 'none';
      if (onScreen) {
        entry.wrap.style.transform = `translate(${Math.round(rect.right - 44)}px, ${Math.round(rect.top + 10)}px)`;
      }
    });
    requestAnimationFrame(tick);
  }

  // Аналог container.contains(node), который видит и сквозь shadow DOM:
  // плеер VK лежит в shadow root, и обычный contains() его не находит.
  function isInside(node, container) {
    for (let n = node; n; n = n.parentNode || n.host) {
      if (n === container) return true;
    }
    return false;
  }

  // Полноэкранный режим: fixed-элементы вне fullscreen-элемента не рисуются
  // поверх него, поэтому кнопку развёрнутого видео переносим внутрь
  // fullscreen-элемента. Остальные кнопки (у <video>-превью в карточках
  // рекомендаций) остаются в общем слое — иначе они просвечивали бы сквозь
  // развёрнутое видео.
  function placeButton(entry) {
    const fs = document.fullscreenElement;
    const target = fs && isInside(entry.video, fs) ? fs : getOverlayRoot();
    if (entry.wrap.parentElement !== target) {
      target.appendChild(entry.wrap);
    }
  }

  document.addEventListener('fullscreenchange', () => {
    registry.forEach(placeButton);
  });

  // Рекурсивный обход обычного DOM + открытых shadow root'ов.
  function collectVideos(root, out) {
    if (!root || !root.querySelectorAll) return;
    root.querySelectorAll('video').forEach((v) => out.push(v));
    root.querySelectorAll('*').forEach((el) => {
      if (el.shadowRoot) {
        watchShadowRoot(el.shadowRoot);
        collectVideos(el.shadowRoot, out);
      }
    });
  }

  function watchShadowRoot(shadowRoot) {
    if (observedShadowRoots.has(shadowRoot)) return;
    observedShadowRoots.add(shadowRoot);
    const obs = new MutationObserver(() => scanForVideos(shadowRoot));
    obs.observe(shadowRoot, { childList: true, subtree: true });
  }

  function scanForVideos(root) {
    const found = [];
    collectVideos(root, found);
    found.forEach(registerVideo);
  }

  const domObserver = new MutationObserver((mutations) => {
    for (const m of mutations) {
      if ((m.addedNodes && m.addedNodes.length) || (m.removedNodes && m.removedNodes.length)) {
        scanForVideos(document);
        break;
      }
    }
  });

  function start() {
    scanForVideos(document);
    domObserver.observe(document.documentElement, { childList: true, subtree: true });
    requestAnimationFrame(tick);

    setTimeout(() => {
      if (registry.size === 0) {
        console.warn(
          LOG,
          'через 4 секунды на странице не найдено ни одного <video>. Возможно, видео ещё не начало воспроизводиться, либо плеер лежит в кросс-доменном iframe/closed shadow DOM.'
        );
      }
    }, 4000);
  }

  getStorage().then((enabled) => {
    mirrorEnabled = enabled;
    if (document.body) {
      start();
    } else {
      document.addEventListener('DOMContentLoaded', start, { once: true });
    }
  });

  try {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === 'local' && Object.prototype.hasOwnProperty.call(changes, STORAGE_KEY)) {
        applyStateToAll(!!changes[STORAGE_KEY].newValue);
      }
    });
  } catch (e) {
  }

  try {
    chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
      if (msg && msg.type === 'GET_STATE') {
        sendResponse({ enabled: mirrorEnabled, videosFound: registry.size });
      } else if (msg && msg.type === 'SET_STATE') {
        applyStateToAll(!!msg.enabled);
        setStorage(!!msg.enabled);
        sendResponse({ enabled: mirrorEnabled });
      }
      return true;
    });
  } catch (e) {
  }
})();
