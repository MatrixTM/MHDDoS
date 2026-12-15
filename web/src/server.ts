import express, {Request, Response, NextFunction} from 'express';
import path from 'path';
import {spawn, ChildProcessWithoutNullStreams, execSync, execFile, execFileSync} from 'child_process';
import {promisify} from 'util';
import * as os from 'os';
import * as fs from 'fs';
import * as net from 'net';
import * as dns from 'dns/promises';
import {randomBytes, timingSafeEqual} from 'crypto';

const app = express();
const execFileAsync = promisify(execFile);

const args = process.argv.slice(2);
const getArg = (flag: string) => {
    const idx = args.indexOf(flag);
    return idx !== -1 && args[idx + 1] ? args[idx + 1] : null;
};

const HOST = getArg('--host') || process.env.WEB_HOST || process.env.HOST || '127.0.0.1';
const PORT = parseInt(getArg('--port') || process.env.WEB_PORT || process.env.PORT || '5000', 10);

const BASE_DIR = path.resolve(__dirname, '..', '..');
const PYTHON_EXE = fs.existsSync(path.join(BASE_DIR, '.venv', 'Scripts', 'python.exe'))
    ? path.join(BASE_DIR, '.venv', 'Scripts', 'python.exe')
    : 'python';

import jwt from 'jsonwebtoken';

const CONFIGURED_SECRET = process.env.PANEL_SECRET || process.env.JWT_SECRET || getArg('--jwt-secret') || '';
const JWT_SECRET = process.env.JWT_SECRET || getArg('--jwt-secret') || CONFIGURED_SECRET || randomBytes(64).toString('hex');
const AUTH_COOKIE = 'mhddos_token';
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);

if (!LOOPBACK_HOSTS.has(HOST) && !CONFIGURED_SECRET) {
    console.error('[MHDDoS Panel] Refusing to listen on a non-loopback host without PANEL_SECRET or JWT_SECRET.');
    process.exit(1);
}

app.disable('x-powered-by');

app.use((_req: Request, res: Response, next: NextFunction) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Permissions-Policy', 'geolocation=(), microphone=(), camera=()');
    next();
});

// The panel is same-origin. Do not enable wildcard CORS: it would let any
// website read the bootstrap token issued below.
app.use(express.json({limit: '64kb'}));

function parseCookies(header: string | undefined): Record<string, string> {
    const cookies: Record<string, string> = {};
    if (!header) return cookies;
    header.split(';').forEach(part => {
        const idx = part.indexOf('=');
        if (idx === -1) return;
        const name = part.slice(0, idx).trim();
        if (!name) return;
        try {
            cookies[name] = decodeURIComponent(part.slice(idx + 1).trim());
        } catch {
            cookies[name] = part.slice(idx + 1).trim();
        }
    });
    return cookies;
}

function safeEqual(a: string, b: string): boolean {
    const left = Buffer.from(a);
    const right = Buffer.from(b);
    return left.length === right.length && timingSafeEqual(left, right);
}

function isLoopbackAddress(address: string | undefined): boolean {
    return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';
}

function headerString(value: string | string[] | undefined): string {
    return typeof value === 'string' ? value : Array.isArray(value) ? value[0] ?? '' : '';
}

function requestToken(req: Request): string {
    const apiKey = headerString(req.headers['x-api-key']);
    const headerToken = apiKey || headerString(req.headers.authorization).replace(/^Bearer\s+/i, '');
    if (headerToken) return headerToken;
    return parseCookies(req.headers.cookie)[AUTH_COOKIE] || '';
}

// ── Auth Endpoints ──
app.post('/api/auth/token', (req: Request, res: Response) => {
    if (CONFIGURED_SECRET) {
        const provided = headerString(req.headers['x-panel-secret']) || (typeof req.body?.secret === 'string' ? req.body.secret : '');
        if (!provided || !safeEqual(provided, CONFIGURED_SECRET)) {
            res.status(401).json({success: false, error: 'Invalid panel secret.'});
            return;
        }
    } else if (!isLoopbackAddress(req.socket.remoteAddress)) {
        res.status(403).json({
            success: false,
            error: 'Token bootstrap is limited to localhost. Set PANEL_SECRET or JWT_SECRET for remote access.',
        });
        return;
    }

    const token = jwt.sign(
        {sub: 'admin', role: 'admin'},
        JWT_SECRET,
        {algorithm: 'HS512', expiresIn: '24h'}
    );
    res.cookie(AUTH_COOKIE, token, {httpOnly: true, sameSite: 'strict', maxAge: 86400 * 1000, path: '/'});
    res.json({success: true, token, expires_in: 86400});
});

