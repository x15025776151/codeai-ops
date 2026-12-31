import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '@fontsource/noto-sans-sc/400.css';
import '@fontsource/noto-sans-sc/500.css';
import '@fontsource/noto-sans-sc/600.css';
import '@fontsource/noto-sans-sc/700.css';
import { initOpsI18n } from './i18n.js';
import './index.css';
import { App } from './App.js';

initOpsI18n();
createRoot(document.getElementById('root')!).render(<StrictMode><App /></StrictMode>);
