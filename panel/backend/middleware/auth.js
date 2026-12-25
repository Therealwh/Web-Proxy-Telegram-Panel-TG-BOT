/**
 * @fileoverview Middleware аутентификации администраторов по JWT.
 * Access-токен передаётся в заголовке Authorization: Bearer <token>.
 * @module middleware/auth
 */

const jwt = require('jsonwebtoken');
const config = require('../config');

/**
 * Верифицирует JWT и убеждается, что это АДМИНСКИЙ токен.
 *
 * P0 аудита 25.12: miniapp-токены (routes/miniapp.js) подписаны ТЕМ ЖЕ
 * jwtSecret с payload { tg, scope: 'miniapp' } — без проверки scope любой
 * клиент бота получал бы полный админ-доступ. Админский токен:
 *   - новый формат:  { sub, login, scope: 'admin' }
 *   - legacy-сессии: { sub, login } (выданы до scope — доживают TTL)
 * Всё, где scope задан и не 'admin', отклоняется.
 * @param {string} token
 * @returns {object} payload
 * @throws {Error} при невалидном/просроченном/не-админском токене
 */
function verifyAdminToken(token) {
    const payload = jwt.verify(token, config.jwtSecret, { algorithms: ['HS256'] });
    const isAdmin =
        payload.scope === 'admin' ||
        (payload.scope === undefined && payload.sub !== undefined && payload.login !== undefined);
    if (!isAdmin) {
        const err = new Error('Недействительный токен авторизации');
        err.name = 'JsonWebTokenError';
        throw err;
    }
    return payload;
}

/**
 * Проверяет JWT access-токен и добавляет req.admin = { id, login }.
 * Ответ 401 при отсутствии или невалидности токена.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @param {import('express').NextFunction} next
 */
function requireAuth(req, res, next) {
    const header = req.headers.authorization || '';
    let token = header.startsWith('Bearer ') ? header.slice(7) : null;

    // Для GET-запросов (экспорт CSV и т.п. через <a download>) токен можно
    // передать в query — <a> не отправляет заголовки. Только безопасные методы!
    if (!token && ['GET', 'HEAD'].includes(req.method) && req.query.token) {
        token = String(req.query.token);
    }

    if (!token) {
        return res.status(401).json({ error: 'Требуется авторизация' });
    }

    try {
        const payload = verifyAdminToken(token);
        req.admin = { id: payload.sub, login: payload.login };
        next();
    } catch (err) {
        const message =
            err.name === 'TokenExpiredError'
                ? 'Сессия истекла. Войдите заново.'
                : 'Недействительный токен авторизации';
        return res.status(401).json({ error: message });
    }
}

/**
 * Проверка CSRF для изменяющих запросов: требуем пользовательский заголовок
 * (браузер не отправит его при простом cross-site запросе).
 */
function csrfProtection(req, res, next) {
    const safeMethods = ['GET', 'HEAD', 'OPTIONS'];
    if (safeMethods.includes(req.method)) return next();
    if (req.headers['x-requested-with'] === 'XMLHttpRequest') return next();
    return res.status(403).json({ error: 'Запрос отклонён системой защиты (CSRF)' });
}

/**
 * Записывает действие администратора в журнал аудита.
 * @param {import('better-sqlite3').Database} db
 * @returns {import('express').RequestHandler}
 */
function audit(db) {
    return (req, res, next) => {
        // Пишем в аудит только успешные изменяющие запросы
        res.on('finish', () => {
            if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) && res.statusCode < 400) {
                try {
                    // Большие тела (restore БД — до 60 МБ) не клонируем и не
                    // логируем: JSON.stringify+parse такого объёма — лишние
                    // сотни мегабайт RAM на аплоаде (аудит 25.12)
                    const cl = Number(req.headers['content-length'] || 0);
                    let details;
                    if (cl > 20000) {
                        details = `[тело не логируется: ${cl} байт]`;
                    } else {
                        // Маскируем секретные поля — в аудите им не место
                        const body = JSON.parse(JSON.stringify(req.body || {}));
                        for (const key of Object.keys(body)) {
                            if (/token|secret|password|key|card/i.test(key)) {
                                body[key] = '***';
                            }
                        }
                        details = JSON.stringify(body).slice(0, 2000);
                    }
                    db.prepare(
                        'INSERT INTO audit_log (admin, action, details, ip) VALUES (?, ?, ?, ?)'
                    ).run(
                        req.admin?.login || 'unknown',
                        `${req.method} ${req.originalUrl}`,
                        details,
                        req.ip
                    );
                } catch {
                    // Аудит не должен ломать основной запрос
                }
            }
        });
        next();
    };
}

module.exports = { requireAuth, verifyAdminToken, csrfProtection, audit };
