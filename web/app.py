from hmac import compare_digest
from ipaddress import ip_address
from json import dumps
from logging import INFO, basicConfig, getLogger
from os import getenv, path
from pathlib import Path
from queue import Queue
from re import compile
from secrets import token_hex
from socket import getaddrinfo
from subprocess import PIPE, STDOUT, Popen, run
from sys import executable, platform
from threading import Lock, Thread
from time import localtime, strftime, time
from typing import Optional
from urllib.parse import quote, urlparse
from uuid import uuid4

from flask import Flask, Response, jsonify, render_template, request
from psutil import cpu_percent, net_io_counters, virtual_memory

basicConfig(level=INFO, format="%(asctime)s [%(levelname)s] %(message)s")
logger = getLogger(__name__)

BASE_DIR = Path(__file__).resolve().parent.parent
PYTHON_EXE = str(BASE_DIR / ".venv" / "Scripts" / "python.exe")

if not path.exists(PYTHON_EXE):
    PYTHON_EXE = executable

_LIST_NAME_RE = compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}\.txt$")

app = Flask(
    __name__,
    template_folder=str(BASE_DIR / "web" / "templates"),
    static_folder=str(BASE_DIR / "web" / "static"),
)

active_processes = {}
log_subscribers = []
log_history = []
max_history_len = 500
process_lock = Lock()

METHODS_L7 = [
    "CFB",
    "BYPASS",
    "GET",
    "POST",
    "OVH",
    "STRESS",
    "DYN",
    "SLOW",
    "HEAD",
    "NULL",
    "COOKIE",
    "PPS",
    "EVEN",
    "GSB",
    "DGB",
    "AVB",
    "CFBUAM",
    "APACHE",
    "XMLRPC",
    "BOT",
    "DOWNLOADER",
    "KILLER",
    "TOR",
    "RHEX",
    "STOMP",
]

METHODS_L4 = [
    "TCP",
    "UDP",
    "SYN",
    "VSE",
    "MINECRAFT",
    "MCBOT",
    "CONNECTION",
    "CPS",
    "FIVEM",
    "FIVEM-TOKEN",
    "TS3",
    "MCPE",
    "ICMP",
    "OVH-UDP",
]

METHODS_AMP = ["MEM", "NTP", "DNS", "ARD", "CLDAP", "CHAR", "RDP"]

ALL_METHODS = set(METHODS_L7 + METHODS_L4 + METHODS_AMP)

VALID_SOCKS_TYPES = {0, 1, 4, 5, 6}

_SAFE_DOMAIN_RE = compile(r"^(?:[a-zA-Z0-9](?:[a-zA-Z0-9\-]{0,61}[a-zA-Z0-9])?\.)+[a-zA-Z]{2,}$")


def _is_private_or_loopback(host: str) -> bool:
    """Reject a host unless every address it resolves to is globally routable."""
    try:
        addresses = {entry[4][0] for entry in getaddrinfo(host, None)}
    except OSError:
        return True
    if not addresses:
        return True
    for raw_address in addresses:
        try:
            addr = ip_address(raw_address.split("%", 1)[0])
        except ValueError:
            return True
        if not addr.is_global:
            return True
    return False


def _validate_hostname(host: str) -> Optional[str]:
    host = host.strip().lstrip("[").rstrip("]")
    if not host or len(host) > 253:
        return None
    try:
        return str(ip_address(host))
    except ValueError:
        pass
    if not _SAFE_DOMAIN_RE.match(host):
        return None
    return host.lower()


def _parse_host_port(raw: str, default_port: int = 80) -> Optional[tuple[str, int]]:
    """Parse a host or URL and return a validated (host, port) pair."""
    value = raw.strip()
    if not value:
        return None
    if "://" not in value:
        value = "http://" + value
    try:
        parsed = urlparse(value)
        if parsed.scheme.lower() not in ("http", "https"):
            return None
        if parsed.username or parsed.password:
            return None
        host = _validate_hostname(parsed.hostname or "")
        if not host:
            return None
        port = parsed.port or default_port
    except ValueError:
        return None
    if not 1 <= port <= 65535:
        return None
    return host, port


