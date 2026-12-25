"""Windows remote-control agent. Same Hub protocol as remote.js."""

from __future__ import annotations

import asyncio
import ctypes
import io
import json
import os
import socket
import struct
import subprocess
import sys
import time
import zlib
from ctypes import wintypes
from pathlib import Path

ROOT = Path(__file__).resolve().parent
PIN = "1231116"
HUB_URL = str(os.environ.get("HUB_URL") or "https://nexawhq.com").rstrip("/")
FRAME_INTERVAL_S = 0.01
JPEG_QUALITY = 52
ALL_DISPLAYS_ID = -1
PIPE_NAME = r"\\.\pipe\RemoteControlLockHelper"
HELPER_CS = ROOT / "LockHelper.cs"
HELPER_EXE = ROOT / "LockHelper.exe"
SERVICE_NAME = "RemoteControlLock"

user32 = ctypes.WinDLL("user32", use_last_error=True)
gdi32 = ctypes.WinDLL("gdi32", use_last_error=True)
kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)

SM_XVIRTUALSCREEN = 76
SM_YVIRTUALSCREEN = 77
SM_CXVIRTUALSCREEN = 78
SM_CYVIRTUALSCREEN = 79
SM_CXCURSOR = 13
SM_CYCURSOR = 14
SRCCOPY = 0x00CC0020
MOUSEEVENTF_MOVE = 0x0001
MOUSEEVENTF_LEFTDOWN = 0x0002
MOUSEEVENTF_LEFTUP = 0x0004
MOUSEEVENTF_RIGHTDOWN = 0x0008
MOUSEEVENTF_RIGHTUP = 0x0010
MOUSEEVENTF_MIDDLEDOWN = 0x0020
MOUSEEVENTF_MIDDLEUP = 0x0040
MOUSEEVENTF_WHEEL = 0x0800
MOUSEEVENTF_VIRTUALDESK = 0x4000
MOUSEEVENTF_ABSOLUTE = 0x8000
KEYEVENTF_KEYUP = 0x0002
WHEEL_DELTA = 120
GA_ROOT = 2
INPUT_MOUSE = 0
MONITORINFOF_PRIMARY = 1

BUTTON_FLAGS = {
    0: (MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP),
    1: (MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP),
    2: (MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP),
}

CODE_TO_VK = {
    "Backspace": 0x08,
    "Tab": 0x09,
    "Enter": 0x0D,
    "ShiftLeft": 0x10,
    "ShiftRight": 0x10,
    "ControlLeft": 0x11,
    "ControlRight": 0x11,
    "AltLeft": 0x12,
    "AltRight": 0x12,
    "Pause": 0x13,
    "CapsLock": 0x14,
    "Escape": 0x1B,
    "Space": 0x20,
    "PageUp": 0x21,
    "PageDown": 0x22,
    "End": 0x23,
    "Home": 0x24,
    "ArrowLeft": 0x25,
    "ArrowUp": 0x26,
    "ArrowRight": 0x27,
    "ArrowDown": 0x28,
    "PrintScreen": 0x2C,
    "Insert": 0x2D,
    "Delete": 0x2E,
    "MetaLeft": 0x5B,
    "MetaRight": 0x5C,
    "ContextMenu": 0x5D,
    "NumLock": 0x90,
    "ScrollLock": 0x91,
    "Semicolon": 0xBA,
    "Equal": 0xBB,
    "Comma": 0xBC,
    "Minus": 0xBD,
    "Period": 0xBE,
    "Slash": 0xBF,
    "Backquote": 0xC0,
    "BracketLeft": 0xDB,
    "Backslash": 0xDC,
    "BracketRight": 0xDD,
    "Quote": 0xDE,
    "NumpadMultiply": 0x6A,
    "NumpadAdd": 0x6B,
    "NumpadSubtract": 0x6D,
    "NumpadDecimal": 0x6E,
    "NumpadDivide": 0x6F,
    "NumpadEnter": 0x0D,
}
for i in range(10):
    CODE_TO_VK[f"Digit{i}"] = 0x30 + i
    CODE_TO_VK[f"Numpad{i}"] = 0x60 + i
for i in range(26):
    CODE_TO_VK[f"Key{chr(65 + i)}"] = 0x41 + i
for i in range(1, 13):
    CODE_TO_VK[f"F{i}"] = 0x6F + i


class POINT(ctypes.Structure):
    _fields_ = [("x", wintypes.LONG), ("y", wintypes.LONG)]


class RECT(ctypes.Structure):
    _fields_ = [
        ("left", wintypes.LONG),
        ("top", wintypes.LONG),
        ("right", wintypes.LONG),
        ("bottom", wintypes.LONG),
    ]


