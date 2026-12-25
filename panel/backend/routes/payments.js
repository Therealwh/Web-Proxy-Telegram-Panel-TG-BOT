/**
 * @fileoverview Платежи: вебхуки провайдеров (ЮKassa, CryptoBot),
 * промокоды, ручное подтверждение оплаты администратором.
 * @module routes/payments
 */

const express = require('express');
const crypto = require('crypto');
const { z } = require('zod');
const db = require('../db');
const telemt = require('../services/telemtApi');
const nodes = require('../services/nodes');
const { requireAuth } = require('../middleware/auth');
const { httpError } = require('../middleware/errorHandler');
const { fireWebhook } = require('../services/webhooks');
const { getAll } = require('./settings');
const logger = require('../utils/logger');
const promoService = require('../services/promo');
const eventLog = require('../services/eventLog');

const router = express.Router();

/**
 * Помечает платёж успешным и выдаёт/продлевает доступ покупателю.
 * @param {number} paymentId - id платежа в БД
 */
async function completePayment(paymentId) {
    // Атомарный захват: ТОЛЬКО pending → issuing. Захват вместе с 'issuing'
    // (был раньше) пропускал второй параллельный вызов в окне выдачи —
    // двойные прокси и двойная рефералка за один платёж (аудит 22.11).
    // Сбой выдачи возвращает платёж в 'pending' — вебхук/админ повторят.
    const claim = db.prepare(
        "UPDATE payments SET status = 'issuing' WHERE id = ? AND status = 'pending'"
    ).run(paymentId);
    if (claim.changes === 0) {
        const existing = db.prepare('SELECT * FROM payments WHERE id = ?').get(paymentId);
        if (!existing) throw httpError(404, 'Платёж не найден');
        if (existing.status === 'issuing') {
            throw httpError(409, 'Выдача доступа уже выполняется — повторите через минуту');
        }
        return existing; // success/failed/cancelled — идемпотентность
    }
    const payment = db.prepare('SELECT * FROM payments WHERE id = ?').get(paymentId);
    const markSuccess = () => db.prepare(
        "UPDATE payments SET status = 'success', paid_at = datetime('now') WHERE id = ?"
    ).run(paymentId);
    const backToPending = (e) => {
        // paid_marked_at обновляем: платёж вернулся в очередь (деньги есть,
        // доступа нет) — автоотмена «без чека за 24 ч» не должна сработать,
        // пока админ/вебхук повторяют выдачу
        db.prepare("UPDATE payments SET status = 'pending', paid_at = NULL, paid_marked_at = datetime('now') WHERE id = ? AND status = 'issuing'")
            .run(paymentId);
        logger.error('Выдача доступа не удалась — платёж возвращён в очередь', { paymentId, error: e.message });
    };

    const tariff = db.prepare('SELECT * FROM tariffs WHERE id = ?').get(payment.tariff_id);

    // Продление конкретного прокси (покупка продления из кабинета)
    if (tariff && payment.client_id) {
        const client = db.prepare('SELECT * FROM clients WHERE id = ?').get(payment.client_id);
        if (client) {
            const base = client.expires_at && new Date(client.expires_at) > new Date()
                ? new Date(client.expires_at) : new Date();
            const newExpiry = new Date(base.getTime() + tariff.days * 86400000).toISOString();
            const patch = { expiration_rfc3339: newExpiry };
            if (tariff.max_ips) patch.max_unique_ips = tariff.max_ips;
            if (tariff.quota_gb) patch.data_quota_bytes = Math.round(tariff.quota_gb * 1024 ** 3);
            try {
                await nodes.getApiForClient(client).patchUser(client.username, patch);
            } catch (e) {
                backToPending(e);
                eventLog.logEvent('error', '⚠️ Продление не удалось — платёж в очереди',
                    `${client.username}: ${e.message}`, 'error', payment.telegram_id);
                throw httpError(502, 'Не удалось обновить срок в Telemt — платёж возвращён в очередь, повторите попытку');
            }
            db.prepare("UPDATE clients SET expires_at = ?, status = 'active' WHERE id = ?").run(newExpiry, client.id);
            // Выбранный при продлении набор протоколов ('web'|'mtproto'|'both')
            const mode = payment.renew_protocols;
            const modeFlags = { web: [1, 0], mtproto: [0, 1], both: [1, 1] };
            if (mode && modeFlags[mode]) {
                db.prepare('UPDATE clients SET web_enabled = ?, mtproto_enabled = ? WHERE id = ?')
                    .run(...modeFlags[mode], client.id);
            }
            markSuccess();
            // Событие сразу после успеха (до Telegram-уведомлений, которые могут упасть)
            eventLog.logEvent('renewal', '🔄 Прокси продлён',
                `${client.username} — до ${new Date(newExpiry).toLocaleString('ru-RU', { timeZone: 'Europe/Moscow' })} · ${payment.amount} ${payment.currency}`,
                'info', payment.telegram_id);

            const bot = require('../services/bot');
            const fmt = (d) => new Date(d).toLocaleString('ru-RU', { timeZone: 'Europe/Moscow' }) + ' МСК';
            if (payment.telegram_id && bot.isRunning()) {
                const modeText = mode === 'web' ? '\n🔌 Протоколы: только Web Proxy'
                    : mode === 'mtproto' ? '\n🔌 Протоколы: только MTProto'
                    : mode === 'both' ? '\n🔌 Протоколы: Web Proxy + MTProto' : '';
                // Уведомление клиента — НЕ критично: 403 «bot was blocked» не
                // должен превращать успешное продление в исключение (иначе
                // мини-апп возвращал баланс при уже продлённом сроке — P1 25.12)
                try {
                    await bot.sendMessageTo(
                        payment.telegram_id,
                        `✅ <b>Продление оплачено!</b>\n\n📦 ${client.username} — до <b>${fmt(newExpiry)}</b>${modeText}`
                    );
                } catch (e) {
                    logger.warn('Продление: не удалось уведомить клиента', { paymentId, error: e.message });
                }
            }
            try {
                const { notifyAdmin } = require('../services/notifier');
                await notifyAdmin(getAll(), `🔄 <b>Прокси продлён</b>\n📦 ${client.username} — до ${fmt(newExpiry)}\n👤 tg${payment.telegram_id}`);
            } catch { /* уведомление не критично */ }
            // Рефералка: % с продления шлюзом — рефереру на баланс.
            // Продления с внутреннего баланса («живых» денег нет) не вознаграждаются.
            if (payment.provider !== 'balance') {
                try {
                    require('../utils/referral').payReferral({
                        referredClientId: client.id, amount: payment.amount,
                        kind: 'renewal', currency: payment.currency,
                    });
                } catch (e) { logger.warn('Рефералка: продление', { error: e.message }); }
            }
            // Живая карточка заказа в боте: «оплачено» (не критично, если карточки нет)
            try { require('../services/bot').markOrderCard(paymentId, 'success'); } catch { /* не критично */ }
            logger.info('Прокси продлён', { paymentId, username: client.username });
            return payment;
        }
    }

    // Пополнение баланса (платёж без тарифа): начисляем сумму на счёт клиента
    if (!tariff && payment.telegram_id) {
        const client = db.prepare('SELECT * FROM clients WHERE telegram_id = ?').get(payment.telegram_id);
        // Начисление и markSuccess — в одной транзакции: крэш между ними
        // не задвоит начисление при повторе вебхука (issuing → повторный claim)
        db.transaction(() => {
            if (client) {
                db.prepare('UPDATE clients SET balance = balance + ? WHERE id = ?')
                    .run(payment.amount, client.id);
            } else {
                // Прокси ещё нет — баланс хранится в bot_users до первой покупки
                db.prepare('UPDATE bot_users SET balance = balance + ? WHERE telegram_id = ?')
                    .run(payment.amount, payment.telegram_id);
            }
            markSuccess();
        })();
        const bot = require('../services/bot');
        await bot.notifyDeposit(payment.telegram_id, payment.amount).catch(() => {});
        try {
            const { notifyAdmin } = require('../services/notifier');
            await notifyAdmin(getAll(), `💰 <b>Баланс пополнен</b>\n💵 +${payment.amount} ${payment.currency}\n👤 tg${payment.telegram_id}`);
        } catch { /* не критично */ }
        fireWebhook('payment.success', { payment_id: paymentId, amount: payment.amount, currency: payment.currency, kind: 'deposit' });
        // Рефералка: % с пополнения — рефереру на баланс (даже если у новичка
        // ещё нет своего прокси — реферер известен из referral_pending)
        try {
            require('../utils/referral').payReferral({
                referredTgId: payment.telegram_id, amount: payment.amount,
                kind: 'deposit', currency: payment.currency,
            });
        } catch (e) { logger.warn('Рефералка: пополнение', { error: e.message }); }
        eventLog.logEvent('deposit', '💰 Пополнение баланса',
            `+${payment.amount} ${payment.currency} · tg${payment.telegram_id}`,
            'info', payment.telegram_id);
        // Живая карточка заказа в боте: «баланс пополнен»
        try { require('../services/bot').markOrderCard(paymentId, 'success'); } catch { /* не критично */ }
        logger.info('Баланс пополнен', { paymentId, amount: payment.amount });
        return payment;
    }

    // Если платёж из бота — выдаём доступ и отправляем ссылки покупателю
    if (payment.telegram_id && tariff) {
        const bot = require('../services/bot');
        try {
            await bot.issueAccessFor(payment.telegram_id, tariff, paymentId, { moneyIn: true });
        } catch (e) {
            backToPending(e);
            eventLog.logEvent('error', '⚠️ Выдача прокси не удалась — платёж в очереди',
                `Тариф #${payment.tariff_id}: ${e.message}`, 'error', payment.telegram_id);
            throw httpError(502, 'Не удалось выдать доступ — платёж возвращён в очередь, повторите попытку');
        }
    } else {
        markSuccess();
    }

    // Подтверждённая покупка (новый прокси через issueAccessFor)
    if (payment.tariff_id && payment.telegram_id) {
        const boughtName = db.prepare('SELECT username FROM clients WHERE telegram_id = ? ORDER BY id DESC LIMIT 1')
            .get(payment.telegram_id)?.username || null;
        eventLog.logEvent('purchase', '🛒 Покупка прокси',
            `${boughtName || 'новый прокси'} · ${payment.amount} ${payment.currency} · tg${payment.telegram_id}`,
            'info', payment.telegram_id);
    }

    // Промокод-скидка: списываем применение после успешной покупки
    if (payment.promo_code && payment.telegram_id) {
        try { promoService.consumePercent(payment.promo_code, payment.telegram_id); }
        catch (e) { logger.warn('Промокод: не удалось списать применение', { error: e.message }); }
    }
    fireWebhook('payment.success', { payment_id: paymentId, amount: payment.amount, currency: payment.currency });
    // Живая карточка заказа в боте: «оплачено — доступ выдан»
    try { require('../services/bot').markOrderCard(paymentId, 'success'); } catch { /* не критично */ }
    logger.info('Платёж подтверждён', { paymentId, provider: payment.provider });
    return payment;
}

