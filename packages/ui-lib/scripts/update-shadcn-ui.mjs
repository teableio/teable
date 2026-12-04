import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { runPnpm } from './run-pnpm.mjs';

const componentsDir = join(process.cwd(), 'src/shadcn/ui');
const updateComName = process.argv[2];
const components = readdirSync(componentsDir, { withFileTypes: true })
  .filter(
    (dirent) =>
      !dirent.isDirectory() &&
      dirent.name.endsWith('.tsx') &&
      (!updateComName || dirent.name === `${updateComName}.tsx`)
  )
  .map((dirent) => dirent.name.split('.')[0]);

components.forEach((component) => {
  runPnpm(['shadcn:ui', 'add', component, '-o', '-y']);
});

runPnpm(['oxlint', '--fix', '--allow', 'teable/naming-convention', componentsDir]);
