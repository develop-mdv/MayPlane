'use client';

import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import {
  defaultLanguage,
  languagePreference,
  languageStorageKey,
  translator,
  type Language,
} from '@/lib/i18n/translate.mjs';

const languageChange = 'mayplane:language';
let temporaryLanguage: Language | undefined;
const getServerLanguage = (): Language => defaultLanguage;

function getLanguage(): Language {
  if (temporaryLanguage) return temporaryLanguage;
  try {
    return languagePreference(window.localStorage.getItem(languageStorageKey));
  } catch {
    return defaultLanguage;
  }
}

function subscribe(onChange: () => void) {
  function sync(event: StorageEvent) {
    if (event.key === languageStorageKey || event.key === null) {
      temporaryLanguage = undefined;
      onChange();
    }
  }
  window.addEventListener(languageChange, onChange);
  window.addEventListener('storage', sync);
  return () => {
    window.removeEventListener(languageChange, onChange);
    window.removeEventListener('storage', sync);
  };
}

function setLocale(locale: Language) {
  try {
    window.localStorage.setItem(languageStorageKey, locale);
    temporaryLanguage = undefined;
  } catch {
    temporaryLanguage = locale;
  }
  window.dispatchEvent(new Event(languageChange));
}

const LanguageContext = createContext({
  locale: defaultLanguage as Language,
  setLocale,
  t: translator(defaultLanguage),
});

export function LanguageProvider({ children }: { children: ReactNode }) {
  const locale = useSyncExternalStore(
    subscribe,
    getLanguage,
    getServerLanguage,
  );
  const value = useMemo(
    () => ({ locale, setLocale, t: translator(locale) }),
    [locale],
  );

  useEffect(() => {
    document.documentElement.lang = locale;
  }, [locale]);

  return (
    <LanguageContext.Provider value={value}>
      {children}
    </LanguageContext.Provider>
  );
}

export function useLanguage() {
  return useContext(LanguageContext);
}

export function LanguageSelect() {
  const { locale, setLocale, t } = useLanguage();
  return (
    <label className="language-select">
      <span>{t('Interface language')}</span>
      <select
        value={locale}
        onChange={(event) => setLocale(languagePreference(event.target.value))}
      >
        <option value="en" lang="en">
          English
        </option>
        <option value="ru" lang="ru">
          Русский
        </option>
      </select>
    </label>
  );
}
