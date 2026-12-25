const { spawnSync } = require("child_process");
const crypto = require("crypto");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");

const PORT = Number(process.env.PORT) || 4789;
const PIN = "1231116";
const HUB_URL = String(process.env.HUB_URL || "https://nexawhq.com").replace(/\/$/, "");
const MAX_AUTH_FAILURES = 5;
const FRAME_INTERVAL_MS = 10;
const JPEG_QUALITY = 52;
const REQUIRED_MODULES = ["express", "ws", "sharp", "koffi", "node-screenshots"];

const EMBEDDED_LOCK_JS = "const { spawn, spawnSync } = require(\"child_process\");\nconst fs = require(\"fs\");\nconst net = require(\"net\");\nconst path = require(\"path\");\nconst koffi = require(\"koffi\");\n\nconst user32 = koffi.load(\"user32.dll\");\nconst openInputDesktop = user32.func(\"void * __stdcall OpenInputDesktop(uint32 dwFlags, bool fInherit, uint32 dwDesiredAccess)\");\nconst closeDesktop = user32.func(\"bool __stdcall CloseDesktop(void *hDesktop)\");\nconst getUserObjectInformationW = user32.func(\n  \"bool __stdcall GetUserObjectInformationW(void *hObj, int nIndex, void *pvInfo, uint32 nLength, _Out_ uint32 *lpnLengthNeeded)\"\n);\n\nconst PIPE = \"\\\\\\\\.\\\\pipe\\\\RemoteControlLockHelper\";\nconst ROOT = path.join(__dirname, \"..\");\nconst HELPER_CS = path.join(ROOT, \"LockHelper.cs\");\nconst HELPER_EXE = path.join(ROOT, \"LockHelper.exe\");\nconst SERVICE_NAME = \"RemoteControlLock\";\n\nlet helperProcess = null;\nlet lastStatus = { locked: false, desktop: \"Default\", helper: false };\nlet lastLockCheckAt = 0;\nlet lastLockCheck = false;\n\nfunction workstationLocked() {\n  if (Date.now() - lastLockCheckAt < 400) {\n    return lastLockCheck;\n  }\n\n  const desktop = openInputDesktop(0, false, 0x0001);\n  if (!desktop) {\n    lastLockCheck = false;\n    lastLockCheckAt = Date.now();\n    return false;\n  }\n\n  let name = \"Default\";\n  try {\n    const buf = Buffer.alloc(256);\n    const needed = [0];\n    if (getUserObjectInformationW(desktop, 2, buf, buf.length, needed)) {\n      name = buf.toString(\"utf16le\").replace(/\\0.*$/, \"\") || \"Default\";\n    }\n  } finally {\n    closeDesktop(desktop);\n  }\n\n  lastLockCheck = !/^Default$/i.test(name);\n  lastLockCheckAt = Date.now();\n  return lastLockCheck;\n}\n\nfunction currentStatus(partial = {}) {\n  const locked = workstationLocked();\n  return {\n    locked,\n    desktop: partial.desktop || lastStatus.desktop || (locked ? \"Winlogon\" : \"Default\"),\n    helper: partial.helper == null ? lastStatus.helper : Boolean(partial.helper),\n  };\n}\n\nfunction cscPath() {\n  const windir = process.env.WINDIR || \"C:\\\\Windows\";\n  const x64 = path.join(windir, \"Microsoft.NET\", \"Framework64\", \"v4.0.30319\", \"csc.exe\");\n  const x86 = path.join(windir, \"Microsoft.NET\", \"Framework\", \"v4.0.30319\", \"csc.exe\");\n  if (fs.existsSync(x64)) {\n    return x64;\n  }\n  if (fs.existsSync(x86)) {\n    return x86;\n  }\n  return null;\n}\n\nfunction compileHelper() {\n  if (!fs.existsSync(HELPER_CS)) {\n    return false;\n  }\n  if (fs.existsSync(HELPER_EXE) && fs.statSync(HELPER_EXE).mtimeMs >= fs.statSync(HELPER_CS).mtimeMs) {\n    return true;\n  }\n\n  const csc = cscPath();\n  if (!csc) {\n    return false;\n  }\n\n  const result = spawnSync(\n    csc,\n    [\"/nologo\", \"/target:exe\", `/out:${HELPER_EXE}`, \"/r:System.ServiceProcess.dll\", \"/r:System.Drawing.dll\", HELPER_CS],\n    { cwd: ROOT, encoding: \"utf8\" }\n  );\n  return result.status === 0 && fs.existsSync(HELPER_EXE);\n}\n\nfunction startUserHelper() {\n  if (!fs.existsSync(HELPER_EXE)) {\n    return;\n  }\n  if (helperProcess && !helperProcess.killed) {\n    return;\n  }\n  helperProcess = spawn(HELPER_EXE, [\"--helper\"], {\n    cwd: ROOT,\n    detached: true,\n    stdio: \"ignore\",\n    windowsHide: true,\n  });\n  helperProcess.unref();\n}\n\nfunction tryInstallService() {\n  if (!fs.existsSync(HELPER_EXE)) {\n    return false;\n  }\n\n  const query = spawnSync(\"sc.exe\", [\"query\", SERVICE_NAME], { encoding: \"utf8\" });\n  if (query.status !== 0) {\n    const created = spawnSync(\n      \"sc.exe\",\n      [\"create\", SERVICE_NAME, \"binPath=\", `\"${HELPER_EXE}\" --service`, \"start=\", \"auto\"],\n      { encoding: \"utf8\" }\n    );\n    if (created.status !== 0) {\n      return false;\n    }\n  }\n\n  spawnSync(\"sc.exe\", [\"start\", SERVICE_NAME], { encoding: \"utf8\" });\n  return true;\n}\n\nfunction connectPipe() {\n  return new Promise((resolve, reject) => {\n    const socket = net.connect(PIPE);\n    const chunks = [];\n    let queued = 0;\n    let waiter = null;\n\n    const failWaiter = (error) => {\n      if (!waiter) {\n        return;\n      }\n      const current = waiter;\n      waiter = null;\n      current.reject(error);\n    };\n\n    const flushWaiter = () => {\n      if (!waiter || queued < waiter.size) {\n        return;\n      }\n      const current = waiter;\n      waiter = null;\n      const all = Buffer.concat(chunks, queued);\n      chunks.length = 0;\n      queued = 0;\n      if (all.length > current.size) {\n        chunks.push(all.subarray(current.size));\n        queued = all.length - current.size;\n      }\n      current.resolve(all.subarray(0, current.size));\n    };\n\n    socket.on(\"data\", (buf) => {\n      chunks.push(buf);\n      queued += buf.length;\n      flushWaiter();\n    });\n    socket.on(\"error\", (error) => {\n      failWaiter(error);\n      reject(error);\n    });\n    socket.on(\"close\", () => {\n      failWaiter(new Error(\"Lock helper pipe closed.\"));\n    });\n    socket.once(\"connect\", () => {\n      socket.readExact = (size) =>\n        new Promise((resolve, rejectRead) => {\n          waiter = { size, resolve, reject: rejectRead };\n          flushWaiter();\n        });\n      resolve(socket);\n    });\n    socket.once(\"error\", reject);\n  });\n}\n\nfunction writeMessage(socket, payload) {\n  const data = Buffer.from(JSON.stringify(payload));\n  const header = Buffer.alloc(4);\n  header.writeInt32LE(data.length);\n  socket.write(Buffer.concat([header, data]));\n}\n\nasync function readJson(socket) {\n  const header = await socket.readExact(4);\n  const size = header.readInt32LE(0);\n  const data = await socket.readExact(size);\n  return JSON.parse(data.toString(\"utf8\"));\n}\n\nasync function request(payload, withBinary = false) {\n  const socket = await connectPipe();\n  try {\n    writeMessage(socket, payload);\n    const message = await readJson(socket);\n    if (!withBinary) {\n      return message;\n    }\n    const sizeHeader = await socket.readExact(4);\n    const size = sizeHeader.readInt32LE(0);\n    const jpeg = await socket.readExact(size);\n    return { ...message, jpeg };\n  } finally {\n    socket.end();\n  }\n}\n\nasync function helperAvailable() {\n  try {\n    const status = await request({ op: \"status\" });\n    lastStatus = currentStatus({\n      locked: Boolean(status.locked),\n      desktop: status.desktop || \"Default\",\n      helper: true,\n    });\n    return true;\n  } catch {\n    lastStatus = currentStatus({ helper: false });\n    return false;\n  }\n}\n\nasync function ensureHelper() {\n  compileHelper();\n  if (await helperAvailable()) {\n    return lastStatus;\n  }\n\n  tryInstallService();\n  await new Promise((resolve) => setTimeout(resolve, 800));\n  await helperAvailable();\n  return lastStatus;\n}\n\nlet lastStatusAt = 0;\nlet lastEnsureAt = 0;\n\nasync function getStatus() {\n  if (Date.now() - lastStatusAt < 400) {\n    return lastStatus;\n  }\n  if (!(await helperAvailable())) {\n    if (Date.now() - lastEnsureAt > 5000) {\n      lastEnsureAt = Date.now();\n      await ensureHelper();\n    }\n  }\n  lastStatusAt = Date.now();\n  return lastStatus;\n}\n\nasync function captureDesktop() {\n  if (!(await helperAvailable())) {\n    await ensureHelper();\n  }\n  if (!lastStatus.helper) {\n    return null;\n  }\n\n  const frame = await request({ op: \"capture\" }, true);\n  lastStatus = currentStatus({\n    locked: Boolean(frame.locked),\n    desktop: frame.desktop || lastStatus.desktop,\n    helper: true,\n  });\n  return { ...frame, locked: lastStatus.locked };\n}\n\nasync function sendMouse(event, point) {\n  if (!lastStatus.helper && !(await helperAvailable())) {\n    return false;\n  }\n  await request({\n    op: \"mouse\",\n    action: event.action,\n    x: Math.round(point.x),\n    y: Math.round(point.y),\n    button: Number(event.button) || 0,\n    deltaY: Number(event.deltaY) || 0,\n  });\n  return true;\n}\n\nasync function sendKey(vk, action) {\n  if (!lastStatus.helper && !(await helperAvailable())) {\n    return false;\n  }\n  await request({ op: \"key\", vk, action });\n  return true;\n}\n\nasync function sendSas() {\n  if (!lastStatus.helper && !(await helperAvailable())) {\n    return false;\n  }\n  await request({ op: \"sas\" });\n  return true;\n}\n\nasync function unlock(password) {\n  if (!lastStatus.helper && !(await helperAvailable())) {\n    return false;\n  }\n  await request({ op: \"unlock\", password: String(password || \"\") });\n  return true;\n}\n\nmodule.exports = {\n  ensureHelper,\n  getStatus,\n  captureDesktop,\n  sendMouse,\n  sendKey,\n  sendSas,\n  unlock,\n};\n";
const EMBEDDED_LOCK_HELPER_CS = "using System;\nusing System.Diagnostics;\nusing System.Drawing;\nusing System.Drawing.Imaging;\nusing System.IO;\nusing System.IO.Pipes;\nusing System.Runtime.InteropServices;\nusing System.Security.AccessControl;\nusing System.Security.Principal;\nusing System.ServiceProcess;\nusing System.Text;\nusing System.Threading;\nusing Microsoft.Win32;\n\ninternal static class Native\n{\n    public const uint DESKTOP_ALL = 0x0001 | 0x0002 | 0x0004 | 0x0008 | 0x0010 | 0x0020 | 0x0040 | 0x0080 | 0x0100;\n    public const int SM_XVIRTUALSCREEN = 76;\n    public const int SM_YVIRTUALSCREEN = 77;\n    public const int SM_CXVIRTUALSCREEN = 78;\n    public const int SM_CYVIRTUALSCREEN = 79;\n    public const int UOI_NAME = 2;\n    public const uint SRCCOPY = 0x00CC0020;\n    public const uint MOUSEEVENTF_MOVE = 0x0001;\n    public const uint MOUSEEVENTF_LEFTDOWN = 0x0002;\n    public const uint MOUSEEVENTF_LEFTUP = 0x0004;\n    public const uint MOUSEEVENTF_RIGHTDOWN = 0x0008;\n    public const uint MOUSEEVENTF_RIGHTUP = 0x0010;\n    public const uint MOUSEEVENTF_MIDDLEDOWN = 0x0020;\n    public const uint MOUSEEVENTF_MIDDLEUP = 0x0040;\n    public const uint MOUSEEVENTF_WHEEL = 0x0800;\n    public const uint MOUSEEVENTF_VIRTUALDESK = 0x4000;\n    public const uint MOUSEEVENTF_ABSOLUTE = 0x8000;\n    public const uint KEYEVENTF_KEYUP = 0x0002;\n    public const uint KEYEVENTF_UNICODE = 0x0004;\n    public const uint KEYEVENTF_EXTENDEDKEY = 0x0001;\n    public const int INPUT_MOUSE = 0;\n    public const int INPUT_KEYBOARD = 1;\n\n    [DllImport(\"user32.dll\", SetLastError = true)]\n    public static extern IntPtr OpenInputDesktop(uint dwFlags, bool fInherit, uint dwDesiredAccess);\n\n    [DllImport(\"user32.dll\", SetLastError = true)]\n    public static extern IntPtr OpenDesktop(string lpszDesktop, uint dwFlags, bool fInherit, uint dwDesiredAccess);\n\n    [DllImport(\"user32.dll\", SetLastError = true)]\n    public static extern bool CloseDesktop(IntPtr hDesktop);\n\n    [DllImport(\"user32.dll\", SetLastError = true)]\n    public static extern bool SetThreadDesktop(IntPtr hDesktop);\n\n    [DllImport(\"user32.dll\", SetLastError = true)]\n    public static extern IntPtr GetThreadDesktop(uint dwThreadId);\n\n    [DllImport(\"kernel32.dll\")]\n    public static extern uint GetCurrentThreadId();\n\n    [DllImport(\"user32.dll\", CharSet = CharSet.Unicode, SetLastError = true)]\n    public static extern bool GetUserObjectInformation(IntPtr hObj, int nIndex, IntPtr pvInfo, uint nLength, out uint lpnLengthNeeded);\n\n    [DllImport(\"user32.dll\")]\n    public static extern int GetSystemMetrics(int nIndex);\n\n    [DllImport(\"user32.dll\")]\n    public static extern IntPtr GetDC(IntPtr hWnd);\n\n    [DllImport(\"user32.dll\")]\n    public static extern int ReleaseDC(IntPtr hWnd, IntPtr hDC);\n\n    [DllImport(\"gdi32.dll\")]\n    public static extern IntPtr CreateCompatibleDC(IntPtr hdc);\n\n    [DllImport(\"gdi32.dll\")]\n    public static extern IntPtr CreateCompatibleBitmap(IntPtr hdc, int nWidth, int nHeight);\n\n    [DllImport(\"gdi32.dll\")]\n    public static extern IntPtr SelectObject(IntPtr hdc, IntPtr hgdiobj);\n\n    [DllImport(\"gdi32.dll\")]\n    public static extern bool BitBlt(IntPtr hdcDest, int xDest, int yDest, int w, int h, IntPtr hdcSrc, int xSrc, int ySrc, uint rop);\n\n    [DllImport(\"gdi32.dll\")]\n    public static extern bool DeleteObject(IntPtr hObject);\n\n    [DllImport(\"gdi32.dll\")]\n    public static extern bool DeleteDC(IntPtr hdc);\n\n    [DllImport(\"user32.dll\")]\n    public static extern bool SetProcessDPIAware();\n\n    [DllImport(\"user32.dll\")]\n    public static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);\n\n    [DllImport(\"user32.dll\")]\n    public static extern bool SetCursorPos(int X, int Y);\n\n    [DllImport(\"user32.dll\")]\n    public static extern bool GetCursorInfo(ref CURSORINFO pci);\n\n    [DllImport(\"user32.dll\")]\n    public static extern bool GetIconInfo(IntPtr hIcon, out ICONINFO piconinfo);\n\n    [DllImport(\"user32.dll\")]\n    public static extern bool DrawIconEx(IntPtr hdc, int xLeft, int yTop, IntPtr hIcon, int cxWidth, int cyWidth, uint istepIfAniCur, IntPtr hbrFlickerFreeDraw, uint diFlags);\n\n    [StructLayout(LayoutKind.Sequential)]\n    public struct POINT\n    {\n        public int x;\n        public int y;\n    }\n\n    [StructLayout(LayoutKind.Sequential)]\n    public struct CURSORINFO\n    {\n        public int cbSize;\n        public int flags;\n        public IntPtr hCursor;\n        public POINT ptScreenPos;\n    }\n\n    [StructLayout(LayoutKind.Sequential)]\n    public struct ICONINFO\n    {\n        public int fIcon;\n        public int xHotspot;\n        public int yHotspot;\n        public IntPtr hbmMask;\n        public IntPtr hbmColor;\n    }\n\n    [DllImport(\"sas.dll\", SetLastError = true)]\n    public static extern void SendSAS(bool AsUser);\n\n    [DllImport(\"kernel32.dll\")]\n    public static extern uint WTSGetActiveConsoleSessionId();\n\n    [DllImport(\"wtsapi32.dll\", SetLastError = true)]\n    public static extern bool WTSEnumerateSessions(IntPtr hServer, int reserved, int version, out IntPtr sessionInfo, out int count);\n\n    [DllImport(\"wtsapi32.dll\")]\n    public static extern void WTSFreeMemory(IntPtr memory);\n\n    public enum WTS_CONNECTSTATE_CLASS\n    {\n        WTSActive,\n        WTSConnected,\n        WTSConnectQuery,\n        WTSShadow,\n        WTSDisconnected,\n        WTSIdle,\n        WTSListen,\n        WTSReset,\n        WTSDown,\n        WTSInit\n    }\n\n    [StructLayout(LayoutKind.Sequential)]\n    public struct WTS_SESSION_INFO\n    {\n        public int SessionID;\n        public IntPtr pWinStationName;\n        public WTS_CONNECTSTATE_CLASS State;\n    }\n\n    public static uint FindInteractiveSessionId()\n    {\n        IntPtr buffer;\n        int count;\n        uint consoleId = WTSGetActiveConsoleSessionId();\n        uint activeId = 0xFFFFFFFF;\n        if (WTSEnumerateSessions(IntPtr.Zero, 0, 1, out buffer, out count))\n        {\n            int size = Marshal.SizeOf(typeof(WTS_SESSION_INFO));\n            for (int i = 0; i < count; i++)\n            {\n                WTS_SESSION_INFO info = (WTS_SESSION_INFO)Marshal.PtrToStructure(new IntPtr(buffer.ToInt64() + i * size), typeof(WTS_SESSION_INFO));\n                if (info.State != WTS_CONNECTSTATE_CLASS.WTSActive || info.SessionID == 0) continue;\n                if ((uint)info.SessionID == consoleId) {\n                    activeId = consoleId;\n                    break;\n                }\n                if (activeId == 0xFFFFFFFF) activeId = (uint)info.SessionID;\n            }\n            WTSFreeMemory(buffer);\n        }\n        return activeId != 0xFFFFFFFF ? activeId : consoleId;\n    }\n\n    [DllImport(\"kernel32.dll\", SetLastError = true)]\n    public static extern bool ProcessIdToSessionId(uint dwProcessId, out uint pSessionId);\n\n    [DllImport(\"advapi32.dll\", SetLastError = true)]\n    public static extern bool OpenProcessToken(IntPtr ProcessHandle, uint DesiredAccess, out IntPtr TokenHandle);\n\n    [DllImport(\"advapi32.dll\", SetLastError = true, CharSet = CharSet.Unicode)]\n    public static extern bool LookupPrivilegeValue(string lpSystemName, string lpName, out LUID lpLuid);\n\n    [DllImport(\"advapi32.dll\", SetLastError = true)]\n    public static extern bool AdjustTokenPrivileges(IntPtr TokenHandle, bool DisableAllPrivileges, ref TOKEN_PRIVILEGES NewState, int BufferLength, IntPtr PreviousState, IntPtr ReturnLength);\n\n    [StructLayout(LayoutKind.Sequential)]\n    public struct LUID\n    {\n        public uint LowPart;\n        public int HighPart;\n    }\n\n    [StructLayout(LayoutKind.Sequential)]\n    public struct LUID_AND_ATTRIBUTES\n    {\n        public LUID Luid;\n        public uint Attributes;\n    }\n\n    [StructLayout(LayoutKind.Explicit, Size = 16)]\n    public struct TOKEN_PRIVILEGES\n    {\n        [FieldOffset(0)] public uint PrivilegeCount;\n        [FieldOffset(4)] public uint LuidLowPart;\n        [FieldOffset(8)] public int LuidHighPart;\n        [FieldOffset(12)] public uint Attributes;\n    }\n\n    [DllImport(\"advapi32.dll\", SetLastError = true)]\n    public static extern bool DuplicateTokenEx(IntPtr hExistingToken, uint dwDesiredAccess, IntPtr lpTokenAttributes, int ImpersonationLevel, int TokenType, out IntPtr phNewToken);\n\n    [DllImport(\"advapi32.dll\", SetLastError = true, CharSet = CharSet.Unicode)]\n    public static extern bool CreateProcessAsUser(IntPtr hToken, string lpApplicationName, string lpCommandLine, IntPtr lpProcessAttributes, IntPtr lpThreadAttributes, bool bInheritHandles, uint dwCreationFlags, IntPtr lpEnvironment, string lpCurrentDirectory, ref STARTUPINFO lpStartupInfo, out PROCESS_INFORMATION lpProcessInformation);\n\n    [DllImport(\"kernel32.dll\", SetLastError = true)]\n    public static extern bool CloseHandle(IntPtr hObject);\n\n    [DllImport(\"userenv.dll\", SetLastError = true)]\n    public static extern bool CreateEnvironmentBlock(out IntPtr lpEnvironment, IntPtr hToken, bool bInherit);\n\n    [DllImport(\"userenv.dll\", SetLastError = true)]\n    public static extern bool DestroyEnvironmentBlock(IntPtr lpEnvironment);\n\n    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]\n    public struct STARTUPINFO\n    {\n        public int cb;\n        public string lpReserved;\n        public string lpDesktop;\n        public string lpTitle;\n        public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;\n        public short wShowWindow, cbReserved2;\n        public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;\n    }\n\n    [StructLayout(LayoutKind.Sequential)]\n    public struct PROCESS_INFORMATION\n    {\n        public IntPtr hProcess, hThread;\n        public uint dwProcessId, dwThreadId;\n    }\n\n    [StructLayout(LayoutKind.Sequential)]\n    public struct MOUSEINPUT\n    {\n        public int dx, dy;\n        public uint mouseData, dwFlags, time;\n        public UIntPtr dwExtraInfo;\n    }\n\n    [StructLayout(LayoutKind.Sequential)]\n    public struct KEYBDINPUT\n    {\n        public ushort wVk, wScan;\n        public uint dwFlags, time;\n        public UIntPtr dwExtraInfo;\n    }\n\n    [StructLayout(LayoutKind.Explicit)]\n    public struct InputUnion\n    {\n        [FieldOffset(0)] public MOUSEINPUT mi;\n        [FieldOffset(0)] public KEYBDINPUT ki;\n    }\n\n    [StructLayout(LayoutKind.Sequential)]\n    public struct INPUT\n    {\n        public int type;\n        public InputUnion U;\n    }\n}\n\ninternal static class Sync\n{\n    public static readonly object Gate = new object();\n}\n\ninternal static class Desktop\n{\n    private static IntPtr currentDesktop = IntPtr.Zero;\n    public static string CurrentName = \"Default\";\n\n    public static string ReadName(IntPtr desktop)\n    {\n        uint needed;\n        Native.GetUserObjectInformation(desktop, Native.UOI_NAME, IntPtr.Zero, 0, out needed);\n        if (needed == 0) return \"\";\n        IntPtr buf = Marshal.AllocHGlobal((int)needed);\n        try\n        {\n            if (!Native.GetUserObjectInformation(desktop, Native.UOI_NAME, buf, needed, out needed)) return \"\";\n            return Marshal.PtrToStringUni(buf) ?? \"\";\n        }\n        finally\n        {\n            Marshal.FreeHGlobal(buf);\n        }\n    }\n\n    public static bool AttachInput()\n    {\n        IntPtr input = Native.OpenInputDesktop(0, false, Native.DESKTOP_ALL);\n        if (input == IntPtr.Zero)\n        {\n            input = Native.OpenDesktop(\"Winlogon\", 0, false, Native.DESKTOP_ALL);\n        }\n        if (input == IntPtr.Zero)\n        {\n            input = Native.OpenDesktop(\"Default\", 0, false, Native.DESKTOP_ALL);\n        }\n        if (input == IntPtr.Zero) return false;\n\n        string name = ReadName(input);\n        if (!Native.SetThreadDesktop(input))\n        {\n            Native.CloseDesktop(input);\n            return false;\n        }\n\n        if (currentDesktop != IntPtr.Zero) Native.CloseDesktop(currentDesktop);\n        currentDesktop = input;\n        CurrentName = string.IsNullOrEmpty(name) ? \"Default\" : name;\n        return true;\n    }\n\n    public static bool IsLocked()\n    {\n        AttachInput();\n        return !string.Equals(CurrentName, \"Default\", StringComparison.OrdinalIgnoreCase);\n    }\n}\n\ninternal static class Capture\n{\n    public static byte[] Jpeg(int quality)\n    {\n        Desktop.AttachInput();\n        int x = Native.GetSystemMetrics(Native.SM_XVIRTUALSCREEN);\n        int y = Native.GetSystemMetrics(Native.SM_YVIRTUALSCREEN);\n        int w = Math.Max(Native.GetSystemMetrics(Native.SM_CXVIRTUALSCREEN), 1);\n        int h = Math.Max(Native.GetSystemMetrics(Native.SM_CYVIRTUALSCREEN), 1);\n\n        IntPtr screen = Native.GetDC(IntPtr.Zero);\n        IntPtr mem = Native.CreateCompatibleDC(screen);\n        IntPtr bmp = Native.CreateCompatibleBitmap(screen, w, h);\n        IntPtr old = Native.SelectObject(mem, bmp);\n        Native.BitBlt(mem, 0, 0, w, h, screen, x, y, Native.SRCCOPY);\n        DrawCursor(mem, x, y);\n        Native.SelectObject(mem, old);\n\n        byte[] jpeg;\n        using (Bitmap image = Image.FromHbitmap(bmp))\n        using (MemoryStream stream = new MemoryStream())\n        {\n            ImageCodecInfo codec = null;\n            foreach (ImageCodecInfo item in ImageCodecInfo.GetImageEncoders())\n            {\n                if (item.MimeType == \"image/jpeg\") codec = item;\n            }\n            EncoderParameters args = new EncoderParameters(1);\n            args.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, (long)quality);\n            image.Save(stream, codec, args);\n            jpeg = stream.ToArray();\n        }\n\n        Native.DeleteObject(bmp);\n        Native.DeleteDC(mem);\n        Native.ReleaseDC(IntPtr.Zero, screen);\n        return jpeg;\n    }\n\n    private static void DrawCursor(IntPtr hdc, int originX, int originY)\n    {\n        Native.CURSORINFO info = new Native.CURSORINFO();\n        info.cbSize = Marshal.SizeOf(typeof(Native.CURSORINFO));\n        if (!Native.GetCursorInfo(ref info) || (info.flags & 1) == 0 || info.hCursor == IntPtr.Zero)\n        {\n            return;\n        }\n\n        Native.ICONINFO icon;\n        int hotspotX = 0;\n        int hotspotY = 0;\n        if (Native.GetIconInfo(info.hCursor, out icon))\n        {\n            hotspotX = icon.xHotspot;\n            hotspotY = icon.yHotspot;\n            if (icon.hbmMask != IntPtr.Zero) Native.DeleteObject(icon.hbmMask);\n            if (icon.hbmColor != IntPtr.Zero) Native.DeleteObject(icon.hbmColor);\n        }\n\n        Native.DrawIconEx(\n            hdc,\n            info.ptScreenPos.x - originX - hotspotX,\n            info.ptScreenPos.y - originY - hotspotY,\n            info.hCursor,\n            0,\n            0,\n            0,\n            IntPtr.Zero,\n            3);\n    }\n}\n\ninternal static class Input\n{\n    private static Native.INPUT Mouse(uint flags, int dx, int dy, uint data)\n    {\n        Native.INPUT input = new Native.INPUT();\n        input.type = Native.INPUT_MOUSE;\n        input.U.mi.dx = dx;\n        input.U.mi.dy = dy;\n        input.U.mi.mouseData = data;\n        input.U.mi.dwFlags = flags;\n        return input;\n    }\n\n    private static Native.INPUT Key(ushort vk, ushort scan, uint flags)\n    {\n        Native.INPUT input = new Native.INPUT();\n        input.type = Native.INPUT_KEYBOARD;\n        input.U.ki.wVk = vk;\n        input.U.ki.wScan = scan;\n        input.U.ki.dwFlags = flags;\n        return input;\n    }\n\n    private static void Send(params Native.INPUT[] inputs)\n    {\n        Native.SendInput((uint)inputs.Length, inputs, Marshal.SizeOf(typeof(Native.INPUT)));\n    }\n\n    private static void ToAbsolute(int x, int y, out int ax, out int ay)\n    {\n        int ox = Native.GetSystemMetrics(Native.SM_XVIRTUALSCREEN);\n        int oy = Native.GetSystemMetrics(Native.SM_YVIRTUALSCREEN);\n        int w = Math.Max(Native.GetSystemMetrics(Native.SM_CXVIRTUALSCREEN) - 1, 1);\n        int h = Math.Max(Native.GetSystemMetrics(Native.SM_CYVIRTUALSCREEN) - 1, 1);\n        ax = (int)Math.Round(((x - ox) * 65535.0) / w);\n        ay = (int)Math.Round(((y - oy) * 65535.0) / h);\n    }\n\n    public static void Move(int x, int y)\n    {\n        Desktop.AttachInput();\n        int ax, ay;\n        ToAbsolute(x, y, out ax, out ay);\n        Native.SetCursorPos(x, y);\n        Send(Mouse(Native.MOUSEEVENTF_MOVE | Native.MOUSEEVENTF_ABSOLUTE | Native.MOUSEEVENTF_VIRTUALDESK, ax, ay, 0));\n    }\n\n    public static void Button(int x, int y, int button, bool down)\n    {\n        Move(x, y);\n        uint flag = Native.MOUSEEVENTF_LEFTDOWN;\n        if (button == 1) flag = down ? Native.MOUSEEVENTF_MIDDLEDOWN : Native.MOUSEEVENTF_MIDDLEUP;\n        else if (button == 2) flag = down ? Native.MOUSEEVENTF_RIGHTDOWN : Native.MOUSEEVENTF_RIGHTUP;\n        else flag = down ? Native.MOUSEEVENTF_LEFTDOWN : Native.MOUSEEVENTF_LEFTUP;\n        Send(Mouse(flag, 0, 0, 0));\n    }\n\n    public static void Wheel(int x, int y, int deltaY)\n    {\n        Move(x, y);\n        uint data = unchecked((uint)(deltaY > 0 ? -120 : 120));\n        Send(Mouse(Native.MOUSEEVENTF_WHEEL, 0, 0, data));\n    }\n\n    public static void KeyEvent(ushort vk, bool up)\n    {\n        Desktop.AttachInput();\n        Send(Key(vk, 0, up ? Native.KEYEVENTF_KEYUP : 0));\n    }\n\n    public static void TypeText(string text)\n    {\n        Desktop.AttachInput();\n        if (string.IsNullOrEmpty(text)) return;\n        foreach (char ch in text)\n        {\n            Send(Key(0, ch, Native.KEYEVENTF_UNICODE));\n            Send(Key(0, ch, Native.KEYEVENTF_UNICODE | Native.KEYEVENTF_KEYUP));\n        }\n    }\n\n    public static void Sas()\n    {\n        Desktop.AttachInput();\n        Native.SendSAS(false);\n    }\n}\n\ninternal static class PipeServer\n{\n    public const string PipeName = \"RemoteControlLockHelper\";\n\n    private static NamedPipeServerStream CreatePipe()\n    {\n        PipeSecurity security = new PipeSecurity();\n        security.AddAccessRule(new PipeAccessRule(\n            new SecurityIdentifier(WellKnownSidType.AuthenticatedUserSid, null),\n            PipeAccessRights.ReadWrite | PipeAccessRights.CreateNewInstance,\n            AccessControlType.Allow));\n        security.AddAccessRule(new PipeAccessRule(\n            new SecurityIdentifier(WellKnownSidType.LocalSystemSid, null),\n            PipeAccessRights.FullControl,\n            AccessControlType.Allow));\n        return new NamedPipeServerStream(\n            PipeName,\n            PipeDirection.InOut,\n            NamedPipeServerStream.MaxAllowedServerInstances,\n            PipeTransmissionMode.Byte,\n            PipeOptions.None,\n            4096,\n            4096,\n            security);\n    }\n\n    public static void Run()\n    {\n        Native.SetProcessDPIAware();\n        while (true)\n        {\n            NamedPipeServerStream pipe = CreatePipe();\n            pipe.WaitForConnection();\n            ThreadPool.QueueUserWorkItem(_ =>\n            {\n                try\n                {\n                    Handle(pipe);\n                }\n                catch\n                {\n                }\n                finally\n                {\n                    pipe.Dispose();\n                }\n            });\n        }\n    }\n\n    private static void Handle(Stream pipe)\n    {\n        while (true)\n        {\n            string json = ReadMessage(pipe);\n            if (json == null) return;\n            string op = ReadString(json, \"op\");\n            lock (Sync.Gate)\n            {\n           \n            if (op == \"status\")\n            {\n                bool locked = Desktop.IsLocked();\n                WriteJson(pipe, \"{\\\"ok\\\":true,\\\"locked\\\":\" + (locked ? \"true\" : \"false\") + \",\\\"desktop\\\":\\\"\" + Escape(Desktop.CurrentName) + \"\\\"}\");\n            }\n            else if (op == \"capture\")\n            {\n                byte[] jpeg = Capture.Jpeg(52);\n                int x = Native.GetSystemMetrics(Native.SM_XVIRTUALSCREEN);\n                int y = Native.GetSystemMetrics(Native.SM_YVIRTUALSCREEN);\n                int w = Math.Max(Native.GetSystemMetrics(Native.SM_CXVIRTUALSCREEN), 1);\n                int h = Math.Max(Native.GetSystemMetrics(Native.SM_CYVIRTUALSCREEN), 1);\n                bool locked = Desktop.IsLocked();\n                WriteCapture(pipe, jpeg, x, y, w, h, locked, Desktop.CurrentName);\n            }\n            else if (op == \"mouse\")\n            {\n                int x = ReadInt(json, \"x\");\n                int y = ReadInt(json, \"y\");\n                string action = ReadString(json, \"action\");\n                int button = ReadInt(json, \"button\");\n                if (action == \"move\") Input.Move(x, y);\n                else if (action == \"down\") Input.Button(x, y, button, true);\n                else if (action == \"up\") Input.Button(x, y, button, false);\n                else if (action == \"wheel\") Input.Wheel(x, y, ReadInt(json, \"deltaY\"));\n                WriteJson(pipe, \"{\\\"ok\\\":true}\");\n            }\n            else if (op == \"key\")\n            {\n                Input.KeyEvent((ushort)ReadInt(json, \"vk\"), ReadString(json, \"action\") == \"up\");\n                WriteJson(pipe, \"{\\\"ok\\\":true}\");\n            }\n            else if (op == \"text\")\n            {\n                Input.TypeText(ReadString(json, \"text\"));\n                WriteJson(pipe, \"{\\\"ok\\\":true}\");\n            }\n            else if (op == \"sas\")\n            {\n                Input.Sas();\n                WriteJson(pipe, \"{\\\"ok\\\":true}\");\n            }\n            else if (op == \"unlock\")\n            {\n                try { Input.Sas(); } catch { }\n                Thread.Sleep(900);\n                Input.TypeText(ReadString(json, \"password\"));\n                Input.KeyEvent(0x0d, false);\n                Input.KeyEvent(0x0d, true);\n                WriteJson(pipe, \"{\\\"ok\\\":true}\");\n            }\n            else\n            {\n                WriteJson(pipe, \"{\\\"ok\\\":false}\");\n            }\n            }\n        }\n    }\n\n    private static string ReadMessage(Stream pipe)\n    {\n        byte[] lenBuf = ReadExact(pipe, 4);\n        if (lenBuf == null) return null;\n        int len = BitConverter.ToInt32(lenBuf, 0);\n        if (len <= 0 || len > 1024 * 1024) return null;\n        byte[] data = ReadExact(pipe, len);\n        return data == null ? null : Encoding.UTF8.GetString(data);\n    }\n\n    private static void WriteJson(Stream pipe, string json)\n    {\n        byte[] data = Encoding.UTF8.GetBytes(json);\n        pipe.Write(BitConverter.GetBytes(data.Length), 0, 4);\n        pipe.Write(data, 0, data.Length);\n        pipe.Flush();\n    }\n\n    private static void WriteCapture(Stream pipe, byte[] jpeg, int x, int y, int w, int h, bool locked, string desktop)\n    {\n        string json = \"{\\\"ok\\\":true,\\\"locked\\\":\" + (locked ? \"true\" : \"false\") +\n            \",\\\"desktop\\\":\\\"\" + Escape(desktop) + \"\\\",\\\"x\\\":\" + x + \",\\\"y\\\":\" + y +\n            \",\\\"width\\\":\" + w + \",\\\"height\\\":\" + h + \",\\\"bytes\\\":\" + jpeg.Length + \"}\";\n        WriteJson(pipe, json);\n        pipe.Write(BitConverter.GetBytes(jpeg.Length), 0, 4);\n        pipe.Write(jpeg, 0, jpeg.Length);\n        pipe.Flush();\n    }\n\n    private static byte[] ReadExact(Stream pipe, int len)\n    {\n        byte[] buf = new byte[len];\n        int off = 0;\n        while (off < len)\n        {\n            int n = pipe.Read(buf, off, len - off);\n            if (n <= 0) return null;\n            off += n;\n        }\n        return buf;\n    }\n\n    private static string ReadString(string json, string key)\n    {\n        string needle = \"\\\"\" + key + \"\\\":\";\n        int i = json.IndexOf(needle, StringComparison.Ordinal);\n        if (i < 0) return \"\";\n        i += needle.Length;\n        while (i < json.Length && json[i] == ' ') i++;\n        if (i >= json.Length) return \"\";\n        if (json[i] == '\"')\n        {\n            i++;\n            StringBuilder sb = new StringBuilder();\n            while (i < json.Length && json[i] != '\"')\n            {\n                if (json[i] == '\\\\' && i + 1 < json.Length)\n                {\n                    sb.Append(json[i + 1]);\n                    i += 2;\n                    continue;\n                }\n                sb.Append(json[i++]);\n            }\n            return sb.ToString();\n        }\n        int j = i;\n        while (j < json.Length && json[j] != ',' && json[j] != '}') j++;\n        return json.Substring(i, j - i).Trim();\n    }\n\n    private static int ReadInt(string json, string key)\n    {\n        int value;\n        return int.TryParse(ReadString(json, key), out value) ? value : 0;\n    }\n\n    private static string Escape(string value)\n    {\n        return (value ?? \"\").Replace(\"\\\\\", \"\\\\\\\\\").Replace(\"\\\"\", \"\\\\\\\"\");\n    }\n}\n\ninternal sealed class LockService : ServiceBase\n{\n    private Thread worker;\n    private volatile bool running;\n    private Process helper;\n\n    public LockService()\n    {\n        ServiceName = \"RemoteControlLock\";\n    }\n\n    protected override void OnStart(string[] args)\n    {\n        running = true;\n        EnablePrivilege(\"SeDebugPrivilege\");\n        EnablePrivilege(\"SeAssignPrimaryTokenPrivilege\");\n        EnablePrivilege(\"SeIncreaseQuotaPrivilege\");\n        EnablePrivilege(\"SeTcbPrivilege\");\n        EnableSas();\n        worker = new Thread(Watch) { IsBackground = true };\n        worker.Start();\n    }\n\n    private static void EnablePrivilege(string name)\n    {\n        IntPtr token;\n        if (!Native.OpenProcessToken(Process.GetCurrentProcess().Handle, 0x0020 | 0x0008, out token)) return;\n        try\n        {\n            Native.LUID luid;\n            if (!Native.LookupPrivilegeValue(null, name, out luid)) return;\n            Native.TOKEN_PRIVILEGES privileges = new Native.TOKEN_PRIVILEGES();\n            privileges.PrivilegeCount = 1;\n            privileges.LuidLowPart = luid.LowPart;\n            privileges.LuidHighPart = luid.HighPart;\n            privileges.Attributes = 0x00000002;\n            Native.AdjustTokenPrivileges(token, false, ref privileges, 0, IntPtr.Zero, IntPtr.Zero);\n        }\n        finally\n        {\n            Native.CloseHandle(token);\n        }\n    }\n\n    protected override void OnStop()\n    {\n        running = false;\n        try { if (helper != null && !helper.HasExited) helper.Kill(); } catch { }\n    }\n\n    private static void EnableSas()\n    {\n        try\n        {\n            using (RegistryKey key = Registry.LocalMachine.CreateSubKey(@\"SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Policies\\System\"))\n            {\n                if (key != null) key.SetValue(\"SoftwareSASGeneration\", 3, RegistryValueKind.DWord);\n            }\n        }\n        catch\n        {\n        }\n    }\n\n    private void Watch()\n    {\n        while (running)\n        {\n            try\n            {\n                if (helper == null || helper.HasExited) LaunchHelper();\n            }\n            catch\n            {\n            }\n            Thread.Sleep(2000);\n        }\n    }\n\n    private static void Log(string message)\n    {\n        try\n        {\n            string path = Path.Combine(Path.GetDirectoryName(Process.GetCurrentProcess().MainModule.FileName), \"LockHelper-service.log\");\n            File.AppendAllText(path, DateTime.Now.ToString(\"HH:mm:ss\") + \" \" + message + Environment.NewLine);\n        }\n        catch\n        {\n        }\n    }\n\n    private void LaunchHelper()\n    {\n        uint sessionId = Native.FindInteractiveSessionId();\n        Log(\"session \" + sessionId);\n        if (sessionId == 0xFFFFFFFF) return;\n\n        int self = Process.GetCurrentProcess().Id;\n        foreach (Process existing in Process.GetProcessesByName(\"LockHelper\"))\n        {\n            try\n            {\n                uint existingSession;\n                if (existing.Id == self) continue;\n                if (!Native.ProcessIdToSessionId((uint)existing.Id, out existingSession) || existingSession != sessionId) continue;\n                existing.Kill();\n            }\n            catch\n            {\n            }\n        }\n\n        foreach (Process process in Process.GetProcessesByName(\"winlogon\"))\n        {\n            uint sid;\n            if (!Native.ProcessIdToSessionId((uint)process.Id, out sid) || sid != sessionId) continue;\n\n            IntPtr token;\n            if (!Native.OpenProcessToken(process.Handle, 0x0002 | 0x0008 | 0x0001 | 0x0080 | 0x0100, out token))\n            {\n                Log(\"OpenProcessToken \" + Marshal.GetLastWin32Error());\n                continue;\n            }\n\n            IntPtr dup;\n            bool ok = Native.DuplicateTokenEx(token, 0x02000000, IntPtr.Zero, 2, 1, out dup);\n            Native.CloseHandle(token);\n            if (!ok)\n            {\n                Log(\"DuplicateTokenEx \" + Marshal.GetLastWin32Error());\n                continue;\n            }\n\n            IntPtr env;\n            Native.CreateEnvironmentBlock(out env, dup, false);\n\n            Native.STARTUPINFO si = new Native.STARTUPINFO();\n            si.cb = Marshal.SizeOf(typeof(Native.STARTUPINFO));\n            si.lpDesktop = @\"winsta0\\default\";\n            Native.PROCESS_INFORMATION pi;\n            string exe = Process.GetCurrentProcess().MainModule.FileName;\n            string cmd = \"\\\"\" + exe + \"\\\" --helper\";\n            bool created = Native.CreateProcessAsUser(dup, exe, cmd, IntPtr.Zero, IntPtr.Zero, false, 0x00000400 | 0x08000000, env, Path.GetDirectoryName(exe), ref si, out pi);\n            if (env != IntPtr.Zero) Native.DestroyEnvironmentBlock(env);\n            Native.CloseHandle(dup);\n            if (!created)\n            {\n                Log(\"CreateProcessAsUser \" + Marshal.GetLastWin32Error());\n                continue;\n            }\n            Log(\"helper pid \" + pi.dwProcessId);\n\n            Native.CloseHandle(pi.hThread);\n            Native.CloseHandle(pi.hProcess);\n            helper = Process.GetProcessById((int)pi.dwProcessId);\n            return;\n        }\n    }\n}\n\ninternal static class Program\n{\n    private static int Main(string[] args)\n    {\n        string mode = args.Length > 0 ? args[0] : \"--helper\";\n        if (mode == \"--service\")\n        {\n            ServiceBase.Run(new LockService());\n            return 0;\n        }\n        if (mode == \"--status\")\n        {\n            Native.SetProcessDPIAware();\n            Console.WriteLine(Desktop.IsLocked() ? \"locked \" + Desktop.CurrentName : \"unlocked \" + Desktop.CurrentName);\n            return 0;\n        }\n\n        bool created;\n        using (Mutex mutex = new Mutex(true, @\"Local\\RemoteControlLockHelper\", out created))\n        {\n            if (!created) return 0;\n            PipeServer.Run();\n        }\n        return 0;\n    }\n}\n";

