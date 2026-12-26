const { spawnSync } = require("child_process");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");

const PIN = "1231116";
const HUB_URL = String(process.env.HUB_URL || "https://nexawhq.com").replace(/\/$/, "");
const FRAME_INTERVAL_MS = 50;
const JPEG_QUALITY = 52;
const REQUIRED_MODULES = ["ws", "sharp", "koffi", "node-screenshots"];
const ALL_DISPLAYS_ID = -1;

const CODE_TO_KEYSYM = {
  Backspace: "BackSpace",
  Tab: "Tab",
  Enter: "Return",
  ShiftLeft: "Shift_L",
  ShiftRight: "Shift_R",
  ControlLeft: "Control_L",
  ControlRight: "Control_R",
  AltLeft: "Alt_L",
  AltRight: "Alt_R",
  Pause: "Pause",
  CapsLock: "Caps_Lock",
  Escape: "Escape",
  Space: "space",
  PageUp: "Prior",
  PageDown: "Next",
  End: "End",
  Home: "Home",
  ArrowLeft: "Left",
  ArrowUp: "Up",
  ArrowRight: "Right",
  ArrowDown: "Down",
  PrintScreen: "Print",
  Insert: "Insert",
  Delete: "Delete",
  MetaLeft: "Super_L",
  MetaRight: "Super_R",
  ContextMenu: "Menu",
  NumLock: "Num_Lock",
  ScrollLock: "Scroll_Lock",
  Semicolon: "semicolon",
  Equal: "equal",
  Comma: "comma",
  Minus: "minus",
  Period: "period",
  Slash: "slash",
  Backquote: "grave",
  BracketLeft: "bracketleft",
  Backslash: "backslash",
  BracketRight: "bracketright",
  Quote: "apostrophe",
  NumpadMultiply: "KP_Multiply",
  NumpadAdd: "KP_Add",
  NumpadSubtract: "KP_Subtract",
  NumpadDecimal: "KP_Decimal",
  NumpadDivide: "KP_Divide",
  NumpadEnter: "KP_Enter",
};

for (let i = 0; i < 10; i += 1) {
  CODE_TO_KEYSYM[`Digit${i}`] = String(i);
  CODE_TO_KEYSYM[`Numpad${i}`] = `KP_${i}`;
}
for (let i = 0; i < 26; i += 1) {
  CODE_TO_KEYSYM[`Key${String.fromCharCode(65 + i)}`] = String.fromCharCode(97 + i);
}
for (let i = 1; i <= 12; i += 1) {
  CODE_TO_KEYSYM[`F${i}`] = `F${i}`;
}

function packageInstalled(name) {
  try {
    require.resolve(name, { paths: [__dirname] });
    return true;
  } catch {
    return false;
  }
}

function isMusl() {
  try {
    const report = process.report.getReport();
    return !report.header.glibcVersionRuntime;
  } catch {
    return false;
  }
}

function screenshotNativePackage() {
  const libc = isMusl() ? "musl" : "gnu";
  if (process.arch === "arm64") {
    return `node-screenshots-linux-arm64-${libc}`;
  }
  return `node-screenshots-linux-x64-${libc}`;
}

function nativeBindingReady() {
  return packageInstalled(screenshotNativePackage());
}

function modulesReady() {
  return REQUIRED_MODULES.every(packageInstalled) && nativeBindingReady();
}

function ensurePackageJson() {
  const pkgPath = path.join(__dirname, "package.json");
  if (fs.existsSync(pkgPath)) {
    return;
  }

  fs.writeFileSync(
    pkgPath,
    JSON.stringify(
      {
        name: "remote-control-linux",
        private: true,
        dependencies: {
          koffi: "^3.5.1",
          "node-screenshots": "^0.2.9",
          sharp: "^0.35.6",
          ws: "^8.23.4",
        },
      },
      null,
      2
    )
  );
}

function runNpm(args) {
  const result = spawnSync("npm", args, {
    cwd: __dirname,
    stdio: "inherit",
  });

  if (result.status !== 0) {
    console.error("Failed to install Node modules.");
    process.exit(result.status || 1);
  }
}

