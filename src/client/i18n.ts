import i18n from 'i18next';
import { initReactI18next } from 'react-i18next';
import zh from './locales/zh.js';
import en from './locales/en.js';

export type Language = 'zh' | 'en';

const LANGUAGE_KEY = 'codeai_language';

export function readLanguage(): Language {
  try {
    return localStorage.getItem(LANGUAGE_KEY) === 'en' ? 'en' : 'zh';
  } catch {
    return 'zh';
  }
}

function syncDocumentLanguage(language: Language) {
  if (typeof document === 'undefined') return;
  document.documentElement.lang = language;
  document.title = language === 'en' ? 'Ops Diagnosis — CodeAI' : '运维诊断 — CodeAI';
}

const initialLanguage = readLanguage();
syncDocumentLanguage(initialLanguage);

void i18n.use(initReactI18next).init({
  resources: {
    zh: { translation: zh },
    en: { translation: en },
  },
  lng: initialLanguage,
  fallbackLng: 'zh',
  interpolation: { escapeValue: false },
});

export function setLanguage(language: Language) {
  try {
    localStorage.setItem(LANGUAGE_KEY, language);
  } catch {
    // 存储不可用时仅当前会话生效
  }
  syncDocumentLanguage(language);
  void i18n.changeLanguage(language);
}

export default i18n;