// ===========================================================================
// Вебхуки провайдеров (публичные, без JWT — проверка подписи провайдера)
// ===========================================================================

// --- ЮKassa: верификация через API + обработка payment.succeeded ---
// БЕЗ проверки нельзя: кто угодно может POST-нуть "оплату" и получить прокси.
router.post('/webhook/yookassa', async (req, res) => {
    try {
        const event = req.body;
        if (event?.event !== 'payment.succeeded') return res.json({ ok: true });

        const ykPaymentId = event?.object?.id;
        const localPaymentId = Number(event?.object?.metadata?.tggate_payment_id);
        if (!ykPaymentId || !localPaymentId) return res.json({ ok: true });

        // Верифицируем платёж напрямую в ЮKassa (авторитетный источник)
        const bs = (getAll().bot_settings) || {};
        if (!bs.yookassa_shop_id || !bs.yookassa_secret_key) {
            logger.error('ЮKassa вебхук: ключи магазина не настроены — игнорирую');
            return res.status(400).json({ error: 'ЮKassa не настроена' });
        }
        const vres = await fetch(`https://api.yookassa.ru/v3/payments/${encodeURIComponent(ykPaymentId)}`, {
            headers: { Authorization: 'Basic ' + Buffer.from(`${bs.yookassa_shop_id}:${bs.yookassa_secret_key}`).toString('base64') },
            signal: AbortSignal.timeout(10000),
        });
        if (!vres.ok) {
            logger.error('ЮKassa верификация: платёж не получен', { ykPaymentId, status: vres.status });
            return res.status(400).json({ error: 'verification failed' });
        }
        const vp = await vres.json();
        if (vp.status !== 'succeeded' || Number(vp.metadata?.tggate_payment_id) !== localPaymentId) {
            logger.error('ЮKassa верификация провалена', { ykPaymentId, status: vp.status });
            return res.status(400).json({ error: 'verification failed' });
        }

        await completePayment(localPaymentId);
        res.json({ ok: true });
    } catch (err) {
        logger.error('Ошибка вебхука ЮKassa', { error: err.message });
        res.status(500).json({ error: 'Ошибка обработки' });
    }
});

