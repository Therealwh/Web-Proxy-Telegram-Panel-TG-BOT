/**
 * @fileoverview Главный файл backend панели TGGATE.
 * Поднимает Express-сервер: API, статика фронтенда, WebSocket.
 * @module server
 */

const express = require('express');
const http = require('http');
const path = require('path');
const fs = require('fs');
const helmet = require('helmet');
const cors = require('cors');
const compression = require('compression');
const cookieParser = require('cookie-parser');
const rateLimit = require('express-rate-limit');

const config = require('./config');
const logger = require('./utils/logger');
const db = require('./db'); // инициализация БД + миграции при require
const { requireAuth, csrfProtection, audit } = require('./middleware/auth');
const { notFound, errorHandler } = require('./middleware/errorHandler');
const wsHub = require('./services/wsHub');

// Роуты
const authRouter = require('./routes/auth');
const internalRouter = require('./routes/internal');
const clientsRouter = require('./routes/clients');
const statsRouter = require('./routes/stats');
const telemtRouter = require('./routes/telemt');
const logsRouter = require('./routes/logs');
const settingsModule = require('./routes/settings');
const qrRouter = require('./routes/qr');
const websiteRouter = require('./routes/website');
const botRouter = require('./routes/bot');
const apiKeysModule = require('./routes/apiKeys');
const apiV1Router = require('./routes/apiV1');
const paymentsRouter = require('./routes/payments');
const updatesRouter = require('./routes/updates');
const salesRouter = require('./routes/sales');
const zapret2Router = require('./routes/zapret2');
const geoRouter = require('./routes/geo');
const webhooksModule = require('./routes/webhooks');
const auditRouter = require('./routes/audit');
const onboardingRouter = require('./routes/onboarding');
const diagnosticsRouter = require('./routes/diagnostics');
const blocklistRouter = require('./routes/blocklist');
const gameScoresRouter = require('./routes/gameScores');
const publicPagesRouter = require('./routes/publicPages');
const openapiSpec = require('./public-api/docs/openapi');

const app = express();
const server = http.createServer(app);

// ---------------------------------------------------------------------------
// Живучесть: необработанная ошибка в одном async-роуте не должна убивать
// весь процесс (инцидент 14.11.2026: SQLITE_CORRUPT в агрегате дашборда
// давал крэш-луп — клиенты получали 502 на всё, включая бот и оплату).
// Политика: логируем и живём дальше; падающий запрос вернёт 500, остальные
// работают. systemd-рестарт остаётся крайней мерой.
// ---------------------------------------------------------------------------
let uncaughtCount = 0;
let uncaughtWindowStart = Date.now();
process.on('unhandledRejection', (err) => {
    logger.error('Необработанный rejection — процесс продолжает работу', {
        error: err?.message, stack: err?.stack,
    });
});
process.on('uncaughtException', (err) => {
    // Flood-guard: если исключения сыпятся потоком (>50 за 5 минут) —
    // выходим осознанно, systemd перезапустит чистый процесс
    const now = Date.now();
    if (now - uncaughtWindowStart > 5 * 60 * 1000) {
        uncaughtWindowStart = now;
        uncaughtCount = 0;
    }
    uncaughtCount += 1;
    if (uncaughtCount > 50) {
        logger.error('uncaughtException flood — выхожу для чистого рестарта', { error: err?.message });
        process.exit(1);
    }
    logger.error('Необработанное исключение — процесс продолжает работу', {
        error: err?.message, stack: err?.stack,
    });
});

// Доверяем proxy-заголовкам от Nginx (реальный IP клиента)
app.set('trust proxy', 'loopback');

// ---------------------------------------------------------------------------
// Глобальные middleware
// ---------------------------------------------------------------------------
app.use(helmet({
    contentSecurityPolicy: {
        directives: {
            defaultSrc: ["'self'"],
            scriptSrc: ["'self'"],
            styleSrc: ["'self'", "'unsafe-inline'"], // Tailwind inline-стили
            imgSrc: ["'self'", 'data:', 'https://flagcdn.com'],
            connectSrc: ["'self'", 'wss:', 'ws:'],
        },
    },
}));
// Бэкап: загрузка файла может быть большой — отдельный лимит ДО глобального json
app.use('/api/backup/restore', express.json({ limit: '60mb' }));

