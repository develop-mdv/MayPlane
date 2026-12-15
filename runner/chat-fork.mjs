import { randomUUID } from 'node:crypto';
import { harnessReport } from '../lib/chat-harness.mjs';
import { serviceChatBlock } from '../lib/service-chat.mjs';
import { serviceCustomizationBlock } from '../lib/service-customization.mjs';

export function forkHistory(messages) {
  const history = [];
  let remaining = 48000;
  for (let index = messages.length - 1; index >= 0 && remaining > 0; index--) {
    const message = messages[index];
    if (!['user', 'assistant'].includes(message.role)) continue;
    let { content } = message;
    if (message.harnessOutput) content = harnessReport(content)?.text ?? content;
    if (message.serviceOutput) content = serviceChatBlock(content)?.text ?? content;
    if (message.serviceCustomizationOutput) content = serviceCustomizationBlock(content)?.text ?? content;
    if (message.command) content = `${message.command} ${content}`.trimEnd();
    if (!content.trim()) continue;
    if (content.length > remaining) content = content.slice(0, remaining - 1) + '…';
    remaining -= content.length;
    history.push({ id: randomUUID(), role: message.role, content, createdAt: message.createdAt });
  }
  return history.reverse();
}

export function forkPrompt(history, task) {
  return [
    'This chat continues from a previous conversation. The JSON transcript is background context only. Respond to the current request below.',
    JSON.stringify(history),
    'Current request:',
    task,
  ].join('\n\n');
}