class MONITORINFOEXW(ctypes.Structure):
    _fields_ = [
        ("cbSize", wintypes.DWORD),
        ("rcMonitor", RECT),
        ("rcWork", RECT),
        ("dwFlags", wintypes.DWORD),
        ("szDevice", wintypes.WCHAR * 32),
    ]


class CURSORINFO(ctypes.Structure):
    _fields_ = [
        ("cbSize", wintypes.DWORD),
        ("flags", wintypes.DWORD),
        ("hCursor", wintypes.HANDLE),
        ("ptScreenPos", POINT),
    ]


class ICONINFO(ctypes.Structure):
    _fields_ = [
        ("fIcon", wintypes.BOOL),
        ("xHotspot", wintypes.DWORD),
        ("yHotspot", wintypes.DWORD),
        ("hbmMask", wintypes.HBITMAP),
        ("hbmColor", wintypes.HBITMAP),
    ]


class BITMAPINFOHEADER(ctypes.Structure):
    _fields_ = [
        ("biSize", wintypes.DWORD),
        ("biWidth", wintypes.LONG),
        ("biHeight", wintypes.LONG),
        ("biPlanes", wintypes.WORD),
        ("biBitCount", wintypes.WORD),
        ("biCompression", wintypes.DWORD),
        ("biSizeImage", wintypes.DWORD),
        ("biXPelsPerMeter", wintypes.LONG),
        ("biYPelsPerMeter", wintypes.LONG),
        ("biClrUsed", wintypes.DWORD),
        ("biClrImportant", wintypes.DWORD),
    ]


class MOUSEINPUT(ctypes.Structure):
    _fields_ = [
        ("dx", wintypes.LONG),
        ("dy", wintypes.LONG),
        ("mouseData", wintypes.DWORD),
        ("dwFlags", wintypes.DWORD),
        ("time", wintypes.DWORD),
        ("dwExtraInfo", ctypes.c_size_t),
    ]


class INPUTUNION(ctypes.Union):
    _fields_ = [("mi", MOUSEINPUT)]


class INPUT(ctypes.Structure):
    _fields_ = [("type", wintypes.DWORD), ("union", INPUTUNION)]


user32.SetProcessDPIAware.restype = wintypes.BOOL
user32.GetSystemMetrics.argtypes = [ctypes.c_int]
user32.GetSystemMetrics.restype = ctypes.c_int
user32.SetCursorPos.argtypes = [ctypes.c_int, ctypes.c_int]
user32.GetCursorInfo.argtypes = [ctypes.POINTER(CURSORINFO)]
user32.GetIconInfo.argtypes = [wintypes.HANDLE, ctypes.POINTER(ICONINFO)]
user32.DrawIconEx.argtypes = [
    wintypes.HDC,
    ctypes.c_int,
    ctypes.c_int,
    wintypes.HANDLE,
    ctypes.c_int,
    ctypes.c_int,
    wintypes.UINT,
    wintypes.HBRUSH,
    wintypes.UINT,
]
user32.GetDC.argtypes = [wintypes.HWND]
user32.GetDC.restype = wintypes.HDC
user32.ReleaseDC.argtypes = [wintypes.HWND, wintypes.HDC]
user32.WindowFromPoint.argtypes = [POINT]
user32.WindowFromPoint.restype = wintypes.HWND
user32.GetAncestor.argtypes = [wintypes.HWND, wintypes.UINT]
user32.GetAncestor.restype = wintypes.HWND
user32.SetForegroundWindow.argtypes = [wintypes.HWND]
user32.SendInput.argtypes = [wintypes.UINT, ctypes.POINTER(INPUT), ctypes.c_int]
user32.mouse_event.argtypes = [
    wintypes.DWORD,
    wintypes.DWORD,
    wintypes.DWORD,
    wintypes.DWORD,
    ctypes.c_size_t,
]
user32.keybd_event.argtypes = [wintypes.BYTE, wintypes.BYTE, wintypes.DWORD, ctypes.c_size_t]
user32.OpenInputDesktop.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
user32.OpenInputDesktop.restype = wintypes.HANDLE
user32.CloseDesktop.argtypes = [wintypes.HANDLE]
user32.GetUserObjectInformationW.argtypes = [
    wintypes.HANDLE,
    ctypes.c_int,
    wintypes.LPVOID,
    wintypes.DWORD,
    ctypes.POINTER(wintypes.DWORD),
]
gdi32.CreateCompatibleDC.argtypes = [wintypes.HDC]
gdi32.CreateCompatibleDC.restype = wintypes.HDC
gdi32.CreateDIBSection.argtypes = [
    wintypes.HDC,
    ctypes.c_void_p,
    wintypes.UINT,
    ctypes.POINTER(ctypes.c_void_p),
    wintypes.HANDLE,
    wintypes.DWORD,
]
gdi32.CreateDIBSection.restype = wintypes.HBITMAP
gdi32.SelectObject.argtypes = [wintypes.HDC, wintypes.HGDIOBJ]
gdi32.SelectObject.restype = wintypes.HGDIOBJ
gdi32.DeleteObject.argtypes = [wintypes.HGDIOBJ]
gdi32.DeleteDC.argtypes = [wintypes.HDC]
gdi32.BitBlt.argtypes = [
    wintypes.HDC,
    ctypes.c_int,
    ctypes.c_int,
    ctypes.c_int,
    ctypes.c_int,
    wintypes.HDC,
    ctypes.c_int,
    ctypes.c_int,
    wintypes.DWORD,
]
gdi32.GetDIBits.argtypes = [
    wintypes.HDC,
    wintypes.HBITMAP,
    wintypes.UINT,
    wintypes.UINT,
    ctypes.c_void_p,
    ctypes.c_void_p,
    wintypes.UINT,
]

