const { spawn, spawnSync } = require("child_process");
const fs = require("fs");
const https = require("https");
const path = require("path");

const PYTHON_VERSION = "3.12.8";
const REQUIRED_MODULES = ["PIL", "websockets"];

function run(command, args, options = {}) {
  return spawnSync(command, args, {
    encoding: "utf8",
    windowsHide: true,
    ...options,
  });
}

function isStoreStub(exePath) {
  return /WindowsApps/i.test(String(exePath || ""));
}

function pythonFromCommand(command, prefixArgs = []) {
  const result = run(command, [...prefixArgs, "-c", "import sys; print(sys.executable)"]);
  if (result.status !== 0) {
    return null;
  }
  const exePath = String(result.stdout || "")
    .trim()
    .split(/\r?\n/)
    .pop();
  if (!exePath || isStoreStub(exePath) || !fs.existsSync(exePath)) {
    return null;
  }
  return exePath;
}

function pythonFromKnownFolders() {
  const roots = [
    path.join(process.env.LOCALAPPDATA || "", "Programs", "Python"),
    path.join(process.env.ProgramFiles || "", "Python"),
    path.join(process.env["ProgramFiles(x86)"] || "", "Python"),
  ];
  const found = [];
  for (const root of roots) {
    if (!root || !fs.existsSync(root)) {
      continue;
    }
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) {
        continue;
      }
      const exe = path.join(root, entry.name, "python.exe");
      if (fs.existsSync(exe)) {
        found.push(exe);
      }
    }
  }
  found.sort().reverse();
  return found.find((exe) => pythonFromCommand(exe)) || null;
}

function findPython() {
  return (
    pythonFromCommand("py", ["-3"]) ||
    pythonFromCommand("python") ||
    pythonFromCommand("python3") ||
    pythonFromKnownFolders()
  );
}

function download(url, dest) {
  return new Promise((resolve, reject) => {
    const request = https.get(url, { headers: { "User-Agent": "remote-python" } }, (response) => {
      if (response.statusCode >= 300 && response.statusCode < 400 && response.headers.location) {
        response.resume();
        download(response.headers.location, dest).then(resolve, reject);
        return;
      }
      if (response.statusCode !== 200) {
        response.resume();
        reject(new Error(`Python download failed (${response.statusCode}).`));
        return;
      }
      const file = fs.createWriteStream(dest);
      response.pipe(file);
      file.on("finish", () => file.close(resolve));
      file.on("error", reject);
    });
    request.on("error", reject);
  });
}

function installerName() {
  const arch = String(process.env.PROCESSOR_ARCHITECTURE || "").toLowerCase();
  if (arch === "arm64") {
    return `python-${PYTHON_VERSION}-arm64.exe`;
  }
  return `python-${PYTHON_VERSION}-amd64.exe`;
}

async function installPython() {
  const fileName = installerName();
  const dest = path.join(process.env.TEMP || __dirname, fileName);
  const url = `https://www.python.org/ftp/python/${PYTHON_VERSION}/${fileName}`;
  console.log("Python is not installed. Downloading Python " + PYTHON_VERSION + "...");
  await download(url, dest);
  console.log("Installing Python...");
  const result = run(dest, [
    "/quiet",
    "InstallAllUsers=0",
    "PrependPath=1",
    "Include_pip=1",
    "Include_test=0",
    "SimpleInstall=1",
  ]);
  if (result.status !== 0) {
    console.error(result.stdout || "");
    console.error(result.stderr || "");
    throw new Error("Python installation failed.");
  }
  const installed = findPython();
  if (!installed) {
    throw new Error("Python installed, but python.exe was not found.");
  }
  console.log("Python installed: " + installed);
  return installed;
}

function modulesReady(python) {
  const result = run(python, ["-c", "import PIL, websockets"]);
  return result.status === 0;
}

function installModules(python) {
  console.log("Installing Python modules...");
  const pip = run(python, ["-m", "pip", "install", "--disable-pip-version-check", "pillow", "websockets"], {
    stdio: "inherit",
  });
  if (pip.status !== 0 || !modulesReady(python)) {
    console.error("Failed to install pillow and websockets.");
    process.exit(pip.status || 1);
  }
}

async function main() {
  if (process.platform !== "win32") {
    console.error("remote-python.js currently supports Windows.");
    process.exit(1);
  }

  let python = findPython();
  if (!python) {
    python = await installPython();
  }

  if (!modulesReady(python)) {
    installModules(python);
  }

  const agent = path.join(__dirname, "remote.py");
  if (!fs.existsSync(agent)) {
    console.error("remote.py is missing next to remote-python.js.");
    process.exit(1);
  }

  const child = spawn(python, ["-u", agent], {
    cwd: __dirname,
    stdio: "inherit",
    env: { ...process.env, PYTHONUNBUFFERED: "1" },
  });
  child.on("exit", (code) => {
    process.exit(code == null ? 1 : code);
  });
}

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
