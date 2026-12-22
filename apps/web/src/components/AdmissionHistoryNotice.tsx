import { useEffect, useState } from 'react';
import { useI18n } from '../lib/i18n';

export function AdmissionHistoryNotice() {
  const { t } = useI18n();
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    // Allow brief remote Connector history catch-up without flashing a warning banner.
    const timer = window.setTimeout(() => setVisible(true), 4000);
    return () => window.clearTimeout(timer);
  }, []);
  if (!visible) return null;
  return <div role="status" data-admission-history-notice className="mb-2 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-xs font-medium text-amber-800">
    {t('Message accepted · history sync delayed. Do not resend.')}
  </div>;
}
