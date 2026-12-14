import { randomUUID } from 'node:crypto';
import { serviceChatBlock, serviceChatInput } from '../lib/service-chat.mjs';
import { assert } from './security.mjs';
import { serviceSources } from './service-model.mjs';
import {
  serviceRequestGuide,
  serviceWidgetsGuide,
} from './service-customization.mjs';

const instructions = [
  serviceRequestGuide,
  'При оформлении карточек выясни, что к чему относится, используя диалог, данные пользователя и доступные операции чтения. Ссылку на репозиторий используй для сопоставления кода и развёртывания. Если не хватает данных, задай конкретные вопросы обычным текстом. Для токенов и паролей предложи пустые секретные поля inputFields. Объединяй сайт, API и воркер одного приложения, если пользователь не попросил разбить их. Системные службы включай только по запросу.',
  'Когда пользователь просит карточки и данных достаточно, дай краткий итог и в конце добавь один блок Markdown. Строка открытия блока — ```mayplane-services, строка закрытия — ```. Внутри нужен JSON вида {"services":[{"name":"...","description":"...","environment":"","directory":"","url":"","repo":"","notes":"...","sources":[{"type":"compose","stack":"shop","component":"web"},{"type":"compose","stack":"shop","component":"api"}]}]}. Больше восьми карточек за ход не предлагай.',
  'sources содержит только точные источники мониторинга из списка monitoring для этой машины. Форматы: {"type":"compose","stack":"имя проекта Compose","component":"имя сервиса Compose"}, {"type":"docker","container":"имя отдельного контейнера"} или {"type":"systemd","unit":"имя.service"}. Контейнеры Compose задавай через проект и компонент, используй имена, не ID. Если источник неизвестен или мониторинг для него недоступен, оставь sources пустым и опиши способ запуска в notes. Указывай абсолютный каталог и обычные HTTP(S)-ссылки без учётных данных и параметров, только если они известны. Не угадывай адреса или имена компонентов. Достаточно name и известных полей.',
  'У каждой карточки есть необязательный объект customization. Добавляй его, когда пользователю нужны сведения или показатели именно этого приложения.',
  ...serviceWidgetsGuide,
  'Панель покажет карточки для сохранения пользователю. Не утверждай, что уже сохранил их. Когда задаёшь вопросы или перечисляешь находки для обсуждения, блок mayplane-services пока не добавляй.',
].join('\n\n');

export function serviceConversationInput(
  message,
  session,
  machine,
  project,
  existing,
  command,
) {
  const context = {
    machine: machine.name,
    platform: machine.platform,
    monitoring:
      machine.transport === 'connector'
        ? []
        : [
            'docker',
            'compose',
            ...((machine.platform || 'linux') === 'linux' ? ['systemd'] : []),
          ],
    directory: session.cwd || project?.path,
    project: project ? { name: project.name, repo: project.repo } : undefined,
    registry: existing
      .filter((service) => service.machineId === machine.id)
      .slice(0, 24)
      .map((service) => ({
        name: service.name,
        sources: serviceSources(service),
      })),
  };
  return serviceChatInput(
    instructions + '\n\nСправочные данные панели: ' + JSON.stringify(context),
    message,
    command,
  );
}

function draftFields(value) {
  assert(
    value && typeof value === 'object' && !Array.isArray(value),
    'поля карточки не найдены',
  );
  const {
    sources = [],
    name,
    description,
    environment,
    directory,
    url,
    repo,
    notes,
    customization,
    inputFields,
  } = value;
  assert(
    Array.isArray(sources) &&
      sources.length <= 8 &&
      sources.every((source) => source?.type !== 'manual'),
    'некорректный список компонентов',
  );
  const [source = { type: 'manual' }, ...additionalSources] = sources;
  return {
    name,
    description,
    environment,
    directory,
    url,
    repo,
    notes,
    ...(customization === undefined ? {} : { customization }),
    ...(inputFields === undefined ? {} : { inputFields }),
    source,
    additionalSources,
  };
}

export function readServiceConversation(text, normalize) {
  const block = serviceChatBlock(text);
  if (!block) return null;
  const warnings = [];
  const cards = [];
  try {
    assert(block.json, 'блок не завершён');
    const payload = JSON.parse(block.json);
    assert(
      Array.isArray(payload?.services) &&
        payload.services.length > 0 &&
        payload.services.length <= 8,
      'нужно от одной до восьми карточек',
    );
    for (const [index, value] of payload.services.entries()) {
      try {
        cards.push({ id: randomUUID(), fields: normalize(draftFields(value)) });
      } catch (error) {
        warnings.push(
          'Карточка ' +
            (index + 1) +
            ' · ' +
            (error.status ? error.message : 'проверьте поля и компоненты.'),
        );
      }
    }
  } catch {
    warnings.push(
      'Агент не завершил черновик в нужном формате. Попросите его подготовить карточки ещё раз.',
    );
  }
  return { text: block.text, warnings, cards };
}

export function addServiceConversationBatch(session, messages, normalize) {
  for (const message of [...session.secret.messages].reverse()) {
    if (message.role !== 'assistant' || !messages.has(message.id)) continue;
    const result = readServiceConversation(message.content, normalize);
    if (!result) continue;
    message.content =
      result.text ||
      (result.cards.length
        ? 'Подготовлены черновики сервисов.'
        : 'Черновики требуют уточнения.');
    const batches = session.secret.serviceBatches || [];
    if (result.cards.length)
      for (const batch of batches)
        if (batch.cards.some((card) => !card.result)) batch.replaced = true;
    const previous = batches.filter(
      (batch) => batch.cards.length || !batch.warnings.length,
    );
    session.secret.serviceBatches = [
      ...previous,
      {
        id: randomUUID(),
        messageId: message.id,
        cards: result.cards,
        warnings: result.warnings,
      },
    ].slice(-12);
    return;
  }
}