MonitorEnumProc = ctypes.WINFUNCTYPE(
    wintypes.BOOL, wintypes.HMONITOR, wintypes.HDC, ctypes.POINTER(RECT), wintypes.LPARAM
)
user32.EnumDisplayMonitors.argtypes = [
    wintypes.HDC,
    ctypes.c_void_p,
    MonitorEnumProc,
    wintypes.LPARAM,
]
user32.GetMonitorInfoW.argtypes = [wintypes.HMONITOR, ctypes.POINTER(MONITORINFOEXW)]


def clamp(value, minimum, maximum):
    return max(minimum, min(maximum, value))


def virtual_screen():
    return {
        "x": user32.GetSystemMetrics(SM_XVIRTUALSCREEN),
        "y": user32.GetSystemMetrics(SM_YVIRTUALSCREEN),
        "width": max(user32.GetSystemMetrics(SM_CXVIRTUALSCREEN), 1),
        "height": max(user32.GetSystemMetrics(SM_CYVIRTUALSCREEN), 1),
    }


def list_raw_monitors():
    found = []

    def callback(hmonitor, _hdc, _rect, _data):
        info = MONITORINFOEXW()
        info.cbSize = ctypes.sizeof(MONITORINFOEXW)
        if user32.GetMonitorInfoW(hmonitor, ctypes.byref(info)):
            found.append(
                {
                    "id": zlib.crc32(info.szDevice.encode("utf-16le")) & 0x7FFFFFFF or (len(found) + 1),
                    "name": info.szDevice,
                    "x": info.rcMonitor.left,
                    "y": info.rcMonitor.top,
                    "width": max(info.rcMonitor.right - info.rcMonitor.left, 1),
                    "height": max(info.rcMonitor.bottom - info.rcMonitor.top, 1),
                    "scaleFactor": 1,
                    "primary": bool(info.dwFlags & MONITORINFOF_PRIMARY),
                }
            )
        return True

    user32.EnumDisplayMonitors(None, None, MonitorEnumProc(callback), 0)
    if not found:
        screen = virtual_screen()
        found.append(
            {
                "id": 1,
                "name": "Display 1",
                "x": screen["x"],
                "y": screen["y"],
                "width": screen["width"],
                "height": screen["height"],
                "scaleFactor": 1,
                "primary": True,
            }
        )
    return found


def describe_all_displays():
    monitors = list_raw_monitors()
    min_x = min(item["x"] for item in monitors)
    min_y = min(item["y"] for item in monitors)
    parts = []
    for monitor in monitors:
        parts.append(
            {
                "id": monitor["id"],
                "screenX": monitor["x"],
                "screenY": monitor["y"],
                "scale": 1,
                "left": monitor["x"] - min_x,
                "top": monitor["y"] - min_y,
                "width": monitor["width"],
                "height": monitor["height"],
            }
        )
    return {
        "id": ALL_DISPLAYS_ID,
        "name": "All displays",
        "x": min_x,
        "y": min_y,
        "width": max(part["left"] + part["width"] for part in parts),
        "height": max(part["top"] + part["height"] for part in parts),
        "scaleFactor": 1,
        "primary": False,
        "parts": parts,
    }


def list_monitors():
    monitors = []
    for index, monitor in enumerate(list_raw_monitors()):
        monitors.append(
            {
                "id": monitor["id"],
                "index": index,
                "name": f"Display {index + 1} (primary)" if monitor["primary"] else f"Display {index + 1}",
                "x": monitor["x"],
                "y": monitor["y"],
                "width": monitor["width"],
                "height": monitor["height"],
                "primary": monitor["primary"],
            }
        )
    if len(monitors) > 1:
        all_displays = describe_all_displays()
        monitors.insert(
            0,
            {
                "id": ALL_DISPLAYS_ID,
                "index": -1,
                "name": "All displays",
                "x": all_displays["x"],
                "y": all_displays["y"],
                "width": all_displays["width"],
                "height": all_displays["height"],
                "primary": False,
            },
        )
    return monitors


