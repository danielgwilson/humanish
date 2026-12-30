// HTTP/1.1 keep-alive + RFC 6455 WebSocket server and entrypoint for the in-sandbox E2B fast
// daemon. Combined with FAST_DAEMON_CORE_SCRIPT to form the standalone zero-dependency Python 3
// program uploaded into the sandbox by fast-daemon.ts.

import { FAST_DAEMON_CAPTURE_SCRIPT } from "./fast-daemon-capture-script.js";
import { FAST_DAEMON_CORE_SCRIPT } from "./fast-daemon-core-script.js";

const FAST_DAEMON_SERVER_SCRIPT = `
def ws_send(sock: socket.socket, payload: bytes, opcode: int = 1):
    header = bytearray([0x80 | (opcode & 0x0F)])
    n = len(payload)
    if n < 126:
        header.append(n)
    elif n < 65536:
        header.append(126)
        header.extend(struct.pack("!H", n))
    else:
        header.append(127)
        header.extend(struct.pack("!Q", n))
    sock.sendall(bytes(header) + payload)


def recv_exact(rfile, n: int) -> bytes:
    if n == 0:
        return b""
    out = bytearray()
    while len(out) < n:
        chunk = rfile.read(n - len(out))
        if not chunk:
            return b""
        out.extend(chunk)
    return bytes(out)


def ws_recv(rfile):
    hdr = recv_exact(rfile, 2)
    if len(hdr) < 2:
        return None, b"", 0
    fin = (hdr[0] & 0x80) != 0
    rsv = hdr[0] & 0x70
    opcode = hdr[0] & 0x0F
    masked = (hdr[1] & 0x80) != 0
    length = hdr[1] & 0x7F
    if rsv != 0 or not masked:
        return 8, b"", 1002
    if not fin or opcode == 0:
        return 8, b"", 1003
    if length == 126:
        ext = recv_exact(rfile, 2)
        if len(ext) < 2:
            return None, b"", 0
        length = struct.unpack("!H", ext)[0]
    elif length == 127:
        ext = recv_exact(rfile, 8)
        if len(ext) < 8:
            return None, b"", 0
        length = struct.unpack("!Q", ext)[0]
    if length > max_ws_payload_bytes:
        return 8, b"", 1009
    mask = recv_exact(rfile, 4)
    if len(mask) < 4:
        return None, b"", 0
    data = recv_exact(rfile, length)
    if len(data) < length:
        return None, b"", 0
    data = bytes(b ^ mask[i & 3] for i, b in enumerate(data))
    return opcode, data, 0


def num_in_range(value, lo: float, hi: float, name: str) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise InputValidationError(f"invalid_{name}")
    fval = float(value)
    if not math.isfinite(fval) or fval < lo or fval > hi:
        raise InputValidationError(f"invalid_{name}")
    return fval


def int_in_range(value, lo: int, hi: int, name: str) -> int:
    return int(round(num_in_range(value, float(lo), float(hi), name)))


def parse_points(raw, min_points: int = 1):
    if not isinstance(raw, list) or len(raw) < min_points or len(raw) > max_glide_points:
        raise InputValidationError("invalid_points")
    out = []
    for item in raw:
        if not isinstance(item, dict) or "x" not in item or "y" not in item:
            raise InputValidationError("invalid_points")
        out.append((int_in_range(item["x"], 0, 32768, "x"), int_in_range(item["y"], 0, 32768, "y")))
    return out


def optional_xy(data: dict):
    has_x, has_y = "x" in data, "y" in data
    if not has_x and not has_y:
        return None, None
    if not has_x or not has_y or data["x"] is None or data["y"] is None:
        raise InputValidationError("invalid_coordinates")
    return int_in_range(data["x"], 0, 32768, "x"), int_in_range(data["y"], 0, 32768, "y")


class DaemonState:
    def __init__(self, token: str, fast_input: X11FastInput, capture: X11ScreenCapture):
        self.expected_auth_bytes = ("Bearer " + token).encode("utf-8")
        self.fast_input = fast_input
        self.capture = capture
        self.server = None

    def run_input(self, kind: str, data: dict) -> dict:
        op_id = str(data.get("op_id", ""))[:64]
        if kind == "move":
            x, y = int_in_range(data.get("x"), 0, 32768, "x"), int_in_range(data.get("y"), 0, 32768, "y")
            glide = bool(data.get("glide", False))
            step_ms = num_in_range(data.get("step_ms", 16.0), 0.0, 500.0, "step_ms")
            return {"ok": True, "server_ms": self.fast_input.move(x, y, glide=glide, step_ms=step_ms, seed=str(data.get("seed", ""))[:64], op_id=op_id)}
        if kind == "glide":
            points = parse_points(data.get("points"))
            step_ms = num_in_range(data.get("step_ms", 16.0), 0.0, 500.0, "step_ms")
            return {"ok": True, "server_ms": self.fast_input.glide_path(points, step_ms=step_ms, op_id=op_id), "steps": len(points)}
        if kind == "click":
            x, y = optional_xy(data)
            button = int_in_range(data.get("button", 1), 1, 3, "button")
            count = int_in_range(data.get("count", 1), 1, 3, "count")
            delay_ms = num_in_range(data.get("delay_ms", 100.0), 0.0, 1000.0, "delay_ms")
            glide = bool(data.get("glide", False))
            step_ms = num_in_range(data.get("step_ms", 16.0), 0.0, 500.0, "step_ms")
            ms = self.fast_input.click(x, y, button=button, count=count, delay_ms=delay_ms, glide=glide, step_ms=step_ms, seed=str(data.get("seed", ""))[:64], op_id=op_id)
            return {"ok": True, "server_ms": ms}
        if kind == "button":
            action = data.get("action")
            if action not in ("down", "up"):
                raise InputValidationError("invalid_action")
            button = int_in_range(data.get("button", 1), 1, 3, "button")
            x, y = optional_xy(data)
            glide = bool(data.get("glide", False))
            step_ms = num_in_range(data.get("step_ms", 16.0), 0.0, 500.0, "step_ms")
            ms = self.fast_input.button_event(action, button=button, x=x, y=y, glide=glide, step_ms=step_ms, seed=str(data.get("seed", ""))[:64], op_id=op_id)
            return {"ok": True, "server_ms": ms}
        if kind == "scroll":
            x, y = optional_xy(data)
            button = int_in_range(data.get("button", 5), 4, 7, "button")
            repeat = int_in_range(data.get("repeat", 1), 1, max_scroll_repeat, "repeat")
            delay_ms = num_in_range(data.get("delay_ms", 12.0), 0.0, 200.0, "delay_ms")
            glide = bool(data.get("glide", False))
            step_ms = num_in_range(data.get("step_ms", 16.0), 0.0, 500.0, "step_ms")
            ms = self.fast_input.scroll(x, y, button=button, repeat=repeat, delay_ms=delay_ms, glide=glide, step_ms=step_ms, seed=str(data.get("seed", ""))[:64], op_id=op_id)
            return {"ok": True, "server_ms": ms}
        if kind == "drag":
            points = parse_points(data.get("points"), min_points=2)
            button = int_in_range(data.get("button", 1), 1, 3, "button")
            approach_glide = bool(data.get("approach_glide", False))
            drag_glide = bool(data.get("drag_glide", data.get("glide", True)))
            step_ms = num_in_range(data.get("step_ms", 16.0), 0.0, 500.0, "step_ms")
            ms = self.fast_input.drag(
                points, button=button, approach_glide=approach_glide, drag_glide=drag_glide,
                step_ms=step_ms, seed=str(data.get("seed", ""))[:64], op_id=op_id,
            )
            return {"ok": True, "server_ms": ms}
        if kind == "type":
            text = data.get("text")
            if not isinstance(text, str) or len(text) > max_text_chars:
                raise InputValidationError("invalid_text")
            if bool(data.get("dry_run", False)):
                self.fast_input.check_text(text)
                return {"ok": True, "dry_run": True, "chars": len(text)}
            delay_ms = num_in_range(data.get("delay_ms", 75.0), 0.0, 1000.0, "delay_ms")
            jitter_ms = num_in_range(data.get("jitter_ms", 15.0), 0.0, 500.0, "jitter_ms")
            ms = self.fast_input.type_text(text, delay_ms=delay_ms, jitter_ms=jitter_ms, op_id=op_id)
            return {"ok": True, "server_ms": ms, "chars": len(text)}
        if kind == "key":
            chord = data.get("chord")
            if not isinstance(chord, str):
                raise InputValidationError("invalid_chord")
            mode = data.get("mode", "press")
            if mode not in ("press", "down", "up"):
                raise InputValidationError("invalid_mode")
            clear_modifiers = bool(data.get("clear_modifiers", False))
            return {"ok": True, "server_ms": self.fast_input.key_chord(chord, mode=mode, clear_modifiers=clear_modifiers)}
        raise InputValidationError("unknown_kind")


class BoundedHttp11Server(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def __init__(self, server_address, handler_cls):
        self._conn_slots = threading.Semaphore(max_concurrent_connections)
        super().__init__(server_address, handler_cls)

    def process_request(self, request, client_address):
        if not self._conn_slots.acquire(blocking=False):
            try:
                request.sendall(
                    b"HTTP/1.1 503 Service Unavailable\\r\\n"
                    b"Content-Length: 0\\r\\n"
                    b"X-Fast-Daemon-Not-Dispatched: 1\\r\\n"
                    b"Connection: close\\r\\n\\r\\n"
                )
            except Exception:
                pass
            self.shutdown_request(request)
            return
        super().process_request(request, client_address)

    def process_request_thread(self, request, client_address):
        try:
            super().process_request_thread(request, client_address)
        finally:
            self._conn_slots.release()


def make_handler(state: DaemonState):
    class Handler(http.server.BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"
        timeout = http_socket_timeout_s

        def log_message(self, fmt, *args):
            return

        def _authorized(self) -> bool:
            supplied = self.headers.get("Authorization", "")
            return hmac.compare_digest(
                supplied.encode("utf-8", "surrogatepass"),
                state.expected_auth_bytes,
            )

        def _send_json(self, code: int, obj: dict, close: bool = False, extra_headers=None):
            body = json.dumps(obj).encode("utf-8")
            if close:
                self.close_connection = True
            try:
                self.send_response(code)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.send_header("Cache-Control", "no-store")
                self.send_header("Connection", "close" if close else "keep-alive")
                if extra_headers:
                    for key, val in extra_headers.items():
                        self.send_header(key, str(val))
                self.end_headers()
                self.wfile.write(body)
            except (BrokenPipeError, ConnectionResetError, OSError):
                self.close_connection = True

        def _send_bytes(self, code: int, content_type: str, data: bytes, extra_headers=None):
            try:
                self.send_response(code)
                self.send_header("Content-Type", content_type)
                self.send_header("Content-Length", str(len(data)))
                self.send_header("Cache-Control", "no-store")
                self.send_header("Connection", "keep-alive")
                if extra_headers:
                    for key, val in extra_headers.items():
                        self.send_header(key, str(val))
                self.end_headers()
                self.wfile.write(data)
            except (BrokenPipeError, ConnectionResetError, OSError):
                self.close_connection = True

        def _validate_framing(self, allow_body: bool):
            if self.headers.get_all("Transfer-Encoding"):
                return None, 400, "transfer_encoding_unsupported"
            cl_values = self.headers.get_all("Content-Length") or []
            if len(cl_values) > 1:
                return None, 400, "duplicate_content_length"
            if len(cl_values) == 0:
                return 0, 200, ""
            raw_len = cl_values[0].strip()
            if not raw_len.isascii() or not raw_len.isdigit():
                return None, 400, "invalid_length"
            length = int(raw_len)
            if not allow_body and length != 0:
                return None, 400, "unexpected_body"
            if length > max_body_bytes:
                return None, 413, "body_too_large"
            return length, 200, ""

        def _read_json(self):
            length, code, err = self._validate_framing(allow_body=True)
            if length is None:
                return None, code, err
            if length == 0:
                return {}, 200, ""
            body = self.rfile.read(length)
            if len(body) != length:
                return None, 400, "incomplete_body"
            try:
                parsed = json.loads(body.decode("utf-8"))
            except Exception:
                return None, 400, "invalid_json"
            if not isinstance(parsed, dict):
                return None, 400, "invalid_json"
            return parsed, 200, ""

        def _handle_ws(self):
            key = self.headers.get("Sec-WebSocket-Key", "").strip()
            if not key or len(key) > 64:
                self._send_json(400, {"error": "invalid_websocket_key"}, close=True)
                return
            accept = base64.b64encode(hashlib.sha1((key + ws_guid).encode("utf-8")).digest()).decode("ascii")
            resp = (
                "HTTP/1.1 101 Switching Protocols\\r\\n"
                "Upgrade: websocket\\r\\n"
                "Connection: Upgrade\\r\\n"
                f"Sec-WebSocket-Accept: {accept}\\r\\n\\r\\n"
            )
            self.connection.sendall(resp.encode("ascii"))
            self.close_connection = True
            sock = self.connection
            sock.settimeout(60.0)
            try:
                while True:
                    opcode, payload, close_code = ws_recv(self.rfile)
                    if opcode is None:
                        break
                    if opcode == 8:
                        if close_code:
                            try:
                                ws_send(sock, struct.pack("!H", close_code), opcode=8)
                            except Exception:
                                pass
                        break
                    if opcode == 9:
                        ws_send(sock, payload, opcode=10)
                        continue
                    if opcode != 1:
                        continue
                    try:
                        msg = json.loads(payload.decode("utf-8"))
                    except Exception:
                        ws_send(sock, json.dumps({"ok": False, "error": "invalid_json"}).encode("utf-8"))
                        continue
                    if not isinstance(msg, dict):
                        ws_send(sock, json.dumps({"ok": False, "error": "invalid_json"}).encode("utf-8"))
                        continue
                    op, req_id = msg.get("op"), msg.get("id")
                    if op == "pointer":
                        try:
                            px, py = state.fast_input.query_pointer()
                            ws_send(sock, json.dumps({"id": req_id, "ok": True, "x": px, "y": py}).encode("utf-8"))
                        except Exception:
                            ws_send(sock, json.dumps({"id": req_id, "ok": False, "error": "pointer_unavailable"}).encode("utf-8"))
                    elif op == "frame":
                        fresh = bool(msg.get("fresh", True))
                        png, seq, age_ms, wait_ms, enc_ms = state.capture.get_png_frame(fresh=fresh)
                        meta = json.dumps({
                            "id": req_id, "format": "png", "seq": seq, "age_ms": age_ms,
                            "wait_ms": wait_ms, "encode_ms": enc_ms, "bytes": len(png),
                        }).encode("utf-8")
                        ws_send(sock, struct.pack("!I", len(meta)) + meta + png, opcode=2)
                    elif op == "stream":
                        try:
                            duration_s = num_in_range(msg.get("duration_s", 3.0), 0.1, max_stream_seconds, "duration_s")
                            sent, total_bytes, elapsed = state.capture.stream_mjpeg(
                                duration_s, lambda frame: ws_send(sock, frame, opcode=2),
                            )
                            ws_send(sock, json.dumps({
                                "id": req_id, "op": "stream_done", "frames": sent, "bytes": total_bytes,
                                "elapsed_s": round(elapsed, 3), "fps": round(sent / elapsed, 2) if elapsed > 0 else 0.0,
                            }).encode("utf-8"))
                        except Exception:
                            ws_send(sock, json.dumps({"id": req_id, "ok": False, "error": "stream_failed"}).encode("utf-8"))
                    elif op in ("click", "move", "glide", "button", "scroll", "drag", "type", "key"):
                        try:
                            result = state.run_input(op, msg)
                            result["id"] = req_id
                            ws_send(sock, json.dumps(result).encode("utf-8"))
                        except UnsupportedInputError as exc:
                            ws_send(sock, json.dumps({"id": req_id, "ok": False, "unsupported": True, "reason": str(exc)}).encode("utf-8"))
                        except InputCancelledError:
                            ws_send(sock, json.dumps({"id": req_id, "ok": False, "error": "cancelled"}).encode("utf-8"))
                        except InputValidationError as exc:
                            ws_send(sock, json.dumps({"id": req_id, "ok": False, "error": str(exc)}).encode("utf-8"))
                        except Exception:
                            ws_send(sock, json.dumps({"id": req_id, "ok": False, "error": "input_failed"}).encode("utf-8"))
                    else:
                        ws_send(sock, json.dumps({"id": req_id, "ok": False, "error": "unknown_op"}).encode("utf-8"))
            except Exception:
                pass

        def do_GET(self):
            if not self._authorized():
                self._send_json(401, {"error": "unauthorized"}, close=True)
                return
            length, code, err = self._validate_framing(allow_body=False)
            if length is None:
                self._send_json(
                    code,
                    {"ok": False, "error": err},
                    close=True,
                    extra_headers={"X-Fast-Daemon-Not-Dispatched": "1"},
                )
                return
            parsed = urllib.parse.urlparse(self.path)
            if parsed.path == "/ws" and self.headers.get("Upgrade", "").lower() == "websocket":
                self._handle_ws()
                return
            if parsed.path == "/health":
                self._send_json(200, {
                    "ok": True, "seq": state.capture.seq,
                    "capture_ready": state.capture.is_ready(),
                    "capture_mode": state.capture.mode,
                    "capture_error": state.capture.error,
                    "input_mode": state.fast_input.mode,
                    "width": state.capture.width, "height": state.capture.height,
                })
                return
            if parsed.path == "/pointer":
                try:
                    px, py = state.fast_input.query_pointer()
                    self._send_json(200, {"ok": True, "x": px, "y": py})
                except Exception:
                    self._send_json(503, {"error": "pointer_unavailable"})
                return
            if parsed.path == "/frame":
                qs = urllib.parse.parse_qs(parsed.query)
                fresh = qs.get("fresh", ["0"])[0] in ("1", "true", "yes")
                png, seq, age_ms, wait_ms, enc_ms = state.capture.get_png_frame(fresh=fresh)
                if not png:
                    self._send_json(503, {"error": "capture_unavailable"})
                    return
                self._send_bytes(200, "image/png", png, {
                    "X-Frame-Seq": seq, "X-Frame-Age-Ms": age_ms, "X-Frame-Wait-Ms": wait_ms, "X-Encode-Ms": enc_ms,
                })
                return
            self._send_json(404, {"error": "not_found"})

        def do_POST(self):
            if not self._authorized():
                self._send_json(401, {"error": "unauthorized"}, close=True)
                return
            parsed = urllib.parse.urlparse(self.path)
            data, code, err = self._read_json()
            if data is None:
                self._send_json(
                    code,
                    {"ok": False, "error": err},
                    close=True,
                    extra_headers={"X-Fast-Daemon-Not-Dispatched": "1"},
                )
                return
            if parsed.path == "/cancel":
                op_id = str(data.get("op_id", ""))[:64]
                state.fast_input.cancel_active(op_id)
                self._send_json(200, {"ok": True})
                return
            if parsed.path == "/shutdown":
                state.fast_input.begin_shutdown()
                self._send_json(200, {"ok": True}, close=True)
                if state.server is not None:
                    threading.Thread(target=state.server.shutdown, daemon=True).start()
                return
            if parsed.path in ("/click", "/move", "/glide", "/button", "/scroll", "/drag", "/type", "/key"):
                try:
                    self._send_json(200, state.run_input(parsed.path[1:], data))
                except UnsupportedInputError as exc:
                    self._send_json(
                        422,
                        {"ok": False, "unsupported": True, "reason": str(exc)},
                        extra_headers={"X-Fast-Daemon-Not-Dispatched": "1"},
                    )
                except InputCancelledError:
                    self._send_json(409, {"ok": False, "error": "cancelled"})
                except InputValidationError as exc:
                    self._send_json(
                        400,
                        {"ok": False, "unsupported": True, "error": str(exc), "reason": str(exc)},
                        extra_headers={"X-Fast-Daemon-Not-Dispatched": "1"},
                    )
                except Exception:
                    self._send_json(503, {"ok": False, "error": "input_failed"})
                return
            self._send_json(404, {"error": "not_found"})

    return Handler


def main():
    token = load_bearer_token()
    if len(token) < 32:
        sys.stderr.write("[fast-daemon] bearer token missing or shorter than 32 characters\\n")
        sys.exit(1)

    daemon_host = os.environ.get("DAEMON_HOST", "0.0.0.0")
    daemon_port = int(os.environ.get("DAEMON_PORT", "0"))
    # Avoid repeating the standalone uppercase X11 display env name inside the TS template literal.
    display_name = os.environ.get("X11_DISPLAY") or os.environ.get("display".upper(), ":0")
    env_width = int(os.environ.get("SCREEN_WIDTH", "1440"))
    env_height = int(os.environ.get("SCREEN_HEIGHT", "900"))
    capture_fps = max(1, min(60, int(os.environ.get("CAPTURE_FPS", "20"))))
    jpeg_quality = os.environ.get("JPEG_QUALITY", "6")

    fast_input = X11FastInput(display_name)
    width = fast_input.screen_width if fast_input.screen_width > 0 else env_width
    height = fast_input.screen_height if fast_input.screen_height > 0 else env_height
    capture = X11ScreenCapture(display_name, width, height, capture_fps, jpeg_quality)

    state = DaemonState(token, fast_input, capture)
    srv = BoundedHttp11Server((daemon_host, daemon_port), make_handler(state))
    state.server = srv
    bound_port = srv.server_address[1]

    def handle_signal(_signum, _frame):
        fast_input.begin_shutdown()
        threading.Thread(target=srv.shutdown, daemon=True).start()

    signal.signal(signal.SIGTERM, handle_signal)
    signal.signal(signal.SIGINT, handle_signal)

    ready_file = os.environ.get("DAEMON_READY_FILE", "").strip()
    if ready_file:
        tmp_ready = ready_file + ".tmp"
        with open(tmp_ready, "w", encoding="utf-8") as handle:
            handle.write(f"{bound_port}\\n")
        os.replace(tmp_ready, ready_file)

    sys.stdout.write(
        f"[fast-daemon] listening on {daemon_host}:{bound_port} input={fast_input.mode} capture={capture.mode}\\n"
    )
    sys.stdout.flush()
    try:
        srv.serve_forever()
    finally:
        srv.server_close()
        capture.close()
        fast_input.close()


if __name__ == "__main__":
    main()
`;

export const FAST_DAEMON_SCRIPT = `${FAST_DAEMON_CORE_SCRIPT}\n${FAST_DAEMON_CAPTURE_SCRIPT}\n${FAST_DAEMON_SERVER_SCRIPT}`;
