import { useState } from 'react';

export type Section = 'diagnosis' | 'topology' | 'repositories' | 'environments' | 'transfer' | 'storage';

/** 页面导航状态：当前 section 与模型设置浮层的显隐。 */
export function useNavigation() {
  const [section, setSection] = useState<Section>('diagnosis');
  const [showModelSettings, setShowModelSettings] = useState(false);
  function openRepositoryManagement() {
    setShowModelSettings(false);
    setSection('repositories');
  }
  return { section, setSection, showModelSettings, setShowModelSettings, openRepositoryManagement };
}