app.use(compression());
app.use(express.json({ limit: '1mb' }));
app.use(cookieParser());

// CORS: панель и API на одном домене — кросс-домен не нужен
app.use(cors({ origin: false }));

// Базовый rate limiting на все API
app.use('/api', rateLimit({
windowMs: 60 * 1000,
    max: 600,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Слишком много запросов. Попробуйте через минуту.' },
}));

// ---------------------------------------------------------------------------
// API
// ---------------------------------------------------------------------------

// Версия панели из файла VERSION (кэшируем при старте)
const PANEL_VERSION = (() => {
    try {
        return fs.readFileSync(path.join(__dirname, '..', '..', 'VERSION'), 'utf8').trim();
    } catch {
        return '1.0.0';
    }
})();

// Проверка живости (для install.sh и мониторинга) — без авторизации
app.get('/api/health', (req, res) => res.json({ ok: true, service: 'tggate-panel', version: PANEL_VERSION }));

// Внутренние (только loopback): /api/internal/*
app.use('/api/internal', internalRouter);

// Бэкап-роут (restore смонтирован выше с увеличенным лимитом)
const backupRouter = require('./routes/backup');
app.use('/api/backup', csrfProtection, audit(db), backupRouter);

// Анонимный счётчик установок: install.sh пингует при завершении установки.
// Никаких персональных данных — только версия панели и ОС; IP и так виден
// в журнале любого веб-сервера. Счётчик используется для бейджа «установки».
const INSTALL_STATS_KEY = 'install_stats';
const beaconHits = new Map(); // ip → ts последнего бикона (анти-спам записи в БД)
app.get('/install-beacon', (req, res) => {
    try {
        // Публичный эндпоинт без лимита можно дёргать бесконечно и раздуть БД
        // (аудит 22.11) — не чаще одной записи в минуту с IP
        const now = Date.now();
        if (now - (beaconHits.get(req.ip) || 0) < 60 * 1000) return res.type('text').send('ok');
        if (beaconHits.size > 10000) beaconHits.clear();
        beaconHits.set(req.ip, now);
        const ver = String(req.query.ver || '').slice(0, 16);
        const os = String(req.query.os || '').slice(0, 24);
        const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(INSTALL_STATS_KEY);
        const st = row ? JSON.parse(row.value) : { total: 0, byOs: {} };
        st.total = (st.total || 0) + 1;
        const k = os || 'other';
        st.byOs[k] = (st.byOs[k] || 0) + 1;
        db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
            .run(INSTALL_STATS_KEY, JSON.stringify(st));
        logger.info('Новая установка TGGATE', { ver, os });
    } catch (e) {
        logger.warn('install-beacon failed', { error: e.message });
    }
    res.type('text').send('ok');
});

// JSON для бейджа «установки» в README (shields.io endpoint).
// Cache-Control с max-age ОБЯЗАТЕЛЕН: shields уважает его, а GitHub's camo
// (прокси картинок) с таймаутом ~4 с — без кэша shields не успевает сходить
// за свежим числом и camo отдаёт 504 → бейдж в README «битый» (27.12)
app.get('/install-count.json', (req, res) => {
    let total = 0;
    try {
        const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(INSTALL_STATS_KEY);
        const st = row ? JSON.parse(row.value) : {};
        total = st.total || 0;
    } catch { /* счётчик недоступен — отдаём 0 */ }
    res.set('Cache-Control', 'public, max-age=300');
    res.json({ schemaVersion: 1, label: 'installations', message: String(total), color: 'blue' });
});

// Рекламные кампании в админ-панели (показы/клики/заглушка)
app.use('/api/ads', requireAuth, require('./routes/ads'));

// Аутентификация: /api/auth/*
app.use('/api/auth', csrfProtection, authRouter);

