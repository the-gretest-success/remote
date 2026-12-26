const { spawn, spawnSync } = require("child_process");
const fs = require("fs");
const path = require("path");

const MODULE_DIR = path.join(__dirname, "python_modules");
const REQUIRED_MODULES = ["PIL", "websockets", "mss", "pynput"];
const EMBEDDED_REMOTE_LINUX_PY = "\"\"\"Linux remote-control agent. Same Hub protocol as the Windows Agent.\"\"\"\n\nfrom __future__ import annotations\n\nimport asyncio\nimport io\nimport json\nimport os\nimport socket\nimport sys\nimport time\nfrom pathlib import Path\n\nROOT = Path(__file__).resolve().parent\nMODULE_DIR = ROOT / \"python_modules\"\nif MODULE_DIR.exists():\n    sys.path.insert(0, str(MODULE_DIR))\nPIN = \"1231116\"\nHUB_URL = str(os.environ.get(\"HUB_URL\") or \"https://nexawhq.com\").rstrip(\"/\")\nFRAME_INTERVAL_S = 0.05\nJPEG_QUALITY = 52\nALL_DISPLAYS_ID = -1\n\nSPECIAL_KEYS = {\n    \"Backspace\": \"backspace\",\n    \"Tab\": \"tab\",\n    \"Enter\": \"enter\",\n    \"ShiftLeft\": \"shift\",\n    \"ShiftRight\": \"shift_r\",\n    \"ControlLeft\": \"ctrl\",\n    \"ControlRight\": \"ctrl_r\",\n    \"AltLeft\": \"alt\",\n    \"AltRight\": \"alt_r\",\n    \"Pause\": \"pause\",\n    \"CapsLock\": \"caps_lock\",\n    \"Escape\": \"esc\",\n    \"Space\": \"space\",\n    \"PageUp\": \"page_up\",\n    \"PageDown\": \"page_down\",\n    \"End\": \"end\",\n    \"Home\": \"home\",\n    \"ArrowLeft\": \"left\",\n    \"ArrowUp\": \"up\",\n    \"ArrowRight\": \"right\",\n    \"ArrowDown\": \"down\",\n    \"PrintScreen\": \"print_screen\",\n    \"Insert\": \"insert\",\n    \"Delete\": \"delete\",\n    \"MetaLeft\": \"cmd\",\n    \"MetaRight\": \"cmd_r\",\n    \"ContextMenu\": \"menu\",\n    \"NumLock\": \"num_lock\",\n    \"ScrollLock\": \"scroll_lock\",\n}\n\nCHAR_KEYS = {\n    \"Semicolon\": \";\",\n    \"Equal\": \"=\",\n    \"Comma\": \",\",\n    \"Minus\": \"-\",\n    \"Period\": \".\",\n    \"Slash\": \"/\",\n    \"Backquote\": \"`\",\n    \"BracketLeft\": \"[\",\n    \"Backslash\": \"\\\\\",\n    \"BracketRight\": \"]\",\n    \"Quote\": \"'\",\n    \"NumpadMultiply\": \"*\",\n    \"NumpadAdd\": \"+\",\n    \"NumpadSubtract\": \"-\",\n    \"NumpadDecimal\": \".\",\n    \"NumpadDivide\": \"/\",\n    \"NumpadEnter\": \"enter\",\n}\n\n\ndef clamp(value, minimum, maximum):\n    return max(minimum, min(maximum, value))\n\n\ndef require_display():\n    if os.environ.get(\"DISPLAY\") or os.environ.get(\"WAYLAND_DISPLAY\"):\n        return\n    raise RuntimeError(\"No graphical display was found. Start this Agent from a Linux desktop session.\")\n\n\ndef screenshot_backend():\n    try:\n        import mss\n\n        return \"mss\", mss\n    except Exception:\n        from PIL import ImageGrab\n\n        return \"imagegrab\", ImageGrab\n\n\ndef list_raw_monitors():\n    require_display()\n    kind, backend = screenshot_backend()\n    found = []\n    if kind == \"mss\":\n        with backend.mss() as grabber:\n            for index, monitor in enumerate(grabber.monitors[1:], start=1):\n                found.append(\n                    {\n                        \"id\": index,\n                        \"name\": f\"Display {index}\",\n                        \"x\": int(monitor[\"left\"]),\n                        \"y\": int(monitor[\"top\"]),\n                        \"width\": max(int(monitor[\"width\"]), 1),\n                        \"height\": max(int(monitor[\"height\"]), 1),\n                        \"scaleFactor\": 1,\n                        \"primary\": index == 1,\n                    }\n                )\n    if not found:\n        image = backend.grab()\n        found.append(\n            {\n                \"id\": 1,\n                \"name\": \"Display 1\",\n                \"x\": 0,\n                \"y\": 0,\n                \"width\": max(image.width, 1),\n                \"height\": max(image.height, 1),\n                \"scaleFactor\": 1,\n                \"primary\": True,\n            }\n        )\n    return found\n\n\ndef describe_all_displays():\n    monitors = list_raw_monitors()\n    min_x = min(item[\"x\"] for item in monitors)\n    min_y = min(item[\"y\"] for item in monitors)\n    parts = []\n    for monitor in monitors:\n        parts.append(\n            {\n                \"id\": monitor[\"id\"],\n                \"screenX\": monitor[\"x\"],\n                \"screenY\": monitor[\"y\"],\n                \"scale\": 1,\n                \"left\": monitor[\"x\"] - min_x,\n                \"top\": monitor[\"y\"] - min_y,\n                \"width\": monitor[\"width\"],\n                \"height\": monitor[\"height\"],\n            }\n        )\n    return {\n        \"id\": ALL_DISPLAYS_ID,\n        \"name\": \"All displays\",\n        \"x\": min_x,\n        \"y\": min_y,\n        \"width\": max(part[\"left\"] + part[\"width\"] for part in parts),\n        \"height\": max(part[\"top\"] + part[\"height\"] for part in parts),\n        \"scaleFactor\": 1,\n        \"primary\": False,\n        \"parts\": parts,\n    }\n\n\ndef list_monitors():\n    monitors = []\n    for index, monitor in enumerate(list_raw_monitors()):\n        monitors.append(\n            {\n                \"id\": monitor[\"id\"],\n                \"index\": index,\n                \"name\": f\"Display {index + 1} (primary)\" if monitor[\"primary\"] else f\"Display {index + 1}\",\n                \"x\": monitor[\"x\"],\n                \"y\": monitor[\"y\"],\n                \"width\": monitor[\"width\"],\n                \"height\": monitor[\"height\"],\n                \"primary\": monitor[\"primary\"],\n            }\n        )\n    if len(monitors) > 1:\n        all_displays = describe_all_displays()\n        monitors.insert(\n            0,\n            {\n                \"id\": ALL_DISPLAYS_ID,\n                \"index\": -1,\n                \"name\": \"All displays\",\n                \"x\": all_displays[\"x\"],\n                \"y\": all_displays[\"y\"],\n                \"width\": all_displays[\"width\"],\n                \"height\": all_displays[\"height\"],\n                \"primary\": False,\n            },\n        )\n    return monitors\n\n\ndef get_monitor_by_id(monitor_id):\n    monitors = list_raw_monitors()\n    if monitor_id is not None:\n        for monitor in monitors:\n            if monitor[\"id\"] == int(monitor_id):\n                return monitor\n    for monitor in monitors:\n        if monitor[\"primary\"]:\n            return monitor\n    return monitors[0]\n\n\ndef describe_current_monitor(monitor_id):\n    if int(monitor_id if monitor_id is not None else 0) == ALL_DISPLAYS_ID and len(list_raw_monitors()) > 1:\n        return describe_all_displays()\n    return get_monitor_by_id(monitor_id)\n\n\ndef default_monitor_id():\n    if len(list_raw_monitors()) > 1:\n        return ALL_DISPLAYS_ID\n    return get_monitor_by_id(None)[\"id\"]\n\n\ndef grab_region(x, y, width, height):\n    from PIL import Image\n\n    kind, backend = screenshot_backend()\n    if kind == \"mss\":\n        with backend.mss() as grabber:\n            shot = grabber.grab({\"left\": int(x), \"top\": int(y), \"width\": int(width), \"height\": int(height)})\n            return Image.frombytes(\"RGB\", shot.size, shot.bgra, \"raw\", \"BGRX\")\n    image = backend.grab(bbox=(int(x), int(y), int(x) + int(width), int(y) + int(height)))\n    return image.convert(\"RGB\")\n\n\ndef jpeg_bytes(image):\n    output = io.BytesIO()\n    image.convert(\"RGB\").save(output, format=\"JPEG\", quality=JPEG_QUALITY)\n    return output.getvalue()\n\n\ndef with_remote_cursor(image, origin):\n    from PIL import ImageDraw\n    from pynput.mouse import Controller\n\n    try:\n        mouse = Controller()\n        x, y = mouse.position\n        left = int(round(x - origin[\"x\"]))\n        top = int(round(y - origin[\"y\"]))\n        draw = ImageDraw.Draw(image)\n        draw.polygon(\n            [(left, top), (left, top + 16), (left + 11, top + 11)],\n            fill=(255, 255, 255),\n            outline=(0, 0, 0),\n        )\n    except Exception:\n        return image\n    return image\n\n\ndef capture_monitor(monitor_id):\n    monitor = describe_current_monitor(monitor_id)\n    image = grab_region(monitor[\"x\"], monitor[\"y\"], monitor[\"width\"], monitor[\"height\"])\n    image = with_remote_cursor(image, monitor)\n    return {\"jpeg\": jpeg_bytes(image), \"monitor\": monitor, \"locked\": False}\n\n\ndef screen_point(event, monitor):\n    local_x = clamp(int(event.get(\"x\") or 0), 0, max(monitor[\"width\"] - 1, 0))\n    local_y = clamp(int(event.get(\"y\") or 0), 0, max(monitor[\"height\"] - 1, 0))\n    parts = monitor.get(\"parts\") or []\n    if parts:\n        part = next(\n            (\n                item\n                for item in parts\n                if local_x >= item[\"left\"]\n                and local_x < item[\"left\"] + item[\"width\"]\n                and local_y >= item[\"top\"]\n                and local_y < item[\"top\"] + item[\"height\"]\n            ),\n            parts[0],\n        )\n        scale = part.get(\"scale\") or 1\n        return {\n            \"x\": part[\"screenX\"] + (local_x - part[\"left\"]) / scale,\n            \"y\": part[\"screenY\"] + (local_y - part[\"top\"]) / scale,\n        }\n    return {\"x\": monitor[\"x\"] + local_x, \"y\": monitor[\"y\"] + local_y}\n\n\ndef mouse_button(button):\n    from pynput.mouse import Button\n\n    mapping = {0: Button.left, 1: Button.middle, 2: Button.right}\n    return mapping.get(int(button or 0), Button.left)\n\n\ndef handle_mouse(event, monitor):\n    from pynput.mouse import Controller\n\n    mouse = Controller()\n    point = screen_point(event, monitor)\n    mouse.position = (int(round(point[\"x\"])), int(round(point[\"y\"])))\n    action = event.get(\"action\")\n    if action == \"move\":\n        return\n    if action == \"down\":\n        mouse.press(mouse_button(event.get(\"button\")))\n        return\n    if action == \"up\":\n        mouse.release(mouse_button(event.get(\"button\")))\n        return\n    if action == \"wheel\":\n        direction = -1 if float(event.get(\"deltaY\") or 0) > 0 else 1\n        mouse.scroll(0, direction)\n\n\ndef resolve_key(event):\n    from pynput.keyboard import Key, KeyCode\n\n    code = str(event.get(\"code\") or \"\")\n    if code in SPECIAL_KEYS:\n        return getattr(Key, SPECIAL_KEYS[code])\n    if code.startswith(\"Key\") and len(code) == 4:\n        return KeyCode.from_char(code[-1].lower())\n    if code.startswith(\"Digit\") and len(code) == 6:\n        return KeyCode.from_char(code[-1])\n    if code.startswith(\"Numpad\") and code[-1].isdigit():\n        return KeyCode.from_char(code[-1])\n    if code.startswith(\"F\") and code[1:].isdigit():\n        return getattr(Key, f\"f{int(code[1:])}\", None)\n    if code in CHAR_KEYS:\n        value = CHAR_KEYS[code]\n        if value == \"enter\":\n            return Key.enter\n        return KeyCode.from_char(value)\n    key = event.get(\"key\")\n    if isinstance(key, str) and len(key) == 1:\n        return KeyCode.from_char(key)\n    return None\n\n\ndef handle_key(event):\n    from pynput.keyboard import Controller\n\n    key = resolve_key(event)\n    if key is None:\n        return\n    keyboard = Controller()\n    if event.get(\"action\") == \"up\":\n        keyboard.release(key)\n    else:\n        keyboard.press(key)\n\n\ndef lock_status():\n    return {\"locked\": False, \"helper\": False}\n\n\ndef to_websocket_url(url):\n    value = str(url or \"\").strip()\n    if value.startswith(\"https://\"):\n        return \"wss://\" + value[len(\"https://\") :]\n    if value.startswith(\"http://\"):\n        return \"ws://\" + value[len(\"http://\") :]\n    return value\n\n\ndef hub_ws_url():\n    if HUB_URL.startswith(\"https://\"):\n        return \"wss://\" + HUB_URL[len(\"https://\") :] + \"/agent\"\n    if HUB_URL.startswith(\"http://\"):\n        return \"ws://\" + HUB_URL[len(\"http://\") :] + \"/agent\"\n    return HUB_URL.rstrip(\"/\") + \"/agent\"\n\n\ndef redirect_websocket_url(current, location):\n    target = str(location or \"\").strip()\n    if not target:\n        return None\n    if target.startswith(\"/\"):\n        scheme, rest = current.split(\"://\", 1)\n        host = rest.split(\"/\", 1)[0]\n        target = f\"{scheme}://{host}{target}\"\n    return to_websocket_url(target)\n\n\nasync def open_hub_socket():\n    import websockets\n    from websockets.exceptions import InvalidStatus, InvalidURI\n\n    url = hub_ws_url()\n    for _ in range(5):\n        try:\n            return await websockets.connect(url, ping_interval=None, max_size=8 * 1024 * 1024)\n        except InvalidURI as error:\n            next_url = to_websocket_url(error.uri)\n            if next_url != error.uri and next_url.startswith((\"ws://\", \"wss://\")):\n                url = next_url\n                continue\n            raise\n        except InvalidStatus as error:\n            response = error.response\n            location = None\n            if response is not None and response.headers is not None:\n                location = response.headers.get(\"Location\") or response.headers.get(\"location\")\n            next_url = redirect_websocket_url(url, location)\n            if response is not None and response.status_code in (301, 302, 303, 307, 308) and next_url:\n                url = next_url\n                continue\n            raise\n    raise RuntimeError(\"The hub redirected too many times.\")\n\n\ndef session_id():\n    path = ROOT / \"session-id.txt\"\n    if path.exists():\n        saved = path.read_text(encoding=\"utf-8\").strip()\n        if saved:\n            return saved\n    value = os.urandom(8).hex()\n    path.write_text(value, encoding=\"utf-8\")\n    return value\n\n\nclass Agent:\n    def __init__(self):\n        self.ws = None\n        self.streaming = False\n        self.current_monitor_id = None\n        self.current_monitor = None\n        self.mouse_enabled = False\n        self.keyboard_enabled = False\n        self.capture_running = False\n        self.last_capture_error_at = 0.0\n        self.last_pong_at = 0.0\n        self.agent_id = session_id()\n        self.agent_name = socket.gethostname()\n        self.stream_task = None\n        self.ping_task = None\n\n    async def send_json(self, payload):\n        if self.ws:\n            await self.ws.send(json.dumps(payload))\n\n    async def send_ready(self):\n        if self.current_monitor_id is None:\n            self.current_monitor_id = default_monitor_id()\n        monitor = describe_current_monitor(self.current_monitor_id)\n        self.current_monitor = monitor\n        self.current_monitor_id = monitor[\"id\"]\n        status = lock_status()\n        await self.send_json(\n            {\n                \"type\": \"ready\",\n                \"monitors\": list_monitors(),\n                \"monitor\": monitor,\n                \"locked\": bool(status.get(\"locked\")),\n                \"helper\": bool(status.get(\"helper\")),\n            }\n        )\n\n    async def stream_loop(self):\n        while self.streaming:\n            if not self.ws:\n                await asyncio.sleep(FRAME_INTERVAL_S)\n                continue\n            try:\n                if not self.capture_running:\n                    self.capture_running = True\n                    requested_id = self.current_monitor_id\n                    try:\n                        frame = await asyncio.to_thread(capture_monitor, requested_id)\n                        if self.current_monitor_id == requested_id and self.streaming and self.ws:\n                            self.current_monitor = frame[\"monitor\"]\n                            await self.ws.send(frame[\"jpeg\"])\n                            await self.send_json({\"type\": \"lock\", \"locked\": False, \"helper\": False})\n                    finally:\n                        self.capture_running = False\n            except Exception as error:\n                now = time.time()\n                if now - self.last_capture_error_at > 3:\n                    self.last_capture_error_at = now\n                    print(\"Capture failed:\", error)\n            await asyncio.sleep(FRAME_INTERVAL_S)\n\n    def start_stream(self):\n        self.streaming = True\n        if self.stream_task is None or self.stream_task.done():\n            self.stream_task = asyncio.create_task(self.stream_loop())\n\n    def stop_stream(self):\n        self.streaming = False\n\n    async def ping_loop(self):\n        self.last_pong_at = time.time()\n        while self.ws:\n            await asyncio.sleep(10)\n            if not self.ws:\n                return\n            if time.time() - self.last_pong_at > 40:\n                await self.ws.close()\n                return\n            await self.send_json({\"type\": \"ping\"})\n\n    async def handle_message(self, message):\n        kind = message.get(\"type\")\n        if kind == \"pong\":\n            self.last_pong_at = time.time()\n            return\n        if kind == \"register-fail\":\n            print(\"The hub rejected this PC. Check the PIN.\")\n            return\n        if kind == \"registered\":\n            print(\"Session online:\", self.agent_name)\n            return\n        if kind == \"watch\":\n            self.mouse_enabled = False\n            self.keyboard_enabled = False\n            await self.send_ready()\n            self.start_stream()\n            print(\"A viewer opened this session.\")\n            return\n        if kind == \"unwatch\":\n            self.stop_stream()\n            self.mouse_enabled = False\n            self.keyboard_enabled = False\n            print(\"Viewer left this session.\")\n            return\n        if kind == \"monitor\":\n            monitor = describe_current_monitor(message.get(\"id\"))\n            self.current_monitor = monitor\n            self.current_monitor_id = monitor[\"id\"]\n            await self.send_json({\"type\": \"monitor\", \"monitor\": monitor, \"monitors\": list_monitors()})\n            return\n        if kind == \"control\":\n            self.mouse_enabled = bool(message.get(\"mouse\"))\n            self.keyboard_enabled = bool(message.get(\"keyboard\"))\n            await self.send_json({\"type\": \"control\", \"mouse\": self.mouse_enabled, \"keyboard\": self.keyboard_enabled})\n            return\n\n        monitor = self.current_monitor or describe_current_monitor(self.current_monitor_id)\n        if kind == \"mouse\":\n            if not self.mouse_enabled:\n                return\n            handle_mouse(message, monitor)\n            return\n        if kind == \"key\":\n            if not self.keyboard_enabled:\n                return\n            handle_key(message)\n            return\n        if kind == \"sas\":\n            print(\"Ctrl+Alt+Delete is only available on Windows.\")\n            return\n        if kind == \"unlock\":\n            print(\"Lock-screen unlock is only available on Windows.\")\n\n    async def run(self):\n        require_display()\n        print(\"\")\n        print(\"Remote Control Agent\")\n        print(\"--------------------\")\n        print(\"Session: \" + self.agent_name)\n        print(\"Hub: \" + HUB_URL)\n        print(\"Runtime: Python\")\n        print(\"Platform: Linux\")\n        print(\"Open the session site, then click this PC.\")\n        print(\"Keep this process running. Stop it to end sharing.\")\n        print(\"\")\n\n        while True:\n            ws = None\n            try:\n                ws = await open_hub_socket()\n                self.ws = ws\n                await self.send_json(\n                    {\n                        \"type\": \"register\",\n                        \"pin\": PIN,\n                        \"id\": self.agent_id,\n                        \"name\": self.agent_name,\n                    }\n                )\n                print(\"Connected to the session hub.\")\n                self.ping_task = asyncio.create_task(self.ping_loop())\n                async for raw in ws:\n                    if isinstance(raw, bytes):\n                        continue\n                    try:\n                        message = json.loads(raw)\n                    except json.JSONDecodeError:\n                        continue\n                    await self.handle_message(message)\n            except Exception as error:\n                print(\"Disconnected from the hub. Reconnecting...\")\n                print(error)\n            finally:\n                self.stop_stream()\n                self.ws = None\n                if self.ping_task:\n                    self.ping_task.cancel()\n                    self.ping_task = None\n                if ws is not None:\n                    try:\n                        await ws.close()\n                    except Exception:\n                        pass\n            await asyncio.sleep(0.5)\n\n\ndef main():\n    if not sys.platform.startswith(\"linux\"):\n        print(\"This Linux agent currently supports Linux.\")\n        sys.exit(1)\n    try:\n        asyncio.run(Agent().run())\n    except KeyboardInterrupt:\n        print(\"\")\n    except Exception as error:\n        print(error)\n        sys.exit(1)\n\n\nif __name__ == \"__main__\":\n    main()\n";

