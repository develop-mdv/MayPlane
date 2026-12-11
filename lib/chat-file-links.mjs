const windowsDrive = /^[a-z]:\//i;
// eslint-disable-next-line no-control-regex -- Filesystem references cannot contain control characters.
const unsafePath = /[\u0000-\u001f\u007f\ufffd]/;

// Explicit links can name any file. In prose we look for path-shaped tokens,
// rather than interpreting ordinary words or version numbers as filenames.
const fileName =
  /^(?:\.[\p{L}_-][\p{L}\p{N}_.-]*|.+\.[\p{L}][\p{L}\p{N}_+-]*|Dockerfile|Makefile|LICENSE|README)$/iu;
const sourceLocation =
  /(?:#L(\d+)(?:C\d+)?(?:-L?\d+(?:C\d+)?)?|:(\d+)(?::\d+)?(?:-\d+(?::\d+)?)?)$/i;

/**
 * @param {string} target
 * @param {string} [root]
 * @param {{ explicit?: boolean, encoded?: boolean }} [options]
 */
export function chatFileReference(
  target,
  root,
  { explicit = false, encoded = explicit } = {},
) {
  if (!root || !target || target.length > 4096) return null;
  const windows = /^[a-z]:[\\/]/i.test(root);
  root =
    (windows ? root.replaceAll('\\', '/') : root).replace(/\/+$/, '') + '/';
  let path = target;
  if (/^file:\/\//i.test(path)) {
    const localUri = /^file:\/\/(?:localhost)?(\/[^?#]*)?(#.*)?$/i.exec(path);
    if (!localUri?.[1]) return null;
    path = localUri[1] + (localUri[2] || '');
    if (windows && windowsDrive.test(path.slice(1))) path = path.slice(1);
    encoded = true;
  }
  if (windows) path = path.replaceAll('\\', '/');
  const location = sourceLocation.exec(path);
  if (location) path = path.slice(0, location.index);
  if (encoded) {
    try {
      path = decodeURIComponent(path);
    } catch {
      return null;
    }
  }
  if (windows) path = path.replaceAll('\\', '/');
  if (
    !path ||
    path.endsWith('/') ||
    path.startsWith('//') ||
    /^[~#?]/.test(path) ||
    unsafePath.test(path) ||
    (/^[a-z][a-z\d+.-]*:/i.test(path) && !(windows && windowsDrive.test(path)))
  )
    return null;

  if (path.startsWith('/') || windowsDrive.test(path)) {
    const startsInRoot = windows
      ? path.toLowerCase().startsWith(root.toLowerCase())
      : path.startsWith(root);
    if (!startsInRoot) return null;
    path = path.slice(root.length);
  }
  const parts = path.split('/').filter((part) => part && part !== '.');
  if (
    !parts.length ||
    parts.some((part) => part === '..' || part.toLowerCase() === '.git')
  )
    return null;
  if (
    !explicit &&
    !fileName.test(parts.at(-1)) &&
    !(location && parts.length > 1)
  )
    return null;
  const line = Number(location?.[1] || location?.[2]);
  return {
    path: parts.join('/'),
    ...(Number.isSafeInteger(line) && line > 0 ? { line } : {}),
  };
}

// A token may include a URL or multiple path segments. Match the whole token
// before testing it so a URL or a value like '--output=src/x.js' stays intact.
const proseToken = /[^\s()[\]{}<>"'`«»,;!?，。]+/gu;

/** @param {string} text @param {string} root */
export function proseFileReferences(text, root) {
  return Array.from(text.matchAll(proseToken)).flatMap((match) => {
    const label = match[0].replace(/[.:]+$/, '');
    if (!/[\\/]/.test(label) && !sourceLocation.test(label)) return [];
    if (/^[=-]|=/.test(label)) return [];
    const file = chatFileReference(label, root);
    return file ? [{ start: match.index, label, file }] : [];
  });
}
