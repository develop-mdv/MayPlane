import assert from 'node:assert/strict';
import test from 'node:test';
import {
  chatFileReference,
  proseFileReferences,
} from '../lib/chat-file-links.mjs';

test('chat file links recognize locations and use the chat working directory', () => {
  const root = '/root/my project';
  assert.deepEqual(
    chatFileReference('/root/my%20project/src/app.ts:42:2', root, {
      explicit: true,
    }),
    { path: 'src/app.ts', line: 42 },
  );
  assert.deepEqual(
    chatFileReference(
      'file:///root/my%20project/%D0%BE%D1%82%D1%87%D1%91%D1%82.pdf#L12-L14',
      root,
    ),
    { path: 'отчёт.pdf', line: 12 },
  );
  assert.deepEqual(chatFileReference('./README.md', root), {
    path: 'README.md',
  });
  assert.deepEqual(
    chatFileReference('C:\\work\\src\\app.ts#L3C4', 'C:\\Work'),
    { path: 'src/app.ts', line: 3 },
  );
  assert.deepEqual(
    chatFileReference('file:///C:/Work/Report%20Name.pdf', 'C:\\Work'),
    { path: 'Report Name.pdf' },
  );
  assert.deepEqual(
    chatFileReference(
      '/root/.local/share/codex-browser/artifacts/check.png',
      '/root',
    ),
    { path: '.local/share/codex-browser/artifacts/check.png' },
  );
});

test('file references respect the chat root and do not accept web or unsafe URL schemes', () => {
  for (const target of [
    '/work/other/a.ts',
    '/work/project-copy/a.ts',
    '../private.md',
    '%2e%2e/private.md',
    '/work/project/sub/../secret',
    '.git/config',
    'file://another-host/work/project/a.ts',
    '//example.org/x',
    'https://example.org/a.ts',
    'javascript:doSomething()',
    '#section',
  ])
    assert.equal(
      chatFileReference(target, '/work/project', { explicit: true }),
      null,
      target,
    );
});

test('prose only turns path-shaped references into links', () => {
  const text =
    'См. (src/app.ts:42), README.md:2 и https://example.org/app.ts, версия 1.2.3.';
  assert.deepEqual(
    proseFileReferences(text, '/work').map(({ label }) => label),
    ['src/app.ts:42', 'README.md:2'],
  );
});