// --- CryptoBot: проверка HMAC-подписи ---
router.post('/webhook/cryptobot', async (req, res) => {
    try {
        const botSettings = require('../services/bot').getBotSettings();
        const token = botSettings.cryptobot_token;
        if (!token) return res.status(400).json({ error: 'CryptoBot не настроен' });

        // Подпись: HMAC-SHA256 от тела запроса ключом sha256(token)
        const signature = req.headers['crypto-pay-api-signature'];
        const secret = crypto.createHash('sha256').update(token).digest();
        const expected = crypto.createHmac('sha256', secret)
            .update(JSON.stringify(req.body)).digest('hex');
        if (signature !== expected) return res.status(401).json({ error: 'Неверная подпись' });

        const update = req.body;
        if (update?.update_type === 'invoice_paid') {
            const paymentId = Number(update.payload?.payload);
            if (paymentId) await completePayment(paymentId);
        }
        res.json({ ok: true });
    } catch (err) {
        logger.error('Ошибка вебхука CryptoBot', { error: err.message });
        res.status(500).json({ error: 'Ошибка обработки' });
    }
});

// ===========================================================================
// Админские эндпоинты (JWT)
// ===========================================================================

// --- Список платежей (с username покупателя) ---
router.get('/', requireAuth, (req, res) => {
    const payments = db.prepare(
        `SELECT p.*, t.name AS tariff_name,
                (SELECT c.username FROM clients c WHERE c.telegram_id = p.telegram_id LIMIT 1) AS username
         FROM payments p
         LEFT JOIN tariffs t ON t.id = p.tariff_id
         ORDER BY p.created_at DESC LIMIT 200`
    ).all();
    res.json({ payments });
});

