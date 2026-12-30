// Core Python 3 input definitions for the in-sandbox E2B fast daemon: bearer token loading,
// Fitts-law pointer glide planning, and ctypes libX11/libXtst input injection with human-paced
// typing, keyboard-state modifier safety and cooperative cancellation. fast-daemon-capture-script.ts
// adds synchronous shared-memory X11 capture and fast-daemon-script.ts appends the HTTP/1.1 + WebSocket server.

export const FAST_DAEMON_CORE_SCRIPT = `#!/usr/bin/env python3
import base64
import ctypes
import ctypes.util
import hashlib
import hmac
import http.server
import json
import math
import os
import random
import re
import select
import signal
import socket
import socketserver
import struct
import subprocess
import sys
import threading
import time
import urllib.parse
import zlib

max_body_bytes = 4 * 1024 * 1024
max_ws_payload_bytes = 4 * 1024 * 1024
max_text_chars = 100_000
max_glide_points = 500
max_scroll_repeat = 200
max_stream_seconds = 30.0
max_concurrent_connections = 16
http_socket_timeout_s = 15.0
ws_guid = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
safe_chord_re = re.compile(r"^[A-Za-z0-9_+.-]{1,128}$")

fitts_intercept_ms = 70.0
fitts_slope_ms = 55.0
target_width_px = 16.0
min_glide_ms = 120.0
max_glide_ms = 380.0
bow_share = 0.08
max_bow_px = 24.0
click_dwell_s = 0.012
chord_dwell_s = 0.010
xkb_use_core_kbd = 0x0100


class XkbStateRec(ctypes.Structure):
    _fields_ = [
        ("group", ctypes.c_ubyte),
        ("locked_group", ctypes.c_ubyte),
        ("base_group", ctypes.c_ushort),
        ("latched_group", ctypes.c_ushort),
        ("mods", ctypes.c_ubyte),
        ("base_mods", ctypes.c_ubyte),
        ("latched_mods", ctypes.c_ubyte),
        ("locked_mods", ctypes.c_ubyte),
        ("compat_state", ctypes.c_ubyte),
        ("grab_mods", ctypes.c_ubyte),
        ("compat_grab_mods", ctypes.c_ubyte),
        ("lookup_mods", ctypes.c_ubyte),
        ("compat_lookup_mods", ctypes.c_ubyte),
        ("ptr_buttons", ctypes.c_ushort),
    ]


class XModifierKeymap(ctypes.Structure):
    _fields_ = [
        ("max_keypermod", ctypes.c_int),
        ("modifiermap", ctypes.POINTER(ctypes.c_ubyte)),
    ]


class InputValidationError(Exception):
    pass


class UnsupportedInputError(Exception):
    pass


class InputCancelledError(Exception):
    pass


def load_bearer_token() -> str:
    token_file = os.environ.get("DAEMON_TOKEN_FILE", "").strip()
    if token_file:
        try:
            with open(token_file, "r", encoding="utf-8") as handle:
                token = handle.read().strip()
        finally:
            try:
                os.unlink(token_file)
            except OSError:
                pass
        return token
    return os.environ.get("DAEMON_TOKEN", "").strip()


def seeded_unit(seed: str) -> float:
    h = 0x811C9DC5
    for ch in seed:
        h ^= ord(ch)
        h = (h * 0x01000193) & 0xFFFFFFFF
    return h / 0x100000000


def minimum_jerk(t: float) -> float:
    return t * t * t * (10.0 + t * (-15.0 + 6.0 * t))


def plan_fitts_glide(x0: float, y0: float, x1: float, y1: float, step_ms: float, seed: str, straight: bool = False):
    dx, dy = x1 - x0, y1 - y0
    dist = math.hypot(dx, dy)
    if dist < 1.0:
        return []
    duration = min(
        max_glide_ms,
        max(min_glide_ms, fitts_intercept_ms + fitts_slope_ms * math.log2(dist / target_width_px + 1.0)),
    )
    if straight:
        cx, cy = (x0 + x1) * 0.5, (y0 + y1) * 0.5
    else:
        unit = seeded_unit(seed) if seed else random.random()
        side = -1.0 if unit < 0.5 else 1.0
        bow = side * min(max_bow_px, dist * bow_share) * (0.6 + 0.8 * abs(unit - 0.5))
        cx = (x0 + x1) * 0.5 + (-dy / dist) * bow * 2.0
        cy = (y0 + y1) * 0.5 + (dx / dist) * bow * 2.0
    effective_step = max(4.0, step_ms)
    steps = max(2, min(max_glide_points, int(round(duration / effective_step))))
    slot_ms = duration / steps
    end_x, end_y = int(round(x1)), int(round(y1))
    prev_x, prev_y = int(round(x0)), int(round(y0))
    # Preserve elapsed-time scheduling even when consecutive rounded coordinates coalesce.
    timed = []
    pending_ms = 0.0
    for i in range(1, steps):
        t = minimum_jerk(i / steps)
        u = 1.0 - t
        px = int(round(u * u * x0 + 2.0 * u * t * cx + t * t * x1))
        py = int(round(u * u * y0 + 2.0 * u * t * cy + t * t * y1))
        pending_ms += slot_ms
        if px != prev_x or py != prev_y:
            timed.append((px, py, pending_ms))
            prev_x, prev_y = px, py
            pending_ms = 0.0
    pending_ms += slot_ms
    if not timed or timed[-1][0] != end_x or timed[-1][1] != end_y:
        timed.append((end_x, end_y, pending_ms))
    else:
        lx, ly, lw = timed[-1]
        timed[-1] = (lx, ly, lw + pending_ms)
    return timed


class X11FastInput:
    shift_chars = {
        "~": "asciitilde", "!": "exclam", "@": "at", "#": "numbersign", "$": "dollar",
        "%": "percent", "^": "asciicircum", "&": "ampersand", "*": "asterisk", "(": "parenleft",
        ")": "parenright", "_": "underscore", "+": "plus", "{": "braceleft", "}": "braceright",
        "|": "bar", ":": "colon", '"': "quotedbl", "<": "less", ">": "greater", "?": "question",
    }
    plain_chars = {
        " ": "space", "-": "minus", "=": "equal", "[": "bracketleft", "]": "bracketright",
        "\\\\": "backslash", ";": "semicolon", "'": "apostrophe", ",": "comma", ".": "period",
        "/": "slash", "\`": "grave", "\\n": "Return", "\\t": "Tab",
    }
    modifier_aliases = {"ctrl": "Control_L", "alt": "Alt_L", "shift": "Shift_L", "super": "Super_L"}
    all_modifier_syms = (
        "Shift_L", "Shift_R", "Control_L", "Control_R",
        "Alt_L", "Alt_R", "Super_L", "Super_R",
    )

    def __init__(self, display_name: str):
        self.display_name = display_name
        self.lock = threading.Lock()
        self.cancel_lock = threading.Lock()
        self.shutdown_event = threading.Event()
        self.active_cancels = {}
        self.pending_cancels = []
        self.closed = False
        self.mode = "unavailable"
        self.x11 = None
        self.xtst = None
        self.dpy = None
        self.root = 0
        self.screen_width = 0
        self.screen_height = 0
        self.shift_kc = 0
        self.modifier_kcs = []
        self.numlock_mod_mask = 0
        self.has_xkb_state = False
        self._init_xtest(display_name)

    def _init_xtest(self, display_name: str):
        dpy = None
        try:
            x11 = ctypes.CDLL("libX11.so.6")
            xtst = ctypes.CDLL("libXtst.so.6")
            vp, ci, cu, cul, ccp = ctypes.c_void_p, ctypes.c_int, ctypes.c_uint, ctypes.c_ulong, ctypes.c_char_p
            x11.XOpenDisplay.argtypes, x11.XOpenDisplay.restype = [ccp], vp
            x11.XCloseDisplay.argtypes, x11.XCloseDisplay.restype = [vp], ci
            x11.XDefaultScreen.argtypes, x11.XDefaultScreen.restype = [vp], ci
            x11.XDefaultRootWindow.argtypes, x11.XDefaultRootWindow.restype = [vp], cul
            x11.XDisplayWidth.argtypes, x11.XDisplayWidth.restype = [vp, ci], ci
            x11.XDisplayHeight.argtypes, x11.XDisplayHeight.restype = [vp, ci], ci
            x11.XFlush.argtypes = [vp]
            x11.XSync.argtypes = [vp, ci]
            x11.XStringToKeysym.argtypes, x11.XStringToKeysym.restype = [ccp], cul
            x11.XKeysymToKeycode.argtypes, x11.XKeysymToKeycode.restype = [vp, cul], ctypes.c_ubyte
            x11.XkbKeycodeToKeysym.argtypes, x11.XkbKeycodeToKeysym.restype = [vp, ctypes.c_ubyte, ci, ci], cul
            x11.XGetModifierMapping.argtypes, x11.XGetModifierMapping.restype = [vp], ctypes.POINTER(XModifierKeymap)
            x11.XFreeModifiermap.argtypes, x11.XFreeModifiermap.restype = [ctypes.POINTER(XModifierKeymap)], ci
            if hasattr(x11, "XkbGetState"):
                x11.XkbGetState.argtypes = [vp, cu, ctypes.POINTER(XkbStateRec)]
                x11.XkbGetState.restype = ci
                self.has_xkb_state = True
            x11.XQueryPointer.argtypes = [
                vp, cul, ctypes.POINTER(cul), ctypes.POINTER(cul),
                ctypes.POINTER(ci), ctypes.POINTER(ci), ctypes.POINTER(ci), ctypes.POINTER(ci), ctypes.POINTER(cu),
            ]
            x11.XQueryPointer.restype = ci
            x11.XQueryKeymap.argtypes, x11.XQueryKeymap.restype = [vp, ctypes.c_char * 32], ci
            xtst.XTestQueryExtension.argtypes = [vp, ctypes.POINTER(ci), ctypes.POINTER(ci), ctypes.POINTER(ci), ctypes.POINTER(ci)]
            xtst.XTestQueryExtension.restype = ci
            xtst.XTestFakeMotionEvent.argtypes = [vp, ci, ci, ci, cul]
            xtst.XTestFakeButtonEvent.argtypes = [vp, cu, ci, cul]
            xtst.XTestFakeKeyEvent.argtypes = [vp, cu, ci, cul]

            dpy = x11.XOpenDisplay(display_name.encode("utf-8"))
            if not dpy:
                raise RuntimeError("XOpenDisplay returned null")
            ev_b, err_b, maj, mn = ci(), ci(), ci(), ci()
            if not xtst.XTestQueryExtension(dpy, ctypes.byref(ev_b), ctypes.byref(err_b), ctypes.byref(maj), ctypes.byref(mn)):
                raise RuntimeError("xtest extension unavailable")

            screen = x11.XDefaultScreen(dpy)
            self.root = int(x11.XDefaultRootWindow(dpy))
            self.screen_width = int(x11.XDisplayWidth(dpy, screen))
            self.screen_height = int(x11.XDisplayHeight(dpy, screen))
            self.shift_kc = int(x11.XKeysymToKeycode(dpy, x11.XStringToKeysym(b"Shift_L")))
            mod_kcs = []
            for sym_name in self.all_modifier_syms:
                ks = x11.XStringToKeysym(sym_name.encode("ascii"))
                if ks:
                    kc = int(x11.XKeysymToKeycode(dpy, ks))
                    if kc and kc not in mod_kcs:
                        mod_kcs.append(kc)
            self.modifier_kcs = mod_kcs
            self.numlock_mod_mask = self._resolve_numlock_mask(x11, dpy)
            self.x11, self.xtst, self.dpy = x11, xtst, dpy
            self.mode = "xtest-ctypes"
        except Exception as exc:
            if dpy:
                try:
                    x11.XCloseDisplay(dpy)
                except Exception:
                    pass
            sys.stderr.write(f"[fast-daemon] xtest unavailable ({exc})\\n")

    def _resolve_numlock_mask(self, x11, dpy) -> int:
        nl_ks = x11.XStringToKeysym(b"Num_Lock")
        nl_kc = int(x11.XKeysymToKeycode(dpy, nl_ks)) if nl_ks else 0
        if not nl_kc:
            return 0
        modmap = x11.XGetModifierMapping(dpy)
        if not modmap:
            return 0
        mask = 0
        try:
            per = modmap.contents.max_keypermod
            arr = modmap.contents.modifiermap
            for mod_idx in range(8):
                for j in range(per):
                    if arr[mod_idx * per + j] == nl_kc:
                        mask |= 1 << mod_idx
        finally:
            x11.XFreeModifiermap(modmap)
        return mask

    def cancel_active(self, op_id: str = ""):
        with self.cancel_lock:
            if op_id:
                ev = self.active_cancels.get(op_id)
                if ev is not None:
                    ev.set()
                elif op_id not in self.pending_cancels:
                    self.pending_cancels.append(op_id)
                    if len(self.pending_cancels) > 64:
                        del self.pending_cancels[0]
            else:
                for ev in self.active_cancels.values():
                    ev.set()

    def begin_shutdown(self):
        self.shutdown_event.set()
        self.cancel_active()

    def close(self):
        self.begin_shutdown()
        if not self.lock.acquire(timeout=2.0):
            return
        try:
            self.closed = True
            if self.dpy and self.x11:
                try:
                    self.x11.XCloseDisplay(self.dpy)
                except Exception:
                    pass
                self.dpy = None
        finally:
            self.lock.release()

    def _begin_op(self, op_id: str = ""):
        key = op_id or f"_anon_{id(threading.current_thread())}_{time.monotonic_ns()}"
        ev = threading.Event()
        with self.cancel_lock:
            if op_id and op_id in self.pending_cancels:
                self.pending_cancels.remove(op_id)
                ev.set()
            self.active_cancels[key] = ev
        return key, ev

    def _end_op(self, key: str):
        with self.cancel_lock:
            self.active_cancels.pop(key, None)

    def _check_not_cancelled(self, cancel_ev: threading.Event):
        if self.shutdown_event.is_set() or cancel_ev.is_set():
            raise InputCancelledError("cancelled")

    def _sleep_cancelable(self, seconds: float, cancel_ev: threading.Event):
        if seconds <= 0.0:
            self._check_not_cancelled(cancel_ev)
            return
        deadline = time.perf_counter() + seconds
        while True:
            self._check_not_cancelled(cancel_ev)
            rem = deadline - time.perf_counter()
            if rem <= 0.0:
                return
            cancel_ev.wait(min(0.05, rem))

    def _require_xtest(self):
        if self.closed or self.shutdown_event.is_set() or self.mode != "xtest-ctypes" or not self.dpy:
            raise RuntimeError("xtest input unavailable")

    def _query_pointer_locked(self):
        r_ret, c_ret = ctypes.c_ulong(), ctypes.c_ulong()
        rx, ry, wx, wy, mask = ctypes.c_int(), ctypes.c_int(), ctypes.c_int(), ctypes.c_int(), ctypes.c_uint()
        ok = self.x11.XQueryPointer(
            self.dpy, self.root, ctypes.byref(r_ret), ctypes.byref(c_ret),
            ctypes.byref(rx), ctypes.byref(ry), ctypes.byref(wx), ctypes.byref(wy), ctypes.byref(mask),
        )
        if not ok:
            raise RuntimeError("XQueryPointer failed")
        return int(rx.value), int(ry.value)

    def _move_locked(self, x: int, y: int, glide: bool, step_ms: float, seed: str, cancel_ev: threading.Event, straight: bool = False, skip_if_there: bool = False):
        if skip_if_there or glide:
            cx, cy = self._query_pointer_locked()
            if skip_if_there and cx == int(x) and cy == int(y):
                return
            if glide:
                timed_points = plan_fitts_glide(cx, cy, x, y, step_ms, seed, straight=straight)
                if timed_points:
                    for px, py, wait_ms in timed_points:
                        self._sleep_cancelable(wait_ms / 1000.0, cancel_ev)
                        self.xtst.XTestFakeMotionEvent(self.dpy, -1, px, py, 0)
                        self.x11.XFlush(self.dpy)
                    self.x11.XSync(self.dpy, 0)
                    return
        self.xtst.XTestFakeMotionEvent(self.dpy, -1, int(x), int(y), 0)
        self.x11.XSync(self.dpy, 0)

    def query_pointer(self):
        with self.lock:
            self._require_xtest()
            return self._query_pointer_locked()

    def move(self, x: int, y: int, glide: bool = False, step_ms: float = 16.0, seed: str = "", op_id: str = "") -> float:
        t0 = time.perf_counter()
        op_key, cancel_ev = self._begin_op(op_id)
        try:
            with self.lock:
                self._require_xtest()
                self._check_not_cancelled(cancel_ev)
                self._move_locked(x, y, glide, step_ms, seed, cancel_ev)
        finally:
            self._end_op(op_key)
        return round((time.perf_counter() - t0) * 1000.0, 3)

    def glide_path(self, points, step_ms: float = 16.0, op_id: str = "") -> float:
        t0 = time.perf_counter()
        sleep_s = max(0.0, step_ms) / 1000.0
        op_key, cancel_ev = self._begin_op(op_id)
        try:
            with self.lock:
                self._require_xtest()
                for idx, (px, py) in enumerate(points):
                    self._check_not_cancelled(cancel_ev)
                    self.xtst.XTestFakeMotionEvent(self.dpy, -1, int(px), int(py), 0)
                    self.x11.XFlush(self.dpy)
                    if idx + 1 < len(points) and sleep_s > 0.0:
                        self._sleep_cancelable(sleep_s, cancel_ev)
                self.x11.XSync(self.dpy, 0)
        finally:
            self._end_op(op_key)
        return round((time.perf_counter() - t0) * 1000.0, 3)

    def click(self, x, y, button: int = 1, count: int = 1, delay_ms: float = 100.0, glide: bool = False, step_ms: float = 16.0, seed: str = "", op_id: str = "") -> float:
        t0 = time.perf_counter()
        op_key, cancel_ev = self._begin_op(op_id)
        try:
            with self.lock:
                self._require_xtest()
                self._check_not_cancelled(cancel_ev)
                if x is not None and y is not None:
                    self._move_locked(int(x), int(y), glide, step_ms, seed, cancel_ev, skip_if_there=True)
                for idx in range(count):
                    self._check_not_cancelled(cancel_ev)
                    self.xtst.XTestFakeButtonEvent(self.dpy, int(button), 1, 0)
                    self.x11.XFlush(self.dpy)
                    try:
                        self._sleep_cancelable(click_dwell_s, cancel_ev)
                    finally:
                        self.xtst.XTestFakeButtonEvent(self.dpy, int(button), 0, 0)
                        self.x11.XFlush(self.dpy)
                    if idx + 1 < count and delay_ms > 0.0:
                        self._sleep_cancelable(delay_ms / 1000.0, cancel_ev)
                self.x11.XSync(self.dpy, 0)
        finally:
            self._end_op(op_key)
        return round((time.perf_counter() - t0) * 1000.0, 3)

    def button_event(self, action: str, button: int = 1, x=None, y=None, glide: bool = False, step_ms: float = 16.0, seed: str = "", op_id: str = "") -> float:
        t0 = time.perf_counter()
        pressed = 1 if action == "down" else 0
        op_key, cancel_ev = self._begin_op(op_id)
        try:
            with self.lock:
                self._require_xtest()
                self._check_not_cancelled(cancel_ev)
                if x is not None and y is not None:
                    self._move_locked(int(x), int(y), glide, step_ms, seed, cancel_ev, skip_if_there=True)
                self._check_not_cancelled(cancel_ev)
                self.xtst.XTestFakeButtonEvent(self.dpy, int(button), pressed, 0)
                self.x11.XSync(self.dpy, 0)
        finally:
            self._end_op(op_key)
        return round((time.perf_counter() - t0) * 1000.0, 3)

    def scroll(self, x, y, button: int, repeat: int = 1, delay_ms: float = 12.0, glide: bool = False, step_ms: float = 16.0, seed: str = "", op_id: str = "") -> float:
        t0 = time.perf_counter()
        op_key, cancel_ev = self._begin_op(op_id)
        try:
            with self.lock:
                self._require_xtest()
                self._check_not_cancelled(cancel_ev)
                if x is not None and y is not None:
                    self._move_locked(int(x), int(y), glide, step_ms, seed, cancel_ev, skip_if_there=True)
                for idx in range(repeat):
                    self._check_not_cancelled(cancel_ev)
                    self.xtst.XTestFakeButtonEvent(self.dpy, int(button), 1, 0)
                    self.xtst.XTestFakeButtonEvent(self.dpy, int(button), 0, 0)
                    self.x11.XFlush(self.dpy)
                    if idx + 1 < repeat and delay_ms > 0.0:
                        self._sleep_cancelable(delay_ms / 1000.0, cancel_ev)
                self.x11.XSync(self.dpy, 0)
        finally:
            self._end_op(op_key)
        return round((time.perf_counter() - t0) * 1000.0, 3)

    def drag(self, points, button: int = 1, approach_glide: bool = False, drag_glide: bool = True, step_ms: float = 16.0, seed: str = "", op_id: str = "") -> float:
        t0 = time.perf_counter()
        op_key, cancel_ev = self._begin_op(op_id)
        try:
            with self.lock:
                self._require_xtest()
                self._check_not_cancelled(cancel_ev)
                start_x, start_y = points[0]
                self._move_locked(int(start_x), int(start_y), approach_glide, step_ms, seed, cancel_ev)
                self._check_not_cancelled(cancel_ev)
                self.xtst.XTestFakeButtonEvent(self.dpy, int(button), 1, 0)
                self.x11.XSync(self.dpy, 0)
                try:
                    # For dense pre-sampled paths (>8 waypoints), step straight along the path so
                    # multi-point strokes keep bounded duration instead of pacing every segment.
                    dense = len(points) > 8
                    if dense:
                        step_s = max(0.004, step_ms / 1000.0) if drag_glide else 0.004
                        for wx, wy in points[1:]:
                            self._sleep_cancelable(step_s, cancel_ev)
                            self.xtst.XTestFakeMotionEvent(self.dpy, -1, int(wx), int(wy), 0)
                            self.x11.XFlush(self.dpy)
                        self.x11.XSync(self.dpy, 0)
                    else:
                        if not drag_glide:
                            self._sleep_cancelable(0.02, cancel_ev)
                        for idx, (wx, wy) in enumerate(points[1:]):
                            seg_seed = f"{seed}:drag:{idx}" if seed else ""
                            # Keep drag trajectories faithful to the requested polyline (no lateral bow).
                            self._move_locked(int(wx), int(wy), drag_glide, step_ms, seg_seed, cancel_ev, straight=True)
                        if not drag_glide:
                            self._sleep_cancelable(0.02, cancel_ev)
                finally:
                    self.xtst.XTestFakeButtonEvent(self.dpy, int(button), 0, 0)
                    self.x11.XSync(self.dpy, 0)
        finally:
            self._end_op(op_key)
        return round((time.perf_counter() - t0) * 1000.0, 3)

    def _read_xkb_state_locked(self) -> XkbStateRec:
        if not self.has_xkb_state:
            raise UnsupportedInputError("keyboard_state_unknown")
        st = XkbStateRec()
        if self.x11.XkbGetState(self.dpy, xkb_use_core_kbd, ctypes.byref(st)) != 0:
            raise UnsupportedInputError("keyboard_state_unknown")
        return st

    def _check_default_keyboard_state_locked(self):
        st = self._read_xkb_state_locked()
        allowed = self.numlock_mod_mask
        if st.group != 0 or (st.mods & ~allowed) != 0 or (st.locked_mods & ~allowed) != 0:
            raise UnsupportedInputError("non_default_keyboard_state")

    def _resolve_sym_locked(self, sym_name: str):
        ks = self.x11.XStringToKeysym(sym_name.encode("ascii"))
        if not ks:
            return None
        kc = int(self.x11.XKeysymToKeycode(self.dpy, ks))
        if not kc or kc > 255:
            return None
        if int(self.x11.XkbKeycodeToKeysym(self.dpy, kc, 0, 0)) == ks:
            return kc, False
        if int(self.x11.XkbKeycodeToKeysym(self.dpy, kc, 0, 1)) == ks and self.shift_kc:
            return kc, True
        return None

    def _plan_text_locked(self, text: str):
        self._check_default_keyboard_state_locked()
        plan = []
        for ch in text:
            code = ord(ch)
            if ch in self.shift_chars:
                sym_name = self.shift_chars[ch]
            elif ch in self.plain_chars:
                sym_name = self.plain_chars[ch]
            elif 0x30 <= code <= 0x39 or 0x41 <= code <= 0x5A or 0x61 <= code <= 0x7A:
                sym_name = ch
            else:
                raise UnsupportedInputError("unmappable_character")
            resolved = self._resolve_sym_locked(sym_name)
            if resolved is None:
                raise UnsupportedInputError("unmappable_character")
            plan.append(resolved)
        return plan

    def check_text(self, text: str) -> None:
        with self.lock:
            self._require_xtest()
            self._plan_text_locked(text)

    def type_text(self, text: str, delay_ms: float = 75.0, jitter_ms: float = 15.0, op_id: str = "") -> float:
        t0 = time.perf_counter()
        op_key, cancel_ev = self._begin_op(op_id)
        try:
            with self.lock:
                self._require_xtest()
                self._check_not_cancelled(cancel_ev)
                plan = self._plan_text_locked(text)
                total = len(plan)
                dwell_ms = min(15.0, delay_ms * 0.25) if delay_ms > 0.0 else 0.0
                for idx, (kc, need_shift) in enumerate(plan):
                    self._check_not_cancelled(cancel_ev)
                    if need_shift:
                        self.xtst.XTestFakeKeyEvent(self.dpy, self.shift_kc, 1, 0)
                    try:
                        self.xtst.XTestFakeKeyEvent(self.dpy, kc, 1, 0)
                        self.x11.XFlush(self.dpy)
                        if dwell_ms > 0.0:
                            self._sleep_cancelable(dwell_ms / 1000.0, cancel_ev)
                    finally:
                        self.xtst.XTestFakeKeyEvent(self.dpy, kc, 0, 0)
                        if need_shift:
                            self.xtst.XTestFakeKeyEvent(self.dpy, self.shift_kc, 0, 0)
                        self.x11.XFlush(self.dpy)
                    if delay_ms > 0.0 and idx + 1 < total:
                        jitter = random.uniform(-jitter_ms, jitter_ms) if jitter_ms > 0.0 else 0.0
                        wait_ms = max(0.0, delay_ms + jitter - dwell_ms)
                        if wait_ms > 0.0:
                            self._sleep_cancelable(wait_ms / 1000.0, cancel_ev)
                self.x11.XSync(self.dpy, 0)
        finally:
            self._end_op(op_key)
        return round((time.perf_counter() - t0) * 1000.0, 3)

    def _active_modifiers_locked(self):
        keymap = (ctypes.c_char * 32)()
        self.x11.XQueryKeymap(self.dpy, keymap)
        return [kc for kc in self.modifier_kcs if (kc >> 3) < 32 and (keymap[kc >> 3][0] & (1 << (kc & 7)))]

    def key_chord(self, chord: str, mode: str = "press", clear_modifiers: bool = False) -> float:
        if not safe_chord_re.match(chord):
            raise InputValidationError("invalid_chord")
        parts = chord.split("+")
        if any(not p for p in parts):
            raise InputValidationError("invalid_chord")
        t0 = time.perf_counter()
        with self.lock:
            self._require_xtest()
            st = self._read_xkb_state_locked()
            if st.group != 0:
                raise UnsupportedInputError("non_default_keyboard_group")
            # Delegate whenever any non-NumLock modifier (Shift, Caps Lock, Ctrl, Alt, Super,
            # AltGr/Mod5) is active or locked so stock xdotool --clearmodifiers clears all of them.
            if mode == "press" and clear_modifiers and (
                (st.mods & ~self.numlock_mod_mask) != 0
                or (st.locked_mods & ~self.numlock_mod_mask) != 0
            ):
                raise UnsupportedInputError("non_default_keyboard_state")
            chord_safe_keys = {
                "Tab", "Return", "BackSpace", "Escape", "Left", "Right", "Up", "Down",
                "Home", "End", "Prior", "Next", "Page_Up", "Page_Down", "Insert", "Delete", "space",
            }
            resolved = []
            for part in parts:
                if part.startswith("KP_"):
                    raise UnsupportedInputError("keypad_key")
                alias = self.modifier_aliases.get(part.lower(), part)
                item = self._resolve_sym_locked(alias)
                if item is None:
                    raise UnsupportedInputError("unmappable_key")
                is_mod = alias in self.all_modifier_syms
                is_chord_safe = (
                    is_mod
                    or (len(part) == 1 and part.isascii() and part.isalnum())
                    or part in chord_safe_keys
                    or (part.startswith("F") and part[1:].isdigit())
                )
                if len(parts) > 1 and (item[1] or not is_chord_safe):
                    # Delegate shifted/punctuation chords (such as Ctrl+< or Ctrl+Shift+<) to stock
                    # xdotool regardless of explicit Shift so multi-keycode symbols match Chrome.
                    raise UnsupportedInputError("ambiguous_chord_keysym")
                resolved.append(item)
            if mode == "down":
                for kc, _ in resolved:
                    self.xtst.XTestFakeKeyEvent(self.dpy, kc, 1, 0)
                self.x11.XSync(self.dpy, 0)
                return round((time.perf_counter() - t0) * 1000.0, 3)
            if mode == "up":
                for kc, _ in reversed(resolved):
                    self.xtst.XTestFakeKeyEvent(self.dpy, kc, 0, 0)
                self.x11.XSync(self.dpy, 0)
                return round((time.perf_counter() - t0) * 1000.0, 3)
            cleared = self._active_modifiers_locked() if clear_modifiers else []
            for kc in cleared:
                self.xtst.XTestFakeKeyEvent(self.dpy, kc, 0, 0)
            pressed = []
            try:
                explicit_kcs = {kc for kc, _ in resolved}
                if any(ns for _, ns in resolved) and self.shift_kc and self.shift_kc not in explicit_kcs:
                    self.xtst.XTestFakeKeyEvent(self.dpy, self.shift_kc, 1, 0)
                    pressed.append(self.shift_kc)
                for kc, _ in resolved:
                    self.xtst.XTestFakeKeyEvent(self.dpy, kc, 1, 0)
                    pressed.append(kc)
                self.x11.XFlush(self.dpy)
                time.sleep(chord_dwell_s)
            finally:
                for kc in reversed(pressed):
                    self.xtst.XTestFakeKeyEvent(self.dpy, kc, 0, 0)
                for kc in cleared:
                    self.xtst.XTestFakeKeyEvent(self.dpy, kc, 1, 0)
                self.x11.XSync(self.dpy, 0)
        return round((time.perf_counter() - t0) * 1000.0, 3)
`;