def _validate_public_url(raw: str) -> Optional[str]:
    raw = raw.strip()
    if not raw.startswith("http://") and not raw.startswith("https://"):
        raw = "http://" + raw
    try:
        parsed = urlparse(raw)
        scheme = parsed.scheme.lower()
        if scheme not in ("http", "https"):
            return None
        if parsed.username or parsed.password:
            return None
        hostname = _validate_hostname(parsed.hostname or "")
        if not hostname or _is_private_or_loopback(hostname):
            return None
        host_part = f"[{hostname}]" if ":" in hostname else hostname
        port_part = f":{parsed.port}" if parsed.port else ""
        path_part = parsed.path if parsed.path else "/"
        query_part = f"?{parsed.query}" if parsed.query else ""
        return f"{scheme}://{host_part}{port_part}{path_part}{query_part}"
    except Exception:
        return None


def _safe_int(value, default: int, lo: int, hi: int) -> int:
    try:
        v = int(value)
        return max(lo, min(hi, v))
    except (TypeError, ValueError):
        return default


def _list_name(value, default: Optional[str]) -> Optional[str]:
    """Return a bare .txt filename, or ``default`` for invalid input."""
    candidate = Path(str(value or "").strip()).name
    return candidate if _LIST_NAME_RE.match(candidate) else default


def broadcast_log(line):
    global log_history
    timestamp = strftime("%H:%M:%S")
    entry = {"time": timestamp, "text": line}
    with process_lock:
        log_history.append(entry)
        if len(log_history) > max_history_len:
            log_history.pop(0)
        subscribers = list(log_subscribers)
    for q in subscribers:
        q.put(entry)


def monitor_process(task_id, process):
    broadcast_log(f"[INFO] Process {task_id} initialized.")
    while True:
        line = process.stdout.readline()
        if not line and process.poll() is not None:
            break
        if line:
            decoded = line.decode("utf-8", errors="ignore").strip()
            if decoded:
                broadcast_log(f"[{task_id}] {decoded}")

    returncode = process.poll()
    broadcast_log(f"[INFO] Process {task_id} terminated with exit code {returncode}.")
    with process_lock:
        if task_id in active_processes:
            active_processes[task_id]["status"] = "FINISHED"
            active_processes[task_id]["end_time"] = time()


@app.route("/")
def index():
    return render_template("index.html")


@app.route("/api/methods", methods=["GET"])
def get_methods():
    return jsonify(
        {
            "layer7": sorted(METHODS_L7),
            "layer4": sorted(METHODS_L4),
            "amplification": sorted(METHODS_AMP),
            "socks_types": [
                {"id": 0, "name": "0 - ALL (Config)"},
                {"id": 1, "name": "1 - HTTP"},
                {"id": 4, "name": "4 - SOCKS4"},
                {"id": 5, "name": "5 - SOCKS5"},
                {"id": 6, "name": "6 - RANDOM"},
            ],
        }
    )


@app.route("/api/system/stats", methods=["GET"])
def get_system_stats():
    cpu = cpu_percent(interval=None)
    ram = virtual_memory()
    net = net_io_counters()

    with process_lock:
        running_count = sum(1 for p in active_processes.values() if p["status"] == "RUNNING")

    return jsonify(
        {
            "cpu_percent": cpu,
            "ram_percent": ram.percent,
            "ram_used_gb": round(ram.used / (1024**3), 2),
            "ram_total_gb": round(ram.total / (1024**3), 2),
            "bytes_sent": net.bytes_sent,
            "bytes_recv": net.bytes_recv,
            "packets_sent": net.packets_sent,
            "packets_recv": net.packets_recv,
            "active_attacks": running_count,
        }
    )


