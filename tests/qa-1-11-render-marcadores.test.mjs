// QA 1.11.0 — deploy/render.mjs: marcador sobrando ou desconhecido num modelo é erro (não vai para o
// disco), caminhos com "%" ou ":" são recusados com mensagem que nomeia a variável, e a origem do
// conector é gravada na forma canônica. Mutantes-alvo: trava do marcador sobrando, trava do
// marcador desconhecido e classe de caracteres de safePath.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RenderError, parseEnvFile, render, renderText, resolveVariables } from '../deploy/render.mjs';
import { readState, setup } from '../public/client.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const script = join(root, 'deploy/render.mjs');
const synthetic = {
  SMARTME_ROOT: '/home/smartme-teste',
  SMARTME_ORIGIN: 'https://smartme.example.test',
  SMARTME_LISTEN: '0.0.0.0:443',
  SMARTME_TLS_CERT: '/etc/ssl/smartme/fullchain.pem',
  SMARTME_TLS_KEY: '/etc/ssl/smartme/privkey.pem',
  SMARTME_USER: 'smartme-svc',
  SMARTME_GROUP: 'www-data',
  SMARTME_PROXY_GROUP: 'nginx',
  SMARTME_NODE: process.execPath,
  SMARTME_BACKUP_DIR: '/var/backups/smartme-teste',
  SMARTME_WORKERS: 'claude,codex',
  SMARTME_AGENT_USER: 'smartme-worker',
  SMARTME_AGENT_GROUP: 'smartme-worker',
  SMARTME_AGENT_HOME: '/home/smartme-worker',
  SMARTME_NOTIFY_USER: 'nobody', // conta que existe em toda distribuição: o render lê o uid dela
  SMARTME_NOTIFY_HOME: '/home/notify',
};
const envText = values =>
  Object.entries(values)
    .map(([key, value]) => `${key}=${value}`)
    .join('\n') + '\n';
function directory(t) {
  const dir = mkdtempSync(join(tmpdir(), 'smartme-qa-render-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('render: marcador sobrando ou desconhecido num modelo é RenderError, e o render não grava', t => {
  const vars = resolveVariables(synthetic);
  assert.equal(
    renderText('# Modelo: x\nA=@SMARTME_ROOT@\n', vars, 'u.service'),
    '# Gerado por deploy/render.mjs a partir de deploy/smartme.env (install.sh); não edite: altere o smartme.env e rode o install.sh de novo.\nA=/home/smartme-teste\n',
  );
  assert.throws(() => renderText('A=@SMARTME_ROOT@ B=@FOO@\n', vars, 'u.service'), {
    name: 'Error',
    constructor: RenderError,
    message: 'u.service: marcador não substituído @FOO@',
  });
  assert.throws(() => renderText('A=@SMARTME_NAO_EXISTE@\n', vars, 'u.service'), {
    constructor: RenderError,
    message: 'u.service: marcador desconhecido @SMARTME_NAO_EXISTE@',
  });
  // Pelo diretório de modelos: um modelo com marcador alheio derruba o conjunto inteiro.
  const dir = directory(t);
  writeFileSync(join(dir, 'ok.timer'), '[Timer]\nOnCalendar=daily\n');
  writeFileSync(join(dir, 'ruim.service'), '[Service]\nExecStart=@SMARTME_NODE@ @VERSION@/x\n');
  assert.throws(
    () => render(vars, { directory: dir, names: ['ok.timer', 'ruim.service'] }),
    /ruim\.service: marcador não substituído @VERSION@/,
  );
  writeFileSync(join(dir, 'ruim.service'), '[Service]\nExecStart=@SMARTME_NODE@ @SMARTME_X@/x\n');
  assert.throws(
    () => render(vars, { directory: dir, names: ['ruim.service'] }),
    /ruim\.service: marcador desconhecido @SMARTME_X@/,
  );
  // Pelo CLI: nada gravado no --output quando um modelo é inválido (modelos vêm de deploy/, por isso
  // o caso vai pelo smartme.env: valor que deixaria um "@" solto não existe; aqui provamos o caminho
  // de erro com variável inválida e saída ausente).
  const envFile = join(dir, 'smartme.env'),
    output = join(dir, 'out');
  writeFileSync(envFile, envText({ ...synthetic, SMARTME_ROOT: '/home/smartme%i' }));
  const out = spawnSync(process.execPath, [script, '--env', envFile, '--output', output, '--no-host-check'], {
    encoding: 'utf8',
  });
  assert.equal(out.status, 1, out.stderr);
  assert.match(
    out.stderr,
    /SMARTME_ROOT=\/home\/smartme%i: precisa ser um caminho absoluto, sem espaço, ":", "%", barra final, "\." nem "\.\."/,
  );
  assert.equal(existsSync(output), false, 'nada gravado');
});

test('render: caminhos com "%" (especificador do systemd) ou ":" (separador de bind) são recusados', () => {
  for (const [key, value] of [
    ['SMARTME_ROOT', '/home/smartme%i'],
    ['SMARTME_ROOT', '/home/%H/smartme'],
    ['SMARTME_BACKUP_DIR', '/var/backups/smartme%'],
    ['SMARTME_TLS_CERT', '/etc/ssl/a:b.pem'],
    ['SMARTME_AGENT_HOME', '/home/smartme agent'],
    ['SMARTME_NOTIFY_HOME', '/home/notify/'],
    ['SMARTME_NODE', '/usr/bin/node%'],
  ]) {
    assert.throws(
      () => resolveVariables({ ...synthetic, [key]: value }),
      error =>
        error instanceof RenderError && error.message.includes(`${key}=${value}: precisa ser um caminho absoluto`),
      `${key}=${value}`,
    );
  }
  // Os mesmos caracteres chegando pelo arquivo (aspas não escondem o "%").
  assert.throws(
    () => resolveVariables(parseEnvFile(envText({ ...synthetic, SMARTME_ROOT: '"/home/smartme%i"' }))),
    /SMARTME_ROOT=\/home\/smartme%i/,
  );
  // Controle: caminho com "@", "+", "." e "-" é aceito.
  assert.equal(
    resolveVariables({ ...synthetic, SMARTME_ROOT: '/srv2/smartme@1.2+a-b' }).SMARTME_ROOT,
    '/srv2/smartme@1.2+a-b',
  );
});

test('conector: --url é gravada na forma canônica (host minúsculo, sem :443 nem barra final)', async t => {
  const dir = directory(t),
    seen = [];
  const request = async (state, path) => {
    seen.push(state.url + path);
    return { status: 'pending', verification_code: 'ABCDE-12345' };
  };
  const out = await setup(
    {
      url: 'https://Smartme.Example:443/',
      client: 'codex',
      name: 'Codex',
      identity: 'canon',
      'state-dir': dir,
      'no-wait': true,
      json: true,
    },
    { request, log: () => {} },
  );
  assert.equal(out.status, 'pending');
  assert.equal(readState(join(dir, 'canon.json')).url, 'https://smartme.example');
  assert.deepEqual(seen, ['https://smartme.example/api/join']);
});
