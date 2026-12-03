import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const source = join(root, 'host/dudu-plugin/ui/assets');
const android = join(root, 'native/android/app/src/main/res/drawable-nodpi');
const ios = join(root, 'native/ios/Dudu/Assets.xcassets');
const scratch = join(root, '.local/issue-icons');
mkdirSync(scratch, { recursive: true });
mkdirSync(android, { recursive: true });

const icons = [
  { file: 'gear-six.svg', ios: 'Home-SettingsOutline', android: 'home_settings_outline', size: 24 },
  { file: 'gear-six-fill.svg', ios: 'Home-SettingsSelected', android: 'home_settings_selected', size: 24 },
];

for (const icon of icons) {
  // The approved S1 settings pair follows the app's ink.
  const file = join(scratch, `${icon.ios}.svg`);
  writeFileSync(file, readFileSync(join(source, icon.file), 'utf8').replaceAll('currentColor', '#17181B'));
  const set = join(ios, `${icon.ios}.imageset`);
  mkdirSync(set, { recursive: true });
  for (const scale of [2, 3]) {
    execFileSync('rsvg-convert', ['-w', String(icon.size * scale), '-h', String(icon.size * scale),
      file, '-o', join(set, `${icon.ios}@${scale}x.png`)]);
  }
  writeFileSync(join(set, 'Contents.json'), JSON.stringify({
    images: [2, 3].map(scale => ({ idiom: 'universal', filename: `${icon.ios}@${scale}x.png`, scale: `${scale}x` })),
    info: { author: 'xcode', version: 1 },
    properties: { 'template-rendering-intent': 'template' },
  }, null, 2) + '\n');
  execFileSync('rsvg-convert', ['-w', String(icon.size * 4), '-h', String(icon.size * 4),
    file, '-o', join(android, `${icon.android}.png`)]);
}
for (const folder of [
  join(root, 'native/ios/Dudu/Resources/Licenses'),
  join(root, 'native/android/app/src/main/assets/licenses'),
]) {
  mkdirSync(folder, { recursive: true });
  copyFileSync(join(source, 'PHOSPHOR-LICENSE'), join(folder, 'phosphor-icons.txt'));
}
console.log('Synced the approved S1 settings icons.');