function installModules() {
  console.log("Installing Node modules...");
  ensurePackageJson();
  runNpm(["install", "--include=optional", "--no-fund", "--no-audit"]);

  const nativePackage = screenshotNativePackage();
  if (!packageInstalled(nativePackage)) {
    let version = "0.2.9";
    try {
      version = require(path.join(__dirname, "node_modules", "node-screenshots", "package.json")).version;
    } catch {
      // Keep the default version if the package metadata is unavailable.
    }
    runNpm(["install", `${nativePackage}@${version}`, "--include=optional", "--no-fund", "--no-audit"]);
  }
}

function relaunch() {
  const result = spawnSync(process.execPath, process.argv.slice(1), {
    cwd: __dirname,
    stdio: "inherit",
    env: process.env,
  });

  process.exit(result.status == null ? 1 : result.status);
}

function bootstrap() {
  if (process.platform !== "linux") {
    console.error("remote-linux.js currently supports Linux.");
    process.exit(1);
  }

  if (!process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
    console.error("No graphical display was found. Start this Agent from a Linux desktop session.");
    process.exit(1);
  }

  if (!modulesReady()) {
    installModules();
    if (!modulesReady()) {
      console.error("Node modules are still missing after install.");
      process.exit(1);
    }
    console.log("Node modules installed. Starting host...");
    relaunch();
  }

  startApp();
}