def get_monitor_by_id(monitor_id):
    monitors = list_raw_monitors()
    if monitor_id is not None:
        for monitor in monitors:
            if monitor["id"] == int(monitor_id):
                return monitor
    for monitor in monitors:
        if monitor["primary"]:
            return monitor
    return monitors[0]


def describe_current_monitor(monitor_id):
    if int(monitor_id if monitor_id is not None else 0) == ALL_DISPLAYS_ID and len(list_raw_monitors()) > 1:
        return describe_all_displays()
    return get_monitor_by_id(monitor_id)


def default_monitor_id():
    if len(list_raw_monitors()) > 1:
        return ALL_DISPLAYS_ID
    return get_monitor_by_id(None)["id"]


def dib_header(width, height):
    header = BITMAPINFOHEADER()
    header.biSize = ctypes.sizeof(BITMAPINFOHEADER)
    header.biWidth = width
    header.biHeight = -height
    header.biPlanes = 1
    header.biBitCount = 32
    header.biCompression = 0
    return header


def capture_bgra(x, y, width, height):
    width = max(1, int(width))
    height = max(1, int(height))
    header = dib_header(width, height)
    screen = user32.GetDC(None)
    mem = gdi32.CreateCompatibleDC(screen)
    bits = ctypes.c_void_p()
    dib = gdi32.CreateDIBSection(screen, ctypes.byref(header), 0, ctypes.byref(bits), None, 0)
    if not screen or not mem or not dib or not bits.value:
        if dib:
            gdi32.DeleteObject(dib)
        if mem:
            gdi32.DeleteDC(mem)
        if screen:
            user32.ReleaseDC(None, screen)
        raise RuntimeError("The desktop capture handle is invalid.")
    previous = gdi32.SelectObject(mem, dib)
    copied = gdi32.BitBlt(mem, 0, 0, width, height, screen, int(x), int(y), SRCCOPY)
    buf = (ctypes.c_char * (width * height * 4)).from_address(bits.value)
    pixels = bytes(buf)
    gdi32.SelectObject(mem, previous)
    gdi32.DeleteObject(dib)
    gdi32.DeleteDC(mem)
    user32.ReleaseDC(None, screen)
    if not copied:
        raise RuntimeError("The desktop capture handle is invalid.")
    return pixels, width, height


def read_remote_cursor():
    info = CURSORINFO()
    info.cbSize = ctypes.sizeof(CURSORINFO)
    if not user32.GetCursorInfo(ctypes.byref(info)) or (info.flags & 1) == 0 or not info.hCursor:
        return None
    icon = ICONINFO()
    user32.GetIconInfo(info.hCursor, ctypes.byref(icon))
    width = user32.GetSystemMetrics(SM_CXCURSOR) or 32
    height = user32.GetSystemMetrics(SM_CYCURSOR) or 32
    try:
        pixels, _, _ = capture_cursor_bitmap(info.hCursor, width, height)
    finally:
        if icon.hbmMask:
            gdi32.DeleteObject(icon.hbmMask)
        if icon.hbmColor:
            gdi32.DeleteObject(icon.hbmColor)
    return {
        "pixels": pixels,
        "width": width,
        "height": height,
        "x": info.ptScreenPos.x,
        "y": info.ptScreenPos.y,
        "hotspotX": icon.xHotspot or 0,
        "hotspotY": icon.yHotspot or 0,
    }


def capture_cursor_bitmap(hcursor, width, height):
    header = dib_header(width, height)
    screen = user32.GetDC(None)
    mem = gdi32.CreateCompatibleDC(screen)
    bits = ctypes.c_void_p()
    dib = gdi32.CreateDIBSection(screen, ctypes.byref(header), 0, ctypes.byref(bits), None, 0)
    if not screen or not mem or not dib or not bits.value:
        if dib:
            gdi32.DeleteObject(dib)
        if mem:
            gdi32.DeleteDC(mem)
        if screen:
            user32.ReleaseDC(None, screen)
        raise RuntimeError("cursor dib failed")
    previous = gdi32.SelectObject(mem, dib)
    user32.DrawIconEx(mem, 0, 0, hcursor, width, height, 0, None, 3)
    buf = (ctypes.c_char * (width * height * 4)).from_address(bits.value)
    pixels = bytes(buf)
    gdi32.SelectObject(mem, previous)
    gdi32.DeleteObject(dib)
    gdi32.DeleteDC(mem)
    user32.ReleaseDC(None, screen)
    return pixels, width, height


