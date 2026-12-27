#!/usr/bin/env bash
#
# =============================================================================
# TGGATE — Обновление панели из репозитория
#
# ВАЖНО: скрипт запускается ИЗ РАБОТАЮЩЕЙ панели (через sudo).
# Нельзя останавливать панель до завершения — systemd убьёт cgroup сервиса
# вместе с этим скриптом. Панель перезапускается ОДНИМ ФИНАЛЬНЫМ шагом.
# =============================================================================

# ---------------------------------------------------------------------------
# КРИТИЧНО: скрипт переписывает сам себя.
# В середине выполнения делается `git checkout` нового тега — то есть файл, из
# которого bash продолжает читать команды, подменяется другим содержимым.
# Bash читает файл по смещению и после подмены «уезжает» в произвольное место:
# наблюдались запуск npm не в том каталоге и выпадение кусков кода.
# Поэтому запускаем тело из pipe: там оно читается целиком и подмена файла
# больше ни на что не влияет. Всё, что нужно инициализировать, объявляется
# ПОСЛЕ маркера — до него при перезапуске ничего не доходит.
# ---------------------------------------------------------------------------
if [[ "${TGGATE_UPDATE_REEXEC:-0}" != "1" ]]; then
    export TGGATE_UPDATE_REEXEC=1
    exec bash <(sed -n '/^# __TGGATE_BODY__$/,$p' "$0")
fi
# __TGGATE_BODY__

# ВАЖНО: set -Eeuo pipefail объявлен ПОСЛЕ маркера — иначе перезапуск через exec
# потерял бы его, а вместе с ним и trap отката: при ошибке панель осталась бы
# в промежуточном состоянии молча, без отката.
# -E: ERR-trap наследуется функциями (аудит 25.12: ошибка внутри функции
#     раньше завершала скрипт без rollback).
set -Eeuo pipefail

# Защита от двойного запуска: flock держится, пока скрипт жив;
# при смерти процесса блокировка снимается сама
exec 9>/run/tggate-panel-update.lock
# В detached-юните (systemd-run) окружение чистое — npm требует HOME для кэша
export HOME="${HOME:-/root}"
flock -n 9 || { echo "[update] Другое обновление уже выполняется" >&2; exit 2; }

source /etc/tggate/install.env

readonly PANEL_REPO="https://github.com/Therealwh/Web-Proxy-Telegram-Panel-TG-BOT"
readonly TS="$(date +%Y%m%d-%H%M%S)"
readonly BACKUP_PATH="${BACKUP_DIR}/pre-update-${TS}"
readonly DB_PATH="${DATA_DIR}/tggate.db"

info() { echo "[update] $*"; }

# Живой статус для статус-бара панели (атомарная запись в /var/lib/tggate)
STATUS_FILE="/var/lib/tggate/update-status.json"
STARTED_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
set_status() {
    local step="$1" total="$2" message="$3" status="$4"
    local tmp="${STATUS_FILE}.$$"
    mkdir -p /var/lib/tggate 2>/dev/null || true
    printf '{"component":"panel","step":%s,"total":%s,"message":"%s","status":"%s","updated_at":"%s","started_at":"%s"}\n' \
        "${step}" "${total}" "${message//\"/\\\"}" "${status}" \
        "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "${STARTED_AT}" > "${tmp}"
    mv -f "${tmp}" "${STATUS_FILE}"
    chmod 644 "${STATUS_FILE}" 2>/dev/null || true
}

fail_missing_tag() {
    echo "[update] ФАТАЛЬНО: тег не найден в репозитории" >&2
    log_history "panel" "failed" "тег не найден"
    exit 1
}

# Запись в историю обновлений — через spool-файл, БЕЗ записи в БД.
# Аудит 22.11: rw-соединение CLI при закрытии удаляло WAL живой панели
# (update-panel.sh был последним таким writer'ом). Панель сама переносит
# строки spool → updates_log (scheduler.drainUpdateSpool, раз в 10 минут).
log_history() {
    local component="$1" status="$2" log="$3"
    local safe_log="${log//\\/\\\\}"      # \ → \\
    safe_log="${safe_log//\"/\\\"}"       # " → \"
    safe_log="${safe_log//$'\n'/ }"       # переводы строк → пробелы
    printf '{"component":"%s","status":"%s","log":"%s","at":"%s"}\n' \
        "${component//\"/\\\"}" "${status//\"/\\\"}" "${safe_log}" \
        "$(date -u +%Y-%m-%dT%H:%M:%SZ)" >> "${DATA_DIR}/update-history-spool.jsonl" 2>/dev/null || true
    # Spool пишется от root — возвращаем владельца панели, чтобы drain мог
    # переписать файл при частичном разборе (аудит 25.12)
    chown tggate:tggate "${DATA_DIR}/update-history-spool.jsonl" 2>/dev/null || true
}

