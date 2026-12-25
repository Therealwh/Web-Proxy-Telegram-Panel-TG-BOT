/**
 * @fileoverview SSRF-защита для URL вебхуков (аудит 25.12):
 * только http/https, никаких локальных/приватных/служебных адресов —
 * в том числе через DNS-резолв доменного имени.
 * @module utils/urlSafety
 */

const dns = require('dns').promises;
const net = require('net');

/**
 * Проверяет, относится ли IP к приватным/loopback/link-local диапазонам.
 * @param {string} ip
 * @returns {boolean} true — адрес небезопасен (или не распознан)
 */
function isPrivateIp(ip) {
    const v = String(ip || '').replace(/^::ffff:/, '');
    if (net.isIPv4(v)) {
        const [a, b] = v.split('.').map(Number);
        return (
            a === 0 || a === 10 || a === 127 || a >= 224 ||
            (a === 169 && b === 254) ||                  // link-local / метаданные облака
            (a === 172 && b >= 16 && b <= 31) ||
            (a === 192 && b === 168) ||
            (a === 100 && b >= 64 && b <= 127)           // CGNAT
        );
    }
    if (net.isIPv6(v)) {
        const low = v.toLowerCase();
        return (
            low === '::1' || low === '::' ||
            low.startsWith('fc') || low.startsWith('fd') ||   // ULA
            low.startsWith('fe80')                             // link-local
        );
    }
    return true; // не распарсили — считаем небезопасным
}

/**
 * Валидирует URL вебхука: только http/https и только публичные адреса.
 * Бросает Error с русским текстом при нарушении.
 * @param {string} urlStr
 * @returns {Promise<void>}
 */
async function assertPublicWebhookUrl(urlStr) {
    let u;
    try {
        u = new URL(urlStr);
    } catch {
        throw new Error('Некорректный URL');
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') {
        throw new Error('URL вебхука должен быть http(s)');
    }
    const host = u.hostname.replace(/^\[|\]$/g, '');
    if (
        host === 'localhost' || host.endsWith('.localhost') ||
        host.endsWith('.local') || host.endsWith('.internal')
    ) {
        throw new Error('URL вебхука не может указывать на локальный адрес');
    }
    if (net.isIP(host)) {
        if (isPrivateIp(host)) throw new Error('URL вебхука не может указывать на приватный адрес');
        return;
    }
    let addrs = [];
    try {
        addrs = await dns.lookup(host, { all: true });
    } catch {
        throw new Error('Не удалось разрешить домен вебхука');
    }
    if (!addrs.length) throw new Error('Не удалось разрешить домен вебхука');
    for (const a of addrs) {
        if (isPrivateIp(a.address)) {
            throw new Error('Домен вебхука указывает на приватный адрес');
        }
    }
}

module.exports = { isPrivateIp, assertPublicWebhookUrl };