function writeSupportFile(filePath, contents) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  if (fs.existsSync(filePath) && fs.readFileSync(filePath, "utf8") === contents) {
    return;
  }
  fs.writeFileSync(filePath, contents);
}

function pythonEnv() {
  const current = process.env.PYTHONPATH ? `${MODULE_DIR}:${process.env.PYTHONPATH}` : MODULE_DIR;
  return { ...process.env, PYTHONUNBUFFERED: "1", PYTHONPATH: current };
}

function run(command, args, options = {}) {
  return spawnSync(command, args, {
    encoding: "utf8",
    ...options,
  });
}

function pythonFromCommand(command) {
  const result = run(command, ["-c", "import sys; print(sys.executable); print(sys.version_info[0])"]);
  if (result.status !== 0) {
    return null;
  }
  const lines = String(result.stdout || "")
    .trim()
    .split(/\r?\n/);
  const exePath = lines[0];
  const major = Number(lines[1] || 0);
  if (!exePath || major < 3 || !fs.existsSync(exePath)) {
    return null;
  }
  return exePath;
}

function findPython() {
  return pythonFromCommand("python3") || pythonFromCommand("python");
}

function installPython() {
  console.log("Python is not installed. Trying to install python3...");
  const attempts = [];
  if (fs.existsSync("/usr/bin/apt-get")) {
    attempts.push(["apt-get", ["install", "-y", "python3", "python3-pip", "python3-venv"]]);
  }
  if (fs.existsSync("/usr/bin/dnf")) {
    attempts.push(["dnf", ["install", "-y", "python3", "python3-pip"]]);
  }
  if (fs.existsSync("/usr/bin/yum")) {
    attempts.push(["yum", ["install", "-y", "python3", "python3-pip"]]);
  }
  if (fs.existsSync("/usr/bin/pacman")) {
    attempts.push(["pacman", ["-Sy", "--noconfirm", "python", "python-pip"]]);
  }

  for (const [command, args] of attempts) {
    const local = run(command, args, { stdio: "inherit" });
    if (local.status === 0 && findPython()) {
      return findPython();
    }
    const elevated = run("sudo", [command, ...args], { stdio: "inherit" });
    if (elevated.status === 0 && findPython()) {
      return findPython();
    }
  }

  throw new Error("Python 3 is required. Install python3 and python3-pip, then run this script again.");
}