@app.route("/api/files/info", methods=["GET"])
def get_files_info():
    useragents_path = BASE_DIR / "files" / "useragent.txt"
    referers_path = BASE_DIR / "files" / "referers.txt"
    proxies_dir = BASE_DIR / "files" / "proxies"

    ua_count = 0
    ref_count = 0
    proxy_files = []

    if useragents_path.exists():
        with open(useragents_path, "r", encoding="utf-8", errors="ignore") as f:
            ua_count = sum(1 for line in f if line.strip())

    if referers_path.exists():
        with open(referers_path, "r", encoding="utf-8", errors="ignore") as f:
            ref_count = sum(1 for line in f if line.strip())

    if proxies_dir.exists():
        for p in proxies_dir.glob("*.txt"):
            proxy_files.append(p.name)

    return jsonify(
        {"useragents_count": ua_count, "referers_count": ref_count, "proxy_files": proxy_files}
    )


@app.route("/api/attacks/start", methods=["POST"])
def start_attack():
    data = request.get_json() or {}
    layer = str(data.get("layer", "L7")).strip().upper()
    method = str(data.get("method", "")).strip().upper()
    target = str(data.get("target", "")).strip()

    if layer not in {"L7", "L4", "AMP"}:
        return jsonify({"success": False, "error": "Invalid layer."}), 400

    allowed_methods = {m: m for m in ALL_METHODS}
    safe_method = allowed_methods.get(method)
    if safe_method is None:
        return jsonify({"success": False, "error": "Invalid method."}), 400

    if not target:
        return jsonify({"success": False, "error": "Target is required."}), 400

    if layer == "L7":
        validated_target = _validate_public_url(target)
        if not validated_target:
            return jsonify({"success": False, "error": "Invalid or non-public target URL."}), 400
        target = validated_target
    else:
        parsed_target = _parse_host_port(target)
        if not parsed_target:
            return jsonify({"success": False, "error": "Invalid target hostname or IP."}), 400
        target_host, target_port = parsed_target
        target = (
            f"[{target_host}]:{target_port}"
            if ":" in target_host
            else f"{target_host}:{target_port}"
        )

    threads = _safe_int(data.get("threads", 100), 100, 1, 2000)
    duration = _safe_int(data.get("duration", 60), 60, 1, 86400)

    start_py = str(BASE_DIR / "start.py")
    attack_args = [safe_method, target]

    if layer == "L7":
        socks_type = _safe_int(data.get("socks_type", 0), 0, 0, 6)
        if socks_type not in VALID_SOCKS_TYPES:
            socks_type = 0
        rpc = _safe_int(data.get("rpc", 10), 10, 1, 10000)
        proxylist = _list_name(data.get("proxylist", "http.txt"), "http.txt")
        attack_args.extend([str(socks_type), str(threads), proxylist, str(rpc), str(duration)])
    else:
        attack_args.extend([str(threads), str(duration)])
        if method in METHODS_AMP:
            amp_file = _list_name(data.get("reflector", ""), None)
            if amp_file is not None:
                attack_args.append(amp_file)
        else:
            proxy_type = _safe_int(data.get("socks_type", 0), 0, 0, 6)
            if proxy_type not in VALID_SOCKS_TYPES:
                proxy_type = 0
            proxy_file = _list_name(data.get("proxylist", ""), None)
            if proxy_file is not None:
                attack_args.extend([str(proxy_type), proxy_file])

    task_id = str(uuid4())[:8]

    if any(argument.startswith("-") for argument in attack_args[1:]):
        return jsonify({"success": False, "error": "Invalid target."}), 400

    try:
        proc = Popen(
            [PYTHON_EXE, start_py, "@web-attack"],
            cwd=str(BASE_DIR),
            stdout=PIPE,
            stderr=STDOUT,
            stdin=PIPE,
            shell=False,
        )

        stdin = proc.stdin
        if stdin is None:
            proc.terminate()
            return jsonify({"success": False, "error": "Failed to start process."}), 500

        try:
            stdin.write(dumps({"args": attack_args}).encode("utf-8") + b"\n")
            stdin.close()
        except OSError:
            proc.terminate()
            logger.exception("Failed to send task %s", task_id)
            return jsonify({"success": False, "error": "Failed to start process."}), 500

        with process_lock:
            active_processes[task_id] = {
                "id": task_id,
                "pid": proc.pid,
                "layer": layer,
                "method": safe_method,
                "target": target,
                "threads": threads,
                "duration": duration,
                "start_time": time(),
                "status": "RUNNING",
                "process": proc,
            }

        t = Thread(target=monitor_process, args=(task_id, proc), daemon=True)
        t.start()

        return jsonify(
            {
                "success": True,
                "task_id": task_id,
                "pid": proc.pid,
            }
        )
    except Exception:
        logger.exception("Failed to start process for task %s", task_id)
        return jsonify({"success": False, "error": "Failed to start process."}), 500


