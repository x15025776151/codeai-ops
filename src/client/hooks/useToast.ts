import { useCallback, useEffect, useRef, useState } from 'react';

export type ToastNotice = { id: number; message: string };

/** 轻量操作成功提示（3.5s 自动消失，新提示覆盖旧计时，避免堆积）。 */
export function useToast() {
  const [notice, setNotice] = useState<ToastNotice>();
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const seqRef = useRef(0);

  const notify = useCallback((message: string) => {
    if (!message) return;
    if (timerRef.current) clearTimeout(timerRef.current);
    setNotice({ id: ++seqRef.current, message });
    timerRef.current = setTimeout(() => setNotice(undefined), 3500);
  }, []);

  const clearNotice = useCallback(() => {
    if (timerRef.current) clearTimeout(timerRef.current);
    setNotice(undefined);
  }, []);

  useEffect(() => () => { if (timerRef.current) clearTimeout(timerRef.current); }, []);

  return { notice, notify, clearNotice };
}
