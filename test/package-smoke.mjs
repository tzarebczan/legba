import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { fixture } from './site.mjs';

const run = promisify(execFile);
const temp = await mkdtemp(join(tmpdir(), 'legba-package-'));
const app = join(temp, 'app');
const skill = join(temp, 'skill');
const web = await fixture();
const install = ['install', '--ignore-scripts', '--no-audit', '--no-fund', '--prefer-offline'];
try {
  const { stdout } = await run('npm', ['pack', '--silent', '--pack-destination', temp]);
  await mkdir(app);
  await run('npm', [...install, join(temp, stdout.trim())], { cwd: app });
  const bin = join(app, 'node_modules', '.bin');
  const doctor = await run(join(bin, 'legba'), ['doctor'], { cwd: app });
  assert.equal(JSON.parse(doctor.stdout).connected, true);
  const sdk = await run(process.execPath, ['--input-type=module', '-e',
    "import {createRuntime} from '@tzarebczan/legba'; const runtime = createRuntime(); " +
    "try { console.log((await runtime.run({url:process.argv[1]})).title); } finally { await runtime.close(); }",
    web.url], { cwd: app });
  assert.equal(sdk.stdout.trim(), 'Fixture');

  const installer = join(bin, 'legba-skill');
  await run(installer, [skill], { cwd: app });
  await assert.rejects(run(installer, [skill], { cwd: app }), /Preserved/);
  const manifest = JSON.parse(await readFile(join(skill, 'package.json')));
  const pkg = JSON.parse(await readFile('package.json'));
  for (const key of ['version', 'engines', 'dependencies', 'optionalDependencies']) assert.deepEqual(manifest[key], pkg[key]);
  await run('npm', install, { cwd: skill });
  const result = await run(process.execPath,
    ['scripts/browser.mjs', 'render', web.url + '/slow', '--wait-for', '#done', '--allow-origin', web.url],
    { cwd: skill });
  assert.equal(result.stdout.trim(), 'Ready now');
  if (Number(process.versions.node.split('.')[0]) >= 24) {
    const source = resolveProgram();
    const scripted = await run(process.execPath, ['--input-type=module','-e',source,web.url],{cwd:app});
    assert.equal(JSON.parse(scripted.stdout).value, 'Hello 🌊');
  }
  console.log('Packaged CLI, SDK, installer, overwrite protection and standalone skill passed.');
} finally {
  await web.close();
  await rm(temp, { recursive: true, force: true });
}

function resolveProgram() {
  return "import {createRuntime} from '@tzarebczan/legba'; const url = process.argv[1]; " +
    "const runtime = createRuntime({origins:[url], code:true}); " +
    "const source = 'await tools.browser.open({url:'+JSON.stringify(url)+'}); return await tools.browser.text({selector:\"h1\"});';" +
    "try { console.log(JSON.stringify(await runtime.code({source}))); } finally { await runtime.close(); }";
}
