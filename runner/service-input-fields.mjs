import { randomUUID } from 'node:crypto';
import { assert } from './security.mjs';

export const serviceInputFieldPath =
  /^\/api\/hub\/services\/([a-f0-9-]+)\/input-fields(?:\/([a-f0-9-]+)(\/reveal)?)?$/;

function fieldLabel(value) {
  assert(typeof value === 'string' && value.trim(), 'Укажите название поля');
  return value.trim();
}

function fieldDefinition(field) {
  assert(
    field?.type === 'text' || field?.type === 'secret',
    'Выберите текстовое или секретное поле',
  );
  return { label: fieldLabel(field.label), type: field.type };
}

// Agent proposals carry empty field definitions only.
export function proposedInputFields(fields) {
  assert(Array.isArray(fields), 'Укажите список интерактивных полей');
  return fields.map((field) => {
    const definition = fieldDefinition(field);
    assert(
      Object.keys(field).every((key) => key === 'label' || key === 'type'),
      'В предложениях агента интерактивные поля содержат только название и тип. Введите значения в карточке.',
    );
    return definition;
  });
}

export function createServiceInputFields(store, getService, transaction) {
  const fields = store.serviceInputFields;

  function addProposed(serviceId, definitions = []) {
    if (!definitions.length) return;
    const key = ({ label, type }) =>
      JSON.stringify([label.toLowerCase(), type]);
    const existing = new Set(fields.list(serviceId).map(key));
    for (const definition of definitions) {
      const identity = key(definition);
      if (existing.has(identity)) continue;
      fields.insert(
        serviceId,
        { ...definition, id: randomUUID(), revision: randomUUID() },
        '',
      );
      existing.add(identity);
    }
  }

  function readSelection(selection) {
    const { serviceId, fields: selected } = selection ?? {};
    assert(
      typeof serviceId === 'string' &&
        Array.isArray(selected) &&
        selected.length &&
        selected.every(
          (field) =>
            typeof field?.id === 'string' && typeof field.revision === 'string',
        ) &&
        new Set(selected.map(({ id }) => id)).size === selected.length,
      'Выберите поля карточки для передачи агенту',
    );
    const service = getService(serviceId);
    return {
      serviceName: service.name,
      fields: selected.map(({ id, revision }) => {
        const field = fields.get(serviceId, id);
        assert(field, 'Интерактивное поле не найдено', 404);
        const saved =
          field.hasValue &&
          field.revision === revision &&
          fields.value(serviceId, id);
        assert(
          saved?.revision === revision,
          'Выбранное поле изменилось. Выберите поля для передачи ещё раз.',
          409,
        );
        return { label: field.label, type: field.type, value: saved.value };
      }),
    };
  }

  function handle(path, method, body, send) {
    const match = serviceInputFieldPath.exec(path);
    if (!match) return false;
    const [, serviceId, id, reveal] = match;
    if (reveal && method === 'POST') {
      getService(serviceId);
      const value = fields.value(serviceId, id);
      assert(value, 'Интерактивное поле не найдено', 404);
      send(value);
      return true;
    }
    if (!id && method === 'GET') {
      getService(serviceId);
      send({ fields: fields.list(serviceId) });
      return true;
    }
    if (
      reveal ||
      (!id ? method !== 'POST' : !['PATCH', 'DELETE'].includes(method))
    )
      return false;

    const result = transaction(() => {
      getService(serviceId);
      if (!id) {
        const definition = fieldDefinition(body);
        const value = Object.hasOwn(body, 'value') ? body.value : '';
        assert(
          typeof value === 'string',
          'Введите значение поля в виде текста',
        );
        return fields.insert(
          serviceId,
          {
            ...definition,
            id: randomUUID(),
            revision: randomUUID(),
          },
          value,
        );
      }

      const previous = fields.get(serviceId, id);
      assert(previous, 'Интерактивное поле не найдено', 404);
      assert(
        body?.revision === previous.revision,
        'Поле изменилось. Обновите список полей и повторите действие.',
        409,
      );
      if (method === 'DELETE') {
        fields.remove(serviceId, id);
        return { ok: true };
      }
      const label = Object.hasOwn(body, 'label')
        ? fieldLabel(body.label)
        : previous.label;
      const value = body.value;
      assert(
        !Object.hasOwn(body, 'value') || typeof value === 'string',
        'Введите значение поля в виде текста',
      );
      return fields.update(
        serviceId,
        { id, label, revision: randomUUID() },
        value,
      );
    });
    send(result, id ? 200 : 201);
    return true;
  }

  return { handle, list: fields.list, addProposed, readSelection };
}