# ---------------------------------------------------------------------------
# Откат при любой ошибке ДО финального рестарта
# ---------------------------------------------------------------------------
rollback() {
    local failed_cmd="${BASH_COMMAND:-неизвестно}"
    echo "[update] ОШИБКА (команда: ${failed_cmd})! Откатываюсь на бэкап ${BACKUP_PATH}..." >&2
    # Откат: возвращаем ДЕРЕВО на тег версии, что работала до обновления
    # (cp из бэкапа оставлял бы старые файлы поверх новых — «отравление» дерева)
    git -C "${INSTALL_DIR}" checkout -f "v${PANEL_VERSION}" 2>/dev/null || true
    # КРИТИЧНО: остановить панель ДО замены файла БД и удалить stale WAL/SHM.
    # Замена файла БД под живым процессом + WAL-replay старых фреймов на
    # восстановленный файл — механизм порчи (инцидент 19.11: short read,
    # never used pages). Секрет хелпера/бота — в БД, рестарт безопасен.
    systemctl stop tggate-panel 2>/dev/null || true
    sleep 1
    if systemctl is-active --quiet tggate-panel 2>/dev/null; then
        echo "[update] ОТКАТ: панель не остановилась — файл БД не трогаю!" >&2
    else
        cp -a "${BACKUP_PATH}/tggate.db" "${DATA_DIR}/tggate.db" 2>/dev/null || true
        rm -f "${DATA_DIR}/tggate.db-wal" "${DATA_DIR}/tggate.db-shm" 2>/dev/null || true
    fi
    cp -a "${BACKUP_PATH}/etc-tggate/." "${CONFIG_DIR}/" 2>/dev/null || true
    [[ -f "${BACKUP_PATH}/VERSION" ]] && cp -a "${BACKUP_PATH}/VERSION" "${INSTALL_DIR}/VERSION"
    chown -R tggate:tggate "${DATA_DIR}" 2>/dev/null || true
    log_history "panel" "failed" "упала команда: ${failed_cmd} (бэкап: ${BACKUP_PATH})"
    set_status 0 6 "Ошибка: выполнен откат из бэкапа" failed
    systemctl start tggate-panel 2>/dev/null || true
    echo "[update] Откат выполнен, панель перезапущена." >&2
    exit 1
}
trap rollback ERR TERM INT

# ---------------------------------------------------------------------------
# 1. Ротация старых бэкапов (иначе диск забивается: каждый бэкап — вся панель)
# Хаускилинг: падение ротации (нет бэкапов, права) НЕ должно срывать обновление
# ---------------------------------------------------------------------------
info "Ротация бэкапов: оставляю последние 3"
find "${BACKUP_DIR}" -maxdepth 1 -type d -name 'pre-update-*' 2>/dev/null \
    | sort -r | tail -n +4 | xargs -r rm -rf 2>/dev/null || true

# ---------------------------------------------------------------------------
# 1.5 Бэкап перед обновлением
# ---------------------------------------------------------------------------
info "Создаю бэкап: ${BACKUP_PATH}"
set_status 1 6 "Создание бэкапа..." running
mkdir -p "${BACKUP_PATH}"
# Панель копируем БЕЗ node_modules и dist (сотни МБ, пересоздаются npm) —
# бэкап занимает мегабайты вместо гигабайтов
mkdir -p "${BACKUP_PATH}/panel"
tar -C "${INSTALL_DIR}" \
    --exclude='panel/backend/node_modules' \
    --exclude='panel/frontend/node_modules' \
    --exclude='panel/frontend/dist' \
    -cf - panel | tar -C "${BACKUP_PATH}" -xf -
