// VK Video Mirror — content script
// Отзеркаливает <video> на vkvideo.ru и добавляет кнопку-переключатель поверх плеера.
// На широких мониторах (21:9) в полном экране увеличивает видео за счёт вшитых в него
// чёрных полей сверху и снизу. Сама картинка при этом не обрезается.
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
  const FILL_KEY = 'fillEnabled';
  // Экран считаем широким, начиная с 2:1 (21:9 — это 2.33–2.39, 16:9 — 1.78).
  const WIDE_SCREEN_RATIO = 2;
  // Поиск вшитых чёрных полей: раз в SAMPLE_MS рисуем кадр в маленький canvas.
  const SAMPLE_MS = 500;
  const SAMPLE_W = 160;
  const SAMPLE_H = 540;
  const BLACK_LEVEL = 24; // строка темнее — считаем её чёрным полем
  const DARK_FRAME_LEVEL = 60; // весь кадр темнее — по нему ничего не понять
  const EDGE_LIT_SHARE = 0.4; // какая часть строки у границы поля должна быть освещена
  const EDGE_DEPTH = 0.02; // на какой глубине от границы это проверяем
  const BARS_TOLERANCE = 0.008; // погрешность, доля высоты кадра
  const FIRST_CONFIRM_SAMPLES = 4;
  const LOG = '[VK Mirror]';
  const MIRROR_ICON = `
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
      <path d="M12 3v18"/>
      <path d="M17 8l4 4-4 4"/>
      <path d="M7 8l-4 4 4 4"/>
    </svg>`;


  let mirrorEnabled = false;
  let fillEnabled = true;
  // video -> { wrap, btn, styleObserver, video, applied, bars }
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
        chrome.storage.local.get([STORAGE_KEY, FILL_KEY], (res) =>
          resolve({ mirror: !!res[STORAGE_KEY], fill: res[FILL_KEY] !== false })
        );
      } catch (e) {
        resolve({ mirror: false, fill: true });
      }
    });
  }

  function setStorage(value) {
    try {
      chrome.storage.local.set({ [STORAGE_KEY]: value });
    } catch (e) {
    }
  }

  // ---- Поиск вшитых чёрных полей ----

  // size — поле с одной стороны (доля высоты кадра), которое можно срезать;
  // samples — замеры подряд, в которых поле больше size;
  // need — сколько таких замеров нужно, чтобы увеличить size.
  function newBars() {
    return { size: 0, samples: [], need: FIRST_CONFIRM_SAMPLES, lastTime: 0 };
  }

  let sampleCtx = null;
  let sampleFailed = false;

  // Замер кадра или null, если по нему ничего не понять:
  // size — меньшее из верхнего и нижнего чёрных полей;
  // solid — у границы с обеих сторон настоящая картинка, а не строчка титров.
  function measureBars(video) {
    if (!sampleCtx) {
      const canvas = document.createElement('canvas');
      canvas.width = SAMPLE_W;
      canvas.height = SAMPLE_H;
      sampleCtx = canvas.getContext('2d', { willReadFrequently: true });
    }
    let data;
    try {
      sampleCtx.drawImage(video, 0, 0, SAMPLE_W, SAMPLE_H);
      data = sampleCtx.getImageData(0, 0, SAMPLE_W, SAMPLE_H).data;
    } catch (e) {
      if (!sampleFailed) {
        console.warn(LOG, 'не удалось прочитать кадр, чёрные поля искать не получится:', e);
      }
      sampleFailed = true;
      return null;
    }

    const rowMax = new Array(SAMPLE_H).fill(0);
    const rowLit = new Array(SAMPLE_H).fill(0);
    for (let i = 0; i < data.length; i += 4) {
      const level = (data[i] + data[i + 1] + data[i + 2]) / 3;
      const row = Math.floor(i / 4 / SAMPLE_W);
      if (level > rowMax[row]) rowMax[row] = level;
      if (level > BLACK_LEVEL) rowLit[row]++;
    }
    if (Math.max(...rowMax) < DARK_FRAME_LEVEL) return null;

    const top = rowMax.findIndex((v) => v > BLACK_LEVEL);
    const bottom = [...rowMax].reverse().findIndex((v) => v > BLACK_LEVEL);
    const rows = Math.min(top, bottom);
    const edge = Math.min(rows + Math.round(EDGE_DEPTH * SAMPLE_H), SAMPLE_H - 1);
    const lit = Math.min(rowLit[edge], rowLit[SAMPLE_H - 1 - edge]) / SAMPLE_W;
    return { size: rows / SAMPLE_H, solid: lit >= EDGE_LIT_SHARE };
  }

  function updateBars(entry) {
    const { bars, video } = entry;
    const now = performance.now();
    if (sampleFailed || video.paused || video.readyState < 2) return;
    if (now - bars.lastTime < SAMPLE_MS) return;
    bars.lastTime = now;

    const sample = measureBars(video);
    if (!sample) return;

    if (sample.size < bars.size - BARS_TOLERANCE) {
      // В срезанной зоне появилась картинка или субтитры — сразу отступаем.
      // Каждый раз ждём впятеро дольше, чтобы масштаб не прыгал туда-сюда.
      bars.size = sample.size;
      bars.samples = [];
      bars.need *= 5;
      return;
    }

    if (sample.size <= bars.size + BARS_TOLERANCE) {
      bars.samples = [];
      return;
    }

    bars.samples.push(sample);
    if (bars.samples.length < bars.need) return;
    // Настоящие поля стоят на месте; если граница гуляет, это тёмная сцена или титры.
    const min = Math.min(...bars.samples.map((s) => s.size));
    const steady = bars.samples.filter((s) => s.solid && s.size - min <= BARS_TOLERANCE).length;
    if (steady > bars.samples.length / 2) bars.size = min;
    bars.samples = [];
  }

  // ---- Применение transform к <video> с постоянным контролем ----

  // Во сколько раз увеличить развёрнутое видео, чтобы полосы по бокам стали
  // меньше, а за край экрана ушли только чёрные поля. 1 — не увеличивать.
  function getFillScale(entry) {
    const { video, bars } = entry;
    const fs = document.fullscreenElement;
    if (!fillEnabled || !fs || !video.videoWidth || !video.videoHeight) return 1;

    const screenW = window.innerWidth;
    const screenH = window.innerHeight;
    if (screenW / screenH < WIDE_SCREEN_RATIO || !isInside(video, fs)) return 1;

    // Размер самой картинки внутри <video>. offsetWidth/offsetHeight не зависят
    // от transform, поэтому наше же увеличение на расчёт не влияет.
    const fit = Math.min(
      video.offsetWidth / video.videoWidth,
      video.offsetHeight / video.videoHeight
    );
    const scaleToWidth = screenW / (video.videoWidth * fit);
    if (scaleToWidth <= 1.005) return 1;

    updateBars(entry);
    const scaleToHeight = screenH / (video.videoHeight * fit * (1 - 2 * bars.size));
    const scale = Math.min(scaleToWidth, scaleToHeight);
    // Округление нужно, чтобы браузер вернул из style ровно ту же строку.
    return scale > 1.005 ? Math.round(scale * 1000) / 1000 : 1;
  }

  function getWantedTransform(entry) {
    const parts = [];
    if (mirrorEnabled) parts.push('scaleX(-1)');
    const scale = getFillScale(entry);
    if (scale !== 1) parts.push(`scale(${scale})`);
    return parts.join(' ');
  }

  // entry.applied — последний выставленный нами transform ('' — не выставляли):
  // чужой transform, если сайт задаст свой, без надобности не трогаем.
  function enforceTransform(entry) {
    const { video } = entry;
    const want = getWantedTransform(entry);
    const current = video.style.getPropertyValue('transform');
    if (want) {
      if (current !== want) video.style.setProperty('transform', want, 'important');
    } else if (entry.applied && current === entry.applied) {
      video.style.removeProperty('transform');
    }
    entry.applied = want;
  }

  function attachStyleGuard(entry) {
    const obs = new MutationObserver(() => enforceTransform(entry));
    obs.observe(entry.video, { attributes: true, attributeFilter: ['style'] });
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
    registry.forEach((entry) => {
      enforceTransform(entry);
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

    const entry = { wrap, btn, styleObserver: null, video, applied: '', bars: newBars() };
    entry.styleObserver = attachStyleGuard(entry);
    // Плеер переиспользует <video> для следующего ролика — поля ищем заново.
    video.addEventListener('emptied', () => {
      entry.bars = newBars();
    });
    registry.set(video, entry);
    placeButton(entry);
    applyButtonState(entry, mirrorEnabled);
    enforceTransform(entry);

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
      // Каждый кадр, а не по событиям: плеер меняет размеры не сразу после
      // fullscreenchange, а видео могут перетащить на другой монитор.
      enforceTransform(entry);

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
        // Увеличенное видео выходит за края экрана — кнопку держим в его пределах.
        const filled = entry.applied.includes('scale(');
        const right = filled ? Math.min(rect.right, window.innerWidth) : rect.right;
        const top = filled ? Math.max(rect.top, 0) : rect.top;
        entry.wrap.style.transform = `translate(${Math.round(right - 44)}px, ${Math.round(top + 10)}px)`;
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

  getStorage().then(({ mirror, fill }) => {
    mirrorEnabled = mirror;
    fillEnabled = fill;
    if (document.body) {
      start();
    } else {
      document.addEventListener('DOMContentLoaded', start, { once: true });
    }
  });

  try {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local') return;
      if (Object.prototype.hasOwnProperty.call(changes, STORAGE_KEY)) {
        applyStateToAll(!!changes[STORAGE_KEY].newValue);
      }
      if (Object.prototype.hasOwnProperty.call(changes, FILL_KEY)) {
        fillEnabled = changes[FILL_KEY].newValue !== false;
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
