import { maxServiceProposalSize } from './service-customization.mjs';

export const serviceChatCommand = '/services';
export const serviceChatDefaultRequest =
  'Посмотри, какие приложения работают на этой машине. Предложи карточки для полезных сервисов и задай вопросы, если нужны уточнения.';

export function splitServiceChatCommand(text) {
  const match = /^\s*\/services(?:(\s)|$)/i.exec(text);
  return match
    ? { content: text.slice(match[0].length), separated: !!match[1] }
    : null;
}

/**
 * @param {string} text
 * @param {number} [caret]
 */
export function chatCommandQuery(text, caret) {
  const match = /^\s*(\/[\p{L}\p{N}_.:@-]*)(\s|$)/u.exec(text);
  if (!match) return null;
  const tokenEnd = match[0].length - match[2].length;
  if (
    caret !== undefined &&
    (caret <= tokenEnd - match[1].length || caret > tokenEnd)
  ) return null;
  return { prefix: match[1].toLowerCase(), end: match[0].length };
}

export function serviceChatRequest(text) {
  const command = splitServiceChatCommand(text);
  return command ? command.content.trim() || serviceChatDefaultRequest : null;
}

const header = '[[MAYPLANE_SERVICE_CHAT]]\n';
const commandHeader = '[[/services]]\n';
const boundary = '\n[[/MAYPLANE_SERVICE_CHAT]]\n';

export function serviceChatInput(instructions, message, command) {
  return (
    header +
    (command === serviceChatCommand ? commandHeader : '') +
    instructions +
    boundary +
    message
  );
}

export function visibleServiceChatInput(message) {
  if (!message.startsWith(header)) return { content: message };
  const end = message.indexOf(boundary);
  if (end < 0) return { content: message };
  return {
    content: message.slice(end + boundary.length),
    ...(message.startsWith(header + commandHeader)
      ? { command: serviceChatCommand }
      : {}),
  };
}

function isServicePayload(text) {
  if (text.length > maxServiceProposalSize) return false;
  try {
    return Array.isArray(JSON.parse(text)?.services);
  } catch {
    return false;
  }
}

export function serviceChatBlock(text) {
  const plain = text.trim();
  if (isServicePayload(plain)) return { text: '', json: plain };
  const open = /(?:^|\r?\n)[ \t]*(`{3,}|~{3,})[ \t]*(mayplane-services|json)[ \t]*(?:\r?\n|$)/gi;
  for (const match of text.matchAll(open)) {
    const after = text.slice(match.index + match[0].length);
    const fence = match[1];
    const close = new RegExp(
      '\\r?\\n[ \\t]*' + fence[0] + '{' + fence.length + ',}[ \\t]*(?=\\r?\\n|$)',
    ).exec(after);
    const json = (close ? after.slice(0, close.index) : after).trim();
    const valid = isServicePayload(json);
    if (match[2].toLowerCase() === 'json' && !valid) continue;
    const before = text.slice(0, match.index).trimEnd();
    const rest = close ? after.slice(close.index + close[0].length).trimStart() : '';
    return {
      text: [before, rest].filter(Boolean).join('\n\n'),
      json: valid ? json : null,
    };
  }
  return null;
}