def bgra_to_rgba_image(pixels, width, height):
    from PIL import Image

    image = Image.frombuffer("RGBA", (width, height), pixels, "raw", "BGRA", 0, 1)
    return image.copy()


def jpeg_bytes(image):
    output = io.BytesIO()
    image.convert("RGB").save(output, format="JPEG", quality=JPEG_QUALITY)
    return output.getvalue()


def with_remote_cursor(image, origin):
    from PIL import Image

    try:
        cursor = read_remote_cursor()
        if not cursor:
            return image
        cursor_image = bgra_to_rgba_image(cursor["pixels"], cursor["width"], cursor["height"])
        left = int(round(cursor["x"] - origin["x"] - cursor["hotspotX"]))
        top = int(round(cursor["y"] - origin["y"] - cursor["hotspotY"]))
        image = image.convert("RGBA")
        image.paste(cursor_image, (left, top), cursor_image)
        return image
    except Exception:
        return image


def capture_monitor(monitor_id):
    status = lock_status()
    if status["locked"]:
        helper_frame = capture_with_helper(monitor_id)
        if helper_frame:
            return helper_frame

    monitor = describe_current_monitor(monitor_id)
    pixels, width, height = capture_bgra(monitor["x"], monitor["y"], monitor["width"], monitor["height"])
    image = with_remote_cursor(bgra_to_rgba_image(pixels, width, height), monitor)
    return {"jpeg": jpeg_bytes(image), "monitor": monitor, "locked": False}


def to_absolute_point(screen_x, screen_y):
    origin_x = user32.GetSystemMetrics(SM_XVIRTUALSCREEN)
    origin_y = user32.GetSystemMetrics(SM_YVIRTUALSCREEN)
    width = max(user32.GetSystemMetrics(SM_CXVIRTUALSCREEN) - 1, 1)
    height = max(user32.GetSystemMetrics(SM_CYVIRTUALSCREEN) - 1, 1)
    return {
        "x": round(((screen_x - origin_x) * 65535) / width),
        "y": round(((screen_y - origin_y) * 65535) / height),
    }


last_mouse_point = None


def send_mouse_input(flags, dx, dy, data=0):
    inp = INPUT()
    inp.type = INPUT_MOUSE
    inp.union.mi.dx = int(dx)
    inp.union.mi.dy = int(dy)
    inp.union.mi.mouseData = data & 0xFFFFFFFF
    inp.union.mi.dwFlags = flags
    sent = user32.SendInput(1, ctypes.byref(inp), ctypes.sizeof(INPUT))
    if not sent:
        user32.mouse_event(flags, dx, dy, data, 0)


def move_mouse(screen_x, screen_y):
    global last_mouse_point
    x = int(round(screen_x))
    y = int(round(screen_y))
    absolute = to_absolute_point(x, y)
    if last_mouse_point:
        dx = x - last_mouse_point["x"]
        dy = y - last_mouse_point["y"]
        if dx or dy:
            send_mouse_input(MOUSEEVENTF_MOVE, dx, dy, 0)
    send_mouse_input(MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK, absolute["x"], absolute["y"], 0)
    user32.SetCursorPos(x, y)
    last_mouse_point = {"x": x, "y": y}


def screen_point(event, monitor):
    local_x = clamp(int(event.get("x") or 0), 0, max(monitor["width"] - 1, 0))
    local_y = clamp(int(event.get("y") or 0), 0, max(monitor["height"] - 1, 0))
    parts = monitor.get("parts") or []
    if parts:
        part = next(
            (
                item
                for item in parts
                if local_x >= item["left"]
                and local_x < item["left"] + item["width"]
                and local_y >= item["top"]
                and local_y < item["top"] + item["height"]
            ),
            parts[0],
        )
        scale = part.get("scale") or 1
        return {
            "x": part["screenX"] + (local_x - part["left"]) / scale,
            "y": part["screenY"] + (local_y - part["top"]) / scale,
        }
    return {"x": monitor["x"] + local_x, "y": monitor["y"] + local_y}


def focus_window_at(screen_x, screen_y):
    point = POINT(int(round(screen_x)), int(round(screen_y)))
    hwnd = user32.WindowFromPoint(point)
    if not hwnd:
        return
    root = user32.GetAncestor(hwnd, GA_ROOT) or hwnd
    user32.SetForegroundWindow(root)


def handle_mouse(event, monitor):
    point = screen_point(event, monitor)
    move_mouse(point["x"], point["y"])
    action = event.get("action")
    if action == "move":
        return
    if action in ("down", "up"):
        flags = BUTTON_FLAGS.get(int(event.get("button") or 0))
        if not flags:
            return
        if action == "down":
            focus_window_at(point["x"], point["y"])
        send_mouse_input(flags[0] if action == "down" else flags[1], 0, 0, 0)
        return
    if action == "wheel":
        direction = -1 if float(event.get("deltaY") or 0) > 0 else 1
        send_mouse_input(MOUSEEVENTF_WHEEL, 0, 0, direction * WHEEL_DELTA)


