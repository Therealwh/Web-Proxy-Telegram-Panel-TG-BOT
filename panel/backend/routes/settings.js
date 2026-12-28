/**
 * @fileoverview Роуты настроек панели (key-value хранилище с типизацией
 * по категориям: сеть, безопасность, уведомления, внешний вид, обновления).
 * @module routes/settings
 */

const express = require('express');
const { z } = require('zod');
const dns = require('dns').promises;
const db = require('../db');
const config = require('../config');
const logger = require('../utils/logger');
const { httpError } = require('../middleware/errorHandler');

const router = express.Router();

const DOMAIN_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;

// Дефолтные значения всех настроек с описанием категорий
const DEFAULTS = {
    // ♻️ Плановый сброс квот
    quota_reset_mode: 'off',             // off | daily | weekly | monthly
    quota_reset_day: 1,                  // день месяца для monthly (1-28)

    // 🌐 Сеть и протоколы
    mask_domain: 'www.cloudflare.com',   // домен маскировки Fake-TLS
    ad_tag_global: null,                 // глобальный Ad Tag
    web_proxy_enabled: true,             // Web Proxy вкл/выкл
    mtproto_enabled: true,               // MTProto вкл/выкл
    web_domain: null,                    // отдельный домен Web Proxy (null = общий domain)
    mtproto_domain: null,                // отдельный домен MTProto (null = общий domain)

    // 🔒 Безопасность
    // Время жизни сессии админки (routes/auth.js): 10m | 30m | 60m | 15d | 30d.
    // Сессия абсолютная: refresh не продлевает её — по истечении экран входа.
    session_ttl: '30d',
    // Лимит попыток входа фиксируется в коде (routes/auth.js),
    // а ip_whitelist требует доступа к sudoers — поэтому здесь не настраиваются.

    // 🔔 Уведомления
    tg_bot_token: null,                  // токен бота администратора
    tg_admin_chat_id: null,              // chat id администратора
    notify_disk: true,                   // мало места на диске
    notify_services: true,               // падение сервисов
    notify_new_client: true,             // новый клиент
    notify_quota: true,                  // превышение квоты

    // ♻️ Обслуживание клиентов
    auto_renew_enabled: true,            // автопродление с баланса (клиент включает в боте)
    backup_tg_enabled: true,             // присылать бэкап базы ботом админу раз в сутки

    // 🎨 Внешний вид
    theme: 'dark',                       // dark | light
    language: 'ru',                      // ru | en
    brand_name: 'TGGATE',                // название в шапке

    // 📊 Резервные копии
    backup_auto: true,                   // ежедневные бэкапы
    auto_cleanup_enabled: true,          // при нехватке места чистить старые бэкапы (кроме последнего) и логи
    auto_cleanup_threshold_gb: 1.5,      // порог свободного места для запуска очистки
    backup_keep_days: 14,                // сколько дней хранить

    // 📜 Журналы
    logs_keep_days: 30,                 // сколько дней хранить логи подключений

    // 🔄 Обновления
    updates_auto_check: true,
    updates_frequency: 'daily',          // hourly | daily | weekly | monthly
    updates_channel: 'stable',           // stable | beta | latest
    updates_auto_install: false,         // только уведомлять / автоустановка
    updates_notify: ['panel', 'telegram'],

    // 🛰 DC-монитор
    dc_monitor_enabled: true,           // следить за доступностью DC Telegram
    dc_coverage_threshold: 50,          // покрытие ниже — деградация DC (%)
    dc_auto_restart: true,              // авторестарт Telemt при тотальной деградации
    dc_cooldown_min: 30,                // пауза между авторестартами (минут)

    // 🌍 Внешняя доступность (Globalping)
    avail_enabled: true,                // периодические замеры видимости из РФ
    avail_interval_min: 15,             // период замеров (минут)
    avail_probes: 10,                  // зондов на замер (1 кредит = 1 зонд)
    avail_threshold: 50,               // доля успеха ниже — алерт (%)
    avail_target: null,                // цель (по умолчанию — домен панели)
    avail_port: null,                  // порт (по умолчанию — порт MTProto)
    avail_token: null,                 // токен Globalping (квота 500/час вместо 250)

    // 🔄 Проверка версий (GitHub API)
    github_api_token: null,            // токен GitHub: 5000 запросов/час вместо 60, стабильнее при сбоях

    // 🤝 Партнёрская программа
    referral_mode: 'percent',          // percent = % с платежей на баланс | days = бонусные дни (легаси) | off
    referral_percent: 10,              // % от платежа приглашённого (режим percent)
};