function startApp() {
  const { Monitor } = require("node-screenshots");
  const sharp = require("sharp");
  const koffi = require("koffi");
  const WebSocket = require("ws");

  function loadLibrary(names) {
    let lastError = null;
    for (const name of names) {
      try {
        return koffi.load(name);
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError || new Error("Failed to load a Linux input library.");
  }

  const libX11 = loadLibrary(["libX11.so.6", "libX11.so"]);
  const libXtst = loadLibrary(["libXtst.so.6", "libXtst.so"]);

  const XOpenDisplay = libX11.func("void *XOpenDisplay(const char *name)");
  const XDefaultRootWindow = libX11.func("ulong XDefaultRootWindow(void *display)");
  const XWarpPointer = libX11.func(
    "int XWarpPointer(void *display, ulong src, ulong dest, int src_x, int src_y, uint src_w, uint src_h, int dest_x, int dest_y)"
  );
  const XFlush = libX11.func("int XFlush(void *display)");
  const XQueryPointer = libX11.func(
    "int XQueryPointer(void *display, ulong w, _Out_ ulong *root, _Out_ ulong *child, _Out_ int *root_x, _Out_ int *root_y, _Out_ int *win_x, _Out_ int *win_y, _Out_ uint *mask)"
  );
  const XStringToKeysym = libX11.func("ulong XStringToKeysym(const char *string)");
  const XKeysymToKeycode = libX11.func("uint8 XKeysymToKeycode(void *display, ulong keysym)");
  const XTestFakeButtonEvent = libXtst.func("int XTestFakeButtonEvent(void *display, uint button, int is_press, ulong delay)");
  const XTestFakeKeyEvent = libXtst.func("int XTestFakeKeyEvent(void *display, uint keycode, int is_press, ulong delay)");

  const display = XOpenDisplay(null);
  if (!display) {
    throw new Error("Could not open the X11 display. Start this Agent from a Linux desktop session.");
  }
  const rootWindow = XDefaultRootWindow(display);

  function clamp(value, min, max) {
    return Math.max(min, Math.min(max, value));
  }

  function cursorPosition() {
    const root = [0];
    const child = [0];
    const rootX = [0];
    const rootY = [0];
    const winX = [0];
    const winY = [0];
    const mask = [0];
    if (!XQueryPointer(display, rootWindow, root, child, rootX, rootY, winX, winY, mask)) {
      return null;
    }
    return { x: rootX[0], y: rootY[0] };
  }

  function moveMouse(screenX, screenY) {
    XWarpPointer(display, 0, rootWindow, 0, 0, 0, 0, Math.round(screenX), Math.round(screenY));
    XFlush(display);
  }

  function mouseButtonNumber(button) {
    if (Number(button) === 1) {
      return 2;
    }
    if (Number(button) === 2) {
      return 3;
    }
    return 1;
  }

  function screenPoint(event, monitor) {
    const localX = clamp(Number(event.x) || 0, 0, Math.max(monitor.width - 1, 0));
    const localY = clamp(Number(event.y) || 0, 0, Math.max(monitor.height - 1, 0));

    if (Array.isArray(monitor.parts) && monitor.parts.length) {
      const part =
        monitor.parts.find(
          (item) =>
            localX >= item.left &&
            localX < item.left + item.width &&
            localY >= item.top &&
            localY < item.top + item.height
        ) || monitor.parts[0];
      return {
        x: part.screenX + (localX - part.left) / (part.scale || 1),
        y: part.screenY + (localY - part.top) / (part.scale || 1),
      };
    }

    return {
      x: monitor.x + localX,
      y: monitor.y + localY,
    };
  }

  function handleMouse(event, monitor) {
    const point = screenPoint(event, monitor);
    moveMouse(point.x, point.y);

    if (event.action === "move") {
      return;
    }

    if (event.action === "down" || event.action === "up") {
      XTestFakeButtonEvent(display, mouseButtonNumber(event.button), event.action === "down" ? 1 : 0, 0);
      XFlush(display);
      return;
    }

    if (event.action === "wheel") {
      const button = Number(event.deltaY) > 0 ? 5 : 4;
      XTestFakeButtonEvent(display, button, 1, 0);
      XTestFakeButtonEvent(display, button, 0, 0);
      XFlush(display);
    }
  }

  function keysymForEvent(event) {
    if (event.code && CODE_TO_KEYSYM[event.code]) {
      return CODE_TO_KEYSYM[event.code];
    }
    if (typeof event.key === "string" && event.key.length === 1) {
      return event.key;
    }
    return null;
  }

  function handleKey(event) {
    const keysymName = keysymForEvent(event);
    if (!keysymName) {
      return;
    }
    const keysym = XStringToKeysym(keysymName);
    if (!keysym) {
      return;
    }
    const keycode = XKeysymToKeycode(display, keysym);
    if (!keycode) {
      return;
    }
    XTestFakeKeyEvent(display, keycode, event.action === "up" ? 0 : 1, 0);
    XFlush(display);
  }

  function monitorList() {
    const monitors = Monitor.all();
    if (!monitors.length) {
      throw new Error("No monitors found");
    }
    return monitors;
  }

  function describeMonitor(monitor) {
    return {
      id: monitor.id(),
      name: monitor.name(),
      x: monitor.x(),
      y: monitor.y(),
      width: monitor.width(),
      height: monitor.height(),
      scaleFactor: monitor.scaleFactor() || 1,
      primary: monitor.isPrimary(),
    };
  }

  function describeAllDisplays() {
    const monitors = monitorList().map(describeMonitor);
    const minX = Math.min(...monitors.map((monitor) => monitor.x));
    const minY = Math.min(...monitors.map((monitor) => monitor.y));
    const parts = monitors.map((monitor) => {
      const scale = monitor.scaleFactor || 1;
      return {
        id: monitor.id,
        screenX: monitor.x,
        screenY: monitor.y,
        scale,
        left: Math.round((monitor.x - minX) * scale),
        top: Math.round((monitor.y - minY) * scale),
        width: Math.round(monitor.width * scale),
        height: Math.round(monitor.height * scale),
      };
    });

    return {
      id: ALL_DISPLAYS_ID,
      name: "All displays",
      x: minX,
      y: minY,
      width: Math.max(...parts.map((part) => part.left + part.width)),
      height: Math.max(...parts.map((part) => part.top + part.height)),
      scaleFactor: 1,
      primary: false,
      parts,
    };
  }

  function listMonitors() {
    const monitors = monitorList().map((monitor, index) => ({
      id: monitor.id(),
      index,
      name: monitor.isPrimary() ? `Display ${index + 1} (primary)` : `Display ${index + 1}`,
      x: monitor.x(),
      y: monitor.y(),
      width: monitor.width(),
      height: monitor.height(),
      primary: monitor.isPrimary(),
    }));

    if (monitors.length > 1) {
      const allDisplays = describeAllDisplays();
      monitors.unshift({
        id: ALL_DISPLAYS_ID,
        index: -1,
        name: "All displays",
        x: allDisplays.x,
        y: allDisplays.y,
        width: allDisplays.width,
        height: allDisplays.height,
        primary: false,
      });
    }

    return monitors;
  }

  function getMonitorById(monitorId) {
    const monitors = monitorList();

    if (monitorId != null) {
      const match = monitors.find((monitor) => monitor.id() === Number(monitorId));
      if (match) {
        return match;
      }
    }

    return monitors.find((monitor) => monitor.isPrimary()) || monitors[0];
  }

  function describeCurrentMonitor(monitorId) {
    if (Number(monitorId) === ALL_DISPLAYS_ID && monitorList().length > 1) {
      return describeAllDisplays();
    }
    return describeMonitor(getMonitorById(monitorId));
  }

  function defaultMonitorId() {
    return monitorList().length > 1 ? ALL_DISPLAYS_ID : describeMonitor(getMonitorById(null)).id;
  }

  async function withRemoteCursor(jpeg, origin) {
    try {
      const cursor = cursorPosition();
      if (!cursor) {
        return jpeg;
      }

      const image = sharp(jpeg);
      const meta = await image.metadata();
      const scaleX = meta.width / Math.max(origin.width, 1);
      const scaleY = meta.height / Math.max(origin.height, 1);
      const left = Math.round((cursor.x - origin.x) * scaleX);
      const top = Math.round((cursor.y - origin.y) * scaleY);
      const svg = Buffer.from(
        '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><polygon points="0,0 0,16 11,11" fill="white" stroke="black"/></svg>'
      );
      const input = await sharp(svg).png().toBuffer();
      if (left < 0 || top < 0 || left >= meta.width || top >= meta.height) {
        return jpeg;
      }
      return image.composite([{ input, left, top }]).jpeg({ quality: JPEG_QUALITY, mozjpeg: false }).toBuffer();
    } catch {
      return jpeg;
    }
  }

  async function captureSingleMonitor(monitorId) {
    const monitor = getMonitorById(monitorId);
    const image = await monitor.captureImage();
    const jpeg = await image.toJpeg();
    const described = describeMonitor(monitor);
    const withCursor = await withRemoteCursor(jpeg, described);
    const compressed = await sharp(withCursor).jpeg({ quality: JPEG_QUALITY, mozjpeg: false }).toBuffer();
    return { jpeg: compressed, monitor: described };
  }

  async function captureAllDisplays() {
    const layout = describeAllDisplays();
    const monitors = monitorList();
    const shots = [];
    for (const monitor of monitors) {
      const image = await monitor.captureImage();
      shots.push({
        monitor: describeMonitor(monitor),
        jpeg: await image.toJpeg(),
        width: image.width,
        height: image.height,
      });
    }

    const placed = shots.map((shot) => {
      const part = layout.parts.find((item) => item.id === shot.monitor.id);
      return {
        input: shot.jpeg,
        left: part.left,
        top: part.top,
        width: shot.width,
        height: shot.height,
      };
    });
    const width = Math.max(layout.width, ...placed.map((item) => item.left + item.width));
    const height = Math.max(layout.height, ...placed.map((item) => item.top + item.height));

    const composite = await sharp({
      create: {
        width,
        height,
        channels: 3,
        background: { r: 0, g: 0, b: 0 },
      },
    })
      .composite(placed.map(({ input, left, top }) => ({ input, left, top })))
      .jpeg({ quality: JPEG_QUALITY, mozjpeg: false })
      .toBuffer();

    const withCursor = await withRemoteCursor(composite, {
      x: layout.x,
      y: layout.y,
      width,
      height,
    });

    return {
      jpeg: withCursor,
      monitor: {
        ...layout,
        width,
        height,
        parts: layout.parts.map((part) => {
          const shot = shots.find((item) => item.monitor.id === part.id);
          return {
            ...part,
            width: shot.width,
            height: shot.height,
          };
        }),
      },
    };
  }

  async function captureMonitor(monitorId) {
    if (Number(monitorId) === ALL_DISPLAYS_ID && monitorList().length > 1) {
      return captureAllDisplays();
    }
    return captureSingleMonitor(monitorId);
  }

  function sendJson(ws, payload) {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(payload));
    }
  }

  function hubWsUrl() {
    const url = new URL(HUB_URL);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    url.pathname = "/agent";
    url.search = "";
    url.hash = "";
    return url.toString();
  }

  function sessionId() {
    const file = path.join(__dirname, "session-id.txt");
    if (fs.existsSync(file)) {
      const saved = fs.readFileSync(file, "utf8").trim();
      if (saved) {
        return saved;
      }
    }
    const id = crypto.randomBytes(8).toString("hex");
    fs.writeFileSync(file, id);
    return id;
  }

  let socket = null;
  let streaming = false;
  let streamTimer = null;
  let currentMonitorId = null;
  let currentMonitor = null;
  let mouseEnabled = false;
  let keyboardEnabled = false;
  let reconnectTimer = null;
  let pingTimer = null;
  let lastPongAt = 0;
  let hubGeneration = 0;
  let shuttingDown = false;
  let captureRunning = false;
  let lastCaptureErrorAt = 0;
  const agentId = sessionId();
  const agentName = os.hostname();

  function stopStream() {
    streaming = false;
    if (streamTimer) {
      clearTimeout(streamTimer);
      streamTimer = null;
    }
  }

  function startStream() {
    stopStream();
    streaming = true;

    const tick = async () => {
      if (!streaming) {
        return;
      }
      if (!socket || socket.readyState !== WebSocket.OPEN) {
        streamTimer = setTimeout(tick, FRAME_INTERVAL_MS);
        return;
      }

      try {
        if (!captureRunning && socket.bufferedAmount < 1_500_000) {
          captureRunning = true;
          const requestedId = currentMonitorId;
          try {
            const frame = await captureMonitor(requestedId);
            if (currentMonitorId === requestedId && streaming && socket && socket.readyState === WebSocket.OPEN) {
              currentMonitor = frame.monitor;
              socket.send(frame.jpeg);
              sendJson(socket, { type: "lock", locked: false, helper: false });
            }
          } finally {
            captureRunning = false;
          }
        }
      } catch (error) {
        if (Date.now() - lastCaptureErrorAt > 3000) {
          lastCaptureErrorAt = Date.now();
          console.error("Capture failed:", error.message);
        }
      }

      if (streaming) {
        streamTimer = setTimeout(tick, FRAME_INTERVAL_MS);
      }
    };

    tick();
  }

  function sendReady() {
    if (currentMonitorId == null) {
      currentMonitorId = defaultMonitorId();
    }
    const monitor = describeCurrentMonitor(currentMonitorId);
    currentMonitor = monitor;
    currentMonitorId = monitor.id;
    sendJson(socket, {
      type: "ready",
      monitors: listMonitors(),
      monitor,
      locked: false,
      helper: false,
    });
  }

  function handleHubMessage(message) {
    if (message.type === "watch") {
      mouseEnabled = false;
      keyboardEnabled = false;
      sendReady();
      startStream();
      console.log("A viewer opened this session.");
      return;
    }

    if (message.type === "unwatch") {
      stopStream();
      mouseEnabled = false;
      keyboardEnabled = false;
      console.log("Viewer left this session.");
      return;
    }

    if (message.type === "monitor") {
      const monitor = describeCurrentMonitor(message.id);
      currentMonitor = monitor;
      currentMonitorId = monitor.id;
      sendJson(socket, { type: "monitor", monitor, monitors: listMonitors() });
      return;
    }

    if (message.type === "control") {
      mouseEnabled = Boolean(message.mouse);
      keyboardEnabled = Boolean(message.keyboard);
      sendJson(socket, {
        type: "control",
        mouse: mouseEnabled,
        keyboard: keyboardEnabled,
      });
      return;
    }

    const monitor = currentMonitor || describeCurrentMonitor(currentMonitorId);

    if (message.type === "mouse") {
      if (!mouseEnabled) {
        return;
      }
      handleMouse(message, monitor);
      return;
    }

    if (message.type === "key") {
      if (!keyboardEnabled) {
        return;
      }
      handleKey(message);
      return;
    }

    if (message.type === "sas") {
      console.log("Ctrl+Alt+Delete is only available on Windows.");
      return;
    }

    if (message.type === "unlock") {
      console.log("Lock-screen unlock is only available on Windows.");
    }
  }

  function stopPing() {
    if (pingTimer) {
      clearInterval(pingTimer);
      pingTimer = null;
    }
  }

  function startPing(ws) {
    stopPing();
    lastPongAt = Date.now();
    pingTimer = setInterval(() => {
      if (!ws || ws.readyState !== WebSocket.OPEN) {
        return;
      }
      if (Date.now() - lastPongAt > 40000) {
        ws.close();
        return;
      }
      sendJson(ws, { type: "ping" });
      try {
        ws.ping();
      } catch {
        // Some hubs only answer JSON pings.
      }
    }, 10000);
  }

  function scheduleReconnect() {
    if (shuttingDown) {
      return;
    }
    clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(connectHub, 500);
  }

  function connectHub() {
    if (shuttingDown) {
      return;
    }

    const generation = ++hubGeneration;
    stopPing();
    if (socket) {
      try {
        socket.close();
      } catch {
        // The previous hub socket may already be gone.
      }
    }

    const ws = new WebSocket(hubWsUrl(), { followRedirects: true });
    socket = ws;

    ws.on("open", () => {
      if (generation !== hubGeneration) {
        return;
      }
      sendJson(ws, {
        type: "register",
        pin: PIN,
        id: agentId,
        name: agentName,
      });
      startPing(ws);
      console.log("Connected to the session hub.");
    });

    ws.on("pong", () => {
      if (generation === hubGeneration) {
        lastPongAt = Date.now();
      }
    });

    ws.on("message", (raw, isBinary) => {
      if (generation !== hubGeneration || isBinary) {
        return;
      }
      let message;
      try {
        message = JSON.parse(String(raw));
      } catch {
        return;
      }
      if (message.type === "pong") {
        lastPongAt = Date.now();
        return;
      }
      if (message.type === "register-fail") {
        console.error("The hub rejected this PC. Check the PIN.");
        return;
      }
      if (message.type === "registered") {
        console.log("Session online:", agentName);
        return;
      }
      handleHubMessage(message);
    });

    ws.on("close", () => {
      if (generation !== hubGeneration) {
        return;
      }
      stopPing();
      stopStream();
      console.log("Disconnected from the hub. Reconnecting...");
      scheduleReconnect();
    });

    ws.on("error", () => {
      // The close handler reconnects.
    });
  }

  connectHub();

  console.log("");
  console.log("Remote Control Agent");
  console.log("--------------------");
  console.log("Session: " + agentName);
  console.log("Hub: " + HUB_URL);
  console.log("Runtime: Node");
  console.log("Platform: Linux");
  console.log("Open the session site, then click this PC.");
  console.log("Keep this window open. Close it to stop sharing.");
  console.log("");

  function shutdown() {
    shuttingDown = true;
    stopStream();
    stopPing();
    clearTimeout(reconnectTimer);
    hubGeneration += 1;
    if (socket) {
      socket.close();
    }
    process.exit(0);
  }

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

try {
  bootstrap();
} catch (error) {
  console.error(error);
  process.exit(1);
}