// --- Ручное подтверждение оплаты (для ручных продаж) ---
router.post('/:id/confirm', requireAuth, async (req, res, next) => {
    try {
        await completePayment(Number(req.params.id));
        res.json({ ok: true });
    } catch (err) {
        next(err);
    }
});

// --- Отмена платежа (покупатель не оплатил / отклонён админом) ---
router.post('/:id/cancel', requireAuth, async (req, res, next) => {
    try {
        const paymentId = Number(req.params.id);
        const payment = db.prepare('SELECT * FROM payments WHERE id = ?').get(paymentId);
        const result = db.prepare(
            "UPDATE payments SET status = 'cancelled' WHERE id = ? AND status = 'pending'"
        ).run(paymentId);
        if (result.changes === 0) throw httpError(404, 'Платёж не найден или уже обработан');
        logger.info('Платёж отменён администратором', { paymentId });
        // Живая карточка заказа в боте: «платёж отклонён» (уведомление текстом выше дублирует)
        try { require('../services/bot').markOrderCard(paymentId, 'cancelled'); } catch { /* не критично */ }
        // Клиенту — уведомление об отклонении (платёж мог быть уже с чеком)
        if (payment && payment.telegram_id) {
            try {
                const bot = require('../services/bot');
                if (bot.isRunning()) {
                    await bot.sendMessageTo(payment.telegram_id,
                        `❌ <b>Платёж #${paymentId} отклонён</b>\n\nЕсли вы оплачивали — свяжитесь с поддержкой: ${bot.SUPPORT_USERNAME}`);
                }
            } catch (e) { logger.warn('Не удалось уведомить клиента об отклонении', { paymentId, error: e.message }); }
        }
        res.json({ ok: true });
    } catch (err) {
        next(err);
    }
});

