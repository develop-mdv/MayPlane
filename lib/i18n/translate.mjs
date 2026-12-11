import russian from './ru.json' with { type: 'json' };
import runnerEnglish from './runner-en.json' with { type: 'json' };

/** @typedef {'en' | 'ru'} Language */
/** @typedef {(message: string, ...values: (string | number | boolean | null | undefined)[]) => string} Translate */

export const defaultLanguage = 'en';
export const languageStorageKey = 'mayplane:language';

/** @param {unknown} value @returns {Language} */
export function languagePreference(value) {
  return value === 'ru' ? 'ru' : defaultLanguage;
}

/** @param {Language} language @returns {Translate} */
export function translator(language) {
  return (message, ...values) => {
    const catalogue = language === 'ru' ? russian : runnerEnglish;
    const translation = Object.hasOwn(catalogue, message)
      ? catalogue[message]
      : message;
    return values.length
      ? translation.replace(/\{(\d+)\}/g, (placeholder, index) =>
          Number(index) < values.length
            ? String(values[index] ?? '')
            : placeholder,
        )
      : translation;
  };
}