// Защищённые API: JWT + CSRF + аудит
app.use('/api/clients', requireAuth, csrfProtection, audit(db), clientsRouter);
app.use('/api/stats', requireAuth, statsRouter);
app.use('/api/disk', requireAuth, csrfProtection, require('./routes/disk'));
app.use('/api/telemt', requireAuth, csrfProtection, audit(db), telemtRouter);
app.use('/api/logs', requireAuth, logsRouter);
app.use('/api/settings', requireAuth, csrfProtection, audit(db), settingsModule.router);
app.use('/api/settings', requireAuth, csrfProtection, require('./routes/webProfilesLimit'));
app.use('/api/qr', qrRouter); // JWT проверяется внутри роутера (header или ?token=)
app.use('/api/website', requireAuth, csrfProtection, audit(db), websiteRouter);
app.use('/api/bot', requireAuth, csrfProtection, audit(db), botRouter);
app.use('/api/api-keys', requireAuth, csrfProtection, audit(db), apiKeysModule.router);
app.use('/api/updates', requireAuth, csrfProtection, audit(db), updatesRouter);
app.use('/api/zapret2', requireAuth, csrfProtection, audit(db), zapret2Router.router);
app.use('/api/geo', requireAuth, geoRouter);
app.use('/api/engine', requireAuth, csrfProtection, audit(db), require('./routes/engineTuning'));
app.use('/api/referral', requireAuth, require('./routes/referral'));
// Мульти-сервер: узлы (локации). Публичные шаги автоустановщика узла
// (install-params/register — одноразовый токен) монтируются ДО requireAuth
// и csrf: раньше install-скрипт получал 401/403 и установка узлов была сломана
const nodesRouter = require('./routes/nodes');
app.use('/api/nodes', nodesRouter.publicRouter);
app.use('/api/nodes', requireAuth, csrfProtection, audit(db), nodesRouter);
app.use('/api/events', requireAuth, require('./routes/events'));
app.use('/api/tickets', requireAuth, csrfProtection, audit(db), require('./routes/tickets'));
// Мини-апп: авторизация Telegram initData внутри роутера (POST /auth публичный)
app.use('/api/miniapp', require('./routes/miniapp'));
app.use('/api/webhooks', requireAuth, csrfProtection, audit(db), webhooksModule.router);
app.use('/api/audit', requireAuth, auditRouter);
app.use('/api/onboarding', requireAuth, onboardingRouter);
app.use('/api/diagnostics', requireAuth, diagnosticsRouter);
app.use('/api/blocklist', requireAuth, csrfProtection, audit(db), blocklistRouter);

// Лидерборд игры на сайте-заглушке — публичный и без авторизации:
// посетитель заглушки не должен быть администратором панели.
// Собственное ограничение частоты внутри маршрута.
app.use('/panel-api/game/scores', gameScoresRouter);
app.use('/api/sales', requireAuth, salesRouter);
app.use('/api/payments', paymentsRouter.router); // внутри: вебхуки публичны, админское — JWT

// Публичный API v1 (по API-ключам). Префикс /panel-api — потому что
// /api/v1/* на публичном домене принадлежит Telemt WEB (carrier-пути).
app.use('/panel-api/v1', apiV1Router);

// Документация API: JSON-спека + Swagger UI (локальная копия, без CDN)
const pathSwagger = require.resolve('swagger-ui-dist/swagger-ui.css');
app.use('/api/docs-assets', express.static(require('path').dirname(pathSwagger)));
app.get('/api/docs.json', (req, res) => res.json(openapiSpec));
app.get('/api/docs', (req, res) => {
    // Инлайн-скрипт инициализации — разрешаем unsafe-inline только здесь
    res.setHeader('Content-Security-Policy',
        "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:");
    res.type('html').send(`<!DOCTYPE html>
<html lang="ru"><head><meta charset="UTF-8"><title>TGGATE API — документация</title>
<link rel="stylesheet" href="/api/docs-assets/swagger-ui.css"></head>
<body><div id="swagger-ui"></div>
<script src="/api/docs-assets/swagger-ui-bundle.js"></script>
<script>SwaggerUIBundle({ url: '/api/docs.json', dom_id: '#swagger-ui' });</script>
</body></html>`);
});

