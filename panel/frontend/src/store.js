// Глобальное состояние панели (Zustand)
import { create } from 'zustand';
import { ACCENTS, DEFAULT_ACCENT, isAccent } from './accents';

// --- Авторизация ---
// Срок сессии (expiresAt приходит с сервера): по истечении — чистим токены и
// выбрасываем на экран входа, даже если пользователь ничего не нажимал.
const SESSION_EXP_KEY = 'tggate_session_exp';
let sessionTimer = null;
const MAX_TIMEOUT_MS = 2147483647; // предел setTimeout в браузере (~24.8 суток)

// Просроченная с прошлого визита сессия — сбрасываем до создания стора
(() => {
    const exp = Number(sessionStorage.getItem(SESSION_EXP_KEY) || 0);
    if (exp && exp <= Date.now()) {
        sessionStorage.removeItem('tggate_token');
        sessionStorage.removeItem('tggate_login');
        sessionStorage.removeItem(SESSION_EXP_KEY);
    }
})();

function goLogin() {
    if (window.location.hash !== '#/login') window.location.hash = '#/login';
}

/** Планирует автовыход на момент expiresAt (мс). Длинные сроки — перепланирует. */
function scheduleSessionExpiry(expiresAtMs) {
    if (sessionTimer) { clearTimeout(sessionTimer); sessionTimer = null; }
    if (!expiresAtMs || !Number.isFinite(expiresAtMs)) return;
    const tick = () => {
        const left = expiresAtMs - Date.now();
        if (left <= 0) {
            sessionTimer = null;
            useAuthStore.getState().clearAuth();
            goLogin();
            return;
        }
        sessionTimer = setTimeout(tick, Math.min(left, MAX_TIMEOUT_MS));
    };
    tick();
}

export const useAuthStore = create((set) => ({
    accessToken: sessionStorage.getItem('tggate_token') || null,
    login: sessionStorage.getItem('tggate_login') || null,

    setAuth: (accessToken, login, expiresAt) => {
        sessionStorage.setItem('tggate_token', accessToken);
        sessionStorage.setItem('tggate_login', login);
        const expMs = expiresAt ? new Date(expiresAt).getTime() : null;
        if (expMs && Number.isFinite(expMs)) {
            sessionStorage.setItem(SESSION_EXP_KEY, String(expMs));
            scheduleSessionExpiry(expMs);
        } else {
            sessionStorage.removeItem(SESSION_EXP_KEY);
        }
        set({ accessToken, login });
    },
    clearAuth: () => {
        sessionStorage.removeItem('tggate_token');
        sessionStorage.removeItem('tggate_login');
        sessionStorage.removeItem(SESSION_EXP_KEY);
        if (sessionTimer) { clearTimeout(sessionTimer); sessionTimer = null; }
        set({ accessToken: null, login: null });
    },
}));

// Таймер автовыхода восстанавливаем после перезагрузки страницы
(() => {
    const exp = Number(sessionStorage.getItem(SESSION_EXP_KEY) || 0);
    if (exp > Date.now()) scheduleSessionExpiry(exp);
})();

// --- Тема оформления ---
const savedTheme = localStorage.getItem('tggate_theme') || 'dark';
document.documentElement.classList.toggle('dark', savedTheme === 'dark');

// --- Акцентная цветовая схема ---
const savedAccent = localStorage.getItem('tggate_accent') || DEFAULT_ACCENT;
document.documentElement.dataset.accent = isAccent(savedAccent) ? savedAccent : DEFAULT_ACCENT;

export { ACCENTS };

export const useThemeStore = create((set) => ({
    theme: savedTheme,
    toggleTheme: () =>
        set((state) => {
            const theme = state.theme === 'dark' ? 'light' : 'dark';
            localStorage.setItem('tggate_theme', theme);
            document.documentElement.classList.toggle('dark', theme === 'dark');
            return { theme };
        }),
    accent: isAccent(savedAccent) ? savedAccent : DEFAULT_ACCENT,
    setAccent: (accent) => {
        const v = isAccent(accent) ? accent : DEFAULT_ACCENT;
        localStorage.setItem('tggate_accent', v);
        document.documentElement.dataset.accent = v;
        set({ accent: v });
    },
}));

// --- Язык интерфейса ---
const savedLang = localStorage.getItem('tggate_lang') || 'ru';

export const useLangStore = create((set) => ({
    lang: ['ru', 'en'].includes(savedLang) ? savedLang : 'ru',
    setLang: (lang) => {
        const v = lang === 'en' ? 'en' : 'ru';
        localStorage.setItem('tggate_lang', v);
        set({ lang: v });
    },
}));

// --- Toast-уведомления ---
let toastId = 0;
export const useToastStore = create((set) => ({
    toasts: [],
    /** Показ уведомления. type: success | error | info; opts: { duration, onClick } */
    push: (type, message, opts = {}) => {
        const id = ++toastId;
        set((s) => ({ toasts: [...s.toasts, { id, type, message, onClick: opts.onClick }] }));
        setTimeout(() => {
            set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) }));
        }, opts.duration || 4000);
    },
}));

/** Хелпер для тостов: type | message | opts */
export const toast = {
    success: (msg, opts) => useToastStore.getState().push('success', msg, opts),
    error: (msg, opts) => useToastStore.getState().push('error', msg, opts),
    info: (msg, opts) => useToastStore.getState().push('info', msg, opts),
};