// --- Чек платежа (фото/PDF) — проксируется из Telegram (JWT; для <img> — ?token=) ---
router.get('/:id/receipt', requireAuth, async (req, res, next) => {
    try {
        const payment = db.prepare(
            'SELECT receipt_media_type, receipt_file_id, receipt_file_name FROM payments WHERE id = ?'
        ).get(Number(req.params.id));
        if (!payment || !payment.receipt_file_id) {
            return res.status(404).json({ error: 'Чек не найден' });
        }
        const bot = require('../services/bot');
        if (!bot.isRunning()) return res.status(503).json({ error: 'Бот не запущен' });
        const token = bot.getBotSettings().bot_token;
        if (!token) return res.status(503).json({ error: 'Бот не настроен' });

        const file = await bot.getApi().getFile(payment.receipt_file_id);
        const tgRes = await fetch(`https://api.telegram.org/file/bot${token}/${file.file_path}`);
        if (!tgRes.ok) return res.status(502).json({ error: 'Не удалось скачать из Telegram' });

        const isPdf = payment.receipt_media_type === 'document'
            && (payment.receipt_file_name || '').toLowerCase().endsWith('.pdf');
        if (isPdf) res.setHeader('Content-Type', 'application/pdf');
        else if (payment.receipt_media_type === 'document') res.setHeader('Content-Type', 'application/octet-stream');
        else res.setHeader('Content-Type', 'image/jpeg');
        if (payment.receipt_file_name) {
            res.setHeader('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(payment.receipt_file_name)}`);
        }
        res.setHeader('Cache-Control', 'private, max-age=3600');
        res.send(Buffer.from(await tgRes.arrayBuffer()));
    } catch (err) { next(err); }
});

// --- Промокоды ---
router.get('/promo', requireAuth, (req, res) => {
    const rows = db.prepare('SELECT * FROM promo_codes ORDER BY rowid DESC').all();
    const usesStmt = db.prepare('SELECT COUNT(*) AS c FROM promo_uses WHERE promo_code = ?');
    const promo = rows.map((p) => ({
        ...p,
        uses: usesStmt.get(p.code).c,
        expired: !!(p.expires_at && new Date(p.expires_at) < new Date()),
    }));
    res.json({ promo });
});

router.post('/promo', requireAuth, (req, res, next) => {
    try {
        const schema = z.object({
            code: z.string().regex(/^[A-Z0-9_-]{3,32}$/i, 'Код: 3-32 символа (латиница, цифры)').optional(),
            kind: z.enum(['percent', 'days']).default('percent'),
            audience: z.enum(['all', 'new', 'old']).default('all'),
            discount_percent: z.number().min(1).max(99).nullable().optional(),
            discount_fixed: z.number().min(1).nullable().optional(),
            days: z.number().int().min(1).max(3650).nullable().optional(),
            first_payment_only: z.boolean().optional(),
            max_uses: z.number().int().min(1).nullable().optional(),
            expires_at: z.string().datetime({ offset: true }).nullable().optional(),
            one_per_user: z.boolean().optional(),
        });
        const p = schema.parse(req.body);
        if (p.kind === 'days' && !p.days) {
            throw httpError(400, 'Для промокода на дни укажите количество дней');
        }
        if (p.kind === 'percent' && !p.discount_percent && !p.discount_fixed) {
            throw httpError(400, 'Укажите скидку: в процентах или фиксированную');
        }
        const code = (p.code || promoService.generateCode()).toUpperCase();
        db.prepare(
            `INSERT INTO promo_codes (code, discount_percent, discount_fixed, first_payment_only, max_uses, expires_at,
                                      kind, audience, days, one_per_user)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(code, p.discount_percent ?? null, p.discount_fixed ?? null,
              p.first_payment_only ? 1 : 0, p.max_uses ?? null, p.expires_at ?? null,
              p.kind, p.audience, p.days ?? null, p.one_per_user === false ? 0 : 1);
        res.status(201).json({ ok: true, code });
    } catch (err) {
        if (/UNIQUE/i.test(err.message)) {
            next(Object.assign(new Error('Такой код уже существует — сгенерируйте другой'), { statusCode: 400 }));
            return;
        }
        next(err);
    }
});

router.delete('/promo/:code', requireAuth, (req, res, next) => {
    try {
        const result = db.prepare('DELETE FROM promo_codes WHERE code = ?').run(req.params.code);
        if (result.changes === 0) throw httpError(404, 'Промокод не найден');
        res.json({ ok: true });
    } catch (err) {
        next(err);
    }
});

// --- Проверка промокода (для мини-аппа, публичный) ---
router.post('/promo/check', (req, res, next) => {
    try {
        const schema = z.object({ code: z.string().max(32), amount: z.number().min(0) });
        const { code, amount } = schema.parse(req.body);
        const promo = db.prepare('SELECT * FROM promo_codes WHERE code = ? AND enabled = 1').get(code.toUpperCase());
        if (!promo) return res.json({ valid: false, error: 'Промокод не найден' });
        if (promo.expires_at && new Date(promo.expires_at) < new Date()) {
            return res.json({ valid: false, error: 'Промокод истёк' });
        }
        if (promo.max_uses && promo.used_count >= promo.max_uses) {
            return res.json({ valid: false, error: 'Промокод исчерпан' });
        }
        const discount = promo.discount_percent
            ? Math.round(amount * promo.discount_percent / 100)
            : Math.min(amount, promo.discount_fixed || 0);
        res.json({ valid: true, discount, final: Math.max(0, amount - discount) });
    } catch (err) {
        next(err);
    }
});

// Применение и списание промокодов — через services/promo.js напрямую
// (бот и completePayment в одном процессе). Публичных эндпоинтов нет:
// знание кода не должно давать управление чужими telegram_id.

module.exports = { router, completePayment };
