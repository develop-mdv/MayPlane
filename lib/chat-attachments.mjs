export const chatFileCount = 10;
export const chatFileSize = 10 * 1024 * 1024;
export const chatFilesSize = 20 * 1024 * 1024;
export const chatMessageBodySize = chatFilesSize + 256 * 1024;
export const chatFileWireSize = Math.ceil(chatFilesSize / 3) * 4 + 65536;
export const chatAttachmentMessage = /^\/api\/hub\/sessions\/[a-f0-9-]+\/message$/;
export const chatAttachmentDownload = /^\/api\/hub\/sessions\/([a-f0-9-]+)\/attachments\/([a-f0-9-]+)$/;

export function chatAttachmentLimit(files) {
  if (files.length > chatFileCount) return 'Можно прикрепить до 10 файлов.';
  if (files.some((file) => file.size > chatFileSize)) return 'Размер одного файла — до 10 МБ.';
  if (files.reduce((sum, file) => sum + file.size, 0) > chatFilesSize)
    return 'Общий размер вложений — до 20 МБ.';
  return '';
}

export function clipboardFiles(data) {
  return data.files.length
    ? Array.from(data.files)
    : Array.from(data.items, (item) => item.kind === 'file' ? item.getAsFile() : null)
        .filter((file) => file !== null);
}