function modulesReady(python) {
  if (!REQUIRED_MODULES.every((name) => fs.existsSync(path.join(MODULE_DIR, name === "PIL" ? "PIL" : name)))) {
    return false;
  }
  const result = run(python, ["-c", "import PIL, websockets, mss, pynput"], { env: pythonEnv() });
  return result.status === 0;
}

function ensurePip(python) {
  const pip = run(python, ["-m", "pip", "--version"], { env: pythonEnv() });
  if (pip.status === 0) {
    return;
  }
  console.log("Installing pip...");
  const ensure = run(python, ["-m", "ensurepip", "--upgrade"], { stdio: "inherit", env: pythonEnv() });
  if (ensure.status !== 0) {
    throw new Error("pip installation failed. Install python3-pip, then run this script again.");
  }
}

function installModules(python) {
  console.log("Installing Python modules...");
  fs.mkdirSync(MODULE_DIR, { recursive: true });
  ensurePip(python);
  const pip = run(
    python,
    [
      "-m",
      "pip",
      "install",
      "--disable-pip-version-check",
      "--target",
      MODULE_DIR,
      "pillow",
      "websockets",
      "mss",
      "pynput",
      "python-xlib",
    ],
    {
      stdio: "inherit",
      env: pythonEnv(),
    }
  );
  if (pip.status !== 0 || !modulesReady(python)) {
    console.error("Failed to install pillow, websockets, mss, and pynput.");
    process.exit(pip.status || 1);
  }
}

