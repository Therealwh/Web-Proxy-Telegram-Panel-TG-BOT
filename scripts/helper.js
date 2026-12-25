/**
 * @fileoverview TGGATE Helper — привилегированный помощник панели.
 * Крошечный root-сервис на 127.0.0.1:9443: панель отправляет запрос
 * {secret, key, version} — хелпер запускает соответствующий root-скрипт.
 *
 * ЗАЧЕМ: панель работает от пользователя tggate и не может запускать
 * root-команды (sudo-правила хрупки и зависели от ручной настройки).
 * Хелпер ставится автоматически install.sh / install-helper.sh.
 *
 * Безопасность: слушает ТОЛЬКО loopback, доступ по секрету из
 * /etc/tggate/install.env (HELPER_SECRET), выполняет ровно 3 скрипта.
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile, execFileSync } = require('child_process');

const PORT = Number(process.env.HELPER_PORT || 9443);
const SCRIPTS_DIR = '/opt/tggate/scripts';
const LOG_FILE = '/var/log/tggate/helper.log';

/** Разрешённые действия: key -> скрипт. Больше ничего не выполняется. */
const SCRIPTS = {
    panel: path.join(SCRIPTS_DIR, 'update-panel.sh'),
    telemt: path.join(SCRIPTS_DIR, 'update-telemt.sh'),
    check: path.join(SCRIPTS_DIR, 'check-updates.sh'),
    domain: path.join(SCRIPTS_DIR, 'change-domain.sh'),
    'web-domain': path.join(SCRIPTS_DIR, 'setup-web-domain.sh'),
    'restart-telemt': path.join(SCRIPTS_DIR, 'restart-telemt.sh'),
    'restart-panel': path.join(SCRIPTS_DIR, 'restart-panel.sh'),
    'restart-all': path.join(SCRIPTS_DIR, 'restart-all.sh'),
    zapret2: path.join(SCRIPTS_DIR, 'zapret2-ctl.sh'),
    'telemt-limits': path.join(SCRIPTS_DIR, 'telemt-limits.sh'),
    'telemt-config-read': path.join(SCRIPTS_DIR, 'telemt-config-read.sh'),
    'telemt-config-apply': path.join(SCRIPTS_DIR, 'telemt-config-apply.sh'),
    'ip-blocklist': path.join(SCRIPTS_DIR, 'ip-blocklist.sh'),
    warp: path.join(SCRIPTS_DIR, 'warp.sh'),
    cleanup: path.join(SCRIPTS_DIR, 'cleanup-disk.sh'),
    'disk-stats': path.join(SCRIPTS_DIR, 'disk-stats.sh'),
    'full-backup': path.join(SCRIPTS_DIR, 'full-backup.sh'),
};

/** Секрет из install.env (генерируется установщиком/install-helper.sh). */
function getSecret() {
    try {
        const env = fs.readFileSync('/etc/tggate/install.env', 'utf8');
        const m = env.match(/^HELPER_SECRET="?([^"\n]+)"?$/m);
        return m ? m[1] : null;
    } catch {
        return null;
    }
}

/**
 * Готовит копию скрипта в /tmp для запуска.
 *
 * Скрипты обновления переписывают сами себя: в середине работы делается
 * `git checkout` нового тега, то есть подменяется файл в рабочем дереве.
 * Bash читает файл по смещению, и после подмены исполнение уезжает в
 * произвольное место — наблюдалось «npm ищет package.json в корне установки»
 * и выпадение кусков кода. Запуск из копии вне дерева эту проблему снимает
 * полностью: git не может подменить файл, который мы уже запустили.
 *
 * @param {string} src - путь к скрипту в рабочем дереве
 * @returns {string} путь к запускаемой копии
 */
function stageScript(src) {
    const tmp = `/tmp/tggate-run-${path.basename(src)}-${Date.now()}`;
    fs.copyFileSync(src, tmp);
    fs.chmodSync(tmp, 0o755);
    return tmp;
}

/** Constant-time сравнение секретов. */
function safeEqual(a, b) {
    const ba = Buffer.from(String(a));
    const bb = Buffer.from(String(b));
    if (ba.length !== bb.length) return false;
    return crypto.timingSafeEqual(ba, bb);
}

// Мьютекс: только один обновляющий процесс одновременно
let busy = false;

