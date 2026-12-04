import { readFileSync, writeFileSync, readdirSync, lstatSync } from 'node:fs';
import { join } from 'node:path';
import data from '../components.json' with { type: 'json' };
import { runPnpm } from './run-pnpm.mjs';

const { aliases } = data;

function fixAliases(componentName) {
  const fixFile = (filePath) => {
    let content = readFileSync(filePath, 'utf-8');

    // Replace utils path
    const replaceUtilsPath = join('../utils');
    content = content.replaceAll(aliases.utils, replaceUtilsPath);

    // Replace components path
    content = content.replaceAll(`${aliases.components}/ui/`, './');

    writeFileSync(filePath, content, 'utf-8');

    runPnpm(['oxlint', '--fix', filePath]);

    console.log('Fixed.');
  };

  const folderPath = join(process.cwd(), aliases.components, 'ui');

  if (componentName) {
    const filePath = join(folderPath, `${componentName}.tsx`);
    fixFile(filePath);
    return;
  }

  readdirSync(folderPath).forEach((file) => {
    const filePath = join(folderPath, file);

    if (lstatSync(filePath).isDirectory()) {
      return;
    }
    fixFile(filePath);
  });
}

runPnpm(['dlx', 'shadcn@latest', 'add', ...process.argv.slice(2)]);

if (process.argv[2] === 'add') {
  fixAliases(process.argv[3]);
}