function ensureLinuxSupportFiles() {
  console.log("Writing Linux Agent files...");
  writeSupportFile(path.join(__dirname, "remote-python-linux.py"), EMBEDDED_REMOTE_LINUX_PY);
}

function verifyPythonAgent(python, agent) {
  const result = run(python, ["-m", "py_compile", agent], {
    cwd: __dirname,
    env: pythonEnv(),
  });
  if (result.status !== 0) {
    const detail = String(result.stderr || result.stdout || "").trim();
    throw new Error(detail || "remote-python-linux.py failed to start.");
  }
  if (!fs.existsSync(agent)) {
    throw new Error("remote-python-linux.py was not created.");
  }
}

function linuxAgentPid() {
  const result = run("ps", ["-eo", "pid=,args="]);
  const lines = String(result.stdout || "").split(/\r?\n/);
  for (const line of lines) {
    if (line.includes("remote-python-linux.py")) {
      const pid = line.trim().split(/\s+/)[0];
      if (pid) {
        return pid;
      }
    }
  }
  return null;
}

function commandExists(command) {
  const result = run("sh", ["-c", `command -v ${command}`]);
  return result.status === 0;
}

function startLinuxAgent(python, agent) {
  const existing = linuxAgentPid();
  if (existing) {
    return existing;
  }

  const env = pythonEnv();
  const terminals = [
    ["x-terminal-emulator", ["-T", "Remote Control Agent", "-e", python, "-u", agent]],
    ["gnome-terminal", ["--working-directory=" + __dirname, "--title=Remote Control Agent", "--", python, "-u", agent]],
    ["konsole", ["-e", python, "-u", agent]],
    ["xfce4-terminal", ["-T", "Remote Control Agent", "-x", python, "-u", agent]],
    ["xterm", ["-T", "Remote Control Agent", "-e", python, "-u", agent]],
  ];

  if (process.env.DISPLAY || process.env.WAYLAND_DISPLAY) {
    for (const [command, args] of terminals) {
      if (!commandExists(command)) {
        continue;
      }
      const child = spawn(command, args, {
        cwd: __dirname,
        detached: true,
        stdio: "ignore",
        env,
      });
      child.unref();
      return null;
    }
  }

  const logPath = path.join(__dirname, "remote-python-linux.log");
  const logFd = fs.openSync(logPath, "a");
  const child = spawn(python, ["-u", agent], {
    cwd: __dirname,
    detached: true,
    stdio: ["ignore", logFd, logFd],
    env,
  });
  child.unref();
  return null;
}