app.get('/api/auth/verify', (req: Request, res: Response) => {
    try {
        const decoded = jwt.verify(requestToken(req), JWT_SECRET, {algorithms: ['HS512']});
        res.json({valid: true, user: decoded});
    } catch {
        res.status(401).json({valid: false, error: 'Invalid or expired JWT token'});
    }
});

// ── Auth Middleware ──
app.use((req: Request, res: Response, next: NextFunction) => {
    // Static assets and the auth endpoints are public; every other /api route
    // requires a valid token. Do not exempt arbitrary paths by extension.
    if (!req.path.startsWith('/api/') || req.path.startsWith('/api/auth/')) return next();

    try {
        jwt.verify(requestToken(req), JWT_SECRET, {algorithms: ['HS512']});
        next();
    } catch {
        res.status(401).json({success: false, error: 'Unauthorized: Invalid or expired JWT token'});
    }
});

app.use(express.static(path.join(__dirname, '..', 'public')));

interface TaskEntry {
    id: string;
    pid: number;
    layer: string;
    method: string;
    target: string;
    threads: number;
    duration: number;
    startTime: number;
    status: 'RUNNING' | 'FINISHED' | 'STOPPED';
    process: ChildProcessWithoutNullStreams;
}

interface LogEntry {
    time: string;
    text: string;
}

const activeTasks = new Map<string, TaskEntry>();
const logHistory: LogEntry[] = [];
const sseClients = new Set<Response>();

const MAX_LOG_HISTORY = 500;

function ts(): string {
    return new Date().toTimeString().slice(0, 8);
}

function broadcastLog(text: string) {
    const entry: LogEntry = {time: ts(), text};
    logHistory.push(entry);
    if (logHistory.length > MAX_LOG_HISTORY) logHistory.shift();
    const data = JSON.stringify(entry);
    sseClients.forEach(client => {
        try {
            client.write(`data: ${data}\n\n`);
        } catch {
            sseClients.delete(client);
        }
    });
}

const L7_METHODS = ['APACHE', 'AVB', 'BOT', 'BYPASS', 'CFB', 'CFBUAM', 'COOKIE', 'DGB', 'DOWNLOADER', 'DYN', 'EVEN', 'GET', 'GSB', 'HEAD', 'KILLER', 'NULL', 'OVH', 'POST', 'PPS', 'RHEX', 'SLOW', 'STOMP', 'STRESS', 'TOR', 'XMLRPC'];
const L4_METHODS = ['CONNECTION', 'CPS', 'FIVEM', 'FIVEM-TOKEN', 'ICMP', 'MCBOT', 'MCPE', 'MINECRAFT', 'OVH-UDP', 'SYN', 'TCP', 'TS3', 'UDP', 'VSE'];
const AMP_METHODS = ['ARD', 'CHAR', 'CLDAP', 'DNS', 'MEM', 'NTP', 'RDP'];
const ALL_METHODS = new Set([...L7_METHODS, ...L4_METHODS, ...AMP_METHODS]);
const VALID_SOCKS_TYPES = new Set([0, 1, 4, 5, 6]);
const LIST_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}\.txt$/;

function safeInt(value: unknown, fallback: number, lo: number, hi: number): number {
    const n = typeof value === 'number' ? value : parseInt(String(value ?? ''), 10);
    if (!Number.isFinite(n)) return fallback;
    return Math.max(lo, Math.min(hi, Math.trunc(n)));
}

function listName(value: unknown, fallback: string | null): string | null {
    const name = path.basename(String(value ?? '').trim());
    return LIST_NAME_RE.test(name) ? name : fallback;
}

function normalizeHostname(raw: string): string | null {
    const host = raw.trim().replace(/^\[|\]$/g, '').toLowerCase();
    if (!host || host.length > 253) return null;
    if (net.isIP(host)) return host;
    const labels = host.split('.');
    if (labels.length < 2) return null;
    if (labels.some(l => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(l))) return null;
    return host;
}

