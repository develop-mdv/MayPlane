import { isSshMachine } from '../lib/machine-connection.mjs';
import { assert } from './security.mjs';

const hasControl = (value) =>
  [...value].some((char) => char.charCodeAt(0) < 32);

export function normalizeServicePage(value, machine) {
  if (value == null) return null;
  assert(
    value && typeof value === 'object' && !Array.isArray(value),
    'Укажите настройки страницы',
  );
  const { type, label = '' } = value;
  assert(
    typeof label === 'string' && label.length <= 60 && !hasControl(label),
    'Название кнопки: до 60 символов',
  );
  const page = { type, label: label.trim() };
  if (type === 'panel') return page;
  if (type === 'external') {
    let url;
    try {
      url = new URL(value.url);
    } catch {
      assert(false, 'Укажите корректный адрес страницы');
    }
    assert(
      typeof value.url === 'string' &&
        value.url.length <= 1000 &&
        ['http:', 'https:'].includes(url.protocol) &&
        !url.username &&
        !url.password,
      'Укажите HTTP(S)-адрес без логина и пароля',
    );
    return { ...page, url: url.href };
  }
  assert(type === 'ssh', 'Выберите тип страницы');
  assert(
    isSshMachine(machine),
    'Для приватной страницы выберите SSH-машину',
  );
  const { port, path = '/' } = value;
  assert(
    Number.isInteger(port) && port > 0 && port <= 65535,
    'Укажите порт от 1 до 65535',
  );
  assert(
    typeof path === 'string' &&
      path.length <= 1000 &&
      /^\/(?!\/)[^?#\\\s]*$/.test(path) &&
      !hasControl(path) &&
      !path.startsWith('/.mayplane/'),
    'Укажите начальный путь без параметров, например /admin/',
  );
  const normalized = new URL(path, 'http://127.0.0.1').pathname;
  assert(
    !normalized.startsWith('//') && !normalized.startsWith('/.mayplane/'),
    'Укажите начальный путь внутри приложения',
  );
  return { ...page, port, path: normalized };
}
