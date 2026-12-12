import { mkdir, copyFile } from 'node:fs/promises';
import { build } from 'esbuild';
import { execFileSync } from 'node:child_process';

await mkdir('platform/dist', { recursive: true });
await Promise.all(
  ['geist', 'geist-mono'].map((name) =>
    copyFile(
      'node_modules/@fontsource-variable/' + name + '/files/' + name + '-latin-wght-normal.woff2',
      'platform/dist/' + (name === 'geist' ? 'geist' : 'mono') + '.woff2',
    ),
  ),
);
await copyFile('platform/ui/index.html', 'platform/dist/index.html');
await build({
  entryPoints: ['platform/ui/app.jsx'],
  bundle: true,
  minify: true,
  jsx: 'automatic',
  outfile: 'platform/dist/app.js',
  target: 'es2022',
  plugins: [
    {
      name: 'recipe',
      setup(builder) {
        builder.onLoad({ filter: /examples[\\/](orders|workflow)[.]js$/ }, async ({ path }) => ({
          contents: await (await import('node:fs/promises')).readFile(path, 'utf8'),
          loader: 'text',
        }));
      },
    },
  ],
});
execFileSync('node_modules/.bin/tailwindcss', [
  '-i',
  'platform/ui/style.css',
  '-o',
  'platform/dist/app.css',
  '--minify',
]);
