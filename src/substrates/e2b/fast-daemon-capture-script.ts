// Synchronous X11 shared-memory root-window capture (with XGetImage fallback, optional XFixes
// cursor compositing, stdlib zlib lossless RGB24 PNG encoding, and on-demand ffmpeg motion-JPEG
// streaming for WebSocket clients). Combined with fast-daemon-core-script.ts and fast-daemon-script.ts.

export const FAST_DAEMON_CAPTURE_SCRIPT = `
z_pixmap = 2
all_planes = 0xFFFFFFFF
ipc_private = 0
ipc_creat = 0o1000
ipc_rmid = 0


class XShmSegmentInfo(ctypes.Structure):
    _fields_ = [
        ("shmseg", ctypes.c_ulong),
        ("shmid", ctypes.c_int),
        ("shmaddr", ctypes.c_void_p),
        ("readOnly", ctypes.c_int),
    ]


class XImage(ctypes.Structure):
    _fields_ = [
        ("width", ctypes.c_int),
        ("height", ctypes.c_int),
        ("xoffset", ctypes.c_int),
        ("format", ctypes.c_int),
        ("data", ctypes.POINTER(ctypes.c_ubyte)),
        ("byte_order", ctypes.c_int),
        ("bitmap_unit", ctypes.c_int),
        ("bitmap_bit_order", ctypes.c_int),
        ("bitmap_pad", ctypes.c_int),
        ("depth", ctypes.c_int),
        ("bytes_per_line", ctypes.c_int),
        ("bits_per_pixel", ctypes.c_int),
        ("red_mask", ctypes.c_ulong),
        ("green_mask", ctypes.c_ulong),
        ("blue_mask", ctypes.c_ulong),
    ]


class XFixesCursorImage(ctypes.Structure):
    _fields_ = [
        ("x", ctypes.c_short),
        ("y", ctypes.c_short),
        ("width", ctypes.c_ushort),
        ("height", ctypes.c_ushort),
        ("xhot", ctypes.c_ushort),
        ("yhot", ctypes.c_ushort),
        ("cursor_serial", ctypes.c_ulong),
        ("pixels", ctypes.POINTER(ctypes.c_ulong)),
        ("atom", ctypes.c_ulong),
        ("name", ctypes.c_char_p),
    ]


def encode_png_rgb24(rgb: bytes, width: int, height: int, level: int = 1) -> bytes:
    stride = width * 3
    if len(rgb) != stride * height or width <= 0 or height <= 0:
        raise ValueError("invalid frame buffer size")
    mv = memoryview(rgb)
    step = stride + 1
    scanlines = bytearray(step * height)
    for row in range(height):
        off = row * step
        scanlines[off] = 0
        scanlines[off + 1 : off + step] = mv[row * stride : (row + 1) * stride]
    compressed = zlib.compress(scanlines, level)

    def png_chunk(tag: bytes, payload: bytes) -> bytes:
        crc = zlib.crc32(payload, zlib.crc32(tag)) & 0xFFFFFFFF
        return struct.pack("!I", len(payload)) + tag + payload + struct.pack("!I", crc)

    ihdr = struct.pack("!II5B", width, height, 8, 2, 0, 0, 0)
    return (
        b"\\x89PNG\\r\\n\\x1a\\n"
        + png_chunk(b"IHDR", ihdr)
        + png_chunk(b"IDAT", compressed)
        + png_chunk(b"IEND", b"")
    )


def _channel_offsets(img: XImage):
    if img.byte_order != 0 or img.bits_per_pixel not in (24, 32):
        return None
    masks = (img.red_mask, img.green_mask, img.blue_mask)
    if masks == (0xFF0000, 0x00FF00, 0x0000FF):
        return 2, 1, 0, img.bits_per_pixel // 8
    if masks == (0x0000FF, 0x00FF00, 0xFF0000):
        return 0, 1, 2, img.bits_per_pixel // 8
    return None


class X11ScreenCapture:
    def __init__(self, display_name: str, fallback_width: int, fallback_height: int, fps: int, jpeg_quality: str):
        self.display_name = display_name
        self.fps, self.jpeg_quality = fps, jpeg_quality
        self.lock = threading.Lock()
        self.stop_event = threading.Event()
        self.seq = 0
        self.error = None
        self.mode = "unavailable"
        self.x11 = None
        self.xext = None
        self.xfixes = None
        self.libc = None
        self.dpy = None
        self.root = 0
        self.width = fallback_width
        self.height = fallback_height
        self.shminfo = None
        self.shm_img = None
        self.shm_size = 0
        self._init_capture(display_name)

    def _init_capture(self, display_name: str):
        dpy = None
        try:
            x11 = ctypes.CDLL("libX11.so.6")
            vp, ci, cu, cul, ccp = ctypes.c_void_p, ctypes.c_int, ctypes.c_uint, ctypes.c_ulong, ctypes.c_char_p
            x11.XOpenDisplay.argtypes, x11.XOpenDisplay.restype = [ccp], vp
            x11.XCloseDisplay.argtypes, x11.XCloseDisplay.restype = [vp], ci
            x11.XDefaultScreen.argtypes, x11.XDefaultScreen.restype = [vp], ci
            x11.XDefaultRootWindow.argtypes, x11.XDefaultRootWindow.restype = [vp], cul
            x11.XDefaultVisual.argtypes, x11.XDefaultVisual.restype = [vp, ci], vp
            x11.XDefaultDepth.argtypes, x11.XDefaultDepth.restype = [vp, ci], ci
            x11.XDisplayWidth.argtypes, x11.XDisplayWidth.restype = [vp, ci], ci
            x11.XDisplayHeight.argtypes, x11.XDisplayHeight.restype = [vp, ci], ci
            x11.XSync.argtypes = [vp, ci]
            x11.XSetErrorHandler.argtypes, x11.XSetErrorHandler.restype = [vp], vp
            x11.XFree.argtypes, x11.XFree.restype = [vp], ci
            x11.XGetImage.argtypes = [vp, cul, ci, ci, cu, cu, cul, ci]
            x11.XGetImage.restype = ctypes.POINTER(XImage)
            x11.XDestroyImage.argtypes, x11.XDestroyImage.restype = [ctypes.POINTER(XImage)], ci

            dpy = x11.XOpenDisplay(display_name.encode("utf-8"))
            if not dpy:
                raise RuntimeError("XOpenDisplay returned null")
            scr = x11.XDefaultScreen(dpy)
            self.root = int(x11.XDefaultRootWindow(dpy))
            self.width = int(x11.XDisplayWidth(dpy, scr))
            self.height = int(x11.XDisplayHeight(dpy, scr))
            depth = int(x11.XDefaultDepth(dpy, scr))
            visual = x11.XDefaultVisual(dpy, scr)
            self.x11, self.dpy = x11, dpy

            self.xfixes = None
            for lib_name in ("libXfixes.so.3", "libXfixes.so.6"):
                try:
                    xf = ctypes.CDLL(lib_name)
                    xf.XFixesGetCursorImage.argtypes, xf.XFixesGetCursorImage.restype = [vp], ctypes.POINTER(XFixesCursorImage)
                    self.xfixes = xf
                    break
                except Exception:
                    continue
            if self.xfixes is None:
                found_xf = ctypes.util.find_library("Xfixes")
                if found_xf:
                    try:
                        xf = ctypes.CDLL(found_xf)
                        xf.XFixesGetCursorImage.argtypes, xf.XFixesGetCursorImage.restype = [vp], ctypes.POINTER(XFixesCursorImage)
                        self.xfixes = xf
                    except Exception:
                        self.xfixes = None

            if self._try_init_shm(visual, depth):
                self.mode = "xshm"
            else:
                self.mode = "xgetimage"
        except Exception as exc:
            if dpy:
                try:
                    x11.XCloseDisplay(dpy)
                except Exception:
                    pass
            self.error = str(exc)

    def _try_init_shm(self, visual, depth: int) -> bool:
        try:
            xext = ctypes.CDLL("libXext.so.6")
            libc = ctypes.CDLL("libc.so.6")
            vp, ci, cu, cul = ctypes.c_void_p, ctypes.c_int, ctypes.c_uint, ctypes.c_ulong
            xext.XShmQueryExtension.argtypes, xext.XShmQueryExtension.restype = [vp], ci
            xext.XShmCreateImage.argtypes = [vp, vp, cu, ci, vp, ctypes.POINTER(XShmSegmentInfo), cu, cu]
            xext.XShmCreateImage.restype = ctypes.POINTER(XImage)
            xext.XShmAttach.argtypes, xext.XShmAttach.restype = [vp, ctypes.POINTER(XShmSegmentInfo)], ci
            xext.XShmGetImage.argtypes = [vp, cul, ctypes.POINTER(XImage), ci, ci, cul]
            xext.XShmGetImage.restype = ci
            xext.XShmDetach.argtypes, xext.XShmDetach.restype = [vp, ctypes.POINTER(XShmSegmentInfo)], ci
            libc.shmget.argtypes, libc.shmget.restype = [ci, ctypes.c_size_t, ci], ci
            libc.shmat.argtypes, libc.shmat.restype = [ci, vp, ci], vp
            libc.shmdt.argtypes, libc.shmdt.restype = [vp], ci
            libc.shmctl.argtypes, libc.shmctl.restype = [ci, ci, vp], ci

            if not xext.XShmQueryExtension(self.dpy):
                return False
            shminfo = XShmSegmentInfo()
            img_p = xext.XShmCreateImage(self.dpy, visual, depth, z_pixmap, None, ctypes.byref(shminfo), self.width, self.height)
            if not img_p:
                return False
            img = img_p.contents
            if _channel_offsets(img) is None:
                self.x11.XFree(img_p)
                return False
            size = img.bytes_per_line * img.height
            shmid = libc.shmget(ipc_private, size, 0o600 | ipc_creat)
            if shmid < 0:
                self.x11.XFree(img_p)
                return False
            addr = libc.shmat(shmid, None, 0)
            # Mark segment for kernel removal immediately so exit never leaks SysV shared memory.
            libc.shmctl(shmid, ipc_rmid, None)
            if not addr or addr == ctypes.c_void_p(-1).value:
                self.x11.XFree(img_p)
                return False
            shminfo.shmid = shmid
            shminfo.shmaddr = addr
            shminfo.readOnly = 0
            img.data = ctypes.cast(addr, ctypes.POINTER(ctypes.c_ubyte))
            shm_failed = [False]
            err_cb_type = ctypes.CFUNCTYPE(ctypes.c_int, ctypes.c_void_p, ctypes.c_void_p)
            def _on_x11_err(_dpy, _ev):
                shm_failed[0] = True
                return 0
            err_cb = err_cb_type(_on_x11_err)
            prev_handler = self.x11.XSetErrorHandler(ctypes.cast(err_cb, ctypes.c_void_p))
            attached = False
            try:
                attached = bool(xext.XShmAttach(self.dpy, ctypes.byref(shminfo)))
                self.x11.XSync(self.dpy, 0)
            finally:
                self.x11.XSetErrorHandler(prev_handler)
            if not attached or shm_failed[0]:
                libc.shmdt(addr)
                self.x11.XFree(img_p)
                return False
            self.xext, self.libc = xext, libc
            self.shminfo, self.shm_img, self.shm_size = shminfo, img_p, size
            return True
        except Exception:
            return False

    def _overlay_cursor_locked(self, rgb: bytearray):
        if self.xfixes is None:
            return
        cur_p = self.xfixes.XFixesGetCursorImage(self.dpy)
        if not cur_p:
            return
        try:
            cur = cur_p.contents
            cw, ch = int(cur.width), int(cur.height)
            if cw <= 0 or ch <= 0 or cw > 256 or ch > 256 or not cur.pixels:
                return
            x0, y0 = int(cur.x) - int(cur.xhot), int(cur.y) - int(cur.yhot)
            pixels, w, h = cur.pixels, self.width, self.height
            for cy in range(ch):
                dy = y0 + cy
                if dy < 0 or dy >= h:
                    continue
                row_off = dy * w * 3
                c_row = cy * cw
                for cx in range(cw):
                    dx = x0 + cx
                    if dx < 0 or dx >= w:
                        continue
                    px = pixels[c_row + cx] & 0xFFFFFFFF
                    a = px >> 24
                    if a == 0:
                        continue
                    cr, cg, cb = (px >> 16) & 0xFF, (px >> 8) & 0xFF, px & 0xFF
                    off = row_off + dx * 3
                    if a == 255:
                        rgb[off], rgb[off + 1], rgb[off + 2] = cr, cg, cb
                    else:
                        inv = 255 - a
                        rgb[off] = min(255, cr + (rgb[off] * inv) // 255)
                        rgb[off + 1] = min(255, cg + (rgb[off + 1] * inv) // 255)
                        rgb[off + 2] = min(255, cb + (rgb[off + 2] * inv) // 255)
        finally:
            self.x11.XFree(cur_p)

    def _raw_to_rgb(self, raw: bytes, img: XImage) -> bytearray:
        fmt = _channel_offsets(img)
        if fmt is None:
            raise RuntimeError("unsupported_x11_visual")
        r_off, g_off, b_off, bpp = fmt
        w, h, bpl = self.width, self.height, img.bytes_per_line
        rgb = bytearray(w * h * 3)
        mv = memoryview(raw)
        if bpl == w * bpp:
            rgb[0::3] = mv[r_off::bpp]
            rgb[1::3] = mv[g_off::bpp]
            rgb[2::3] = mv[b_off::bpp]
            return rgb
        row_out = w * 3
        row_in = w * bpp
        for y in range(h):
            src = mv[y * bpl : y * bpl + row_in]
            dst_off = y * row_out
            rgb[dst_off : dst_off + row_out : 3] = src[r_off::bpp]
            rgb[dst_off + 1 : dst_off + row_out : 3] = src[g_off::bpp]
            rgb[dst_off + 2 : dst_off + row_out : 3] = src[b_off::bpp]
        return rgb

    def is_ready(self) -> bool:
        return self.dpy is not None and self.error is None and self.mode in ("xshm", "xgetimage")

    def get_png_frame(self, fresh: bool = False, timeout_s: float = 2.0):
        t_req = time.perf_counter()
        with self.lock:
            if not self.is_ready() or self.stop_event.is_set():
                return b"", self.seq, -1.0, 0.0, 0.0
            try:
                self.x11.XSync(self.dpy, 0)
                if self.mode == "xshm" and self.shm_img is not None:
                    ok = self.xext.XShmGetImage(self.dpy, self.root, self.shm_img, 0, 0, all_planes)
                    if not ok:
                        raise RuntimeError("XShmGetImage failed")
                    raw = ctypes.string_at(self.shminfo.shmaddr, self.shm_size)
                    img = self.shm_img.contents
                    rgb = self._raw_to_rgb(raw, img)
                else:
                    img_p = self.x11.XGetImage(self.dpy, self.root, 0, 0, self.width, self.height, all_planes, z_pixmap)
                    if not img_p:
                        raise RuntimeError("XGetImage failed")
                    try:
                        img = img_p.contents
                        raw = ctypes.string_at(img.data, img.bytes_per_line * img.height)
                        rgb = self._raw_to_rgb(raw, img)
                    finally:
                        self.x11.XDestroyImage(img_p)
                self._overlay_cursor_locked(rgb)
                self.seq += 1
                seq = self.seq
            except Exception as exc:
                self.error = str(exc)
                return b"", self.seq, -1.0, round((time.perf_counter() - t_req) * 1000.0, 2), 0.0
        grab_ms = round((time.perf_counter() - t_req) * 1000.0, 2)
        t_enc = time.perf_counter()
        png = encode_png_rgb24(bytes(rgb), self.width, self.height, level=1)
        return png, seq, 0.0, grab_ms, round((time.perf_counter() - t_enc) * 1000.0, 2)

    def close(self):
        self.stop_event.set()
        if not self.lock.acquire(timeout=2.0):
            return
        try:
            if self.dpy and self.x11:
                if self.shminfo is not None and self.xext is not None:
                    try:
                        self.xext.XShmDetach(self.dpy, ctypes.byref(self.shminfo))
                    except Exception:
                        pass
                    if self.shminfo.shmaddr and self.libc is not None:
                        try:
                            self.libc.shmdt(self.shminfo.shmaddr)
                        except Exception:
                            pass
                    if self.shm_img is not None:
                        try:
                            self.x11.XFree(self.shm_img)
                        except Exception:
                            pass
                    self.shminfo = None
                    self.shm_img = None
                try:
                    self.x11.XCloseDisplay(self.dpy)
                except Exception:
                    pass
                self.dpy = None
        finally:
            self.lock.release()

    def stream_mjpeg(self, duration_s: float, on_frame):
        cmd = [
            "ffmpeg", "-hide_banner", "-loglevel", "error", "-f", "x11grab", "-draw_mouse", "1",
            "-framerate", str(self.fps), "-video_size", f"{self.width}x{self.height}",
            "-i", self.display_name, "-f", "image2pipe", "-vcodec", "mjpeg", "-q:v", str(self.jpeg_quality), "-",
        ]
        proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, bufsize=0)
        buf, fd = bytearray(), proc.stdout.fileno()
        end_at, sent, total_bytes, t0 = time.perf_counter() + duration_s, 0, 0, time.perf_counter()
        try:
            while time.perf_counter() < end_at and not self.stop_event.is_set():
                rem = max(0.05, min(0.5, end_at - time.perf_counter()))
                ready, _, _ = select.select([fd], [], [], rem)
                if not ready:
                    continue
                chunk = os.read(fd, 65536)
                if not chunk:
                    break
                buf.extend(chunk)
                while True:
                    soi = buf.find(b"\\xff\\xd8")
                    if soi == -1:
                        buf.clear()
                        break
                    if soi > 0:
                        del buf[:soi]
                    eoi = buf.find(b"\\xff\\xd9", 2)
                    if eoi == -1:
                        break
                    frame = bytes(buf[: eoi + 2])
                    del buf[: eoi + 2]
                    on_frame(frame)
                    sent += 1
                    total_bytes += len(frame)
                    if time.perf_counter() >= end_at:
                        break
        finally:
            if proc.poll() is None:
                try:
                    proc.terminate()
                    proc.wait(timeout=1.5)
                except Exception:
                    try:
                        proc.kill()
                        proc.wait(timeout=1.0)
                    except Exception:
                        pass
        return sent, total_bytes, time.perf_counter() - t0
`;