cp -a "${INSTALL_DIR}/VERSION" "${BACKUP_PATH}/VERSION" 2>/dev/null || true
cp -a "${CONFIG_DIR}" "${BACKUP_PATH}/etc-tggate"
cp -a "${DATA_DIR}/website" "${BACKUP_PATH}/website" 2>/dev/null || true
# БД: снапшот через sqlite3 .backup (консистентен при живой записи —
# cp -a живого файла давал рваную копию без свежих WAL-фреймов).
# mode=ro обязателен: rw-соединение CLI при закрытии могло удалить
# WAL живой панели (инцидент 22.11 05:10, auditd).
if command -v sqlite3 >/dev/null 2>&1; then
    sqlite3 -cmd ".timeout 10000" "file:${DB_PATH}?mode=ro" ".backup '${BACKUP_PATH}/tggate.db'" 2>/dev/null \
        || { # fallback: рваный cp живого файла недопустим — панель останавливается
             systemctl stop tggate-panel 2>/dev/null || true
             cp -a "${DB_PATH}" "${BACKUP_PATH}/tggate.db" 2>/dev/null || true; }
else
    # sqlite3 недоступен: копируем файл ТОЛЬКО при остановленной панели
    systemctl stop tggate-panel 2>/dev/null || true
    cp -a "${DB_PATH}" "${BACKUP_PATH}/tggate.db" 2>/dev/null || true
fi
# root-sqlite3 readonly при отсутствии -wal/-shm создаёт их root-owned —
# возвращаем владельца панели, иначе старт tggate упадёт с SQLITE_CANTOPEN (26.12)
chown tggate:tggate "${DB_PATH}" "${DB_PATH}-wal" "${DB_PATH}-shm" 2>/dev/null || true

# ---------------------------------------------------------------------------
# 2. Получаем новую версию кода
# TARGET (опционально): тег релиза, например v1.0.9 или 1.0.9
# Без аргумента — последняя версия из ветки main.
# Панель продолжает работать во время обновления — не останавливаем её!
# ---------------------------------------------------------------------------
TARGET="${1:-}"
set_status 2 6 "Загрузка релиза из GitHub..." running
info "Загружаю ${TARGET:-последнюю версию} из ${PANEL_REPO}..."
cd "${INSTALL_DIR}"
if [[ -d .git ]]; then
    if [[ -n "${TARGET}" ]]; then
    if ! git fetch --depth 1 origin "refs/tags/${TARGET}:refs/tags/${TARGET}" 2>/dev/null; then
        TARGET="v${TARGET#v}"
        git fetch --depth 1 origin "refs/tags/${TARGET}:refs/tags/${TARGET}" \
            || fail_missing_tag
    fi
    git checkout --force "${TARGET}"
    else
        git fetch --depth 1 origin main
        git reset --hard origin/main
    fi
else
    echo "[update] ФАТАЛЬНО: ${INSTALL_DIR} не git-репозиторий" >&2
    log_history "panel" "failed" "не git-репозиторий"
    exit 1
fi

# Нормализация владельцев: git checkout выполняется от root и делает файлы
# root-owned. Панель и её npm работают от tggate — при смешанных запусках
# (SSH-обновления от root + обновления из панели) inode'ы с root-владельцем
# роняли npm install с EACCES на первом же файле.
chown -R tggate:tggate "${INSTALL_DIR}/panel" 2>/dev/null || true
chown tggate:tggate "${INSTALL_DIR}/VERSION" 2>/dev/null || true