// Публичные страницы: /qr/:id и /status
app.use('/', publicPagesRouter);
// Публичный автоустановщик узла (защищён одноразовым токеном)
app.use('/', require('./routes/nodeInstall'));

// 404 для неизвестных API
app.use('/api', notFound);

// ---------------------------------------------------------------------------
// Статика фронтенда (SPA)
// ---------------------------------------------------------------------------
if (fs.existsSync(config.frontendDist)) {
    app.use(express.static(config.frontendDist, {
        maxAge: '7d',
        index: false,
    }));
    // SPA fallback: все не-API GET-запросы → index.html
    app.get('*', (req, res, next) => {
        if (req.path.startsWith('/api') || req.path.startsWith('/ws')) return next();
        res.sendFile(path.join(config.frontendDist, 'index.html'));
    });
}

// ---------------------------------------------------------------------------
// Обработка ошибок
// ---------------------------------------------------------------------------
app.use(errorHandler);

// ---------------------------------------------------------------------------
// Запуск
// ---------------------------------------------------------------------------
wsHub.init(server);

// Платежи, застрявшие в 'issuing' после крэша/рестарта между захватом и
// завершением выдачи, возвращаем в 'pending' — иначе они навсегда 409
// «выдача выполняется» (P1 аудита 25.12). Повторная выдача идемпотентна.
try {
    const stuck = db.prepare("UPDATE payments SET status = 'pending' WHERE status = 'issuing'").run();
    if (stuck.changes > 0) logger.warn('Возвращено в очередь платежей после рестарта', { count: stuck.changes });
} catch (e) { logger.warn('Сброс застрявших issuing не удался', { error: e.message }); }

// Пуш системной статистики в WebSocket каждую секунду
const { getServerLoad } = require('./services/stats');
setInterval(async () => {
    const load = await getServerLoad();
    wsHub.broadcast('stats', load);
}, 1000).unref();

// Коллектор логов подключений из Telemt
require('./services/logCollector').start();

// Сборщик трафика по клиентам (дельта total_octets раз в минуту)
require('./services/trafficCollector').start();

// Живой график скорости трафика (замер каждые 5 секунд)
require('./services/trafficLive').start();

// Периодическая сверка WEB-профилей (самовосстановление, раз в 60 секунд)
const { syncWebProfiles } = require('./services/webProfiles');
setInterval(() => syncWebProfiles(), 60000).unref();
syncWebProfiles();

// Фоновые задачи: мониторинг, напоминания, бэкапы
require('./services/scheduler').start();

// Запуск TG-бота продаж (если настроен)
require('./services/bot').start().catch((err) =>
    logger.warn('TG-бот не запустился при старте', { error: err.message })
);

server.listen(config.port, config.host, () => {
    logger.info(`TGGATE панель запущена: http://${config.host}:${config.port}`);
    logger.info(`Домен: ${config.domain}, путь админки: /${config.adminPath}/`);
});

// Graceful shutdown
// Graceful shutdown: закрываем WS-клиенты и сервер, форс-выход за 3 сек
// (иначе открытые WebSocket-соединения держат процесс 90 секунд — 502 при рестарте)
async function shutdown(signal) {
    logger.info(`Получен ${signal}, завершаю работу...`);
    try { wsHub.closeAll(); } catch { /* ignore */ }
    try { server.closeAllConnections?.(); } catch { /* старые версии Node */ }
    // Останавливаем polling бота ДО закрытия БД — иначе его хендлеры ещё
    // до 3 с стучатся в закрытое соединение (аудит 22.11)
    try { require('./services/bot').stop(); } catch { /* бот мог не стартовать */ }
    // Штатное закрытие БД: SQLite при закрытии последнего соединения
    // чекпоинтит WAL в главный файл и убирает WAL/SHM — рестарт без
    // «хвоста» записей в WAL и без невалидных побочных файлов (21.11).
    try { db.close(); } catch { /* БД могла быть уже закрыта/повреждена */ }
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