function parseHostPort(raw: string, defaultPort = 80): {host: string; port: number} | null {
    let value = String(raw ?? '').trim();
    if (!value) return null;
    if (!/^https?:\/\//i.test(value)) value = 'http://' + value;
    try {
        const parsed = new URL(value);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
        if (parsed.username || parsed.password) return null;
        const host = normalizeHostname(parsed.hostname);
        if (!host) return null;
        const port = parsed.port ? parseInt(parsed.port, 10) : defaultPort;
        if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
        return {host, port};
    } catch {
        return null;
    }
}

function parseIPv6(ip: string): number[] | null {
    const lower = ip.toLowerCase();
    if (lower.includes('%')) return null;
    const parts = lower.split('::');
    if (parts.length > 2) return null;
    const expandV4 = (items: string[]): string[] | null => {
        if (!items.length) return items;
        const last = items[items.length - 1];
        if (!last.includes('.')) return items;
        const octets = last.split('.').map(Number);
        if (octets.length !== 4 || octets.some(o => !Number.isInteger(o) || o < 0 || o > 255)) return null;
        return [...items.slice(0, -1), ((octets[0] << 8) | octets[1]).toString(16), ((octets[2] << 8) | octets[3]).toString(16)];
    };
    const left = expandV4(parts[0] ? parts[0].split(':') : []);
    const right = expandV4(parts.length === 2 && parts[1] ? parts[1].split(':') : []);
    if (!left || !right) return null;
    if (parts.length === 1 && left.length !== 8) return null;
    const missing = 8 - (left.length + right.length);
    if (parts.length === 2 && missing < 0) return null;
    const groups = [...left, ...Array(Math.max(0, missing)).fill('0'), ...right].map(x => parseInt(x, 16));
    if (groups.length !== 8 || groups.some(g => !Number.isInteger(g) || g < 0 || g > 0xffff)) return null;
    return groups;
}

function isPublicIPv4(ip: string): boolean {
    const octets = ip.split('.').map(Number);
    if (octets.length !== 4 || octets.some(o => !Number.isInteger(o) || o < 0 || o > 255)) return false;
    const [a, b, c] = octets;
    if (a === 0 || a === 10 || a === 127) return false;
    if (a === 100 && b >= 64 && b <= 127) return false;
    if (a === 169 && b === 254) return false;
    if (a === 172 && b >= 16 && b <= 31) return false;
    if (a === 192 && b === 0 && (c === 0 || c === 2)) return false;
    if (a === 192 && b === 168) return false;
    if (a === 198 && (b === 18 || b === 19)) return false;
    if (a === 198 && b === 51 && c === 100) return false;
    if (a === 203 && b === 0 && c === 113) return false;
    if (a >= 224) return false;
    return true;
}

function isPublicIP(ip: string): boolean {
    const kind = net.isIP(ip);
    if (kind === 4) return isPublicIPv4(ip);
    if (kind !== 6) return false;
    const groups = parseIPv6(ip);
    if (!groups) return false;
    const [g0, g1] = groups;
    if (groups.slice(0, 6).every(g => g === 0)) return false;
    if (groups.slice(0, 5).every(g => g === 0) && groups[5] === 0xffff) {
        const mapped = `${groups[6] >> 8}.${groups[6] & 255}.${groups[7] >> 8}.${groups[7] & 255}`;
        return isPublicIPv4(mapped);
    }
    if ((g0 & 0xfe00) === 0xfc00) return false;
    if ((g0 & 0xffc0) === 0xfe80 || (g0 & 0xffc0) === 0xfec0) return false;
    if ((g0 & 0xff00) === 0xff00) return false;
    if (g0 === 0x2001 && g1 === 0x0db8) return false;
    if (g0 === 0x2001 && g1 === 0x0000) return false;
    if (g0 === 0x0064 && g1 === 0xff9b) return false;
    return true;
}

async function validatePublicUrl(raw: string): Promise<string | null> {
    const input = String(raw ?? '').trim();
    if (!input) return null;
    const prefixed = /^https?:\/\//i.test(input) ? input : `http://${input}`;
    let parsed: URL;
    try {
        parsed = new URL(prefixed);
    } catch {
        return null;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (parsed.username || parsed.password) return null;
    const host = normalizeHostname(parsed.hostname);
    if (!host) return null;
    if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) return null;

    let addresses: {address: string; family: number}[];
    if (net.isIP(host)) {
        addresses = [{address: host, family: net.isIP(host)}];
    } else {
        try {
            addresses = await dns.lookup(host, {all: true, verbatim: true});
        } catch {
            return null;
        }
    }
    if (!addresses.length || addresses.some(a => !isPublicIP(a.address))) return null;

    const hostPart = host.includes(':') ? `[${host}]` : host;
    const portPart = parsed.port ? `:${parsed.port}` : '';
    return `${parsed.protocol}//${hostPart}${portPart}${parsed.pathname || '/'}${parsed.search || ''}`;
}

app.get('/api/methods', (_req: Request, res: Response) => {
    res.json({
        layer7: [...L7_METHODS].sort(),
        layer4: [...L4_METHODS].sort(),
        amplification: [...AMP_METHODS].sort(),
        sockTypes: [
            {id: 0, name: '0 — ALL (Config)'},
            {id: 1, name: '1 — HTTP'},
            {id: 4, name: '4 — SOCKS4'},
            {id: 5, name: '5 — SOCKS5'},
            {id: 6, name: '6 — RANDOM'},
        ],
    });
});

app.get('/api/system/stats', (_req: Request, res: Response) => {
    const cpus = os.cpus();
    const totalMem = os.totalmem();
    const freeMem = os.freemem();
    const usedMem = totalMem - freeMem;

    let netSent = 0;
    let netRecv = 0;
    let pkSent = 0;
    let pkRecv = 0;

    try {
        if (process.platform === 'win32') {
            const raw = execSync('powershell -Command "Get-NetAdapterStatistics | Select-Object -Property SentBytes,ReceivedBytes,SentPackets,ReceivedPackets | ConvertTo-Json"', {timeout: 3000}).toString();
            const parsed = JSON.parse(raw);
            const entries = Array.isArray(parsed) ? parsed : [parsed];
            entries.forEach((e: any) => {
                netSent += e.SentBytes ?? 0;
                netRecv += e.ReceivedBytes ?? 0;
                pkSent += e.SentPackets ?? 0;
                pkRecv += e.ReceivedPackets ?? 0;
            });
        }
    } catch { /* fallback to zeros */
    }

    const runningCount = [...activeTasks.values()].filter(t => t.status === 'RUNNING').length;

    res.json({
        cpu_percent: Math.round(cpus.reduce((acc, c) => acc + (100 - c.times.idle / (Object.values(c.times).reduce((a, b) => a + b, 0)) * 100), 0) / cpus.length),
        ram_percent: Math.round((usedMem / totalMem) * 100),
        ram_used_gb: +(usedMem / 1e9).toFixed(2),
        ram_total_gb: +(totalMem / 1e9).toFixed(2),
        bytes_sent: netSent,
        bytes_recv: netRecv,
        packets_sent: pkSent,
        packets_recv: pkRecv,
        active_attacks: runningCount,
    });
});

app.get('/api/files/info', (_req: Request, res: Response) => {
    const uaPath = path.join(BASE_DIR, 'files', 'useragent.txt');
    const refPath = path.join(BASE_DIR, 'files', 'referers.txt');
    const proxiesDir = path.join(BASE_DIR, 'files', 'proxies');

    const countLines = (fp: string) => {
        if (!fs.existsSync(fp)) return 0;
        return fs.readFileSync(fp, 'utf8').split('\n').filter(l => l.trim()).length;
    };

    const proxyFiles = fs.existsSync(proxiesDir)
        ? fs.readdirSync(proxiesDir).filter(f => f.endsWith('.txt'))
        : [];

    res.json({
        useragents_count: countLines(uaPath),
        referers_count: countLines(refPath),
        proxy_files: proxyFiles,
    });
});

app.post('/api/attacks/start', async (req: Request, res: Response) => {
    const body = req.body ?? {};
    const layer = String(body.layer ?? 'L7').trim().toUpperCase();
    const method = String(body.method ?? '').trim().toUpperCase();
    const rawTarget = String(body.target ?? '').trim();

    if (!method || !rawTarget) {
        res.status(400).json({success: false, error: 'Method and Target are required.'});
        return;
    }
    if (!['L7', 'L4', 'AMP'].includes(layer)) {
        res.status(400).json({success: false, error: 'Invalid layer.'});
        return;
    }
    if (!ALL_METHODS.has(method)) {
        res.status(400).json({success: false, error: 'Invalid method.'});
        return;
    }
    if (layer === 'L7' && !L7_METHODS.includes(method)) {
        res.status(400).json({success: false, error: 'Method is not a Layer 7 method.'});
        return;
    }
    if (layer === 'L4' && !L4_METHODS.includes(method)) {
        res.status(400).json({success: false, error: 'Method is not a Layer 4 method.'});
        return;
    }
    if (layer === 'AMP' && !AMP_METHODS.includes(method)) {
        res.status(400).json({success: false, error: 'Method is not an amplification method.'});
        return;
    }

    let target: string;
    if (layer === 'L7') {
        const validatedTarget = await validatePublicUrl(rawTarget);
        if (!validatedTarget) {
            res.status(400).json({success: false, error: 'Invalid or non-public target URL.'});
            return;
        }
        target = validatedTarget;
    } else {
        const parsedTarget = parseHostPort(rawTarget);
        if (!parsedTarget) {
            res.status(400).json({success: false, error: 'Invalid target hostname or IP.'});
            return;
        }
        target = parsedTarget.host.includes(':')
            ? `[${parsedTarget.host}]:${parsedTarget.port}`
            : `${parsedTarget.host}:${parsedTarget.port}`;
    }

    const threads = safeInt(body.threads, 100, 1, 2000);
    const duration = safeInt(body.duration, 60, 1, 86400);
    const args: string[] = [method, target];

    if (layer === 'L7') {
        let socksType = safeInt(body.socks_type, 0, 0, 6);
        if (!VALID_SOCKS_TYPES.has(socksType)) socksType = 0;
        const rpc = safeInt(body.rpc, 10, 1, 10000);
        const proxyList = listName(body.proxylist ?? 'http.txt', 'http.txt') ?? 'http.txt';
        args.push(String(socksType), String(threads), proxyList, String(rpc), String(duration));
    } else {
        args.push(String(threads), String(duration));
        if (AMP_METHODS.includes(method)) {
            const reflector = listName(body.reflector, null);
            if (reflector) args.push(reflector);
        } else {
            let proxyType = safeInt(body.socks_type, 0, 0, 6);
            if (!VALID_SOCKS_TYPES.has(proxyType)) proxyType = 0;
            const proxyList = listName(body.proxylist, null);
            if (proxyList) args.push(String(proxyType), proxyList);
        }
    }

    const taskId = randomBytes(4).toString('hex');

    try {
        // The child reads the validated spec from stdin, so request data never
        // reaches the process argument list.
        const proc = spawn(PYTHON_EXE, [path.join(BASE_DIR, 'start.py'), '@web-attack'], {
            cwd: BASE_DIR,
            stdio: ['pipe', 'pipe', 'pipe'],
        });
        proc.stdin.on('error', () => { /* child exited before reading the spec */ });
        proc.stdin.write(JSON.stringify({args}) + '\n');
        proc.stdin.end();

        const task: TaskEntry = {
            id: taskId,
            pid: proc.pid ?? 0,
            layer,
            method,
            target,
            threads,
            duration,
            startTime: Date.now(),
            status: 'RUNNING',
            process: proc as ChildProcessWithoutNullStreams,
        };

        activeTasks.set(taskId, task);
        broadcastLog(`[INFO] Task ${taskId} (PID ${proc.pid}) started — ${method} → ${target}`);

        proc.stdout.on('data', (data: Buffer) => {
            data.toString().split('\n').filter(l => l.trim()).forEach(line => broadcastLog(`[${taskId}] ${line}`));
        });
        proc.stderr.on('data', (data: Buffer) => {
            data.toString().split('\n').filter(l => l.trim()).forEach(line => broadcastLog(`[${taskId}!] ${line}`));
        });
        proc.on('close', (code: number | null) => {
            const t = activeTasks.get(taskId);
            if (t) {
                if (t.status === 'RUNNING') t.status = 'FINISHED';
                broadcastLog(`[INFO] Task ${taskId} finished with exit code ${code}.`);
            }
        });

        res.json({success: true, task_id: taskId, pid: proc.pid});
    } catch (err: any) {
        res.status(500).json({success: false, error: err?.message ?? 'Failed to start task.'});
    }
});

app.get('/api/attacks/active', (_req: Request, res: Response) => {
    const now = Date.now();
    const results = [...activeTasks.values()].map(t => {
        const elapsed = Math.floor((now - t.startTime) / 1000);
        return {
            id: t.id,
            pid: t.pid,
            layer: t.layer,
            method: t.method,
            target: t.target,
            threads: t.threads,
            duration: t.duration,
            elapsed,
            remaining: t.status === 'RUNNING' ? Math.max(0, t.duration - elapsed) : 0,
            status: t.status,
            start_time: new Date(t.startTime).toTimeString().slice(0, 8),
        };
    });
    res.json(results);
});

app.post('/api/attacks/stop', (req: Request, res: Response) => {
    const id = String(req.body?.id ?? 'all');
    const stopped: string[] = [];

    activeTasks.forEach((task, tid) => {
        if ((id === 'all' || id === tid) && task.status === 'RUNNING') {
            try {
                if (process.platform === 'win32' && task.process.pid) {
                    execFileSync('taskkill', ['/pid', String(task.process.pid), '/f', '/t'], {stdio: 'ignore'});
                } else {
                    task.process.kill('SIGKILL');
                }
                task.status = 'STOPPED';
                stopped.push(tid);
                broadcastLog(`[INFO] Task ${tid} (PID ${task.process.pid}) forcefully stopped.`);
            } catch (err: any) {
                broadcastLog(`[WARN] Could not kill task ${tid}: ${err?.message ?? err}`);
                task.status = 'STOPPED';
                stopped.push(tid);
            }
        }
    });

    res.json({success: true, stopped});
});


app.post('/api/tools/ping', async (req: Request, res: Response) => {
    const raw = String(req.body?.target ?? '').trim();
    if (!raw) {
        res.status(400).json({success: false, error: 'Target required.'});
        return;
    }

    const parsedTarget = parseHostPort(raw);
    if (!parsedTarget) {
        res.status(400).json({success: false, error: 'Invalid hostname or IP.'});
        return;
    }
    const host = parsedTarget.host;

    try {
        const isWin = process.platform === 'win32';
        const pingArgs = isWin ? ['-n', '4', host] : ['-c', '4', '-W', '2', host];

        // Use execFile (no shell) with a validated host so target input cannot
        // inject shell commands.
        const output = await new Promise<string>(resolve => {
            execFile('ping', pingArgs, {timeout: 15000, windowsHide: true}, (_err, stdout) => {
                resolve(String(stdout ?? ''));
            });
        });

        let avgRtt = 0, minRtt = 0, maxRtt = 0, received = 0;

        if (isWin) {
            const recvMatch = output.match(/Received\s*=\s*(\d+)/i);
            const minMatch = output.match(/Minimum\s*=\s*(\d+)ms/i);
            const maxMatch = output.match(/Maximum\s*=\s*(\d+)ms/i);
            const avgMatch = output.match(/Average\s*=\s*(\d+)ms/i);
            received = recvMatch ? parseInt(recvMatch[1]) : 0;
            minRtt = minMatch ? parseInt(minMatch[1]) : 0;
            maxRtt = maxMatch ? parseInt(maxMatch[1]) : 0;
            avgRtt = avgMatch ? parseInt(avgMatch[1]) : 0;
        } else {
            const recvMatch = output.match(/(\d+) received/);
            const rttMatch = output.match(/min\/avg\/max.*?=\s*([\d.]+)\/([\d.]+)\/([\d.]+)/);
            received = recvMatch ? parseInt(recvMatch[1]) : 0;
            if (rttMatch) {
                minRtt = parseFloat(rttMatch[1]);
                avgRtt = parseFloat(rttMatch[2]);
                maxRtt = parseFloat(rttMatch[3]);
            }
        }

        res.json({
            success: true,
            target: host,
            alive: received > 0,
            avg_rtt: avgRtt,
            min_rtt: minRtt,
            max_rtt: maxRtt,
            packets_sent: 4,
            packets_received: received,
            packet_loss: +((1 - received / 4) * 100).toFixed(1),
        });
    } catch (err: any) {
        res.status(500).json({success: false, error: err.message});
    }
});

app.post('/api/tools/check', async (req: Request, res: Response) => {
    const raw = String(req.body?.target ?? '').trim();
    if (!raw) {
        res.status(400).json({success: false, error: 'Target required.'});
        return;
    }

    const url = await validatePublicUrl(raw);
    if (!url) {
        res.status(400).json({success: false, error: 'Invalid or non-public target URL.'});
        return;
    }

    try {
        const start = Date.now();
        const {default: fetch} = await import('node-fetch');
        const r = await (fetch as any)(url, {
            method: 'GET',
            headers: {'User-Agent': 'MHDDoS-Panel/2.4.4'},
            redirect: 'manual',
            timeout: 10000,
            size: 1000000,
        }) as any;
        const elapsed = Date.now() - start;
        const body = await r.buffer();

        res.json({
            success: true,
            url,
            status_code: r.status,
            status_text: r.statusText,
            response_time_ms: elapsed,
            server: r.headers.get('server') ?? 'Unknown',
            content_type: r.headers.get('content-type') ?? 'Unknown',
            content_length: body.length,
            online: r.status < 500,
        });
    } catch (err: any) {
        res.status(500).json({success: false, error: err.message});
    }
});

app.post('/api/tools/info', async (req: Request, res: Response) => {
    const raw = String(req.body?.target ?? '').trim();
    if (!raw) {
        res.status(400).json({success: false, error: 'Target required.'});
        return;
    }

    const parsedTarget = parseHostPort(raw);
    if (!parsedTarget) {
        res.status(400).json({success: false, error: 'Invalid hostname or IP.'});
        return;
    }
    const host = parsedTarget.host;

    try {
        const {default: fetch} = await import('node-fetch');
        const r = await (fetch as any)(`https://ipwhois.app/json/${encodeURIComponent(host)}`, {timeout: 8000}) as any;
        const data: any = await r.json();
        res.json({
            success: data.success ?? false,
            ip: data.ip ?? host,
            country: data.country ?? 'Unknown',
            country_code: data.country_code ?? '',
            city: data.city ?? 'Unknown',
            region: data.region ?? 'Unknown',
            isp: data.isp ?? 'Unknown',
            org: data.org ?? 'Unknown',
            asn: data.asn ?? 'Unknown',
            latitude: data.latitude ?? 0,
            longitude: data.longitude ?? 0,
        });
    } catch (err: any) {
        res.status(500).json({success: false, error: err.message});
    }
});

app.post('/api/tools/dns', async (req: Request, res: Response) => {
    const raw = String(req.body?.target ?? '').trim();
    if (!raw) {
        res.status(400).json({success: false, error: 'Target required.'});
        return;
    }

    const parsedTarget = parseHostPort(raw);
    if (!parsedTarget) {
        res.status(400).json({success: false, error: 'Invalid domain.'});
        return;
    }
    const domain = parsedTarget.host;

    try {
        const {default: fetch} = await import('node-fetch');
        const types = ['A', 'AAAA', 'MX', 'NS', 'TXT'];
        const records: Record<string, string[]> = {};

        await Promise.all(
            types.map(async type => {
                try {
                    const r = await (fetch as any)(`https://dns.google/resolve?name=${encodeURIComponent(domain)}&type=${type}`, {timeout: 5000}) as any;
                    const data: any = await r.json();
                    records[type] = (data.Answer ?? []).map((a: any) => a.data);
                } catch {
                    records[type] = [];
                }
            })
        );

        res.json({success: true, domain, records});
    } catch (err: any) {
        res.status(500).json({success: false, error: err.message});
    }
});

app.get('/api/logs/stream', (req: Request, res: Response) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();

    sseClients.add(res);

    logHistory.forEach(entry => {
        res.write(`data: ${JSON.stringify(entry)}\n\n`);
    });

    req.on('close', () => sseClients.delete(res));
});

app.get('/{*splat}', (_req: Request, res: Response) => {
    res.sendFile(path.join(__dirname, '..', 'public', 'index.html'));
});

app.listen(PORT, HOST, () => {
    console.log(`[MHDDoS Panel] Running → http://${HOST}:${PORT}`);
});