/** Читает все настройки, подставляя дефолты. */
function getAll() {
    const rows = db.prepare('SELECT key, value FROM settings').all();
    const stored = {};
    for (const row of rows) {
        try { stored[row.key] = JSON.parse(row.value); } catch { stored[row.key] = row.value; }
    }
    return { ...DEFAULTS, ...stored };
}

/** Записывает одну настройку. */
function setValue(key, value) {
    db.prepare(
        'INSERT INTO settings (key, value) VALUES (?, ?) ' +
        'ON CONFLICT(key) DO UPDATE SET value = excluded.value'
    ).run(key, JSON.stringify(value));
}

// --- Получить все настройки ---
router.get('/', (req, res) => {
    const settings = getAll();
    // Секреты отдаём частично (только признак «задано»)
    if (settings.tg_bot_token) settings.tg_bot_token = '••••••' + String(settings.tg_bot_token).slice(-4);
    if (settings.github_api_token) settings.github_api_token = '••••••' + String(settings.github_api_token).slice(-4);
    if (settings.bot_settings) {
        settings.bot_settings = { ...settings.bot_settings };
        for (const secretKey of ['bot_token', 'cryptobot_token', 'yookassa_secret_key']) {
            if (settings.bot_settings[secretKey]) {
                settings.bot_settings[secretKey] = '••••••' + String(settings.bot_settings[secretKey]).slice(-4);
            }
        }
    }
    res.json({ settings, defaults: DEFAULTS });
});

// --- Обновить настройки (массово) ---
router.put('/', (req, res, next) => {
    try {
        let maskDomainChanged = false;
        let ghTokenChanged = false;
        const schema = z.record(z.unknown());
        const data = schema.parse(req.body);

        const upsert = db.prepare(
            'INSERT INTO settings (key, value) VALUES (?, ?) ' +
            'ON CONFLICT(key) DO UPDATE SET value = excluded.value'
        );

        // Разрешаем менять только известные ключи; секрет «••••» не перезаписываем
        const allowed = new Set(Object.keys(DEFAULTS));

        // Токен GitHub: пусто/пробелы → null (токен снят)
        if (data.github_api_token !== undefined) {
            const s = String(data.github_api_token ?? '').trim();
            data.github_api_token = s || null;
        }

        // Домены протоколов: пусто/пробел → null; иначе валидный FQDN в нижнем регистре
        const normalizeDomain = (v) => {
            const s = String(v ?? '').trim().toLowerCase();
            if (!s) return null;
            if (s.length > 253 || !DOMAIN_RE.test(s)) {
                throw httpError(400, `Некорректный домен: ${s}`);
            }
            return s;
        };
        for (const dk of ['web_domain', 'mtproto_domain']) {
            if (data[dk] !== undefined) data[dk] = normalizeDomain(data[dk]);
        }
        // Время жизни сессии админки — только из белого списка (routes/auth.js)
        if (data.session_ttl !== undefined && !['10m', '30m', '60m', '15d', '30d'].includes(String(data.session_ttl))) {
            throw httpError(400, 'Некорректное время жизни сессии');
        }
        if (data.mask_domain !== undefined) {
            const before = getAll().mask_domain;
            data.mask_domain = normalizeDomain(data.mask_domain);
            // Смена домена маскировки обесценивает прежнюю проверку Fake TLS:
            // ee-ссылки хранят домен внутри секрета, поэтому старые надо забыть.
            if (data.mask_domain !== before) maskDomainChanged = true;
        }

        db.transaction(() => {
            for (const [key, value] of Object.entries(data)) {
                if (!allowed.has(key)) continue;
                if (key === 'tg_bot_token' && String(value).startsWith('••••')) continue;
                if (key === 'github_api_token') {
                    if (String(value).startsWith('••••')) continue;   // маску не сохраняем
                    if (value !== getAll().github_api_token) ghTokenChanged = true;
                }
                upsert.run(key, JSON.stringify(value));
            }
        })();

        // Перепроверка — ПОСЛЕ записи: запускать её раньше нельзя, проверка
        // читает домен из БД и до коммита транзакции видела бы старый.
        if (maskDomainChanged) {
            db.prepare('DELETE FROM settings WHERE key = ?').run('faketls:status');
            require('../services/mtprotoFaketls')
                .check({ force: true })
                .catch(() => { /* проверка не должна ломать сохранение */ });
        }

        // Смена токена GitHub: сбрасываем кэш релизов, чтобы следующая
        // проверка версий сразу ушла с новым токеном, а не из кэша.
        if (ghTokenChanged) {
            db.prepare('DELETE FROM settings WHERE key = ?').run('gh_cache');
            require('../services/versionInfo').clearStatusCache();
        }

        const all = getAll();
        if (all.tg_bot_token) all.tg_bot_token = '••••••' + String(all.tg_bot_token).slice(-4);
        if (all.github_api_token) all.github_api_token = '••••••' + String(all.github_api_token).slice(-4);
        if (all.bot_settings?.bot_token) {
            all.bot_settings = { ...all.bot_settings };
            for (const sk of ['bot_token', 'cryptobot_token', 'yookassa_secret_key']) {
                if (all.bot_settings[sk]) all.bot_settings[sk] = '••••••' + String(all.bot_settings[sk]).slice(-4);
            }
        }
        res.json({ ok: true, settings: all });
    } catch (err) {
        next(err);
    }
});

