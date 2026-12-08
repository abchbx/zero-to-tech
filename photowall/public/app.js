/* ============================================================
   图文投稿墙 · app.js（原生 JS，无框架，无内联脚本依赖）
   依据 Modern Web Guidance：forms / html / performance /
   break-up-long-tasks / animate-to-from-top-layer /
   scroll-entry-exit-effects / same-document-transitions /
   light-dismiss-a-dialog / accessibility
   ============================================================ */
(() => {
  'use strict';

  /* ---------- DOM ---------- */
  const $ = (id) => document.getElementById(id);
  const form = $('post-form');
  const titleInput = $('post-title');
  const textInput = $('post-text');
  const fileInput = $('post-file');
  const dropzone = $('dropzone');
  const previewFigure = $('preview-figure');
  const previewImg = $('preview-img');
  const previewName = $('preview-name');
  const previewRemove = $('preview-remove');
  const submitBtn = $('submit-btn');
  const formStatus = $('form-status');
  const charCount = $('char-count');

  const postList = $('post-list');
  const skeletonList = $('skeleton-list');
  const feedEmpty = $('feed-empty');
  const feedError = $('feed-error');
  const feedErrorText = $('feed-error-text');
  const retryBtn = $('retry-btn');
  const feedStatus = $('feed-status');
  const criticalAnnouncer = $('critical-announcer');
  const feedSentinel = $('feed-sentinel');
  const feedEnd = $('feed-end');
  const feedCountEl = $('feed-count');

  const lightbox = $('lightbox');
  const lightboxImg = $('lightbox-img');
  const lightboxCaption = $('lightbox-caption');

  /* ---------- 常量 ---------- */
  const MAX_TEXT = 500;
  const MAX_TITLE = 100;
  const MAX_FILE_BYTES = 10 * 1024 * 1024;
  const ALLOWED_TYPES = new Set([
    'image/jpeg', 'image/png', 'image/webp', 'image/gif',
  ]);

  /* ---------- 状态 ---------- */
  const state = {
    posts: [],
    cursor: null,
    nextCursor: null,
    loading: false,
    endReached: false,
    initialLoaded: false,
    previewFile: null,
    previewUrl: null,
    lastFeedMessage: '',
  };

  /* ---------- 工具 ---------- */
  async function yieldToMain() {
    if ('scheduler' in window && 'yield' in scheduler) {
      return scheduler.yield();
    }
    return new Promise((resolve) => setTimeout(resolve, 0));
  }

  function formatDate(ms) {
    const d = new Date(ms);
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  /* polite 播报：重复消息追加不换行空格，避免屏幕阅读器忽略重复内容 */
  function announce(el, message) {
    if (el.textContent === message) {
      el.textContent = message + '\u00A0';
    } else {
      el.textContent = message;
    }
  }

  function announceCritical(message) {
    criticalAnnouncer.textContent = '';
    // 强制重新触发 assertive 播报
    setTimeout(() => { criticalAnnouncer.textContent = message; }, 50);
  }

  /* ---------- 字段校验（时机：input 仅清除，blur 检查，submit 全查） ---------- */
  function setFieldError(input, errorEl, message) {
    input.setAttribute('aria-invalid', 'true');
    errorEl.textContent = message;
    errorEl.setAttribute('aria-hidden', 'false');
  }

  function clearFieldError(input, errorEl) {
    input.removeAttribute('aria-invalid');
    errorEl.textContent = '';
    errorEl.setAttribute('aria-hidden', 'true');
  }

  function validateTitle() {
    if (titleInput.value.length > MAX_TITLE) {
      setFieldError(titleInput, $('title-error'), `标题不能超过 ${MAX_TITLE} 字`);
      return false;
    }
    clearFieldError(titleInput, $('title-error'));
    return true;
  }

  function validateText() {
    if (textInput.value.trim().length === 0) {
      setFieldError(textInput, $('text-error'), '请填写投稿内容');
      return false;
    }
    if (textInput.value.length > MAX_TEXT) {
      setFieldError(textInput, $('text-error'), `内容不能超过 ${MAX_TEXT} 字`);
      return false;
    }
    clearFieldError(textInput, $('text-error'));
    return true;
  }

  function validateFile() {
    const file = state.previewFile;
    const errorEl = $('file-error');
    if (!file) {
      clearFieldError(fileInput, errorEl);
      return true;
    }
    if (!ALLOWED_TYPES.has(file.type)) {
      setFieldError(fileInput, errorEl, '图片格式不支持，请使用 JPG / PNG / WebP / GIF');
      return false;
    }
    if (file.size > MAX_FILE_BYTES) {
      setFieldError(fileInput, errorEl, '图片太大，请选择小于 10 MB 的图片');
      return false;
    }
    clearFieldError(fileInput, errorEl);
    return true;
  }

  function firstInvalid() {
    if (!validateTitle()) return titleInput;
    if (!validateText()) return textInput;
    if (!validateFile()) return fileInput;
    return null;
  }

  /* ---------- 骨架屏 ---------- */
  function buildSkeletons(n) {
    const frag = document.createDocumentFragment();
    for (let i = 0; i < n; i++) {
      const li = document.createElement('li');
      li.className = 'post-card skeleton-card';
      li.setAttribute('aria-busy', 'true');
      li.setAttribute('inert', '');
      li.setAttribute('aria-hidden', 'true');

      const media = document.createElement('div');
      media.className = 'skeleton skeleton--media';
      li.appendChild(media);

      const body = document.createElement('div');
      body.className = 'post-card__body';
      const t = document.createElement('p');
      t.className = 'skeleton skeleton--title';
      const x = document.createElement('p');
      x.className = 'skeleton skeleton--text';
      x.style.blockSize = '3lh'; // 多行文本占位
      body.append(t, x);
      li.appendChild(body);
      frag.appendChild(li);
    }
    skeletonList.appendChild(frag);
  }

  function clearSkeletons() {
    skeletonList.replaceChildren();
  }

  /* ---------- 卡片渲染（textContent 渲染，防注入双保险） ---------- */
  function createCard(post, index) {
    const li = document.createElement('li');
    li.className = 'post-card';

    let media = null;
    if (imageUrlOf(post)) {
      media = document.createElement('div');
      media.className = 'post-card__media';

      const img = document.createElement('img');
      img.loading = 'lazy'; // 视口外图片懒加载
      img.src = imageUrlOf(post);
      img.alt = post.title ? `${post.title} 的配图` : '投稿配图';
      if (post.image.width) img.width = post.image.width;
      if (post.image.height) img.height = post.image.height;
      media.appendChild(img);

      const zoom = document.createElement('button');
      zoom.type = 'button';
      zoom.className = 'post-card__zoom';
      zoom.setAttribute('aria-label', '放大查看图片');
      zoom.addEventListener('click', () => openLightbox(post));
      media.appendChild(zoom);
    }

    const body = document.createElement('div');
    body.className = 'post-card__body';

    if (post.title) {
      const h3 = document.createElement('h3');
      h3.className = 'post-card__title';
      h3.textContent = post.title;
      body.appendChild(h3);
    }

    const p = document.createElement('p');
    p.className = 'post-card__text';
    p.textContent = post.text;
    body.appendChild(p);

    const meta = document.createElement('p');
    meta.className = 'post-card__meta';
    meta.textContent = formatDate(post.createdAt);
    body.appendChild(meta);

    if (media) li.appendChild(media);
    li.appendChild(body);
    return li;
  }

  /* 追加帖子：分块渲染 + scheduler.yield() 避免长任务（INP） */
  async function appendCards(posts, { focusLast = false } = {}) {
    const cards = posts.map((post, i) => createCard(post, i));
    const CHUNK = 6;
    for (let i = 0; i < cards.length; i += CHUNK) {
      const frag = document.createDocumentFragment();
      cards.slice(i, i + CHUNK).forEach((c) => frag.appendChild(c));
      postList.appendChild(frag);
      if (i + CHUNK < cards.length) {
        await yieldToMain();
      }
    }
    if (focusLast && cards.length) {
      const last = cards[cards.length - 1];
      last.setAttribute('tabindex', '-1');
      last.focus({ preventScroll: false });
    }
  }

  /* ---------- 数据加载 ---------- */
  async function fetchPosts(cursor) {
    const url = new URL('/api/posts', location.href);
    url.searchParams.set('limit', '20');
    if (cursor) url.searchParams.set('cursor', cursor);
    const res = await fetch(url, { headers: { accept: 'application/json' } });
    if (!res.ok) throw new Error(`http_${res.status}`);
    return res.json();
  }

  async function loadInitial() {
    if (state.loading || state.initialLoaded) return;
    state.loading = true;
    feedError.hidden = true;
    feedEmpty.hidden = true;
    buildSkeletons(3);
    announce(feedStatus, '正在加载投稿…');
    try {
      const data = await fetchPosts(null);
      state.posts = data.posts || [];
      state.nextCursor = data.nextCursor || null;
      state.endReached = !data.nextCursor;
      clearSkeletons();
      await appendCards(state.posts);
      state.initialLoaded = true;
      updateFeedMeta();
      if (!state.posts.length) feedEmpty.hidden = false;
      announce(feedStatus, '');
    } catch (err) {
      clearSkeletons();
      showFeedError(err);
    } finally {
      state.loading = false;
    }
  }

  async function loadMore() {
    if (state.loading || state.endReached || !state.initialLoaded) return;
    state.loading = true;
    announce(feedStatus, '加载更多投稿…');
    try {
      const data = await fetchPosts(state.nextCursor);
      const fresh = data.posts || [];
      state.posts.push(...fresh);
      state.nextCursor = data.nextCursor || null;
      state.endReached = !data.nextCursor;
      await appendCards(fresh);
      updateFeedMeta();
      announce(feedStatus, '');
    } catch (err) {
      showFeedError(err, true);
    } finally {
      state.loading = false;
    }
  }

  function showFeedError(err, isLoadMore = false) {
    feedErrorText.textContent = errorMessage(err, '加载投稿失败，请检查网络后重试。');
    feedError.hidden = false;
    announceCritical('加载投稿失败：' + feedErrorText.textContent);
    if (!isLoadMore) {
      // 保留已有内容，仅提示错误
    }
  }

  function updateFeedMeta() {
    feedCountEl.textContent = String(state.posts.length);
    feedEnd.hidden = !state.endReached;
  }

  function errorMessage(err, fallback) {
    const msg = String(err && err.message ? err.message : '');
    if (msg === 'http_400') return '请求内容不符合要求，请检查文字内容。';
    if (msg === 'http_413') return '图片太大，请选择小于 10 MB 的图片。';
    if (msg === 'http_415') return '图片格式不支持，请使用 JPG / PNG / WebP / GIF。';
    if (msg === 'http_503') return '投稿墙暂时繁忙，请稍后再试。';
    if (err && err.status === 429 && err.retryAfter) {
      return `投稿太频繁，请等待 ${err.retryAfter} 秒后再试。`;
    }
    if (msg === 'http_429') return '投稿太频繁，请稍后再试。';
    if (msg === 'network' || err instanceof TypeError || msg.includes('fetch')) {
      return '网络连接失败，请检查网络后重试。';
    }
    return fallback;
  }

  /* ---------- 无限滚动 ---------- */
  const sentinelObserver = new IntersectionObserver((entries) => {
    if (entries.some((e) => e.isIntersecting)) loadMore();
  }, { rootMargin: '600px 0px' });
  sentinelObserver.observe(feedSentinel);

  retryBtn.addEventListener('click', () => {
    feedError.hidden = true;
    if (state.posts.length === 0) loadInitial();
    else loadMore();
  });

  /* ---------- 图片放大 dialog ---------- */
  function imageUrlOf(post) {
    if (typeof post.image === 'string') return post.image;
    return post.image && post.image.url ? post.image.url : null;
  }

  function openLightbox(post) {
    const url = imageUrlOf(post);
    if (!url) return;
    lightboxImg.src = url;
    lightboxImg.alt = post.title ? `${post.title} 的配图（放大查看）` : '投稿配图（放大查看）';
    lightboxCaption.textContent = post.title
      ? `${post.title} · ${formatDate(post.createdAt)}`
      : formatDate(post.createdAt);
    lightbox.showModal();
  }

  function closeLightbox() {
    if (!lightbox.open) return;
    lightbox.dataset.closing = '';
    const settle = new Promise((resolve) => {
      let done = false;
      const fin = () => { if (!done) { done = true; resolve(); } };
      if (typeof lightbox.getAnimations === 'function') {
        const anims = lightbox.getAnimations();
        if (anims.length) {
          anims.forEach((a) => a.finished.then(fin, fin));
        }
      }
      setTimeout(fin, 260); // 与 CSS 过渡时长一致
    });
    settle.then(() => {
      delete lightbox.dataset.closing;
      if (lightbox.open) {
        if (typeof lightbox.closeTopLayer === 'function') lightbox.closeTopLayer();
        else lightbox.close();
      }
    });
  }

  $('lightbox-close').addEventListener('click', closeLightbox);

  // closedby="any" 不支持时的轻 dismiss 降级（pointerdown/pointerup 坐标检测）
  if (!('closedBy' in HTMLDialogElement.prototype)) {
    let downX = 0;
    let downY = 0;
    lightbox.addEventListener('pointerdown', (e) => {
      downX = e.clientX;
      downY = e.clientY;
    });
    lightbox.addEventListener('pointerup', (e) => {
      const rect = lightbox.getBoundingClientRect();
      const startedInside =
        downX >= rect.left && downX <= rect.right &&
        downY >= rect.top && downY <= rect.bottom;
      const endedInside =
        e.clientX >= rect.left && e.clientX <= rect.right &&
        e.clientY >= rect.top && e.clientY <= rect.bottom;
      if (!startedInside && !endedInside) lightbox.close();
    });
  }

  lightbox.addEventListener('close', () => {
    delete lightbox.dataset.closing;
    lightbox.returnValue = '';
  });

  /* ---------- 图片选择：点击 / 拖拽 / 粘贴 ---------- */
  function setFile(file) {
    if (!file) return;
    if (!ALLOWED_TYPES.has(file.type)) {
      setFieldError(fileInput, $('file-error'), '图片格式不支持，请使用 JPG / PNG / WebP / GIF');
      return;
    }
    if (file.size > MAX_FILE_BYTES) {
      setFieldError(fileInput, $('file-error'), '图片太大，请选择小于 10 MB 的图片');
      return;
    }
    clearFieldError(fileInput, $('file-error'));
    if (state.previewUrl) URL.revokeObjectURL(state.previewUrl);
    state.previewFile = file;
    state.previewUrl = URL.createObjectURL(file);
    previewImg.src = state.previewUrl;
    previewImg.alt = `${file.name} 的预览`;
    previewName.textContent = `${file.name}（${(file.size / 1024 / 1024).toFixed(2)} MB）`;
    previewFigure.hidden = false;
  }

  fileInput.addEventListener('change', () => {
    if (fileInput.files && fileInput.files[0]) setFile(fileInput.files[0]);
  });

  dropzone.addEventListener('dragenter', (e) => {
    e.preventDefault();
    dropzone.classList.add('is-dragover');
  });
  dropzone.addEventListener('dragover', (e) => {
    e.preventDefault();
    dropzone.classList.add('is-dragover');
  });
  dropzone.addEventListener('dragleave', () => {
    dropzone.classList.remove('is-dragover');
  });
  dropzone.addEventListener('drop', (e) => {
    e.preventDefault();
    dropzone.classList.remove('is-dragover');
    const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
    if (file) setFile(file);
  });

  document.addEventListener('paste', (e) => {
    const items = e.clipboardData && e.clipboardData.items;
    if (!items) return;
    for (const item of items) {
      if (item.kind === 'file' && item.type.startsWith('image/')) {
        const file = item.getAsFile();
        if (file) {
          e.preventDefault();
          setFile(file);
          return;
        }
      }
    }
  });

  previewRemove.addEventListener('click', clearPreview);

  function clearPreview() {
    if (state.previewUrl) URL.revokeObjectURL(state.previewUrl);
    state.previewFile = null;
    state.previewUrl = null;
    fileInput.value = '';
    previewImg.removeAttribute('src');
    previewName.textContent = '';
    previewFigure.hidden = true;
    clearFieldError(fileInput, $('file-error'));
  }

  /* ---------- 字数统计 ---------- */
  textInput.addEventListener('input', () => {
    const len = textInput.value.length;
    charCount.textContent = `${len} / ${MAX_TEXT}`;
    if (textInput.getAttribute('aria-invalid') === 'true') clearFieldError(textInput, $('text-error'));
  });

  /* ---------- 校验时机绑定 ---------- */
  titleInput.addEventListener('blur', validateTitle);
  titleInput.addEventListener('input', () => {
    if (titleInput.getAttribute('aria-invalid') === 'true') validateTitle();
  });
  textInput.addEventListener('blur', validateText);
  fileInput.addEventListener('blur', validateFile);

  /* ---------- 提交（XHR 以获取上传进度；禁重复提交） ---------- */
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const invalid = firstInvalid();
    if (invalid) {
      invalid.focus();
      return;
    }
    submitBtn.disabled = true; // 有效提交后禁用，防重复提交
    formStatus.textContent = '';
    formStatus.className = 'form-status';

    const fd = new FormData(form);
    fd.set('text', textInput.value);
    fd.set('title', titleInput.value.trim());

    const xhr = new XMLHttpRequest();
    xhr.open('POST', '/api/posts');

    xhr.upload.onprogress = (ev) => {
      if (ev.lengthComputable) {
        const pct = Math.round((ev.loaded / ev.total) * 100);
        const bar = document.querySelector('.progress');
        if (bar) bar.value = pct;
        announce(formStatus, `正在上传图片… ${pct}%`);
      }
    };

    xhr.onload = () => {
      let data = null;
      try { data = JSON.parse(xhr.responseText); } catch (_) { /* ignore */ }
      if (xhr.status === 200 && data && data.id !== undefined) {
        onSubmitSuccess(data);
      } else {
        const err = new Error(`http_${xhr.status}`);
        err.status = xhr.status;
        if (data && data.retryAfter) err.retryAfter = data.retryAfter;
        onSubmitError(err);
      }
    };

    xhr.onerror = () => onSubmitError(new Error('network'));
    xhr.ontimeout = () => onSubmitError(new Error('network'));

    const bar = document.createElement('progress');
    bar.className = 'progress';
    bar.value = 0;
    bar.max = 100;
    bar.setAttribute('aria-label', '上传进度');
    formStatus.insertAdjacentElement('afterend', bar);
    if (state.previewFile) {
      fd.append('image', state.previewFile, state.previewFile.name);
    }
    xhr.send(fd);
  });

  function onSubmitSuccess(data) {
    const post = {
      id: data.id,
      title: data.title || '',
      text: data.text || '',
      createdAt: data.createdAt,
      image: data.image || null,
    };
    const bar = document.querySelector('.progress');
    if (bar) bar.remove();

    // View Transitions：预览图 → 新卡片图形（Baseline 2025-10-14，渐进增强）
    const useVT = !!document.startViewTransition && state.previewUrl && post.image;
    if (useVT) {
      previewImg.style.viewTransitionName = 'new-post-img';
    }
    const update = () => {
      state.posts.unshift(post);
      const card = createCard(post, 0);
      if (useVT) card.querySelector('img').style.viewTransitionName = 'new-post-img';
      postList.prepend(card);
      updateFeedMeta();
      feedEmpty.hidden = true;
      observeCardForFallback(card);
    };
    if (useVT) {
      const transition = document.startViewTransition(update);
      transition.finished.finally(() => {
        previewImg.style.viewTransitionName = '';
        const imgs = postList.querySelectorAll('[style*="view-transition-name"]');
        imgs.forEach((el) => { el.style.viewTransitionName = ''; });
        cardFocus();
      });
    } else {
      update();
      cardFocus();
    }

    form.reset();
    clearPreview();
    charCount.textContent = `0 / ${MAX_TEXT}`;
    submitBtn.disabled = false;
    announce(formStatus, '投稿成功！');
    formStatus.className = 'form-status is-ok';
  }

  function cardFocus() {
    const first = postList.querySelector('.post-card');
    if (first) {
      first.setAttribute('tabindex', '-1');
      first.focus({ preventScroll: false });
    }
  }

  function onSubmitError(err) {
    const bar = document.querySelector('.progress');
    if (bar) bar.remove();
    submitBtn.disabled = false;
    const msg = errorMessage(err, '投稿失败，请稍后再试。');
    formStatus.textContent = msg;
    formStatus.className = 'form-status is-error';
    announceCritical('投稿失败：' + msg);
  }

  /* 降级滚动效果观察新卡片 */
  function observeCardForFallback(card) {
    if (CSS.supports('(animation-timeline: view()) and (animation-range: entry)')) return;
    if (!matchMedia('(prefers-reduced-motion: no-preference)').matches) return;
    scrollFallbackObserver.observe(card);
  }

  let scrollFallbackObserver = null;
  function initScrollFallback() {
    if (CSS.supports('(animation-timeline: view()) and (animation-range: entry)')) return;
    if (!matchMedia('(prefers-reduced-motion: no-preference)').matches) return;
    scrollFallbackObserver = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        const ratio = entry.intersectionRatio;
        entry.target.style.scale = (0.96 + ratio * 0.04).toFixed(3);
        entry.target.style.opacity = (0.4 + ratio * 0.6).toFixed(3);
      }
    }, { threshold: [0, 0.1, 0.3, 0.6, 1] });
    postList.querySelectorAll('.post-card').forEach((el) => scrollFallbackObserver.observe(el));
  }

  /* ---------- 离线检测 ---------- */
  window.addEventListener('offline', () => {
    announceCritical('网络已断开，展示内容可能不是最新。');
  });
  window.addEventListener('online', () => {
    announce(feedStatus, '网络已恢复');
    if (!state.posts.length) loadInitial();
  });

  /* ---------- 启动 ---------- */
  initScrollFallback();
  if (navigator.onLine === false) {
    announceCritical('当前处于离线状态，投稿与加载可能不可用。');
  }
  loadInitial();
})();
