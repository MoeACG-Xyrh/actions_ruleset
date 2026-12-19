import path from 'node:path';
import fsp from 'node:fs/promises';

import { SpanCategory, task } from './trace';
import { PUBLIC_DIR } from './constants/dir';
import { writeFile } from './lib/misc';
import { compareAndWriteFile } from './lib/rules/output';

export const buildPublic = task(require.main === module, __filename)(async (span) => {
  await span.traceChild('prune non-Clash directories', SpanCategory.FsWrite).traceAsyncFn(async () => {
    const entries = await fsp.readdir(PUBLIC_DIR, { withFileTypes: true });
    await Promise.all(entries.map((entry) => (
      entry.isDirectory() && entry.name !== 'Clash'
        ? fsp.rm(path.join(PUBLIC_DIR, entry.name), { recursive: true, force: true })
        : Promise.resolve()
    )));
  });

  await span.traceChild('remove obsolete public files', SpanCategory.FsWrite).traceAsyncFn(async () => {
    await Promise.all(['index.html', '_headers', '404.html'].map(
      (file) => fsp.rm(path.join(PUBLIC_DIR, file), { force: true })
    ));
  });

  return Promise.all([
    compareAndWriteFile(
      span,
      [
        '# This is a Robot-managed repo containing only Clash rules output',
        '# The source code is located at [actions_ruleset](https://github.com/MoeACG-Xyrh/actions_ruleset)',
        '# Please follow the development at the source code repo instead'
      ],
      path.join(PUBLIC_DIR, 'README.md')
    ),
    writeFile(path.join(PUBLIC_DIR, '.nojekyll'), '')
  ]);
});
