import test from 'node:test';
import assert from 'node:assert/strict';
import {
  defaultLanguage,
  languagePreference,
  translator,
} from '../lib/i18n/translate.mjs';

test('a new or unsupported language preference resolves to English', () => {
  assert.equal(defaultLanguage, 'en');
  for (const value of [null, 'fr', 'ru-RU', 'constructor', 'en']) {
    assert.equal(languagePreference(value), 'en');
  }
  assert.equal(languagePreference('ru'), 'ru');
});

test('the interface translates labels and formats numbered placeholders', () => {
  const en = translator('en');
  const ru = translator('ru');
  assert.equal(en('Settings'), 'Settings');
  assert.equal(ru('Settings'), 'Настройки');
  assert.equal(
    en('Saved {1} for {0}', 'Codex', 'Demo model'),
    'Saved Demo model for Codex',
  );
  assert.equal(
    ru('Saved {1} for {0}', 'Codex', 'Demo model'),
    'Codex · Demo model — выбор сохранён',
  );
  assert.equal(
    en('Incorrect username or password'),
    'Incorrect username or password',
  );
  assert.equal(
    en('Неверный логин или пароль'),
    'Incorrect username or password',
  );
  assert.equal(ru('Неверный логин или пароль'), 'Неверный логин или пароль');
  assert.equal(ru('Log value: {0}'), 'Log value: {0}');
  assert.equal(ru('__proto__'), '__proto__');
});
