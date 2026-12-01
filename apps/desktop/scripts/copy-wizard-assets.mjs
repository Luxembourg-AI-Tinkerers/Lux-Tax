import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopDir = path.resolve(__dirname, '..');
const srcWizard = path.join(desktopDir, 'src', 'wizard');
const distWizard = path.join(desktopDir, 'dist', 'wizard');

fs.mkdirSync(distWizard, { recursive: true });
for (const file of ['index.html', 'wizard.css']) {
  fs.copyFileSync(path.join(srcWizard, file), path.join(distWizard, file));
}
console.log('Copied wizard static assets to dist/wizard/');
