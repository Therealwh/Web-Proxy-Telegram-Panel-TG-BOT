/**
 * Регрессионные тесты P0-фикса (аудит 25.12): miniapp-токен подписан тем же
 * JWT_SECRET, что и админский, — requireAuth обязан его отклонять.
 * Запуск: node --test tests/adminToken.test.js
 */

const test = require('node:test');
const assert = require('node:assert');

process.env.JWT_SECRET = process.env.JWT_SECRET || 'unit-test-secret-0123456789abcdef0123456789abcdef';

const jwt = require('jsonwebtoken');
const config = require('../config');
const { verifyAdminToken } = require('../middleware/auth');

test('verifyAdminToken: новый админский токен (scope=admin) проходит', () => {
    const t = jwt.sign({ sub: 1, login: 'admin', scope: 'admin' }, config.jwtSecret, { expiresIn: 60 });
    const p = verifyAdminToken(t);
    assert.strictEqual(p.sub, 1);
    assert.strictEqual(p.scope, 'admin');
});

test('verifyAdminToken: legacy-сессия (sub+login, без scope) проходит', () => {
    const t = jwt.sign({ sub: 1, login: 'admin' }, config.jwtSecret, { expiresIn: 60 });
    const p = verifyAdminToken(t);
    assert.strictEqual(p.login, 'admin');
});

test('verifyAdminToken: miniapp-токен (scope=miniapp) ОТКЛОНЯЕТСЯ', () => {
    const t = jwt.sign({ tg: 123456, scope: 'miniapp' }, config.jwtSecret, { expiresIn: 3600 });
    assert.throws(() => verifyAdminToken(t));
});

test('verifyAdminToken: miniapp-токен с подложным sub ОТКЛОНЯЕТСЯ (scope не admin)', () => {
    const t = jwt.sign({ tg: 1, sub: 1, login: 'x', scope: 'miniapp' }, config.jwtSecret, { expiresIn: 60 });
    assert.throws(() => verifyAdminToken(t));
});

test('verifyAdminToken: токен с чужим секретом отклоняется', () => {
    const t = jwt.sign({ sub: 1, login: 'admin', scope: 'admin' }, 'other-secret', { expiresIn: 60 });
    assert.throws(() => verifyAdminToken(t));
});

test('verifyAdminToken: просроченный токен отклоняется с TokenExpiredError', () => {
    const t = jwt.sign({ sub: 1, login: 'admin', scope: 'admin' }, config.jwtSecret, { expiresIn: -10 });
    assert.throws(() => verifyAdminToken(t), (e) => e.name === 'TokenExpiredError');
});

test('verifyAdminToken: пустой payload без sub/login отклоняется', () => {
    const t = jwt.sign({ foo: 'bar' }, config.jwtSecret, { expiresIn: 60 });
    assert.throws(() => verifyAdminToken(t));
});