function writeSupportFile(filePath, contents) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  if (fs.existsSync(filePath) && fs.readFileSync(filePath, "utf8") === contents) {
    return;
  }
  fs.writeFileSync(filePath, contents);
}

function ensureLockSupportFiles() {
  writeSupportFile(path.join(__dirname, "src", "lock.js"), EMBEDDED_LOCK_JS);
  writeSupportFile(path.join(__dirname, "LockHelper.cs"), EMBEDDED_LOCK_HELPER_CS);
}


function packageInstalled(name) {
  try {
    require.resolve(name, { paths: [__dirname] });
    return true;
  } catch {
    return false;
  }
}

function screenshotNativePackage() {
  if (process.arch === "arm64") {
    return "node-screenshots-win32-arm64-msvc";
  }
  if (process.arch === "ia32") {
    return "node-screenshots-win32-ia32-msvc";
  }
  return "node-screenshots-win32-x64-msvc";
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
        name: "remote-control",
        private: true,
        dependencies: {
          express: "^5.3.0",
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

function clearInstalledModules() {
  fs.rmSync(path.join(__dirname, "node_modules"), { recursive: true, force: true });
  fs.rmSync(path.join(__dirname, "package-lock.json"), { force: true });
}

function runNpm(args) {
  const result = spawnSync("npm", args, {
    cwd: __dirname,
    stdio: "inherit",
    shell: true,
  });

  if (result.status !== 0) {
    console.error("Failed to install Node modules.");
    process.exit(result.status || 1);
  }
}

function installModules() {
  console.log("Installing Node modules...");
  ensurePackageJson();

  if (fs.existsSync(path.join(__dirname, "node_modules")) && !nativeBindingReady()) {
    console.log("Windows screenshot support is missing. Reinstalling Node modules...");
    clearInstalledModules();
  }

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
  ensureLockSupportFiles();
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
const lock = require("./src/lock");

const user32 = koffi.load("user32.dll");

try {
  const setProcessDPIAware = user32.func("bool __stdcall SetProcessDPIAware()");
  setProcessDPIAware();
} catch {
  // Older Windows builds can skip DPI awareness.
}

const setCursorPos = user32.func("bool __stdcall SetCursorPos(int X, int Y)");
const getSystemMetrics = user32.func("int __stdcall GetSystemMetrics(int nIndex)");
const mouseEvent = user32.func(
  "void __stdcall mouse_event(uint dwFlags, uint dx, uint dy, int dwData, uintptr dwExtraInfo)"
);
const keybdEvent = user32.func(
  "void __stdcall keybd_event(uint8 bVk, uint8 bScan, uint dwFlags, uintptr dwExtraInfo)"
);

const INPUT_MOUSE = 0;
const MOUSEINPUT = koffi.struct("MOUSEINPUT", {
  dx: "long",
  dy: "long",
  mouseData: "uint32",
  dwFlags: "uint32",
  time: "uint32",
  dwExtraInfo: "uintptr",
});
const INPUT = koffi.struct("INPUT", {
  type: "uint32",
  pad: "uint32",
  mi: MOUSEINPUT,
});
const sendInput = user32.func("uint __stdcall SendInput(uint cInputs, INPUT *pInputs, int cbSize)");
const INPUT_SIZE = koffi.sizeof(INPUT);
const POINT = koffi.struct("POINT", {
  x: "long",
  y: "long",
});
const CURSORINFO = koffi.struct("CURSORINFO", {
  cbSize: "uint32",
  flags: "uint32",
  hCursor: "void *",
  ptScreenPos: POINT,
});
const ICONINFO = koffi.struct("ICONINFO", {
  fIcon: "int",
  xHotspot: "uint32",
  yHotspot: "uint32",
  hbmMask: "void *",
  hbmColor: "void *",
});
const getCursorInfo = user32.func("bool __stdcall GetCursorInfo(_Inout_ CURSORINFO *pci)");
const getIconInfo = user32.func("bool __stdcall GetIconInfo(void *hIcon, _Out_ ICONINFO *piconinfo)");
const drawIconEx = user32.func(
  "bool __stdcall DrawIconEx(void *hdc, int xLeft, int yTop, void *hIcon, int cxWidth, int cyWidth, uint istepIfAniCur, void *hbrFlickerFreeDraw, uint diFlags)"
);
const getDC = user32.func("void * __stdcall GetDC(void *hWnd)");
const releaseDC = user32.func("int __stdcall ReleaseDC(void *hWnd, void *hDC)");
const gdi32 = koffi.load("gdi32.dll");
const createCompatibleDC = gdi32.func("void * __stdcall CreateCompatibleDC(void *hdc)");
const createDIBSection = gdi32.func(
  "void * __stdcall CreateDIBSection(void *hdc, const void *pbmi, uint usage, _Out_ void **ppvBits, void *hSection, uint offset)"
);
const selectObject = gdi32.func("void * __stdcall SelectObject(void *hdc, void *h)");
const deleteObject = gdi32.func("bool __stdcall DeleteObject(void *ho)");
const deleteDC = gdi32.func("bool __stdcall DeleteDC(void *hdc)");
const getDIBits = gdi32.func(
  "int __stdcall GetDIBits(void *hdc, void *hbm, uint start, uint cLines, void *lpvBits, void *lpbmi, uint usage)"
);
const bitBlt = gdi32.func(
  "bool __stdcall BitBlt(void *hdcDest, int xDest, int yDest, int w, int h, void *hdcSrc, int xSrc, int ySrc, uint rop)"
);
const SRCCOPY = 0x00cc0020;
const windowFromPoint = user32.func("void * __stdcall WindowFromPoint(POINT point)");
const getAncestor = user32.func("void * __stdcall GetAncestor(void *hwnd, uint gaFlags)");
const setForegroundWindow = user32.func("bool __stdcall SetForegroundWindow(void *hwnd)");
const GA_ROOT = 2;

const MOUSEEVENTF_MOVE = 0x0001;
const MOUSEEVENTF_LEFTDOWN = 0x0002;
const MOUSEEVENTF_LEFTUP = 0x0004;
const MOUSEEVENTF_RIGHTDOWN = 0x0008;
const MOUSEEVENTF_RIGHTUP = 0x0010;
const MOUSEEVENTF_MIDDLEDOWN = 0x0020;
const MOUSEEVENTF_MIDDLEUP = 0x0040;
const MOUSEEVENTF_WHEEL = 0x0800;
const MOUSEEVENTF_VIRTUALDESK = 0x4000;
const MOUSEEVENTF_ABSOLUTE = 0x8000;
const KEYEVENTF_KEYUP = 0x0002;
const WHEEL_DELTA = 120;
const SM_XVIRTUALSCREEN = 76;
const SM_YVIRTUALSCREEN = 77;
const SM_CXVIRTUALSCREEN = 78;
const SM_CYVIRTUALSCREEN = 79;
const ALL_DISPLAYS_ID = -1;

const BUTTON_FLAGS = {
  0: { down: MOUSEEVENTF_LEFTDOWN, up: MOUSEEVENTF_LEFTUP },
  1: { down: MOUSEEVENTF_MIDDLEDOWN, up: MOUSEEVENTF_MIDDLEUP },
  2: { down: MOUSEEVENTF_RIGHTDOWN, up: MOUSEEVENTF_RIGHTUP },
};

const CODE_TO_VK = {
  Backspace: 0x08,
  Tab: 0x09,
  Enter: 0x0d,
  ShiftLeft: 0x10,
  ShiftRight: 0x10,
  ControlLeft: 0x11,
  ControlRight: 0x11,
  AltLeft: 0x12,
  AltRight: 0x12,
  Pause: 0x13,
  CapsLock: 0x14,
  Escape: 0x1b,
  Space: 0x20,
  PageUp: 0x21,
  PageDown: 0x22,
  End: 0x23,
  Home: 0x24,
  ArrowLeft: 0x25,
  ArrowUp: 0x26,
  ArrowRight: 0x27,
  ArrowDown: 0x28,
  PrintScreen: 0x2c,
  Insert: 0x2d,
  Delete: 0x2e,
  MetaLeft: 0x5b,
  MetaRight: 0x5c,
  ContextMenu: 0x5d,
  NumLock: 0x90,
  ScrollLock: 0x91,
  Semicolon: 0xba,
  Equal: 0xbb,
  Comma: 0xbc,
  Minus: 0xbd,
  Period: 0xbe,
  Slash: 0xbf,
  Backquote: 0xc0,
  BracketLeft: 0xdb,
  Backslash: 0xdc,
  BracketRight: 0xdd,
  Quote: 0xde,
  NumpadMultiply: 0x6a,
  NumpadAdd: 0x6b,
  NumpadSubtract: 0x6d,
  NumpadDecimal: 0x6e,
  NumpadDivide: 0x6f,
  NumpadEnter: 0x0d,
};

for (let i = 0; i <= 9; i += 1) {
  CODE_TO_VK[`Digit${i}`] = 0x30 + i;
  CODE_TO_VK[`Numpad${i}`] = 0x60 + i;
}

for (let i = 0; i < 26; i += 1) {
  CODE_TO_VK[`Key${String.fromCharCode(65 + i)}`] = 0x41 + i;
}

for (let i = 1; i <= 12; i += 1) {
  CODE_TO_VK[`F${i}`] = 0x6f + i;
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function toAbsolutePoint(screenX, screenY) {
  const originX = getSystemMetrics(SM_XVIRTUALSCREEN);
  const originY = getSystemMetrics(SM_YVIRTUALSCREEN);
  const width = Math.max(getSystemMetrics(SM_CXVIRTUALSCREEN) - 1, 1);
  const height = Math.max(getSystemMetrics(SM_CYVIRTUALSCREEN) - 1, 1);
  return {
    x: Math.round(((screenX - originX) * 65535) / width),
    y: Math.round(((screenY - originY) * 65535) / height),
  };
}

function sendMouseInput(flags, dx, dy, data = 0) {
  const sent = sendInput(
    1,
    {
      type: INPUT_MOUSE,
      pad: 0,
      mi: {
        dx,
        dy,
        mouseData: data >>> 0,
        dwFlags: flags,
        time: 0,
        dwExtraInfo: 0,
      },
    },
    INPUT_SIZE
  );

  if (!sent) {
    mouseEvent(flags, dx, dy, data, 0);
  }
}

let lastMousePoint = null;

function moveMouse(screenX, screenY) {
  const x = Math.round(screenX);
  const y = Math.round(screenY);
  const absolute = toAbsolutePoint(x, y);

  if (lastMousePoint) {
    const dx = x - lastMousePoint.x;
    const dy = y - lastMousePoint.y;
    if (dx !== 0 || dy !== 0) {
      sendMouseInput(MOUSEEVENTF_MOVE, dx, dy, 0);
    }
  }

  sendMouseInput(
    MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK,
    absolute.x,
    absolute.y,
    0
  );
  setCursorPos(x, y);
  lastMousePoint = { x, y };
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

function focusWindowAt(screenX, screenY) {
  const hwnd = windowFromPoint({ x: Math.round(screenX), y: Math.round(screenY) });
  if (!hwnd) {
    return;
  }
  const root = getAncestor(hwnd, GA_ROOT) || hwnd;
  setForegroundWindow(root);
}

function handleMouse(event, monitor) {
  const point = screenPoint(event, monitor);
  moveMouse(point.x, point.y);

  if (event.action === "move") {
    return;
  }

  if (event.action === "down" || event.action === "up") {
    const flags = BUTTON_FLAGS[event.button];
    if (!flags) {
      return;
    }
    if (event.action === "down") {
      focusWindowAt(point.x, point.y);
    }
    sendMouseInput(event.action === "down" ? flags.down : flags.up, 0, 0, 0);
    return;
  }

  if (event.action === "wheel") {
    const direction = Number(event.deltaY) > 0 ? -1 : 1;
    sendMouseInput(MOUSEEVENTF_WHEEL, 0, 0, direction * WHEEL_DELTA);
  }
}

function handleKey(event) {
  const vk = CODE_TO_VK[event.code];
  if (!vk) {
    return;
  }

  const flags = event.action === "up" ? KEYEVENTF_KEYUP : 0;
  keybdEvent(vk, 0, flags, 0);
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

function bgraToRgba(pixels) {
  for (let i = 0; i < pixels.length; i += 4) {
    const blue = pixels[i];
    pixels[i] = pixels[i + 2];
    pixels[i + 2] = blue;
  }
  return pixels;
}

function readRemoteCursor() {
  const info = {
    cbSize: koffi.sizeof(CURSORINFO),
    flags: 0,
    hCursor: null,
    ptScreenPos: { x: 0, y: 0 },
  };
  if (!getCursorInfo(info) || (info.flags & 1) === 0 || !info.hCursor) {
    return null;
  }

  const icon = {
    fIcon: 0,
    xHotspot: 0,
    yHotspot: 0,
    hbmMask: null,
    hbmColor: null,
  };
  getIconInfo(info.hCursor, icon);

  const width = getSystemMetrics(13) || 32;
  const height = getSystemMetrics(14) || 32;
  const header = Buffer.alloc(40);
  header.writeUInt32LE(40, 0);
  header.writeInt32LE(width, 4);
  header.writeInt32LE(-height, 8);
  header.writeUInt16LE(1, 12);
  header.writeUInt16LE(32, 14);

  const screen = getDC(null);
  const mem = createCompatibleDC(screen);
  const bitsOut = [null];
  const dib = createDIBSection(screen, header, 0, bitsOut, null, 0);
  if (!screen || !mem || !dib) {
    if (dib) deleteObject(dib);
    if (mem) deleteDC(mem);
    if (screen) releaseDC(null, screen);
    if (icon.hbmMask) deleteObject(icon.hbmMask);
    if (icon.hbmColor) deleteObject(icon.hbmColor);
    return null;
  }

  const previous = selectObject(mem, dib);
  drawIconEx(mem, 0, 0, info.hCursor, width, height, 0, null, 3);
  const pixels = Buffer.alloc(width * height * 4);
  getDIBits(mem, dib, 0, height, pixels, header, 0);
  selectObject(mem, previous);
  deleteObject(dib);
  deleteDC(mem);
  releaseDC(null, screen);
  if (icon.hbmMask) deleteObject(icon.hbmMask);
  if (icon.hbmColor) deleteObject(icon.hbmColor);

  return {
    pixels: bgraToRgba(pixels),
    width,
    height,
    x: info.ptScreenPos.x,
    y: info.ptScreenPos.y,
    hotspotX: icon.xHotspot || 0,
    hotspotY: icon.yHotspot || 0,
  };
}

async function withRemoteCursor(jpeg, origin) {
  try {
    const cursor = readRemoteCursor();
    if (!cursor) {
      return jpeg;
    }

    const image = sharp(jpeg);
    const meta = await image.metadata();
    const scaleX = meta.width / Math.max(origin.width, 1);
    const scaleY = meta.height / Math.max(origin.height, 1);
    let left = Math.round((cursor.x - origin.x) * scaleX - cursor.hotspotX * scaleX);
    let top = Math.round((cursor.y - origin.y) * scaleY - cursor.hotspotY * scaleY);
    let cursorImage = sharp(cursor.pixels, {
      raw: { width: cursor.width, height: cursor.height, channels: 4 },
    });

    const drawWidth = Math.max(1, Math.round(cursor.width * scaleX));
    const drawHeight = Math.max(1, Math.round(cursor.height * scaleY));
    if (drawWidth !== cursor.width || drawHeight !== cursor.height) {
      cursorImage = cursorImage.resize(drawWidth, drawHeight);
    }

    let input = await cursorImage.png().toBuffer();
    if (left < 0 || top < 0 || left + drawWidth > meta.width || top + drawHeight > meta.height) {
      const cropLeft = Math.max(0, -left);
      const cropTop = Math.max(0, -top);
      const cropWidth = Math.min(drawWidth - cropLeft, meta.width - Math.max(left, 0));
      const cropHeight = Math.min(drawHeight - cropTop, meta.height - Math.max(top, 0));
      if (cropWidth <= 0 || cropHeight <= 0) {
        return jpeg;
      }
      input = await sharp(input)
        .extract({ left: cropLeft, top: cropTop, width: cropWidth, height: cropHeight })
        .png()
        .toBuffer();
      left = Math.max(left, 0);
      top = Math.max(top, 0);
    }

    return image.composite([{ input, left, top }]).jpeg({ quality: JPEG_QUALITY, mozjpeg: false }).toBuffer();
  } catch {
    return jpeg;
  }
}

function isInvalidHandleError(error) {
  const message = String(error && error.message ? error.message : error);
  return /handle is invalid|0x80070006/i.test(message);
}

async function captureMonitorImage(monitor) {
  try {
    return await monitor.captureImage();
  } catch (error) {
    if (!isInvalidHandleError(error)) {
      throw error;
    }
    let monitorId = null;
    try {
      monitorId = monitor.id();
    } catch {
      monitorId = null;
    }
    const refreshed = getMonitorById(monitorId);
    return refreshed.captureImage();
  }
}

async function captureScreenRect(x, y, width, height) {
  const safeWidth = Math.max(1, width);
  const safeHeight = Math.max(1, height);
  const header = Buffer.alloc(40);
  header.writeUInt32LE(40, 0);
  header.writeInt32LE(safeWidth, 4);
  header.writeInt32LE(-safeHeight, 8);
  header.writeUInt16LE(1, 12);
  header.writeUInt16LE(32, 14);

  const screen = getDC(null);
  const mem = createCompatibleDC(screen);
  const bitsOut = [null];
  const dib = createDIBSection(screen, header, 0, bitsOut, null, 0);
  if (!screen || !mem || !dib) {
    if (dib) deleteObject(dib);
    if (mem) deleteDC(mem);
    if (screen) releaseDC(null, screen);
    throw new Error("The desktop capture handle is invalid.");
  }

  const previous = selectObject(mem, dib);
  const copied = bitBlt(mem, 0, 0, safeWidth, safeHeight, screen, x, y, SRCCOPY);
  const pixels = Buffer.alloc(safeWidth * safeHeight * 4);
  getDIBits(mem, dib, 0, safeHeight, pixels, header, 0);
  selectObject(mem, previous);
  deleteObject(dib);
  deleteDC(mem);
  releaseDC(null, screen);

  if (!copied) {
    throw new Error("The desktop capture handle is invalid.");
  }

  return sharp(bgraToRgba(pixels), {
    raw: { width: safeWidth, height: safeHeight, channels: 4 },
  })
    .jpeg({ quality: JPEG_QUALITY, mozjpeg: false })
    .toBuffer();
}

async function captureSingleMonitorGdi(monitorId) {
  const described = describeMonitor(getMonitorById(monitorId));
  const jpeg = await captureScreenRect(described.x, described.y, described.width, described.height);
  const withCursor = await withRemoteCursor(jpeg, described);
  return {
    jpeg: withCursor,
    monitor: described,
  };
}

async function captureAllDisplaysGdi() {
  const layout = describeAllDisplays();
  const jpeg = await captureScreenRect(layout.x, layout.y, layout.width, layout.height);
  const withCursor = await withRemoteCursor(jpeg, layout);
  return {
    jpeg: withCursor,
    monitor: layout,
  };
}

async function captureSingleMonitor(monitorId) {
  const monitor = getMonitorById(monitorId);
  const image = await captureMonitorImage(monitor);
  const jpeg = await image.toJpeg();
  const described = describeMonitor(monitor);
  const withCursor = await withRemoteCursor(jpeg, described);
  const compressed = await sharp(withCursor)
    .jpeg({ quality: JPEG_QUALITY, mozjpeg: false })
    .toBuffer();

  return {
    jpeg: compressed,
    monitor: described,
  };
}

async function captureAllDisplays() {
  const layout = describeAllDisplays();
  const monitors = monitorList();
  const shots = [];
  for (const monitor of monitors) {
    const image = await captureMonitorImage(monitor);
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

async function captureWithHelper(monitorId) {
  const frame = await lock.captureDesktop();
  if (!frame || !frame.jpeg) {
    return null;
  }

  const virtualMonitor = {
    id: ALL_DISPLAYS_ID,
    name: "All displays",
    x: frame.x,
    y: frame.y,
    width: frame.width,
    height: frame.height,
    scaleFactor: 1,
    primary: false,
  };

  let monitors = [];
  try {
    monitors = monitorList();
  } catch {
    monitors = [];
  }

  if (Number(monitorId) === ALL_DISPLAYS_ID || monitors.length <= 1) {
    return { jpeg: frame.jpeg, monitor: virtualMonitor, locked: frame.locked };
  }

  const monitor = describeMonitor(getMonitorById(monitorId));
  const left = Math.max(0, monitor.x - frame.x);
  const top = Math.max(0, monitor.y - frame.y);
  const jpeg = await sharp(frame.jpeg)
    .extract({
      left,
      top,
      width: Math.min(monitor.width, frame.width - left),
      height: Math.min(monitor.height, frame.height - top),
    })
    .jpeg({ quality: JPEG_QUALITY, mozjpeg: false })
    .toBuffer();

  return { jpeg, monitor, locked: frame.locked };
}

async function captureMonitor(monitorId) {
  const status = await lock.getStatus();
  if (status.locked) {
    try {
      const helperFrame = await captureWithHelper(monitorId);
      if (helperFrame) {
        return helperFrame;
      }
    } catch {
      // Fall through to a normal capture when the helper cannot see this session.
    }
  }

  const allDisplays = Number(monitorId) === ALL_DISPLAYS_ID && monitorList().length > 1;
  try {
    if (allDisplays) {
      return captureAllDisplays();
    }
    return captureSingleMonitor(monitorId);
  } catch (error) {
    try {
      if (allDisplays) {
        return captureAllDisplaysGdi();
      }
      return captureSingleMonitorGdi(monitorId);
    } catch (fallbackError) {
      if (status.locked) {
        throw new Error("The PC is locked and the lock-screen helper is not available.");
      }
      throw fallbackError.message ? fallbackError : error;
    }
  }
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
            const status = await lock.getStatus();
            sendJson(socket, {
              type: "lock",
              locked: Boolean(status.locked || frame.locked),
              helper: Boolean(status.helper),
            });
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

  lock.getStatus().then((status) => {
    sendJson(socket, {
      type: "ready",
      monitors: listMonitors(),
      monitor,
      locked: Boolean(status.locked),
      helper: Boolean(status.helper),
    });
  }).catch(() => {
    sendJson(socket, {
      type: "ready",
      monitors: listMonitors(),
      monitor,
      locked: false,
      helper: false,
    });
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
    const point = screenPoint(message, monitor);
    lock.getStatus().then((status) => {
      if (status.locked) {
        return lock.sendMouse(message, point);
      }
      handleMouse(message, monitor);
      return true;
    }).catch(() => handleMouse(message, monitor));
    return;
  }

  if (message.type === "key") {
    if (!keyboardEnabled) {
      return;
    }
    const vk = CODE_TO_VK[message.code];
    lock.getStatus().then((status) => {
      if (status.locked && vk) {
        return lock.sendKey(vk, message.action);
      }
      handleKey(message);
      return true;
    }).catch(() => handleKey(message));
    return;
  }

  if (message.type === "sas") {
    lock.sendSas().catch(() => {});
    return;
  }

  if (message.type === "unlock") {
    lock.unlock(message.password).catch(() => {});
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

lock.ensureHelper().catch(() => {});
connectHub();

console.log("");
console.log("Remote Control Agent");
console.log("--------------------");
console.log("Session: " + agentName);
console.log("Hub: " + HUB_URL);
console.log("Open the session site, then click this PC.");
console.log("Keep this window open. Close it to stop sharing.");
console.log("To unlock this PC from the viewer while it is locked, run this once as Administrator.");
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