// --- Текущий домен панели ---
router.get('/domain', (req, res) => {
    res.json({ domain: config.domain });
});

// --- Запасные домены ---
router.get('/backup-domains', (req, res) => {
    res.json(require('../services/backupDomains').getState());
});

router.post('/backup-domains', async (req, res, next) => {
    try {
        const { domains } = z.object({ domains: z.array(z.string()).max(16) }).parse(req.body);
        const result = await require('../services/backupDomains').apply(domains);
        if (!result.ok) throw httpError(400, result.error);
        res.json({ ok: true, domains: result.domains });
    } catch (err) {
        next(err);
    }
});

// --- Резервный маршрут к Telegram DC через WARP ---
router.get('/warp', async (req, res, next) => {
    try {
        const state = await require('../services/warpControl').getState();
        res.json({ ...state, advice: require('../services/warpControl').advice(state) });
    } catch (err) {
        next(err);
    }
});

router.post('/warp/:action', async (req, res, next) => {
    try {
        const { action } = z.object({
            action: z.enum(['enable', 'disable']),
        }).parse(req.params);
        const result = await require('../services/warpControl').run(action);
        if (!result.ok) throw httpError(500, result.error);
        res.json({
            ok: true,
            message: action === 'enable'
                ? 'Резервный маршрут включается. Проверьте состояние через несколько секунд.'
                : 'Резервный маршрут выключен, трафик идёт напрямую.',
        });
    } catch (err) {
        next(err);
    }
});

// --- Политика SNI и selfmask ---
router.get('/masking', async (req, res, next) => {
    try {
        res.json(await require('../services/masking').getState());
    } catch (err) {
        next(err);
    }
});

router.post('/masking/sni', async (req, res, next) => {
    try {
        const { action } = z.object({ action: z.string() }).parse(req.body);
        const result = await require('../services/masking').applySniAction(action);
        if (!result.ok) throw httpError(400, result.error);
        res.json({ ok: true, restarted: result.restarted });
    } catch (err) {
        next(err);
    }
});

router.post('/masking/selfmask', async (req, res, next) => {
    try {
        const { enabled, upstream } = z.object({
            enabled: z.boolean(),
            upstream: z.string().optional(),
        }).parse(req.body);
        const result = await require('../services/masking').applySelfmask(enabled, upstream);
        if (!result.ok) throw httpError(400, result.error);
        res.json({ ok: true, restarted: result.restarted, upstream: result.upstream });
    } catch (err) {
        next(err);
    }
});

// --- Лимиты памяти и CPU для движка ---
router.get('/engine-limits', async (req, res, next) => {
    try {
        res.json(await require('../services/engineLimits').getStatus());
    } catch (err) {
        next(err);
    }
});

router.post('/engine-limits', async (req, res, next) => {
    try {
        const result = await require('../services/engineLimits').apply();
        if (!result.ok) throw httpError(500, result.error);
        res.json({ ok: true, message: 'Лимиты применяются, движок будет перезапущен. Статус появится в диагностике через несколько секунд.' });
    } catch (err) {
        next(err);
    }
});

// --- Резервные WEB-носители (перебор транспортов клиентом) ---
router.get('/web-carriers', (req, res) => {
    res.json(require('../services/webCarriers').getState());
});

router.post('/web-carriers', async (req, res, next) => {
    try {
        const { carriers } = z.object({ carriers: z.unknown() }).parse(req.body);
        const normalized = require('../services/webCarriers').normalize(carriers);
        db.prepare(
            'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
        ).run('web_carriers', JSON.stringify(normalized));
        const result = await require('../services/webCarriers').apply(normalized);
        res.json({ ok: result.ok, ...result });
    } catch (err) {
        next(err);
    }
});

// --- Готовность маскировочного домена к Fake TLS ---
router.get('/faketls', (req, res) => {
    res.json(require('../services/mtprotoFaketls').getStatus());
});

