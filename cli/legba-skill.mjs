#!/usr/bin/env node
import { copyFile, lstat, mkdir, readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const source = fileURLToPath(new URL('../skills/legba/', import.meta.url));
const help = 'Usage: legba-skill [DESTINATION ...]\nWithout arguments, install legba-local for detected agents.';
const agents = ['.claude', '.codex', '.openclaw', '.hermes', '.muse'];

async function inspect(path) {
  try { return await lstat(path); }
  catch (err) { if (err.code !== 'ENOENT') throw err; }
}

async function install(paths) {
  if (paths.length === 1 && ['-h', '--help'].includes(paths[0])) return console.log(help);
  if (paths.some(arg => arg.startsWith('-'))) throw Error(help);
  if (!paths.length) {
    for (const dir of agents) {
      const base = join(homedir(), dir);
      if ((await inspect(base))?.isDirectory()) paths.push(join(base, 'skills', 'legba-local'));
    }
  }
  if (!paths.length) throw Error('No agent detected. Pass a destination directory.\n' + help);
  const targets = new Set(paths.map(p => resolve(p.replace(/^~(?=$|\/)/, homedir()))));
  for (const target of targets) {
    const existing = await inspect(target);
    if (existing && (!existing.isDirectory() || (await readdir(target)).length)) {
      throw Error('Use an empty destination. Preserved ' + target);
    }
  }
  const modules = await readdir(join(source, 'scripts', 'runtime'), { withFileTypes: true });
  const files = ['SKILL.md', 'package.json', 'scripts/browser.mjs',
    ...modules.filter(entry => entry.isFile() && entry.name.endsWith('.mjs')).map(entry => join('scripts', 'runtime', entry.name))];
  for (const target of targets) {
    await mkdir(join(target, 'scripts', 'runtime'), { recursive: true });
    for (const file of files) await copyFile(join(source, file), join(target, file));
    console.log('Installed legba-local in ' + target);
  }
  console.log('In each installed directory, run these commands once.\nnpm install --ignore-scripts\nnpm run browser:install\nnpm run legba -- doctor');
}

install(process.argv.slice(2)).catch(err => {
  console.error(err.message);
  process.exitCode = 1;
});
