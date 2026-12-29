import { TOOL_CHAIN_VERBOSITY_OPTIONS, useSessionToolChainVerbosity } from '../lib/tool-chain-verbosity';
import { useI18n } from '../lib/i18n';

export function ToolChainVerbosityControl({ sessionKey }: { sessionKey: string }) {
  const { t } = useI18n();
  const [value, setValue] = useSessionToolChainVerbosity(sessionKey);
  return (
    <div className="mt-3 border-t border-slate-200/70 pt-2.5 dark:border-slate-700/70">
      <div className="mb-1.5 text-[11px] font-semibold text-slate-600 dark:text-slate-300">
        {t('Tool chain display')}
      </div>
      <div className="grid grid-cols-4 gap-1" role="radiogroup" aria-label={t('Tool chain display')}>
        {TOOL_CHAIN_VERBOSITY_OPTIONS.map(option => {
          const active = value === option.value;
          return (
            <button
              key={option.value}
              type="button"
              role="radio"
              aria-checked={active}
              onClick={() => setValue(option.value)}
              className={`rounded-lg border px-1.5 py-1 text-[11px] font-medium transition-colors ${
                active
                  ? 'border-blue-500 bg-blue-600 text-white dark:border-blue-400 dark:bg-blue-500'
                  : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700'
              }`}
            >
              {t(option.labelKey)}
            </button>
          );
        })}
      </div>
    </div>
  );
}
