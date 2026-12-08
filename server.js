import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/**
 * Carga variables desde un archivo .env local sin depender de paquetes externos.
 * Las variables ya definidas en el entorno del sistema (o en web.config de IIS) tienen prioridad.
 */
function loadEnvFile(envPath) {
    if (!fs.existsSync(envPath)) return;

    const content = fs.readFileSync(envPath, 'utf8');
    for (const rawLine of content.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || line.startsWith('#')) continue;

        const cleanLine = line.startsWith('export ') ? line.slice(7).trim() : line;
        const eqIndex = cleanLine.indexOf('=');
        if (eqIndex === -1) continue;

        const key = cleanLine.slice(0, eqIndex).trim();
        let value = cleanLine.slice(eqIndex + 1).trim();

        const isQuoted =
            (value.startsWith('"') && value.endsWith('"')) ||
            (value.startsWith("'") && value.endsWith("'"));

        if (isQuoted && value.length >= 2) {
            value = value.slice(1, -1);
        } else {
            value = value.replace(/\s+#.*$/, '').trim();
        }

        if (key && process.env[key] === undefined) {
            process.env[key] = value;
        }
    }
}

loadEnvFile(path.join(__dirname, '.env'));

// Configuración principal (compatible con IIS HttpPlatformHandler y ejecución local)
const PORT = process.env.HTTP_PLATFORM_PORT || process.env.PORT || 3000;
const API_TARGET =
    process.env.API_TARGET ||
    process.env.VITE_API_PROXY_TARGET ||
    'https://consultor344.locatel.com.ve';
const API_STRICT_SSL = String(process.env.API_STRICT_SSL || 'false').toLowerCase() === 'true';
const API_TIMEOUT_MS = Number(process.env.API_TIMEOUT_MS) || 15000;

// Resuelve la carpeta compilada (dist/ si existe, o el directorio actual si los archivos están junto a server.js)
const DIST_DIR = fs.existsSync(path.join(__dirname, 'dist', 'index.html'))
    ? path.join(__dirname, 'dist')
    : __dirname;

const MIME_TYPES = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.mjs': 'application/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.svg': 'image/svg+xml',
    '.ico': 'image/x-icon',
    '.webp': 'image/webp',
    '.woff': 'font/woff',
    '.woff2': 'font/woff2',
    '.ttf': 'font/ttf',
    '.txt': 'text/plain; charset=utf-8',
    '.map': 'application/json; charset=utf-8',
};

const COMPRESSIBLE_EXTS = new Set(['.html', '.js', '.mjs', '.css', '.json', '.svg', '.txt']);
const STATIC_ASSET_EXTS = new Set(Object.keys(MIME_TYPES).filter((ext) => ext !== '.html'));

/**
 * Construye la URL destino del proxy evitando duplicar "/api" si API_TARGET ya lo incluye.
 */
function buildProxyUrl(reqUrl, apiTarget) {
    const targetBase = new URL(apiTarget);
    const basePath = targetBase.pathname.replace(/\/+$/, '');
    let forwardPath = reqUrl;

    if (basePath.endsWith('/api')) {
        forwardPath = reqUrl.replace(/^\/api(?=\/|\?|$)/, '');
    }

    return new URL(`${basePath}${forwardPath}`, targetBase.origin);
}

/**
 * Reenvía peticiones /api/* hacia el servidor consultor de la tienda configurada en API_TARGET.
 */
function proxyApiRequest(req, res) {
    let targetUrl;
    try {
        targetUrl = buildProxyUrl(req.url, API_TARGET);
    } catch (error) {
        console.error('[PROXY] URL destino inválida:', API_TARGET, error.message);
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'Configuración inválida de API_TARGET en el servidor.' }));
        return;
    }

    const client = targetUrl.protocol === 'https:' ? https : http;
    const headers = { ...req.headers };

    delete headers.host;
    delete headers.connection;
    delete headers['keep-alive'];
    delete headers['transfer-encoding'];
    delete headers.upgrade;
    delete headers['proxy-connection'];

    headers.host = targetUrl.host;
    if (req.headers.host) {
        headers['x-forwarded-host'] = req.headers.host;
    }

    const clientIp = req.socket?.remoteAddress;
    if (clientIp) {
        headers['x-forwarded-for'] = headers['x-forwarded-for']
            ? `${headers['x-forwarded-for']}, ${clientIp}`
            : clientIp;
    }

    const options = {
        protocol: targetUrl.protocol,
        hostname: targetUrl.hostname,
        port: targetUrl.port || (targetUrl.protocol === 'https:' ? 443 : 80),
        path: `${targetUrl.pathname}${targetUrl.search}`,
        method: req.method,
        headers,
        timeout: API_TIMEOUT_MS,
    };

    if (targetUrl.protocol === 'https:') {
        options.rejectUnauthorized = API_STRICT_SSL;
        options.servername = targetUrl.hostname;
    }

    const proxyReq = client.request(options, (proxyRes) => {
        const resHeaders = { ...proxyRes.headers };
        delete resHeaders['transfer-encoding'];
        res.writeHead(proxyRes.statusCode || 502, resHeaders);
        proxyRes.pipe(res);
    });

    proxyReq.on('timeout', () => {
        proxyReq.destroy(new Error(`Timeout tras ${API_TIMEOUT_MS}ms`));
    });

    proxyReq.on('error', (err) => {
        console.error(`[PROXY ERROR] ${req.method} ${targetUrl.href} ->`, err.message);
        if (!res.headersSent) {
            res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(
                JSON.stringify({
                    error: 'No se pudo conectar con el servidor de precios de la tienda.',
                    detail: err.message,
                })
            );
        } else {
            res.end();
        }
    });

    req.pipe(proxyReq);
}