@app.route("/api/attacks/active", methods=["GET"])
def get_active_attacks():
    results = []
    with process_lock:
        for item in active_processes.values():
            elapsed = int(time() - item["start_time"])
            results.append(
                {
                    "id": item["id"],
                    "pid": item["pid"],
                    "layer": item["layer"],
                    "method": item["method"],
                    "target": item["target"],
                    "threads": item["threads"],
                    "duration": item["duration"],
                    "elapsed": elapsed,
                    "remaining": max(0, item["duration"] - elapsed)
                    if item["status"] == "RUNNING"
                    else 0,
                    "status": item["status"],
                    "start_time": strftime("%H:%M:%S", localtime(item["start_time"])),
                }
            )
    return jsonify(results)


@app.route("/api/attacks/stop", methods=["POST"])
def stop_attack():
    data = request.get_json() or {}
    target_id = data.get("id", "all")
    stopped = []

    with process_lock:
        for tid, item in list(active_processes.items()):
            if (target_id == "all" or target_id == tid) and item["status"] == "RUNNING":
                try:
                    item["process"].terminate()
                    item["status"] = "STOPPED"
                    stopped.append(tid)
                    broadcast_log(f"[INFO] Process {tid} manually terminated.")
                except Exception:
                    logger.exception("Failed to stop process %s", tid)
                    broadcast_log(f"[ERROR] Failed to stop process {tid}.")

    return jsonify({"success": True, "stopped": stopped})


@app.route("/api/tools/ping", methods=["POST"])
def tool_ping():
    data = request.get_json() or {}
    raw = str(data.get("target", "")).strip()
    if not raw:
        return jsonify({"success": False, "error": "Target host is required."}), 400

    parsed_target = _parse_host_port(raw)
    if not parsed_target:
        return jsonify({"success": False, "error": "Invalid hostname."}), 400
    host = parsed_target[0]

    try:
        try:
            import importlib

            icmplib = importlib.import_module("icmplib")
            result = icmplib.ping(host, count=4, interval=0.2, timeout=2)
            return jsonify(
                {
                    "success": True,
                    "target": host,
                    "address": result.address,
                    "alive": result.is_alive,
                    "avg_rtt": round(result.avg_rtt, 2) if result.is_alive else 0,
                    "min_rtt": round(result.min_rtt, 2) if result.is_alive else 0,
                    "max_rtt": round(result.max_rtt, 2) if result.is_alive else 0,
                    "packets_sent": result.packets_sent,
                    "packets_received": result.packets_received,
                    "packet_loss": result.packet_loss,
                }
            )
        except Exception:
            flag = "-n" if platform.startswith("win") else "-c"
            res = run(["ping", flag, "4", host], capture_output=True, text=True, timeout=10)
            alive = res.returncode == 0
            return jsonify(
                {
                    "success": True,
                    "target": host,
                    "address": host,
                    "alive": alive,
                    "output": res.stdout.strip(),
                }
            )
    except Exception:
        logger.exception("Ping failed for host %s", host)
        return jsonify({"success": False, "error": "Ping failed."}), 500