def handle_key(event):
    vk = CODE_TO_VK.get(event.get("code"))
    if not vk:
        return
    flags = KEYEVENTF_KEYUP if event.get("action") == "up" else 0
    user32.keybd_event(vk, 0, flags, 0)


def workstation_locked():
    desktop = user32.OpenInputDesktop(0, False, 0x0001)
    if not desktop:
        return False
    name = "Default"
    try:
        needed = wintypes.DWORD(0)
        buf = ctypes.create_unicode_buffer(128)
        if user32.GetUserObjectInformationW(desktop, 2, buf, ctypes.sizeof(buf), ctypes.byref(needed)):
            name = buf.value or "Default"
    finally:
        user32.CloseDesktop(desktop)
    return name.lower() != "default"


def csc_path():
    windir = os.environ.get("WINDIR") or r"C:\Windows"
    x64 = Path(windir) / "Microsoft.NET" / "Framework64" / "v4.0.30319" / "csc.exe"
    x86 = Path(windir) / "Microsoft.NET" / "Framework" / "v4.0.30319" / "csc.exe"
    if x64.exists():
        return str(x64)
    if x86.exists():
        return str(x86)
    return None


def compile_helper():
    if not HELPER_CS.exists():
        return False
    if HELPER_EXE.exists() and HELPER_EXE.stat().st_mtime >= HELPER_CS.stat().st_mtime:
        return True
    csc = csc_path()
    if not csc:
        return False
    result = subprocess.run(
        [csc, "/nologo", "/target:exe", f"/out:{HELPER_EXE}", "/r:System.ServiceProcess.dll", "/r:System.Drawing.dll", str(HELPER_CS)],
        cwd=str(ROOT),
        capture_output=True,
        text=True,
    )
    return result.returncode == 0 and HELPER_EXE.exists()


def start_user_helper():
    if not HELPER_EXE.exists():
        return
    subprocess.Popen(
        [str(HELPER_EXE), "--helper"],
        cwd=str(ROOT),
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        creationflags=0x00000008 | 0x08000000,
    )


def try_install_service():
    if not HELPER_EXE.exists():
        return False
    query = subprocess.run(["sc.exe", "query", SERVICE_NAME], capture_output=True, text=True)
    if query.returncode != 0:
        created = subprocess.run(
            ["sc.exe", "create", SERVICE_NAME, "binPath=", f'"{HELPER_EXE}" --service', "start=", "auto"],
            capture_output=True,
            text=True,
        )
        if created.returncode != 0:
            return False
    subprocess.run(["sc.exe", "start", SERVICE_NAME], capture_output=True, text=True)
    return True


def read_exact(handle, size):
    chunks = []
    remaining = size
    while remaining > 0:
        chunk = handle.read(remaining)
        if not chunk:
            raise RuntimeError("Lock helper pipe closed.")
        chunks.append(chunk)
        remaining -= len(chunk)
    return b"".join(chunks)


def helper_request(payload, with_binary=False):
    handle = open(PIPE_NAME, "r+b", buffering=0)
    try:
        data = json.dumps(payload).encode("utf-8")
        handle.write(struct.pack("<i", len(data)) + data)
        handle.flush()
        size = struct.unpack("<i", read_exact(handle, 4))[0]
        message = json.loads(read_exact(handle, size).decode("utf-8"))
        if not with_binary:
            return message
        jpeg_size = struct.unpack("<i", read_exact(handle, 4))[0]
        message["jpeg"] = read_exact(handle, jpeg_size)
        return message
    finally:
        handle.close()


last_status = {"locked": False, "desktop": "Default", "helper": False}
last_status_at = 0.0
last_ensure_at = 0.0


def helper_available():
    global last_status
    try:
        status = helper_request({"op": "status"})
        last_status = {
            "locked": bool(status.get("locked")) and workstation_locked(),
            "desktop": status.get("desktop") or "Default",
            "helper": True,
        }
        if not workstation_locked():
            last_status["locked"] = False
        return True
    except Exception:
        last_status = {"locked": workstation_locked(), "desktop": last_status.get("desktop") or "Default", "helper": False}
        return False


def ensure_helper():
    compile_helper()
    if helper_available():
        return last_status
    start_user_helper()
    time.sleep(0.4)
    if helper_available():
        return last_status
    try_install_service()
    time.sleep(0.8)
    helper_available()
    return last_status