async function waitForLinuxAgent() {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const pid = linuxAgentPid();
    if (pid) {
      return pid;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error("Linux Agent did not start.");
}

async function main() {
  if (process.platform !== "linux") {
    console.error("remote-python-linux.js currently supports Linux.");
    process.exit(1);
  }

  console.log("Preparing Linux Agent...");
  fs.mkdirSync(__dirname, { recursive: true });

  let python = findPython();
  if (!python) {
    python = installPython();
  } else {
    console.log("Python found: " + python);
  }

  if (!modulesReady(python)) {
    installModules(python);
  } else {
    console.log("Python modules are ready.");
  }

  ensureLinuxSupportFiles();
  const agent = path.join(__dirname, "remote-python-linux.py");
  verifyPythonAgent(python, agent);

  if (!process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
    throw new Error("No graphical display was found. Start this Agent from a Linux desktop session.");
  }

  const existing = linuxAgentPid();
  if (existing) {
    console.log("Linux Agent is already running. PID " + existing);
    process.exit(0);
  }

  console.log("Starting Linux Agent...");
  startLinuxAgent(python, agent);
  const pid = await waitForLinuxAgent();
  console.log("Linux Agent is running. PID " + pid);
  console.log("Keep the Remote Control Agent window or process running.");
  process.exit(0);
}

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
