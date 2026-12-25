/**
 * @fileoverview WebSocket-хаб для real-time обновлений фронтенда:
 * живая статистика (раз в секунду) и живые логи подключений.
 * Клиенты авторизуются access-токеном через query-параметр.
 * @module services/wsHub
 */

const { WebSocketServer } = require('ws');
const { verifyAdminToken } = require('../middleware/auth');
const logger = require('../utils/logger');

/** @type {Set<import('ws').WebSocket>} */
const clients = new Set();

/**
 * Подключает WebSocket-сервер к HTTP-серверу Express (путь /ws).
 * @param {import('http').Server} server
 */
function init(server) {
    const wss = new WebSocketServer({ server, path: '/ws' });

    wss.on('connection', (ws, req) => {
        // Авторизация: токен в query (?token=...) — браузерный WS не шлёт заголовки.
        // Только АДМИНСКИЙ токен (verifyAdminToken): miniapp-токен подписан тем же
        // секретом и раньше пускал любого клиента бота в live-логи (P1 аудита 25.12).
        const url = new URL(req.url, 'http://localhost');
        const token = url.searchParams.get('token');
        try {
            verifyAdminToken(token || '');
        } catch {
            ws.close(4001, 'Требуется авторизация');
            return;
        }

        clients.add(ws);
        ws.on('close', () => clients.delete(ws));
        ws.on('error', () => clients.delete(ws));
        ws.send(JSON.stringify({ type: 'hello', message: 'Подключено к TGGATE' }));
    });

    logger.info('WebSocket-сервер запущен на /ws');
}

/**
 * Рассылает событие всем подключённым клиентам.
 * @param {string} type - тип события (stats | log | ...)
 * @param {object} data - полезная нагрузка
 */
function broadcast(type, data) {
    if (clients.size === 0) return;
    const message = JSON.stringify({ type, data, ts: Date.now() });
    for (const ws of clients) {
        if (ws.readyState === ws.OPEN) {
            ws.send(message);
        }
    }
}

/** Принудительно закрывает все WS-соединения (используется при остановке панели). */
function closeAll() {
    for (const ws of clients) {
        try { ws.terminate(); } catch { /* ignore */ }
    }
    clients.clear();
}

module.exports = { init, broadcast, closeAll };