try:
    import jwt
except ImportError:
    import importlib

    jwt = importlib.import_module("jwt")

WEB_HOST = getenv("WEB_HOST", "127.0.0.1")
WEB_PORT = int(getenv("WEB_PORT", "5000"))
PANEL_SECRET = getenv("PANEL_SECRET") or getenv("JWT_SECRET")
JWT_SECRET_KEY = getenv("JWT_SECRET") or PANEL_SECRET or token_hex(64)
AUTH_COOKIE = "mhddos_token"


def create_jwt_token(payload: dict) -> str:
    return jwt.encode(payload, JWT_SECRET_KEY, algorithm="HS512")


def verify_jwt_token(token: str) -> Optional[dict]:
    if not token:
        return None
    try:
        return jwt.decode(token, JWT_SECRET_KEY, algorithms=["HS512"])
    except Exception:
        return None


def _request_token() -> str:
    return (
        request.headers.get("X-API-Key")
        or request.headers.get("Authorization", "").removeprefix("Bearer ").strip()
        or request.cookies.get(AUTH_COOKIE)
        or ""
    )


def _is_loopback_request() -> bool:
    return request.remote_addr in {"127.0.0.1", "::1", "::ffff:127.0.0.1"}


@app.route("/api/auth/token", methods=["POST"])
def auth_token():
    if PANEL_SECRET:
        data = request.get_json(silent=True) or {}
        provided = request.headers.get("X-Panel-Secret") or str(data.get("secret", ""))
        if not provided or not compare_digest(
            provided.encode("utf-8"), PANEL_SECRET.encode("utf-8")
        ):
            return jsonify({"success": False, "error": "Invalid panel secret."}), 401
    elif not _is_loopback_request():
        return (
            jsonify(
                {
                    "success": False,
                    "error": "Token bootstrap is limited to localhost. "
                    "Set PANEL_SECRET or JWT_SECRET for remote access.",
                }
            ),
            403,
        )

    payload = {
        "sub": "admin",
        "role": "admin",
        "iat": int(time()),
        "exp": int(time()) + 86400,
    }
    token = create_jwt_token(payload)
    response = jsonify({"success": True, "token": token, "expires_in": 86400})
    response.set_cookie(
        AUTH_COOKIE,
        token,
        max_age=86400,
        httponly=True,
        samesite="Strict",
        path="/",
    )
    return response


@app.route("/api/auth/verify", methods=["GET"])
def auth_verify():
    payload = verify_jwt_token(_request_token())
    if payload:
        return jsonify({"valid": True, "user": payload})
    return jsonify({"valid": False, "error": "Invalid or expired JWT token"}), 401


@app.before_request
def check_auth():
    pth = request.path
    if not pth.startswith("/api/") or pth.startswith("/api/auth/"):
        return None

    if verify_jwt_token(_request_token()):
        return None
    return jsonify({"success": False, "error": "Unauthorized: Invalid or expired JWT token."}), 401


@app.after_request
def add_security_headers(response):
    response.headers.setdefault("X-Content-Type-Options", "nosniff")
    response.headers.setdefault("X-Frame-Options", "DENY")
    response.headers.setdefault("Referrer-Policy", "no-referrer")
    response.headers.setdefault("Permissions-Policy", "geolocation=(), microphone=(), camera=()")
    return response


@app.route("/api/tools/check", methods=["POST"])
def tool_check():
    data = request.get_json() or {}
    raw = data.get("target", "").strip()
    if not raw:
        return jsonify({"success": False, "error": "Target URL is required."}), 400

    target = _validate_public_url(raw)
    if not target:
        return jsonify({"success": False, "error": "Invalid or non-public target URL."}), 400

    try:
        import requests as req_lib

        start_t = time()
        resp = req_lib.get(
            target,
            timeout=10,
            headers={"User-Agent": "MHDDoS-WebClient/2.4.4"},
            allow_redirects=False,
        )
        duration_ms = round((time() - start_t) * 1000, 2)

        return jsonify(
            {
                "success": True,
                "url": target,
                "status_code": resp.status_code,
                "status_text": resp.reason,
                "response_time_ms": duration_ms,
                "server": resp.headers.get("Server", "Unknown"),
                "content_type": resp.headers.get("Content-Type", "Unknown"),
                "content_length": len(resp.content),
                "online": resp.status_code < 500,
            }
        )
    except Exception:
        logger.exception("HTTP check failed for %s", target)
        return jsonify({"success": False, "error": "Request failed."}), 500