def lock_status():
    global last_status_at, last_ensure_at
    now = time.time()
    if now - last_status_at < 0.4:
        return last_status
    if not helper_available() and now - last_ensure_at > 5:
        last_ensure_at = now
        ensure_helper()
    last_status_at = now
    locked = workstation_locked()
    last_status["locked"] = locked
    return last_status


def capture_with_helper(monitor_id):
    if not last_status.get("helper") and not helper_available():
        ensure_helper()
    if not last_status.get("helper"):
        return None
    frame = helper_request({"op": "capture"}, True)
    jpeg = frame.get("jpeg")
    if not jpeg:
        return None
    virtual_monitor = {
        "id": ALL_DISPLAYS_ID,
        "name": "All displays",
        "x": frame.get("x") or 0,
        "y": frame.get("y") or 0,
        "width": frame.get("width") or 1,
        "height": frame.get("height") or 1,
        "scaleFactor": 1,
        "primary": False,
    }
    monitors = list_raw_monitors()
    if int(monitor_id if monitor_id is not None else ALL_DISPLAYS_ID) == ALL_DISPLAYS_ID or len(monitors) <= 1:
        return {"jpeg": jpeg, "monitor": virtual_monitor, "locked": bool(frame.get("locked"))}

    from PIL import Image

    monitor = get_monitor_by_id(monitor_id)
    image = Image.open(io.BytesIO(jpeg))
    left = max(0, monitor["x"] - virtual_monitor["x"])
    top = max(0, monitor["y"] - virtual_monitor["y"])
    cropped = image.crop(
        (
            left,
            top,
            min(left + monitor["width"], image.width),
            min(top + monitor["height"], image.height),
        )
    )
    return {"jpeg": jpeg_bytes(cropped), "monitor": monitor, "locked": bool(frame.get("locked"))}


def helper_mouse(event, point):
    if not last_status.get("helper") and not helper_available():
        return False
    helper_request(
        {
            "op": "mouse",
            "action": event.get("action"),
            "x": round(point["x"]),
            "y": round(point["y"]),
            "button": int(event.get("button") or 0),
            "deltaY": int(event.get("deltaY") or 0),
        }
    )
    return True


def helper_key(vk, action):
    if not last_status.get("helper") and not helper_available():
        return False
    helper_request({"op": "key", "vk": vk, "action": action})
    return True


def helper_sas():
    if not last_status.get("helper") and not helper_available():
        return False
    helper_request({"op": "sas"})
    return True


def helper_unlock(password):
    if not last_status.get("helper") and not helper_available():
        return False
    helper_request({"op": "unlock", "password": str(password or "")})
    return True


def hub_ws_url():
    if HUB_URL.startswith("https://"):
        return "wss://" + HUB_URL[len("https://") :] + "/agent"
    if HUB_URL.startswith("http://"):
        return "ws://" + HUB_URL[len("http://") :] + "/agent"
    return HUB_URL.rstrip("/") + "/agent"


def session_id():
    path = ROOT / "session-id.txt"
    if path.exists():
        saved = path.read_text(encoding="utf-8").strip()
        if saved:
            return saved
    value = os.urandom(8).hex()
    path.write_text(value, encoding="utf-8")
    return value