function log(msg) {
    const line = `${new Date().toISOString()} ${msg}\n`;
    try { fs.appendFileSync(LOG_FILE, line); } catch { /* ignore */ }
}

let systemdRunAvailable = false;
try {
    execFileSync('systemd-run', ['--version'], { stdio: 'ignore' });
    systemdRunAvailable = true;
} catch { /* нет systemd-run — обновления пойдут как раньше */ }

const server = http.createServer((req, res) => {
    if (req.method !== 'POST' || !req.url.startsWith('/run')) {
        res.statusCode = 404;
        return res.end('not found');
    }
    let body = '';
    req.on('data', (c) => { body += c; if (body.length > 4096) req.destroy(); });
    req.on('end', () => {
        let parsed;
        try { parsed = JSON.parse(body || '{}'); } catch { res.statusCode = 400; return res.end('bad json'); }

        const secret = getSecret();
        if (!secret || !safeEqual(parsed.secret, secret)) {
            log('ОТКАЗАНО: неверный секрет');
            res.statusCode = 403;
            return res.end(JSON.stringify({ ok: false, error: 'forbidden' }));
        }

        // Обновление панели перезапускает панель; параллельные обновления запрещены
        if (busy) {
            res.statusCode = 409;
            return res.end(JSON.stringify({ ok: false, error: 'update already running' }));
        }

        const script = SCRIPTS[parsed.key];
        // cron и zapret2-status — «виртуальные» ключи без файла-скрипта:
        // раньше проверка existsSync ниже отбивала их 404 до своих веток
        // (аудит 25.12: cron-автообновления молча не работали)
        const virtualKey = parsed.key === 'cron' || parsed.key === 'zapret2-status';
        if (!virtualKey && (!script || !fs.existsSync(script))) {
            res.statusCode = 404;
            return res.end(JSON.stringify({ ok: false, error: 'script not found' }));
        }

        // Ключ cron: обновление /etc/cron.d/tggate-updates (root)
        if (parsed.key === 'cron') {
            const allowed = ['off', 'hourly', 'daily', 'weekly', 'monthly'];
            if (!allowed.includes(parsed.frequency)) {
                res.statusCode = 400;
                return res.end(JSON.stringify({ ok: false, error: 'bad frequency' }));
            }
            const cronMap = { hourly: '0 * * * *', daily: '0 4 * * *', weekly: '0 4 * * 1', monthly: '0 4 1 * *' };
            const line = parsed.frequency === 'off' ? '' : `${cronMap[parsed.frequency]} root ${SCRIPTS.check} >/dev/null 2>&1\n`;
            fs.writeFileSync('/etc/cron.d/tggate-updates', line);
            log(`Cron обновлён: ${parsed.frequency}`);
            return res.end(JSON.stringify({ ok: true }));
        }

        // Zapret2: действие строго из белого списка (install/remove/start/stop/restart)
        if (parsed.key === 'zapret2') {
            const allowed = ['install', 'remove', 'start', 'stop', 'restart'];
            const action = String(parsed.action || '');
            if (!allowed.includes(action)) {
                res.statusCode = 400;
                return res.end(JSON.stringify({ ok: false, error: 'bad action' }));
            }
            busy = true;
            log(`zapret2: ${action}`);
            execFile('bash', [script, action], { timeout: 600000 }, (err, stdout, stderr) => {
                busy = false;
                log(`zapret2 ${action} завершено: ${err ? 'ОШИБКА: ' + (stderr || err.message).slice(0, 500) : 'успех'}`);
            });
            return res.end(JSON.stringify({ ok: true }));
        }

        // Полный бэкап всех файлов панели: root-скрипт (сборка, верификация
        // и ротация внутри), JSON-отчёт возвращается панели для показа в
        // карточке «Резервное копирование». Мьютекс busy: два параллельных
        // tar на 1CPU недопустимы. Запуск копии из /tmp (git checkout при
        // обновлении панели не должен подменять исполняемый файл на середине).
        if (parsed.key === 'full-backup') {
            busy = true;
            const staged = stageScript(script);
            log('full-backup: запуск копии скрипта');
            execFile('bash', [staged], { timeout: 240000 }, (err, stdout, stderr) => {
                busy = false;
                fs.unlink(staged, () => {});
                if (err) {
                    log('full-backup: ОШИБКА: ' + (stderr || err.message).slice(0, 300));
                    res.statusCode = 500;
                    return res.end(JSON.stringify({ ok: false, error: 'full-backup failed' }));
                }
                res.end(String(stdout || '{}'));
            });
            return;
        }

        // Статистика диска: короткий скрипт, stdout возвращается сразу.
        // Остальные root-скрипты работают в фоне, но цифры нужны панели
        // прямо сейчас, чтобы нарисовать виджет.
        if (parsed.key === 'disk-stats') {
            execFile('bash', [script], { timeout: 20000 }, (err, stdout, stderr) => {
                if (err) {
                    log('disk-stats: ОШИБКА: ' + (stderr || err.message).slice(0, 300));
                    res.statusCode = 500;
                    return res.end(JSON.stringify({ ok: false, error: 'disk-stats failed' }));
                }
                try { res.end(JSON.stringify({ ok: true, ...JSON.parse(String(stdout)) })); }
                catch { res.statusCode = 500; res.end(JSON.stringify({ ok: false, error: 'bad json from disk-stats' })); }
            });
            return;
        }

        // Чтение конфига Telemt для TOML-редактора (root читает файл с секретами;
        // секрет хелпера защищает эндпоинт, stdout возвращается панели целиком).
        if (parsed.key === 'telemt-config-read') {
            execFile('bash', [script], { timeout: 10000 }, (err, stdout) => {
                if (err) {
                    res.statusCode = 500;
                    return res.end(JSON.stringify({ ok: false, error: 'read failed' }));
                }
                res.end(JSON.stringify({ ok: true, content: stdout }));
            });
            return;
        }

        // Применение конфига из черновика TOML-редактора: путь строго из
        // /var/lib/tggate (панель кладёт черновик сама), скрипт делает
        // бэкап → установку → рестарт → автооткат при сбое. stdout — отчёт.
        if (parsed.key === 'telemt-config-apply') {
            const draft = String(parsed.version || '');
            if (!draft.startsWith('/var/lib/tggate/') || draft.includes('..')) {
                res.statusCode = 400;
                return res.end(JSON.stringify({ ok: false, error: 'bad draft path' }));
            }
            busy = true;
            log(`telemt-config-apply: ${draft}`);
            execFile('bash', [script, draft], { timeout: 120000 }, (err, stdout, stderr) => {
                busy = false;
                log(`telemt-config-apply завершено: ${err ? 'ОШИБКА' : 'успех'}`);
                res.end(JSON.stringify({ ok: !err, log: String(stdout || '') + String(stderr || '') }));
            });
            return;
        }

        // Zapret2: мгновенный статус через systemd (достоверный ответ, без флага busy).
        // Показывает active/inactive/failed и жив ли процесс nfqws2.
        if (parsed.key === 'zapret2-status') {
            execFile('bash', ['-c', 'systemctl is-active tggate-zapret2.service 2>/dev/null; pgrep -x nfqws2 >/dev/null 2>&1 && echo PROC=1 || echo PROC=0; echo ---JOURNAL---; journalctl -u tggate-zapret2 -n 20 --no-pager -o short-iso 2>/dev/null'], (err, stdout) => {
                const out = String(stdout || '');
                const active = /^active$/m.test(out);
                const failed = /failed|inactive/.test(out);
                const proc = /PROC=1/.test(out);
                const journal = out.split('---JOURNAL---\n')[1] || '';
                res.end(JSON.stringify({ ok: true, active, failed, proc, journal }));
            });
            return;
        }

        // Смена домена: аргумент — строго валидный домен (execFile, без shell)
        if (parsed.key === 'domain' || parsed.key === 'web-domain') {
            const d = String(parsed.domain || '').toLowerCase().trim();
            const DOMAIN_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;
            if (!DOMAIN_RE.test(d) || d.length > 253) {
                res.statusCode = 400;
                return res.end(JSON.stringify({ ok: false, error: 'bad domain' }));
            }
            busy = true;
            log(`Смена домена (${parsed.key}) → ${d}`);
            execFile('bash', [script, d], { timeout: 180000 }, (err, stdout, stderr) => {
                busy = false;
                log(`Смена домена завершена: ${err ? 'ОШИБКА: ' + (stderr || err.message).slice(0, 500) : 'успех'}`);
            });
            return res.end(JSON.stringify({ ok: true }));
        }

        const args = parsed.version ? [String(parsed.version)] : [];
        // WARP: аргумент обязателен (status/enable/disable) и скрипт меняет
        // сетевые правила, поэтому принимаем только заранее известные команды.
        if (parsed.key === 'warp') {
            const action = String(parsed.action || 'status');
            const allowed = ['status', 'enable', 'disable'];
            if (!allowed.includes(action)) {
                return res.end(JSON.stringify({ ok: false, error: `неизвестное действие WARP: ${action}` }), { status: 400 });
            }
            const unit = `tggate-warp-${Date.now()}`;
            const staged = stageScript(script);
            log(`WARP ${action} в отдельном юните: ${unit}`);
            execFile('systemd-run', ['--collect', `--unit=${unit}`, 'bash', staged, action],
                { timeout: 30000 }, (err) => {
                    if (err) log(`systemd-run не удался (${err.message}) — выполняем в cgroup хелпера`);
                    else fs.unlink(staged, () => {});
                });
            return res.end(JSON.stringify({ ok: true }));
        }
        // Лимиты памяти/CPU: скрипт сам перезапускает telemt, поэтому запускаем
        // его копией из /tmp в отдельном юните — рестарт хелпера не должен
        // прерывать применение лимитов на середине.
        if (parsed.key === 'telemt-limits') {
            const unit = `tggate-limits-${Date.now()}`;
            const staged = stageScript(script);
            log(`Применение лимитов в отдельном юните: ${unit}`);
            execFile('systemd-run', ['--collect', `--unit=${unit}`, 'bash', staged],
                { timeout: 30000 }, (err) => {
                    if (err) log(`systemd-run не удался (${err.message}) — лимиты применяются в cgroup хелпера`);
                    else fs.unlink(staged, () => {});
                });
            return res.end(JSON.stringify({ ok: true }));
        }
        // Долгие обновления отвязываем от cgroup хелпера (systemd-run):
        // рестарт хелпера больше не убивает установку пакетов посреди пути
        if ((parsed.key === 'panel' || parsed.key === 'telemt') && systemdRunAvailable) {
            const unit = `tggate-update-${parsed.key}-${Date.now()}`;
            // Передаём ПОЛНОЕ окружение хелпера (HOME, PATH и т.д.) —
            // иначе npm в чистом юните падает без кэша и переменных
            const envArgs = [];
            for (const [k, v] of Object.entries(process.env)) {
                if (v !== undefined) envArgs.push('--setenv', `${k}=${v}`);
            }
            log(`Обновление в отдельном юните: ${unit}`);
            // Запускаем КОПИЮ скрипта из /tmp: сам скрипт переписывается на
            // git checkout, а bash читает файл по смещению.
            const staged = stageScript(script);
            log(`Запуск копии скрипта: ${staged}`);
            execFile('systemd-run', ['--collect', `--unit=${unit}`, ...envArgs, 'bash', staged, ...args],
                { timeout: 30000 }, (err) => {
                    if (err) log(`systemd-run не удался (${err.message}) — скрипт продолжит в cgroup хелпера`);
                    else fs.unlink(staged, () => {});
                });
            return res.end(JSON.stringify({ ok: true }));
        }
        log(`Запуск: ${script} ${args.join(' ')}`);

        // Скрипты сами пишут результат в БД и живут до 10 минут.
        // Обновление панели перезапустит панель — хелпер продолжит работу
        // (это отдельный root-сервис, в cgroup панели он не входит).
        busy = true;
        // Тоже копия: скрипт обновления переписывает сам себя на git checkout
        const stagedFallback = stageScript(script);
        log(`Запуск копии скрипта: ${stagedFallback}`);
        execFile('bash', [stagedFallback, ...args], { timeout: 600000 }, (err, stdout, stderr) => {
            busy = false;
            log(`Завершено (${parsed.key}): ${err ? 'ОШИБКА: ' + (stderr || err.message).slice(0, 500) : 'успех'}`);
        });

        res.end(JSON.stringify({ ok: true }));
    });
});

server.listen(PORT, '127.0.0.1', () => {
    log(`Helper запущен на 127.0.0.1:${PORT}`);
});
