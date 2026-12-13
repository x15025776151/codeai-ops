import { useCallback, useState } from 'react';

const THEME_KEY = 'codeai_theme';
export type Theme = 'light' | 'dark';

/**
 * 与 CodeAI 宿主同源的深浅主题切换：持久化到 codeai_theme，
 * 并通过 <html>.dark 驱动 index.css 中的双主题变量。
 */
export function useTheme() {
  const [theme, setThemeState] = useState<Theme>(() => {
    try {
      return localStorage.getItem(THEME_KEY) === 'light' ? 'light' : 'dark';
    } catch {
      return 'dark';
    }
  });

  const setTheme = useCallback((next: Theme) => {
    document.documentElement.classList.toggle('dark', next === 'dark');
    try {
      localStorage.setItem(THEME_KEY, next);
    } catch {
      // 存储不可用时仅当前会话生效
    }
    setThemeState(next);
  }, []);

  const toggle = useCallback(() => {
    setTheme(theme === 'dark' ? 'light' : 'dark');
  }, [theme, setTheme]);

  return { theme, toggle };
}
