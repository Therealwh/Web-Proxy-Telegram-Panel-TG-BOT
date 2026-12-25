/**
 * @fileoverview Экспорт базы панели в переносимый JSON (используется
 * и кнопкой «Скачать бэкап», и бэкапом в Telegram — форматы совпадают,
 * восстановление в один клик через /api/backup/restore).
 * @module services/backupExport
 */

const db = require('../db');

// Порядок важен: сначала зависимые таблицы.
// 25.12: список расширен — раньше терялись bot_users (балансы!), nodes,
// promo_uses, referral_earnings, qr_scans, refresh_tokens (аудит).
// Восстановление старых бэкапов (без этих таблиц) их НЕ трогает — см. backup.js.
const TABLES = [
    'ticket_messages', 'tickets',
    'promo_uses', 'qr_scans', 'referral_earnings', 'referral_pending',
    'payments', 'refresh_tokens', 'clients', 'nodes',
    'api_keys', 'webhooks', 'promo_codes', 'tariffs', 'admins',
    'bot_users', 'settings',
];

/** Полный дамп базы в переносимом JSON-формате. */
function buildDump() {
    const dump = { _tggate_backup: true, exported_at: new Date().toISOString(), data: {} };
    for (const table of TABLES) {
        dump.data[table] = db.prepare(`SELECT * FROM ${table}`).all();
    }
    return dump;
}

module.exports = { TABLES, buildDump };