// Принудительная перепроверка: после смены mask_domain или правки DNS
router.post('/faketls/check', async (req, res, next) => {
    try {
        const status = await require('../services/mtprotoFaketls').check({ force: true });
        res.json(status);
    } catch (err) {
        next(err);
    }
});

// --- Смена домена (через root-Helper, без переустановки) ---
router.post('/domain', async (req, res, next) => {
    try {
        const schema = z.object({ domain: z.string().min(4).max(253).regex(DOMAIN_RE, 'Некорректный домен') });
        const { domain } = schema.parse(req.body);
        const newDomain = domain.toLowerCase().trim();

        if (newDomain === config.domain) throw httpError(400, 'Этот домен уже установлен');

        // DNS-проверка: без A-записи смена отрежет доступ к панели
        let ips = [];
        try { ips = await dns.resolve4(newDomain); } catch { /* DNS ещё не обновился */ }
        if (ips.length === 0 && !req.body?.force) {
            return res.status(400).json({
                error: 'Домен ещё не указывает на сервер (A-запись не найдена). Обновите DNS у регистратора и повторите через 5–30 минут, либо включите «Принудительно».',
            });
        }

        if (!config.helperUrl || !config.helperSecret) {
            throw httpError(500, 'Хелпер не настроен. Выполните на сервере: bash /opt/tggate/scripts/install-helper.sh');
        }

        const hres = await fetch(`${config.helperUrl}/run`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ secret: config.helperSecret, key: 'domain', domain: newDomain }),
            signal: AbortSignal.timeout(10000),
        });
        if (!hres.ok) {
            const text = await hres.text().catch(() => '');
            throw httpError(502, `Хелпер отклонил запрос: HTTP ${hres.status} ${text.slice(0, 100)}`);
        }

        logger.info('Смена домена запущена через хелпер', { from: config.domain, to: newDomain });
        res.json({
            ok: true,
            message: 'Смена домена запущена. Панель перезапустится через несколько секунд — обновите страницу через 30–60 секунд.',
        });
    } catch (err) {
        next(err);
    }
});

// --- Отдельный домен Web Proxy (через root-Helper, без переустановки) ---
router.post('/web-domain', async (req, res, next) => {
    try {
        const schema = z.object({
            domain: z.string().max(253).optional(), // пусто → отключить
            force: z.boolean().optional(),
        });
        const { domain: rawDomain, force } = schema.parse(req.body);
        const domain = String(rawDomain || '').toLowerCase().trim();

        // Отключение: сохраняем null, Caddy-блок остаётся (безвреден)
        if (!domain) {
            setValue('web_domain', null);
            return res.json({ ok: true, message: 'Отдельный домен Web Proxy отключён — ссылки снова используют общий домен.' });
        }

        if (!DOMAIN_RE.test(domain)) throw httpError(400, `Некорректный домен: ${domain}`);

        // DNS-проверка: без A-записи сертификат не выпустится
        let ips = [];
        try { ips = await dns.resolve4(domain); } catch { /* DNS ещё не обновился */ }
        if (ips.length === 0 && !force) {
            return res.status(400).json({
                error: 'Домен ещё не указывает на сервер (A-запись не найдена). Добавьте A-запись (для Cloudflare — с включённым прокси) и повторите через 5–30 минут, либо включите «Принудительно».',
            });
        }

        if (!config.helperUrl || !config.helperSecret) {
            throw httpError(500, 'Хелпер не настроен. Выполните на сервере: bash /opt/tggate/scripts/install-helper.sh');
        }

        const hres = await fetch(`${config.helperUrl}/run`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ secret: config.helperSecret, key: 'web-domain', domain }),
            signal: AbortSignal.timeout(15000),
        });
        if (!hres.ok) {
            const text = await hres.text().catch(() => '');
            throw httpError(502, `Хелпер отклонил запрос: HTTP ${hres.status} ${text.slice(0, 100)}`);
        }

        // Сохраняем настройку — ссылки обновятся сразу (clientLinks читает на лету)
        setValue('web_domain', domain);
        logger.info('Настроен отдельный домен Web Proxy', { domain });
        res.json({
            ok: true,
            message: `Домен ${domain} настроен. Новые ссылки (панель, бот, QR) уже используют его — существующим клиентам разошлите ссылки заново.`,
        });
    } catch (err) {
        next(err);
    }
});

// --- Рассылка новых ссылок активным клиентам (после смены домена) ---
router.post('/domain/notify', async (req, res, next) => {
    try {
        const bot = require('../services/bot');
        const result = await bot.broadcastNewLinks();
        res.json({ ok: true, ...result });
    } catch (err) {
        next(err);
    }
});

module.exports = { router, getAll, DEFAULTS };