class Agent:
    def __init__(self):
        self.ws = None
        self.streaming = False
        self.current_monitor_id = None
        self.current_monitor = None
        self.mouse_enabled = False
        self.keyboard_enabled = False
        self.capture_running = False
        self.last_capture_error_at = 0.0
        self.last_pong_at = 0.0
        self.agent_id = session_id()
        self.agent_name = socket.gethostname()
        self.stream_task = None
        self.ping_task = None

    async def send_json(self, payload):
        if self.ws:
            await self.ws.send(json.dumps(payload))

    async def send_ready(self):
        if self.current_monitor_id is None:
            self.current_monitor_id = default_monitor_id()
        monitor = describe_current_monitor(self.current_monitor_id)
        self.current_monitor = monitor
        self.current_monitor_id = monitor["id"]
        status = lock_status()
        await self.send_json(
            {
                "type": "ready",
                "monitors": list_monitors(),
                "monitor": monitor,
                "locked": bool(status.get("locked")),
                "helper": bool(status.get("helper")),
            }
        )

    async def stream_loop(self):
        while self.streaming:
            if not self.ws:
                await asyncio.sleep(FRAME_INTERVAL_S)
                continue
            try:
                if not self.capture_running:
                    self.capture_running = True
                    requested_id = self.current_monitor_id
                    try:
                        frame = await asyncio.to_thread(capture_monitor, requested_id)
                        if (
                            self.current_monitor_id == requested_id
                            and self.streaming
                            and self.ws
                        ):
                            self.current_monitor = frame["monitor"]
                            await self.ws.send(frame["jpeg"])
                            status = lock_status()
                            await self.send_json(
                                {
                                    "type": "lock",
                                    "locked": bool(status.get("locked") or frame.get("locked")),
                                    "helper": bool(status.get("helper")),
                                }
                            )
                    finally:
                        self.capture_running = False
            except Exception as error:
                now = time.time()
                if now - self.last_capture_error_at > 3:
                    self.last_capture_error_at = now
                    print("Capture failed:", error)
            await asyncio.sleep(FRAME_INTERVAL_S)

    def start_stream(self):
        self.streaming = True
        if self.stream_task is None or self.stream_task.done():
            self.stream_task = asyncio.create_task(self.stream_loop())

    def stop_stream(self):
        self.streaming = False

    async def ping_loop(self):
        self.last_pong_at = time.time()
        while self.ws:
            await asyncio.sleep(10)
            if not self.ws:
                return
            if time.time() - self.last_pong_at > 40:
                await self.ws.close()
                return
            await self.send_json({"type": "ping"})

    async def handle_message(self, message):
        kind = message.get("type")
        if kind == "pong":
            self.last_pong_at = time.time()
            return
        if kind == "register-fail":
            print("The hub rejected this PC. Check the PIN.")
            return
        if kind == "registered":
            print("Session online:", self.agent_name)
            return
        if kind == "watch":
            self.mouse_enabled = False
            self.keyboard_enabled = False
            await self.send_ready()
            self.start_stream()
            print("A viewer opened this session.")
            return
        if kind == "unwatch":
            self.stop_stream()
            self.mouse_enabled = False
            self.keyboard_enabled = False
            print("Viewer left this session.")
            return
        if kind == "monitor":
            monitor = describe_current_monitor(message.get("id"))
            self.current_monitor = monitor
            self.current_monitor_id = monitor["id"]
            await self.send_json({"type": "monitor", "monitor": monitor, "monitors": list_monitors()})
            return
        if kind == "control":
            self.mouse_enabled = bool(message.get("mouse"))
            self.keyboard_enabled = bool(message.get("keyboard"))
            await self.send_json({"type": "control", "mouse": self.mouse_enabled, "keyboard": self.keyboard_enabled})
            return

        monitor = self.current_monitor or describe_current_monitor(self.current_monitor_id)
        if kind == "mouse":
            if not self.mouse_enabled:
                return
            point = screen_point(message, monitor)
            status = lock_status()
            if status.get("locked"):
                await asyncio.to_thread(helper_mouse, message, point)
            else:
                handle_mouse(message, monitor)
            return
        if kind == "key":
            if not self.keyboard_enabled:
                return
            vk = CODE_TO_VK.get(message.get("code"))
            status = lock_status()
            if status.get("locked") and vk:
                await asyncio.to_thread(helper_key, vk, message.get("action"))
            else:
                handle_key(message)
            return
        if kind == "sas":
            await asyncio.to_thread(helper_sas)
            return
        if kind == "unlock":
            await asyncio.to_thread(helper_unlock, message.get("password"))

    async def run(self):
        import websockets

        try:
            user32.SetProcessDPIAware()
        except Exception:
            pass
        await asyncio.to_thread(ensure_helper)
        print("")
        print("Remote Control Agent")
        print("--------------------")
        print("Session: " + self.agent_name)
        print("Hub: " + HUB_URL)
        print("Runtime: Python")
        print("Open the session site, then click this PC.")
        print("Keep this window open. Close it to stop sharing.")
        print("To unlock this PC from the viewer while it is locked, run this once as Administrator.")
        print("")

        while True:
            try:
                async with websockets.connect(hub_ws_url(), ping_interval=None, max_size=8 * 1024 * 1024) as ws:
                    self.ws = ws
                    await self.send_json(
                        {
                            "type": "register",
                            "pin": PIN,
                            "id": self.agent_id,
                            "name": self.agent_name,
                        }
                    )
                    print("Connected to the session hub.")
                    self.ping_task = asyncio.create_task(self.ping_loop())
                    async for raw in ws:
                        if isinstance(raw, bytes):
                            continue
                        try:
                            message = json.loads(raw)
                        except json.JSONDecodeError:
                            continue
                        await self.handle_message(message)
            except Exception:
                print("Disconnected from the hub. Reconnecting...")
            finally:
                self.stop_stream()
                self.ws = None
                if self.ping_task:
                    self.ping_task.cancel()
                    self.ping_task = None
            await asyncio.sleep(0.5)


def main():
    if sys.platform != "win32":
        print("This Python agent currently supports Windows.")
        sys.exit(1)
    try:
        asyncio.run(Agent().run())
    except KeyboardInterrupt:
        print("")


if __name__ == "__main__":
    main()