# Синхронизация скриптов обслуживания в /usr/local/bin: исправленные версии
# должны попадать на серверы вместе с релизом. Раньше обновлялся только код
# панели, а старые скрипты (например tggate-cleanup.sh с кросс-процессным
# wal_checkpoint(TRUNCATE) из CLI sqlite3 3.45) жили в /usr/local/bin годами
# и продолжили портить БД (инцидент 21.11).
if [[ -d "${INSTALL_DIR}/scripts" ]]; then
    info "Синхронизирую скрипты обслуживания в /usr/local/bin..."
    for f in "${INSTALL_DIR}"/scripts/*.sh; do
        install -m 0755 "$f" "/usr/local/bin/$(basename "$f")" 2>/dev/null || true
    done
fi

# Юниты systemd: правки политики перезапуска (Restart=always, инцидент 22.11 —
# canary self-heal завершал процесс штатно, а systemd чистый exit 0 не
# перезапускал) должны доезжать до серверов вместе с релизом.
if [[ -d "${INSTALL_DIR}/systemd" ]]; then
    for u in "${INSTALL_DIR}"/systemd/*.service; do
        install -m 0644 "$u" "/etc/systemd/system/$(basename "$u")" 2>/dev/null || true
    done
    systemctl daemon-reload 2>/dev/null || true
fi

NEW_VERSION="$(cat VERSION 2>/dev/null || echo 'unknown')"
info "Новая версия: ${NEW_VERSION}"

# ---------------------------------------------------------------------------
# Установка зависимостей с повторами.
# Транзиентный обрыв связи с реестром npm ронял всё обновление и откатывало
# панель на старый тег. Повторяем попытку, а при окончательной ошибке
# сохраняем вывод команды — иначе в панели видно только имя команды,
# и причину приходится выяснять вслепую.
# ---------------------------------------------------------------------------
npm_install_robust() {
    run_robust "npm install" "$@"
}

# ---------------------------------------------------------------------------
# Запуск npm-команды с повторами и сохранением вывода.
# Используется и для установки, и для сборки: обе команды падали по-разному,
# и без лога обе были «непонятно что произошло».
#   $1 — человекочитаемое имя команды
#   $2 — каталог
#   $3.. — аргументы npm ЦЕЛИКОМ, вместе с подкомандой (install / run ...)
# ---------------------------------------------------------------------------
run_robust() {
    local label="$1" dir="$2"; shift 2
    local sub="${1:-build}"
    local log="${BACKUP_PATH}/npm-${sub}-$(basename "${dir}")-$(date +%H%M%S).log"
    mkdir -p "${BACKUP_PATH}"
    local attempt
    for attempt in 1 2 3; do
        info "${label} в $(basename "${dir}") (попытка ${attempt}/3)..."
        if (cd "${dir}" && npm "$@") 2>&1 | tee "${log}"; then
            return 0
        fi
        info "Попытка ${attempt} не удалась, жду перед повтором..."
        sleep $((attempt * 10))
    done
    echo "[update] ФАТАЛЬНО: ${label} в ${dir} не удался после 3 попыток." >&2
    echo "[update] Последние строки вывода:" >&2
    tail -40 "${log}" >&2 || true
    echo "[update] Полный лог: ${log}" >&2
    log_history "panel" "failed" "${label} в ${dir} не удался после 3 попыток; лог: ${log}"
    set_status 4 6 "Ошибка: ${label}, выполняется откат" failed
    return 1
}

# ---------------------------------------------------------------------------
# 3. Обновляем зависимости и пересобираем фронтенд (панель ещё работает)
# ---------------------------------------------------------------------------
# Git от root в каталоге пользователя tggate: явно доверяем репозиторию
git config --global --add safe.directory "${INSTALL_DIR}" 2>/dev/null || true

# Детерминированный npm-кэш: и root-запуски, и панель (tggate) пишут в один
# каталог. Домашний кэш tggate (/opt/tggate/.npm) бывал root-owned после
# SSH-операций от root — тогда npm install умирал с EACCES моментально.
mkdir -p "${INSTALL_DIR}/.npm"
chown -R tggate:tggate "${INSTALL_DIR}/.npm" 2>/dev/null || true
export npm_config_cache="${INSTALL_DIR}/.npm"

set_status 3 6 "Установка зависимостей backend..." running
npm_install_robust "${INSTALL_DIR}/panel/backend" install --omit=dev --no-audit --no-fund

set_status 4 6 "Установка зависимостей и сборка фронтенда..." running
npm_install_robust "${INSTALL_DIR}/panel/frontend" install --no-audit --no-fund

# Потолок heap для сборки подбираем по реально доступной памяти, а не задаём
# константой: на VPS с 2 ГБ RAM и без swap константа либо мешает, либо приводит
# к тому, что сборку прибивает OOM-killer. Переопределяется через TGGATE_BUILD_HEAP.
detect_build_heap() {
    local avail_kb avail_mb heap
    avail_kb="$(awk '/^MemAvailable:/ {print $2}' /proc/meminfo 2>/dev/null || echo 0)"
    avail_mb=$(( avail_kb / 1024 ))
    (( avail_mb <= 0 )) && { echo 1024; return 0; }
    heap=$(( avail_mb * 60 / 100 ))
    (( heap < 768 )) && heap=768
    (( heap > 2048 )) && heap=2048
    echo "${heap}"
}

BUILD_HEAP="${TGGATE_BUILD_HEAP:-$(detect_build_heap)}"
export NODE_OPTIONS="--max-old-space-size=${BUILD_HEAP}"
info "Сборка фронтенда (доступно памяти ~${BUILD_HEAP} МБ потолка heap)"
sync
echo 3 > /proc/sys/vm/drop_caches 2>/dev/null || true   # сбрасываем файловый кэш перед сборкой
run_robust "npm run build" "${INSTALL_DIR}/panel/frontend" run build

# npm от root создаёт root-owned файлы — возвращаем владение панели
chown -R tggate:tggate "${INSTALL_DIR}/panel" 2>/dev/null || true

# ---------------------------------------------------------------------------
# Самовосстановление nginx: на установках, обновлённых со старых версий,
# белый список публичных страниц панели может не знать про /miniapp и /p —
# тогда мини-апп и веб-кабинет открывают сайт-заглушку Telemt. Правим точечно
# и только если найден СТАРЫЙ паттерн; при ошибке nginx -t — откат правки.
# ---------------------------------------------------------------------------
fix_nginx_public_pages() {
    local conf="/etc/nginx/sites-enabled/tggate.conf"
    [ -f "$conf" ] || conf="/etc/nginx/sites-available/tggate.conf"
    [ -f "$conf" ] || return 0
    grep -q 'location ~ \^/(qr|qrimg|status) {' "$conf" || return 0

    info "nginx: добавляю /miniapp и /p в публичные страницы панели..."
    cp "$conf" "${conf}.bak-public-pages"
    # Правим python-ом: паттерн содержит | — sed с ним ломается
    python3 - "$conf" << 'PYIN'
import sys
p = sys.argv[1]
s = open(p).read()
old = "location ~ ^/(qr|qrimg|status) {"
new = "location ~ ^/(qr|qrimg|status|p|miniapp)(/|$) {"
if old in s:
    open(p, 'w').write(s.replace(old, new, 1))
    print("[update] nginx: location обновлён")
PYIN
    if nginx -t 2>/dev/null; then
        systemctl reload nginx 2>/dev/null || true
        info "nginx: конфиг перезагружен"
    else
        info "nginx -t не прошёл — откатываю правку"
        cp "${conf}.bak-public-pages" "$conf"
    fi
}
fix_nginx_public_pages

info "Готово! Перезапускаю панель..."

# ---------------------------------------------------------------------------
# Финал: версия в конфиг, права на БД, запись в историю, перезапуск
# (рестарт — ПОСЛЕДНЯЯ строка: systemd убьёт этот скрипт вместе с сервисом,
#  поэтому всё важное должно быть сделано выше!)
# ---------------------------------------------------------------------------
sed -i "s|^PANEL_VERSION=.*|PANEL_VERSION=\"${NEW_VERSION}\"|" /etc/tggate/install.env
set_status 5 6 "Перезапуск панели..." running

# Владелец данных: root-скрипты (бэкапы/обновления) могли создать или
# затронуть файлы в DATA_DIR — рекурсивно возвращаем владельца панели (инцидент 26.12)
chown -R tggate:tggate "${DATA_DIR}" 2>/dev/null || true

info "Готово! Перезапускаю панель..."
systemctl restart tggate-panel

# Health-check (аудит 25.12): панель должна ответить за 60 с, иначе trap ERR →
# rollback на предыдущую версию (раньше краш-луп новой версии молча оставлял
# панель лежать до ручного вмешательства)
PANEL_PORT="$(grep -oP '^PORT=\K[0-9]+' "${INSTALL_DIR}/panel/backend/.env" 2>/dev/null || true)"
PANEL_PORT="${PANEL_PORT:-3000}"
healthy=0
for i in $(seq 1 30); do
    sleep 2
    if curl -fsS -m 2 "http://127.0.0.1:${PANEL_PORT}/api/health" >/dev/null 2>&1; then healthy=1; break; fi
done
if [ "${healthy}" != "1" ]; then
    echo "[update] Панель не ответила на health-check за 60 с — откатываюсь" >&2
    false
fi

# Успех пишем ДО рестарта хелпера: скрипт запущен хелпером, и рестарт хелпера
# убьёт этот скрипт (cgroup) — запись после него просто не выполнится
log_history "panel" "success" "обновлено до ${NEW_VERSION} (бэкап: ${BACKUP_PATH})"
set_status 6 6 "Обновлено до ${NEW_VERSION}" success
# Helper code (helper.js) is updated with the repo - restart it too
systemctl restart tggate-helper 2>/dev/null || true
