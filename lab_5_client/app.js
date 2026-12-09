(() => {
  "use strict";

  const DEFAULT_PALETTE = [
    "#ffffff", "#000000", "#ff4d4d", "#ff9f1a",
    "#ffd93d", "#6bcb77", "#1e90ff", "#845ef7",
    "#f06595", "#20c997", "#e8590c", "#4dabf7",
    "#9775fa", "#f783ac", "#adb5bd", "#495057"
  ];

  const params = new URLSearchParams(window.location.search);
  const WS_PROTOCOL = window.location.protocol === "https:" ? "wss:" : "ws:";
  const WS_HOST = window.location.hostname || "localhost";
  const explicitPort = params.get("port");
  const pageUsesDefaultPort = !window.location.port ||
    window.location.port === "80" || window.location.port === "443";
  const sameOriginHttp = window.location.protocol === "http:" ||
    window.location.protocol === "https:";
  const WS_PORT = explicitPort ||
    (sameOriginHttp && pageUsesDefaultPort ? "" : "8080");
  const WS_PORT_PART = WS_PORT ? `:${WS_PORT}` : "";
  const WS_URL = params.get("ws") ||
    `${WS_PROTOCOL}//${WS_HOST}${WS_PORT_PART}/ws`;

  const RECONNECT_MIN_MS = 1000;
  const RECONNECT_MAX_MS = 10000;
  const SEND_INTERVAL_MS = 50;
  const BATCH_INTERVAL_MS = Math.max(10, Number(params.get("batchInterval")) || 100);
  const BATCH_MAX_CHANGES = Math.max(1, Number(params.get("batchMax")) || 2);
  const SNAPSHOT_WAIT_MS = 2500;
  const VIEWPORT_DEBOUNCE_MS = 120;
  const MIN_ZOOM = 1;
  const MAX_ZOOM = 8;

  const DEFAULT_VIEWPORT_ENABLED = params.get("viewport") !== "0";
  const DEFAULT_BATCH_ENABLED = params.get("batch") === "1";
  const DEMO = params.get("demo") === "1";
  const INITIAL_ZOOM = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, Number(params.get("zoom")) || 1));

  const el = {
    canvas: document.getElementById("canvas"),
    nameInput: document.getElementById("nameInput"),
    reconnectButton: document.getElementById("reconnectButton"),
    resyncButton: document.getElementById("resyncButton"),
    viewportToggle: document.getElementById("viewportToggle"),
    batchToggle: document.getElementById("batchToggle"),
    zoomInButton: document.getElementById("zoomInButton"),
    zoomOutButton: document.getElementById("zoomOutButton"),
    resetViewButton: document.getElementById("resetViewButton"),
    zoomLabel: document.getElementById("zoomLabel"),
    viewInfo: document.getElementById("viewInfo"),
    palette: document.getElementById("palette"),
    selectedColor: document.getElementById("selectedColor"),
    statusDot: document.getElementById("statusDot"),
    statusText: document.getElementById("statusText"),
    onlineText: document.getElementById("onlineText"),
    coords: document.getElementById("coords"),
    toast: document.getElementById("toast")
  };

  const ctx = el.canvas.getContext("2d", { alpha: false });
  ctx.imageSmoothingEnabled = false;

  const state = {
    ws: null,
    connected: false,
    joined: false,
    width: 128,
    height: 128,
    tileSize: 16,
    palette: DEFAULT_PALETTE.slice(),
    selectedColor: 1,
    playerId: null,
    pixels: new Uint8Array(128 * 128),

    view: { x: 0, y: 0, w: 128, h: 128 },
    zoom: 1,
    initialZoom: INITIAL_ZOOM,
    initialZoomApplied: false,
    demoDone: false,
    viewportEnabled: DEFAULT_VIEWPORT_ENABLED,
    viewportSupported: true,
    viewportTimer: null,

    drawing: false,
    panning: false,
    spacePressed: false,
    lastPan: { x: 0, y: 0 },

    lastSentAt: 0,
    pendingPixel: null,
    sendTimer: null,

    outgoingBatch: DEFAULT_BATCH_ENABLED,
    outgoingChanges: new Map(),
    outgoingBatchTimer: null,

    pendingIncoming: new Map(),
    raf: null,

    reconnectTimer: null,
    reconnectDelay: RECONNECT_MIN_MS,
    snapshotTimer: null,
    resyncTimer: null,
    toastTimer: null,
    name: loadName()
  };

  init();

  function init() {
    el.nameInput.value = state.name;
    el.viewportToggle.checked = state.viewportEnabled;
    el.batchToggle.checked = state.outgoingBatch;

    buildPalette();
    bindEvents();
    setFullCanvas(128, 128);
    setStatus("connecting", "Подключение…");
    connect();
  }

  function loadName() {
    try {
      const saved = window.localStorage.getItem("draw.name");
      if (saved && saved.trim()) return saved.trim().slice(0, 32);
    } catch (_) {
      // localStorage может быть недоступен при открытии через file://
    }
    return `guest-${Math.random().toString(36).slice(2, 6)}`;
  }

  function saveName(name) {
    try {
      window.localStorage.setItem("draw.name", name);
    } catch (_) {
      // Не критично для работы клиента.
    }
  }

  function sanitizeName(value) {
    const cleaned = String(value || "")
      .replace(/[\u0000-\u001f\u007f]/g, "")
      .trim()
      .slice(0, 32);
    return cleaned || `guest-${Math.random().toString(36).slice(2, 6)}`;
  }

  function buildPalette() {
    el.palette.textContent = "";
    state.palette.forEach((color, index) => {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "swatch";
      button.style.background = color;
      button.title = `${index}: ${color}`;
      button.setAttribute("aria-label", `Цвет ${index}: ${color}`);
      button.addEventListener("click", () => selectColor(index));
      el.palette.appendChild(button);
    });
    updatePaletteSelection();
  }

  function selectColor(index) {
    if (!Number.isInteger(index) || index < 0 || index >= state.palette.length) return;
    state.selectedColor = index;
    updatePaletteSelection();
  }

  function updatePaletteSelection() {
    [...el.palette.children].forEach((child, index) => {
      child.classList.toggle("selected", index === state.selectedColor);
    });
    const color = state.palette[state.selectedColor] || "#ffffff";
    el.selectedColor.textContent = `Цвет: ${state.selectedColor} · ${color}`;
  }

  function bindEvents() {
    el.reconnectButton.addEventListener("click", () => {
      state.name = sanitizeName(el.nameInput.value);
      saveName(state.name);
      el.nameInput.value = state.name;
      reconnectNow();
    });

    el.resyncButton.addEventListener("click", () => {
      requestResync();
    });

    el.nameInput.addEventListener("change", () => {
      state.name = sanitizeName(el.nameInput.value);
      saveName(state.name);
      el.nameInput.value = state.name;
    });

    el.nameInput.addEventListener("keydown", (event) => {
      if (event.key !== "Enter") return;
      event.preventDefault();
      state.name = sanitizeName(el.nameInput.value);
      saveName(state.name);
      el.nameInput.value = state.name;
      reconnectNow();
    });

    el.viewportToggle.addEventListener("change", () => {
      setViewportEnabled(el.viewportToggle.checked);
    });

    el.batchToggle.addEventListener("change", () => {
      setBatchMode(el.batchToggle.checked);
    });

    el.zoomInButton.addEventListener("click", () => {
      zoomAtCenter(state.zoom * 1.5);
    });

    el.zoomOutButton.addEventListener("click", () => {
      zoomAtCenter(state.zoom / 1.5);
    });

    el.resetViewButton.addEventListener("click", resetView);

    el.canvas.addEventListener("pointerdown", onPointerDown);
    el.canvas.addEventListener("pointermove", onPointerMove);
    el.canvas.addEventListener("pointerup", onPointerUp);
    el.canvas.addEventListener("pointercancel", onPointerUp);
    el.canvas.addEventListener("pointerleave", () => {
      if (!state.drawing && !state.panning) updateCoords(null, null);
    });
    el.canvas.addEventListener("wheel", onWheel, { passive: false });
    el.canvas.addEventListener("contextmenu", (event) => event.preventDefault());

    window.addEventListener("keydown", (event) => {
      if (event.code !== "Space" || isTypingTarget(event.target)) return;
      state.spacePressed = true;
      el.canvas.classList.add("pan-ready");
      event.preventDefault();
    });

    window.addEventListener("keyup", (event) => {
      if (event.code !== "Space") return;
      state.spacePressed = false;
      el.canvas.classList.remove("pan-ready");
    });

    window.addEventListener("blur", () => {
      state.spacePressed = false;
      el.canvas.classList.remove("pan-ready");
    });

    window.addEventListener("beforeunload", () => {
      if (!state.ws) return;
      state.ws.onclose = null;
      try { state.ws.close(); } catch (_) {}
    });
  }

  function connect() {
    clearTimeout(state.reconnectTimer);
    state.reconnectTimer = null;

    if (state.ws) {
      state.ws.onopen = null;
      state.ws.onmessage = null;
      state.ws.onerror = null;
      state.ws.onclose = null;
      try { state.ws.close(); } catch (_) {}
    }

    setStatus("connecting", "Подключение…");

    let ws;
    try {
      ws = new WebSocket(WS_URL);
    } catch (error) {
      setStatus("disconnected", "Ошибка подключения");
      showToast(`Не удалось создать WebSocket: ${error.message}`);
      scheduleReconnect();
      return;
    }

    state.ws = ws;

    ws.onopen = () => {
      state.connected = true;
      state.reconnectDelay = RECONNECT_MIN_MS;
      setStatus("connected", "Подключено");
      sendJoin();
    };

    ws.onmessage = (event) => {
      if (typeof event.data !== "string") return;
      let message;
      try {
        message = JSON.parse(event.data);
      } catch (_) {
        showToast("Сервер прислал некорректный JSON");
        return;
      }
      handleMessage(message);
    };

    ws.onerror = () => {
      setStatus("disconnected", "Ошибка соединения");
    };

    ws.onclose = () => {
      state.connected = false;
      state.joined = false;
      clearTimersOnClose();
      setStatus("disconnected", "Отключено");
      scheduleReconnect();
    };
  }

  function clearTimersOnClose() {
    clearTimeout(state.sendTimer);
    clearTimeout(state.outgoingBatchTimer);
    clearTimeout(state.snapshotTimer);
    clearTimeout(state.resyncTimer);
    clearTimeout(state.viewportTimer);

    state.sendTimer = null;
    state.outgoingBatchTimer = null;
    state.snapshotTimer = null;
    state.resyncTimer = null;
    state.viewportTimer = null;

    state.pendingPixel = null;
    state.outgoingChanges.clear();

    state.pendingIncoming.clear();
    if (state.raf) {
      cancelAnimationFrame(state.raf);
      state.raf = null;
    }

    state.drawing = false;
    state.panning = false;
    state.spacePressed = false;
    el.canvas.classList.remove("panning", "pan-ready");
  }

  function reconnectNow() {
    clearTimeout(state.reconnectTimer);
    state.reconnectTimer = null;
    state.reconnectDelay = RECONNECT_MIN_MS;
    connect();
  }

  function scheduleReconnect() {
    if (state.reconnectTimer) return;
    const delay = state.reconnectDelay;
    state.reconnectTimer = setTimeout(() => {
      state.reconnectTimer = null;
      connect();
    }, delay);
    state.reconnectDelay = Math.min(state.reconnectDelay * 2, RECONNECT_MAX_MS);
  }

  function send(message) {
    if (!state.ws || state.ws.readyState !== WebSocket.OPEN) return false;
    state.ws.send(JSON.stringify(message));
    return true;
  }

  function sendJoin() {
    state.name = sanitizeName(el.nameInput.value);
    saveName(state.name);
    el.nameInput.value = state.name;
    state.joined = false;
    state.playerId = null;

    clearTimeout(state.snapshotTimer);
    clearOutgoing();
    send({ type: "join", name: state.name });

    state.snapshotTimer = setTimeout(() => {
      if (!state.joined) return;
      requestResync();
    }, SNAPSHOT_WAIT_MS);
  }

  function requestResync() {
    if (!state.connected) return;
    send({ type: "resync" });
  }

  function scheduleResync() {
    if (state.resyncTimer) return;
    state.resyncTimer = setTimeout(() => {
      state.resyncTimer = null;
      requestResync();
    }, 1000);
  }

  function handleMessage(message) {
    if (!message || typeof message.type !== "string") return;
    switch (message.type) {
      case "welcome":
        handleWelcome(message);
        break;
      case "snapshot":
        handleSnapshot(message);
        break;
      case "pixels":
        handlePixels(message);
        break;
      case "error":
        handleError(message);
        break;
      case "presence":
        handlePresence(message);
        break;
      case "resync":
        requestResync();
        break;
      default:
        // Неизвестные сообщения игнорируем: сервер может добавить новые.
        break;
    }
  }

  function handleWelcome(message) {
    const width = positiveInt(message.width, state.width);
    const height = positiveInt(message.height, state.height);
    const tileSize = positiveInt(message.tileSize, state.tileSize);
    const palette = normalizePalette(message.palette);

    state.playerId = typeof message.playerId === "string" ? message.playerId : null;
    state.joined = true;
    state.tileSize = tileSize;

    if (palette) {
      state.palette = palette;
      if (state.selectedColor >= palette.length) {
        state.selectedColor = 1 % palette.length;
      }
      buildPalette();
    }

    setFullCanvas(width, height);

    if (!state.initialZoomApplied && state.initialZoom > 1) {
      state.initialZoomApplied = true;
      setZoom(state.initialZoom, width / 2, height / 2);
    }

    updateOnline(message.online);
    scheduleViewport();

    clearTimeout(state.snapshotTimer);
    state.snapshotTimer = setTimeout(() => {
      if (state.joined) requestResync();
    }, SNAPSHOT_WAIT_MS);
  }

  function handleSnapshot(message) {
    const width = positiveInt(message.width, state.width);
    const height = positiveInt(message.height, state.height);
    const expected = width * height;
    const pixels = decodeSnapshotPixels(message.pixels);

    if (width !== state.width || height !== state.height) {
      setFullCanvas(width, height);
    } else {
      clearPendingIncoming();
    }

    if (pixels.length !== expected) {
      showToast(`Снимок неверного размера: ${pixels.length}, ожидалось ${expected}`);
    }

    for (let i = 0; i < expected; i += 1) {
      state.pixels[i] = normalizeColor(pixels[i]);
    }

    renderView();
    clearTimeout(state.snapshotTimer);
    state.snapshotTimer = null;
    updateOnline(message.online);
    scheduleViewport();
    maybeRunDemo();
  }

  function handlePixels(message) {
    if (!Array.isArray(message.changes)) return;
    for (const change of message.changes) {
      if (!change) continue;
      const x = Number(change.x);
      const y = Number(change.y);
      const color = normalizeColor(change.color);
      if (!inBounds(x, y)) continue;
      queueIncoming({ x, y, color });
    }
    updateOnline(message.online);
  }

  function handleError(message) {
    const code = String(message.code || "error");
    const text = String(message.message || "");
    showToast(text ? `${code}: ${text}` : code);

    if (code === "unsupported_viewport") {
      state.viewportSupported = false;
      state.viewportEnabled = false;
      el.viewportToggle.checked = false;
      clearTimeout(state.viewportTimer);
      state.viewportTimer = null;
      return;
    }

    if (code === "unsupported_batch") {
      state.outgoingBatch = false;
      el.batchToggle.checked = false;
      clearTimeout(state.outgoingBatchTimer);
      state.outgoingBatchTimer = null;
      state.outgoingChanges.clear();
      requestResync();
      return;
    }

    if (code === "rate_limited") {
      scheduleResync();
    }

    if (code === "not_joined") {
      sendJoin();
    }
  }

  function handlePresence(message) {
    updateOnline(message.online);
  }

  // ---------------------------------------------------------------------------
  // Canvas and viewport
  // ---------------------------------------------------------------------------

  function setFullCanvas(width, height) {
    const w = positiveInt(width, state.width);
    const h = positiveInt(height, state.height);

    state.width = w;
    state.height = h;
    state.pixels = new Uint8Array(w * h);
    state.zoom = 1;
    state.view = { x: 0, y: 0, w, h };

    clearPendingIncoming();
    renderView();
  }

  function renderView() {
    const v = state.view;
    const w = Math.max(1, Math.round(v.w));
    const h = Math.max(1, Math.round(v.h));

    if (el.canvas.width !== w || el.canvas.height !== h) {
      el.canvas.width = w;
      el.canvas.height = h;
      ctx.imageSmoothingEnabled = false;
    }

    const image = ctx.createImageData(w, h);
    const data = image.data;
    const rgbPalette = state.palette.map((color) => hexToRgb(color));

    for (let yy = 0; yy < h; yy += 1) {
      const worldY = v.y + yy;
      for (let xx = 0; xx < w; xx += 1) {
        const worldX = v.x + xx;
        const color = state.pixels[worldY * state.width + worldX] || 0;
        const rgb = rgbPalette[color] || [255, 255, 255];
        const offset = (yy * w + xx) * 4;
        data[offset] = rgb[0];
        data[offset + 1] = rgb[1];
        data[offset + 2] = rgb[2];
        data[offset + 3] = 255;
      }
    }

    ctx.putImageData(image, 0, 0);
    updateViewUi();
  }

  function clampView() {
    state.view.w = Math.max(1, Math.min(state.width, Math.round(state.view.w)));
    state.view.h = Math.max(1, Math.min(state.height, Math.round(state.view.h)));
    state.view.x = Math.max(0, Math.min(state.width - state.view.w, Math.round(state.view.x)));
    state.view.y = Math.max(0, Math.min(state.height - state.view.h, Math.round(state.view.y)));
  }

  function setZoom(nextZoom, anchorX, anchorY) {
    const old = { ...state.view };
    const oldZoom = state.zoom;
    const zoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, nextZoom));
    if (Math.abs(zoom - oldZoom) < 0.001) return;

    const newW = Math.max(1, Math.round(state.width / zoom));
    const newH = Math.max(1, Math.round(state.height / zoom));

    let ax = anchorX;
    let ay = anchorY;
    if (!Number.isFinite(ax) || !Number.isFinite(ay)) {
      ax = old.x + old.w / 2;
      ay = old.y + old.h / 2;
    }

    const rx = (ax - old.x) / old.w;
    const ry = (ay - old.y) / old.h;

    state.zoom = zoom;
    state.view = {
      x: Math.round(ax - rx * newW),
      y: Math.round(ay - ry * newH),
      w: newW,
      h: newH
    };

    clampView();
    renderView();
    scheduleViewport();
  }

  function zoomAtCenter(zoom) {
    const cx = state.view.x + state.view.w / 2;
    const cy = state.view.y + state.view.h / 2;
    setZoom(zoom, cx, cy);
  }

  function panBy(dx, dy) {
    state.view.x += dx;
    state.view.y += dy;
    clampView();
    renderView();
    scheduleViewport();
  }

  function resetView() {
    state.zoom = 1;
    state.view = { x: 0, y: 0, w: state.width, h: state.height };
    renderView();
    scheduleViewport();
  }

  function updateViewUi() {
    el.zoomLabel.textContent = `${formatZoom(state.zoom)}×`;
    const v = state.view;
    el.viewInfo.textContent = `view: ${v.x},${v.y} ${v.w}×${v.h}`;
  }

  function scheduleViewport() {
    if (!state.viewportEnabled || !state.viewportSupported || !state.connected || !state.joined) return;
    clearTimeout(state.viewportTimer);
    state.viewportTimer = setTimeout(sendViewport, VIEWPORT_DEBOUNCE_MS);
  }

  function sendViewport() {
    state.viewportTimer = null;
    if (!state.viewportEnabled || !state.viewportSupported || !state.connected || !state.joined) return;
    send({
      type: "viewport",
      x: state.view.x,
      y: state.view.y,
      w: state.view.w,
      h: state.view.h
    });
  }

  function setViewportEnabled(enabled) {
    if (state.viewportEnabled === enabled) return;

    if (!enabled) {
      // Перед отключением подписки возвращаем серверу полный холст.
      state.zoom = 1;
      state.view = { x: 0, y: 0, w: state.width, h: state.height };
      renderView();

      clearTimeout(state.viewportTimer);
      state.viewportTimer = null;

      if (state.connected && state.viewportSupported && state.joined) {
        send({ type: "viewport", x: 0, y: 0, w: state.width, h: state.height });
      }
    }

    state.viewportEnabled = enabled;
    el.viewportToggle.checked = enabled;

    if (enabled) {
      state.viewportSupported = true;
      scheduleViewport();
    }
  }

  // ---------------------------------------------------------------------------
  // Incoming batching
  // ---------------------------------------------------------------------------

  function clearPendingIncoming() {
    state.pendingIncoming.clear();
    if (state.raf) {
      cancelAnimationFrame(state.raf);
      state.raf = null;
    }
  }

  function queueIncoming(change) {
    state.pendingIncoming.set(`${change.x},${change.y}`, change);
    if (state.raf) return;
    state.raf = requestAnimationFrame(flushIncoming);
  }

  function flushIncoming() {
    state.raf = null;
    if (state.pendingIncoming.size === 0) return;

    for (const change of state.pendingIncoming.values()) {
      paintPixel(change.x, change.y, change.color);
    }
    state.pendingIncoming.clear();
  }

  function paintPixel(x, y, color) {
    if (!inBounds(x, y)) return;

    const index = y * state.width + x;
    state.pixels[index] = color;

    const v = state.view;
    if (x >= v.x && x < v.x + v.w && y >= v.y && y < v.y + v.h) {
      ctx.fillStyle = state.palette[color] || "#ffffff";
      ctx.fillRect(x - v.x, y - v.y, 1, 1);
    }
  }

  // ---------------------------------------------------------------------------
  // Pointer, zoom and pan
  // ---------------------------------------------------------------------------

  function onPointerDown(event) {
    if (event.button === 1 || state.spacePressed) {
      event.preventDefault();
      state.panning = true;
      state.lastPan = { x: event.clientX, y: event.clientY };
      el.canvas.classList.add("panning");
      try { el.canvas.setPointerCapture(event.pointerId); } catch (_) {}
      return;
    }

    if (event.button !== 0) return;

    if (!state.joined) {
      showToast("Сначала дождитесь входа на сервер");
      return;
    }

    event.preventDefault();
    state.drawing = true;
    try { el.canvas.setPointerCapture(event.pointerId); } catch (_) {}
    drawAt(event);
  }

  function onPointerMove(event) {
    const point = canvasToWorld(event);
    updateCoords(point ? point.x : null, point ? point.y : null);

    if (state.panning) {
      event.preventDefault();
      const rect = el.canvas.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;

      const dx = (event.clientX - state.lastPan.x) * (state.view.w / rect.width);
      const dy = (event.clientY - state.lastPan.y) * (state.view.h / rect.height);
      state.lastPan = { x: event.clientX, y: event.clientY };
      panBy(-dx, -dy);
      return;
    }

    if (!state.drawing || !state.joined) return;
    event.preventDefault();
    drawAt(event);
  }

  function onPointerUp(event) {
    if (state.panning) {
      state.panning = false;
      el.canvas.classList.remove("panning");
      try { el.canvas.releasePointerCapture(event.pointerId); } catch (_) {}
      return;
    }

    if (!state.drawing) return;
    state.drawing = false;
    try { el.canvas.releasePointerCapture(event.pointerId); } catch (_) {}
    flushOutgoing();
  }

  function onWheel(event) {
    event.preventDefault();
    const point = canvasToWorld(event);
    const factor = event.deltaY < 0 ? 1.25 : 0.8;
    setZoom(
      state.zoom * factor,
      point ? point.x : undefined,
      point ? point.y : undefined
    );
  }

  function drawAt(event) {
    const point = canvasToWorld(event);
    if (!point) return;
    paintPixel(point.x, point.y, state.selectedColor);
    queueOutgoing(point.x, point.y, state.selectedColor);
  }

  function canvasToWorld(event) {
    const rect = el.canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;

    const relX = (event.clientX - rect.left) / rect.width;
    const relY = (event.clientY - rect.top) / rect.height;
    if (relX < 0 || relX >= 1 || relY < 0 || relY >= 1) return null;

    const x = Math.floor(state.view.x + relX * state.view.w);
    const y = Math.floor(state.view.y + relY * state.view.h);
    return inBounds(x, y) ? { x, y } : null;
  }

  // ---------------------------------------------------------------------------
  // Outgoing pixels and batching
  // ---------------------------------------------------------------------------

  function clearOutgoing() {
    clearTimeout(state.sendTimer);
    clearTimeout(state.outgoingBatchTimer);
    state.sendTimer = null;
    state.outgoingBatchTimer = null;
    state.pendingPixel = null;
    state.outgoingChanges.clear();
  }

  function queueOutgoing(x, y, color) {
    if (!state.connected) return;

    if (state.outgoingBatch) {
      state.outgoingChanges.set(`${x},${y}`, { x, y, color });

      if (state.outgoingChanges.size >= BATCH_MAX_CHANGES) {
        flushOutgoing();
      } else if (!state.outgoingBatchTimer) {
        state.outgoingBatchTimer = setTimeout(flushOutgoing, BATCH_INTERVAL_MS);
      }
      return;
    }

    state.pendingPixel = { x, y, color };
    const now = performance.now();
    const elapsed = now - state.lastSentAt;

    if (elapsed >= SEND_INTERVAL_MS) {
      flushOutgoing();
    } else if (!state.sendTimer) {
      state.sendTimer = setTimeout(flushOutgoing, SEND_INTERVAL_MS - elapsed);
    }
  }

  function flushOutgoing() {
    if (state.outgoingBatch) {
      if (state.outgoingBatchTimer) {
        clearTimeout(state.outgoingBatchTimer);
        state.outgoingBatchTimer = null;
      }
      if (state.outgoingChanges.size === 0) return;

      const changes = Array.from(state.outgoingChanges.values());
      state.outgoingChanges.clear();

      if (changes.length === 1) {
        const change = changes[0];
        send({ type: "pixel", x: change.x, y: change.y, color: change.color });
      } else {
        send({ type: "pixels", changes });
      }
      return;
    }

    if (state.sendTimer) {
      clearTimeout(state.sendTimer);
      state.sendTimer = null;
    }
    if (!state.pendingPixel || !state.connected) return;

    const { x, y, color } = state.pendingPixel;
    state.pendingPixel = null;
    state.lastSentAt = performance.now();
    send({ type: "pixel", x, y, color });
  }

  function setBatchMode(enabled) {
    if (state.outgoingBatch === enabled) return;

    if (!enabled) {
      // Отправляем накопленное, пока режим batch ещё включён.
      flushOutgoing();
      clearTimeout(state.outgoingBatchTimer);
      state.outgoingBatchTimer = null;
    }

    state.outgoingBatch = enabled;
    el.batchToggle.checked = enabled;
  }

  // ---------------------------------------------------------------------------
  // Demo and UI helpers
  // ---------------------------------------------------------------------------

  function maybeRunDemo() {
    if (!DEMO || state.demoDone || !state.joined) return;
    state.demoDone = true;

    setTimeout(() => {
      const points = [[10, 10], [11, 10], [12, 10], [13, 10]];
      for (const [x, y] of points) {
        paintPixel(x, y, 3);
        queueOutgoing(x, y, 3);
      }
      flushOutgoing();
    }, 500);
  }

  function updateCoords(x, y) {
    if (Number.isInteger(x) && Number.isInteger(y)) {
      el.coords.textContent = `x: ${x}, y: ${y}`;
    } else {
      el.coords.textContent = "x: —, y: —";
    }
  }

  function updateOnline(value) {
    if (value === undefined || value === null) return;
    const online = Number(value);
    if (Number.isFinite(online)) {
      el.onlineText.textContent = `online: ${online}`;
    }
  }

  function setStatus(kind, text) {
    el.statusDot.classList.remove("connected", "disconnected");
    if (kind === "connected") el.statusDot.classList.add("connected");
    if (kind === "disconnected") el.statusDot.classList.add("disconnected");
    el.statusText.textContent = text;
  }

  function showToast(message, duration = 3000) {
    el.toast.textContent = String(message);
    el.toast.classList.add("show");
    clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(() => {
      el.toast.classList.remove("show");
    }, duration);
  }

  // ---------------------------------------------------------------------------
  // Protocol helpers
  // ---------------------------------------------------------------------------

  function decodeSnapshotPixels(value) {
    if (Array.isArray(value)) return value;
    if (typeof value !== "string") return [];

    try {
      const binary = window.atob(value.replace(/\s+/g, ""));
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i += 1) {
        bytes[i] = binary.charCodeAt(i) & 255;
      }
      return bytes;
    } catch (_) {
      return [];
    }
  }

  function normalizePalette(value) {
    if (!Array.isArray(value) || value.length === 0) return null;
    const palette = value
      .slice(0, 16)
      .map((color) => (typeof color === "string" &&
        /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(color) ? color : "#ffffff"));
    return palette.length > 0 ? palette : null;
  }

  function normalizeColor(value) {
    const color = Number(value);
    if (!Number.isInteger(color) || color < 0) return 0;
    return color % state.palette.length;
  }

  function hexToRgb(hex) {
    let value = String(hex || "").replace("#", "");
    if (value.length === 3) {
      value = value.split("").map((part) => part + part).join("");
    }
    if (value.length !== 6) return [255, 255, 255];

    const number = Number.parseInt(value, 16);
    if (!Number.isFinite(number)) return [255, 255, 255];

    return [(number >> 16) & 255, (number >> 8) & 255, number & 255];
  }

  function positiveInt(value, fallback) {
    const number = Number(value);
    return Number.isInteger(number) && number > 0 ? number : fallback;
  }

  function inBounds(x, y) {
    return Number.isInteger(x) && Number.isInteger(y) &&
      x >= 0 && y >= 0 && x < state.width && y < state.height;
  }

  function formatZoom(value) {
    return String(Math.round(value * 100) / 100);
  }

  function isTypingTarget(target) {
    if (!target) return false;
    const tag = String(target.tagName || "").toUpperCase();
    return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" ||
      target.isContentEditable === true;
  }
})();