/**
 * Sirve un archivo estático desde dist/ con caché, cabeceras de seguridad y compresión gzip.
 */
function serveFile(filePath, req, res) {
    const ext = path.extname(filePath).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';

    let cacheControl = 'public, max-age=3600';
    if (ext === '.html') {
        cacheControl = 'no-cache, no-store, must-revalidate';
    } else if (filePath.includes(`${path.sep}assets${path.sep}`)) {
        cacheControl = 'public, max-age=31536000, immutable';
    }

    const headers = {
        'Content-Type': contentType,
        'Cache-Control': cacheControl,
        'X-Content-Type-Options': 'nosniff',
        'X-Frame-Options': 'SAMEORIGIN',
    };

    const acceptEncoding = String(req.headers['accept-encoding'] || '');
    const useGzip = COMPRESSIBLE_EXTS.has(ext) && acceptEncoding.includes('gzip');

    if (useGzip) {
        headers['Content-Encoding'] = 'gzip';
        headers['Vary'] = 'Accept-Encoding';
    }

    res.writeHead(200, headers);

    if (req.method === 'HEAD') {
        res.end();
        return;
    }

    const stream = fs.createReadStream(filePath);
    stream.on('error', (err) => {
        console.error('[STATIC ERROR]', filePath, err.message);
        if (!res.headersSent) {
            res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
        }
        res.end('Error interno al leer el recurso.');
    });

    if (useGzip) {
        stream.pipe(zlib.createGzip()).pipe(res);
    } else {
        stream.pipe(res);
    }
}

function handleStaticRequest(req, res) {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Método no permitido.');
        return;
    }

    let pathname;
    try {
        const parsedUrl = new URL(req.url, 'http://localhost');
        pathname = decodeURIComponent(parsedUrl.pathname);
    } catch {
        res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Solicitud inválida.');
        return;
    }

    const relativePath = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
    const candidatePath = path.resolve(DIST_DIR, relativePath);

    // Previene Path Traversal fuera de DIST_DIR
    if (candidatePath !== DIST_DIR && !candidatePath.startsWith(`${DIST_DIR}${path.sep}`)) {
        res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Acceso denegado.');
        return;
    }

    fs.stat(candidatePath, (err, stats) => {
        if (!err && stats.isFile()) {
            serveFile(candidatePath, req, res);
            return;
        }

        // Si solicita un asset faltante (js/css/imagen), devolver 404 en lugar de index.html
        const ext = path.extname(pathname).toLowerCase();
        if (pathname.startsWith('/assets/') || STATIC_ASSET_EXTS.has(ext)) {
            res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
            res.end('Recurso no encontrado.');
            return;
        }

        // Fallback SPA hacia index.html
        const indexPath = path.join(DIST_DIR, 'index.html');
        fs.access(indexPath, fs.constants.R_OK, (accessErr) => {
            if (accessErr) {
                res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
                res.end('No se encontró dist/index.html. Ejecute "npm run build" antes de iniciar.');
                return;
            }
            serveFile(indexPath, req, res);
        });
    });
}

const server = http.createServer((req, res) => {
    const reqPath = (req.url || '/').split('?')[0];

    if (reqPath === '/healthz') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(
            JSON.stringify({
                status: 'ok',
                apiTarget: API_TARGET,
                uptimeSeconds: Math.round(process.uptime()),
            })
        );
        return;
    }

    if (reqPath === '/api' || reqPath.startsWith('/api/')) {
        proxyApiRequest(req, res);
        return;
    }

    handleStaticRequest(req, res);
});

server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
        console.error(`[ERROR] El puerto ${PORT} ya está en uso por otro proceso. Cambia PORT en .env o libera el puerto.`);
    } else {
        console.error('[ERROR] No se pudo iniciar el servidor:', err.message);
    }
    process.exit(1);
});

server.listen(PORT, () => {
    console.log(`[Escáner de Precios] Servidor escuchando en puerto/pipe: ${PORT}`);
    if (!process.env.HTTP_PLATFORM_PORT) {
        console.log(`[Escáner de Precios] Abre en tu navegador: http://localhost:${PORT}`);
    }
    console.log(`[Escáner de Precios] Sirviendo estáticos desde: ${DIST_DIR}`);
    console.log(`[Escáner de Precios] Proxy /api -> ${API_TARGET} (SSL estricto: ${API_STRICT_SSL})`);
});

function shutdown(signal) {
    console.log(`[Escáner de Precios] Señal ${signal} recibida, cerrando servidor...`);
    server.close(() => process.exit(0));
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
