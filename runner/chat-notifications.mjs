import { stripVTControlCharacters } from 'node:util';
import { sshActions } from '../lib/chat-references.mjs';

export function notificationPreview(value, limit = 160) {
  if (typeof value !== 'string') return '';
  const plain = stripVTControlCharacters(value)
    .replace(
      /^[ \t]*```[^\n]*(?:\n|$)[\s\S]*?(?:^[ \t]*```[ \t]*\r?$|(?![\s\S]))/gm,
      ' ',
    )
    .replace(/!?\[([^\]\n]+)\]\([^)\n]+\)/g, '$1')
    .replace(/^[ \t]*(?:#{1,6}[ \t]+|>[ \t]*|[-*+][ \t]+)/gm, '')
    .replace(/(`+|\*{1,3}|_{1,3}|~~)(\S[^\n]*?)\1/g, '$2')
    .replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ')
    .trim();
  const chars = [...plain];
  if (chars.length <= limit) return plain;
  const cut = chars.slice(0, limit - 1).join('');
  const space = cut.lastIndexOf(' ');
  return (space > limit * 0.7 ? cut.slice(0, space) : cut) + '…';
}

export function pendingChatRequest(session, includePreview = true) {
  const approval =
    session.status === 'approval' && session.secret.approvals?.at(-1);
  if (!approval?.version) return undefined;
  const { params, method, kind, version } = approval;
  const request = { version, kind: kind === 'input' ? 'input' : 'approval' };
  if (!includePreview) return request;
  const ssh = params.sshOperation;
  let preview;
  if (kind === 'input') {
    preview = notificationPreview(params.questions?.[0]?.question);
  } else if (ssh) {
    preview = notificationPreview(
      ssh.action === 'exec'
        ? `Выполнить команду на сервере «${ssh.machine}»`
        : `${sshActions[ssh.action]} «${ssh.service}»`,
    );
  } else {
    preview =
      notificationPreview(params.reason) ||
      notificationPreview(params.toolCall?.title) ||
      (method === 'item/commandExecution/requestApproval'
        ? 'Агент просит разрешить выполнение команды.'
        : method === 'item/fileChange/requestApproval'
          ? 'Агент просит разрешить изменение файлов.'
          : 'Агент просит разрешить действие.');
  }
  return { ...request, preview };
}