@app.route("/api/tools/info", methods=["POST"])
def tool_info():
    data = request.get_json() or {}
    raw = data.get("target", "").strip()
    if not raw:
        return jsonify({"success": False, "error": "Domain or IP is required."}), 400

    parsed_target = _parse_host_port(raw)
    if not parsed_target:
        return jsonify({"success": False, "error": "Invalid hostname or IP."}), 400
    host = parsed_target[0]

    try:
        import requests as req_lib

        resp = req_lib.get(f"https://ipwhois.app/json/{quote(host, safe='')}", timeout=8)
        info = resp.json()
        return jsonify(
            {
                "success": info.get("success", False),
                "ip": info.get("ip", host),
                "country": info.get("country", "Unknown"),
                "country_code": info.get("country_code", ""),
                "city": info.get("city", "Unknown"),
                "region": info.get("region", "Unknown"),
                "isp": info.get("isp", "Unknown"),
                "org": info.get("org", "Unknown"),
                "asn": info.get("asn", "Unknown"),
                "latitude": info.get("latitude", 0),
                "longitude": info.get("longitude", 0),
            }
        )
    except Exception:
        logger.exception("IP info lookup failed for %s", host)
        return jsonify({"success": False, "error": "Lookup failed."}), 500


@app.route("/api/tools/dns", methods=["POST"])
def tool_dns():
    data = request.get_json() or {}
    raw = data.get("target", "").strip()
    if not raw:
        return jsonify({"success": False, "error": "Domain is required."}), 400

    parsed_target = _parse_host_port(raw)
    if not parsed_target:
        return jsonify({"success": False, "error": "Invalid domain."}), 400
    domain = parsed_target[0]

    records = {}
    try:
        import dns.resolver

        res = dns.resolver.Resolver()
        res.timeout = 2
        res.lifetime = 2

        for qtype in ["A", "AAAA", "MX", "NS", "TXT"]:
            try:
                answers = res.resolve(domain, qtype)
                records[qtype] = [str(rdata) for rdata in answers]
            except Exception:
                records[qtype] = []

        return jsonify({"success": True, "domain": domain, "records": records})
    except Exception:
        logger.exception("DNS lookup failed for %s", domain)
        return jsonify({"success": False, "error": "DNS lookup failed."}), 500


@app.route("/api/logs/stream")
def stream_logs():
    def event_stream():
        q = Queue()
        with process_lock:
            log_subscribers.append(q)
            initial = list(log_history)

        for item in initial:
            yield f"data: {dumps(item)}\n\n"

        try:
            while True:
                item = q.get()
                yield f"data: {dumps(item)}\n\n"
        except GeneratorExit:
            with process_lock:
                if q in log_subscribers:
                    log_subscribers.remove(q)

    return Response(event_stream(), mimetype="text/event-stream")


if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser(description="MHDDoS Web Control Panel")
    parser.add_argument("--host", default=WEB_HOST, help="Host to listen on (default: 127.0.0.1)")
    parser.add_argument(
        "--port", type=int, default=WEB_PORT, help="Port to listen on (default: 5000)"
    )
    args = parser.parse_args()

    if args.host not in {"127.0.0.1", "localhost", "::1"} and not PANEL_SECRET:
        parser.error(
            "Refusing to listen on a non-loopback host without PANEL_SECRET or JWT_SECRET."
        )

    app.run(host=args.host, port=args.port, debug=False, threaded=True)
