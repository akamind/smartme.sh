// deploy/render.mjs: smartme.env → unidades e nginx.conf sem marcador, com validação; install.sh exige
// o smartme.env antes de qualquer mudança (teste estático, como o do dono de worker-state).
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  parseEnvFile,
  resolveVariables,
  render,
  checkUnit,
  checkRelations,
  cipherProblem,
  cipherSyntaxProblem,
  checkHost,
  uidOf,
  variables,
  templates,
  RenderError,
} from '../deploy/render.mjs';
import { rootHome } from '../deploy/passwd.mjs';
import { realHost } from './host-marks.mjs';
import { unitNode } from './unit-node.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const script = join(root, 'deploy/render.mjs');
const example = readFileSync(join(root, 'deploy/smartme.env.example'), 'utf8');
// %h que o render usa fora do host (--no-host-check): a home do uid 0 no passwd (só validação; no
// host, como root, o render pergunta ao PID 1).
const managerHome = rootHome();
const realOrSelf = path => {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
};
const escape = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Valores sintéticos: nenhum existe neste host, por isso --no-host-check.
const synthetic = {
  SMARTME_ROOT: '/home/smartme-teste',
  SMARTME_ORIGIN: 'https://smartme.example.test',
  SMARTME_LISTEN: '[::1]:8443',
  SMARTME_TLS_CERT: '/etc/ssl/smartme/fullchain.pem',
  SMARTME_TLS_KEY: '/etc/ssl/smartme/privkey.pem',
  SMARTME_USER: 'smartme-svc',
  SMARTME_GROUP: 'www-data',
  SMARTME_PROXY_GROUP: 'nginx',
  SMARTME_NODE: unitNode,
  SMARTME_BACKUP_DIR: '/var/backups/smartme-teste',
  SMARTME_WORKERS: 'claude,codex',
  SMARTME_AGENT_USER: 'smartme-worker',
  SMARTME_AGENT_GROUP: 'smartme-worker',
  SMARTME_AGENT_HOME: '/home/smartme-worker',
  SMARTME_NOTIFY_USER: 'nobody', // conta que existe em toda distribuição: o render lê o uid dela
  SMARTME_NOTIFY_HOME: '/home/notify',
};
const envText = (values = synthetic) =>
  Object.entries(values)
    .map(([key, value]) => `${key}=${value}`)
    .join('\n') + '\n';

function run(t, text, args = ['--no-host-check']) {
  const dir = mkdtempSync(join(tmpdir(), 'smartme-ops-render-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const envFile = join(dir, 'smartme.env'),
    output = join(dir, 'out');
  writeFileSync(envFile, text);
  const out = spawnSync(process.execPath, [script, '--env', envFile, '--output', output, '--export', ...args], {
    encoding: 'utf8',
  });
  return { status: out.status, stdout: out.stdout, stderr: out.stderr, output };
}

test('render: smartme.env sintético produz as unidades e o nginx.conf com os valores, sem marcador', t => {
  const { status, stdout, stderr, output } = run(t, envText());
  assert.equal(status, 0, stderr);
  assert.deepEqual(readdirSync(output).sort(), [...templates].sort());
  const files = Object.fromEntries(templates.map(name => [name, readFileSync(join(output, name), 'utf8')]));
  for (const [name, text] of Object.entries(files)) {
    assert.doesNotMatch(text, /@SMARTME_|@[A-Z][A-Z0-9_]*@/, `${name} ainda tem marcador`);
    assert.match(text.split('\n')[0], /^# Gerado por deploy\/render\.mjs/, name);
  }
  assert.match(files['smartme.service'], /^User=smartme-svc$/m);
  assert.match(files['smartme.service'], /^Group=www-data$/m);
  assert.match(files['smartme.service'], /^WorkingDirectory=\/home\/smartme-teste$/m);
  assert.match(files['smartme.service'], /^Environment=SMARTME_ORIGIN=https:\/\/smartme\.example\.test$/m);
  assert.match(files['smartme.service'], /^Environment=SMARTME_SOCKET=\/home\/smartme-teste\/run\/smartme\.sock$/m);
  assert.match(
    files['smartme.service'],
    new RegExp(`^ExecStart=${escape(unitNode)} /home/smartme-teste/server\\.mjs$`, 'm'),
  );
  assert.match(files['smartme.service'], /^RestartPreventExitStatus=78$/m);
  // 1.13: orçamento da poda inicial (padrão) e espera do encerramento com o lote em curso.
  assert.match(files['smartme.service'], /^Environment=SMARTME_STARTUP_RETENTION_MS=10000$/m);
  assert.match(files['smartme.service'], /^TimeoutStopSec=30$/m);
  assert.match(
    files['smartme.service'],
    /^InaccessiblePaths=\/home\/smartme-teste\/private \/home\/smartme-teste\/worker-state$/m,
  );
  const worker = files['smartme-agent@.service'];
  assert.match(worker, /^User=smartme-worker$/m);
  // Partida a frio: o limite só estoura depois da partida mais longa que o orçamento admite.
  assert.match(worker, /^StartLimitIntervalSec=5400$/m);
  assert.match(worker, /^StartLimitBurst=400$/m);
  assert.match(worker, /^RestartSec=10$/m);
  assert.match(worker, /^Group=smartme-worker$/m);
  assert.match(worker, /^SupplementaryGroups=nginx$/m, 'o worker alcança o socket pelo grupo do proxy');
  assert.match(worker, /^Environment=SMARTME_ORIGIN=https:\/\/smartme\.example\.test$/m);
  assert.match(
    worker,
    /^Environment=SMARTME_CLAUDE_BIN=\/home\/smartme-worker\/\.local\/bin\/claude$/m,
    'padrão derivado da home',
  );
  assert.match(worker, /^Environment=SMARTME_CODEX_BIN=codex$/m, 'padrão: nome no PATH do serviço');
  assert.match(worker, /^LoadCredential=token:\/home\/smartme-teste\/private\/%i-01\.token$/m);
  assert.match(worker, /^BindPaths=\/home\/smartme-worker\/\.%i$/m);
  assert.match(
    worker,
    /^BindReadOnlyPaths=-\/home\/smartme-worker\/\.%i\.json -\/home\/smartme-worker\/\.local\/bin -\/home\/smartme-worker\/\.local\/share\/%i$/m,
  );
  const backup = files['smartme-backup.service'];
  assert.match(backup, /^Environment=SMARTME_ORIGIN=https:\/\/smartme\.example\.test$/m);
  assert.match(backup, /^Environment=SMARTME_BACKUP_DIR=\/var\/backups\/smartme-teste\/auto$/m);
  assert.match(backup, /^Environment=SMARTME_BACKUP_KEEP=14$/m);
  assert.match(backup, /^BindPaths=\/var\/backups\/smartme-teste\/auto$/m);
  assert.doesNotMatch(backup, /^InaccessiblePaths=.*-\/var\/backups(\s|$)/m, 'o backup grava em /var/backups');
  const notify = files['smartme-notify@.service'];
  assert.match(notify, /^User=nobody$/m);
  // O diretório do App Server do Codex é o do uid do receptor, criado como ele (runuser), não como root.
  const nobodyUid = uidOf('nobody');
  assert.match(nobodyUid, /^\d+$/);
  assert.match(notify, new RegExp(`^BindPaths=/tmp/codex-daemon-${nobodyUid}$`, 'm'));
  assert.match(
    notify,
    new RegExp(
      `^ExecStartPre=-\\+/usr/sbin/runuser -u nobody -- /bin/sh -c 'test -e /tmp/codex-daemon-${nobodyUid} \\|\\| exec /usr/bin/mkdir -m 0700 /tmp/codex-daemon-${nobodyUid}'$`,
      'm',
    ),
  );
  assert.match(notify, /^EnvironmentFile=\/home\/notify\/\.config\/smartme\/receivers\/%i\.env$/m);
  assert.match(notify, /^BindReadOnlyPaths=\/home\/notify\/\.smartme\/bin$/m);
  assert.match(
    files['smartme-alert@.service'],
    /^Environment=SMARTME_BACKUP_DIR=\/var\/backups\/smartme-teste\/auto$/m,
  );
  // Home do root por especificador (%h = home do uid 0 no gerenciador do sistema), sem caminho fixo.
  for (const name of ['smartme.service', 'smartme-agent@.service', 'smartme-notify@.service', 'smartme-backup.service'])
    assert.match(files[name], /^TemporaryFileSystem=\/home:ro %h:ro \/run:ro$/m, name);
  assert.match(files['smartme-alert@.service'], /^TemporaryFileSystem=\/home:ro %h:ro$/m);
  const nginx = files['nginx.conf'];
  assert.match(nginx, /^\s+ssl_ciphers PROFILE=SYSTEM;$/m, 'padrão: crypto-policies da família RHEL');
  assert.match(nginx, /^\s+listen \[::1\]:80;$/m, 'HTTP derivado de SMARTME_LISTEN');
  assert.match(nginx, /^\s+listen \[::1\]:8443 ssl;$/m);
  assert.equal(nginx.match(/^\s+server_name smartme\.example\.test;$/gm).length, 2);
  assert.match(nginx, /^\s+return 308 https:\/\/smartme\.example\.test\$request_uri;$/m);
  assert.match(nginx, /^\s+ssl_certificate \/etc\/ssl\/smartme\/fullchain\.pem;$/m);
  assert.match(nginx, /^\s+ssl_certificate_key \/etc\/ssl\/smartme\/privkey\.pem;$/m);
  // Upload, /mcp (com o limite por IP) e o resto (tests/ops-nginx.test.mjs confere o vhost por inteiro).
  assert.equal(nginx.match(/proxy_pass http:\/\/unix:\/home\/smartme-teste\/run\/smartme\.sock:;/g).length, 3);
  assert.match(nginx, /^limit_req_zone \$realip_remote_addr zone=smartme_mcp:1m rate=100r\/s;$/m, 'padrão do /mcp');
  assert.match(nginx, /^\s+limit_req zone=smartme_mcp burst=400 nodelay;$/m);
  // --export: uma linha por variável, com aspas simples, para eval no install.sh.
  assert.match(stdout, /^SMARTME_ROOT='\/home\/smartme-teste'$/m);
  assert.match(stdout, /^SMARTME_LISTEN_HTTP='\[::1\]:80'$/m);
  assert.match(stdout, /^SMARTME_HOST='smartme\.example\.test'$/m);
  assert.match(stdout, /^SMARTME_NOTIFY_USER='nobody'$/m);
  assert.match(stdout, /^SMARTME_SSL_CIPHERS='PROFILE=SYSTEM'$/m);
  assert.match(stdout, /^SMARTME_MCP_RATE='100'$/m);
  assert.match(stdout, /^SMARTME_MCP_BURST='400'$/m);
  assert.match(stdout, /^SMARTME_MCP_RATE_NGINX='100r\/s'$/m, 'derivada, para o limit_req_zone');
});

test('render: o receptor smartme-notify@ é opcional e vem em par (SMARTME_NOTIFY_USER e SMARTME_NOTIFY_HOME)', t => {
  const { SMARTME_NOTIFY_USER: user, SMARTME_NOTIFY_HOME: home, ...without } = synthetic;
  const none = run(t, envText(without));
  assert.equal(none.status, 0, none.stderr);
  assert.deepEqual(
    readdirSync(none.output).sort(),
    templates.filter(name => name !== 'smartme-notify@.service').sort(),
    'sem o par, a unidade do receptor não é rendida',
  );
  assert.doesNotMatch(none.stdout, /SMARTME_NOTIFY_/, 'nada a exportar do receptor');
  assert.match(none.stderr, /smartme-notify@ não rendido \(sem SMARTME_NOTIFY_USER e SMARTME_NOTIFY_HOME\)/);
  const ghost = run(t, envText({ ...synthetic, SMARTME_NOTIFY_USER: 'smartme-receptor-inexistente' }));
  assert.equal(ghost.status, 1);
  assert.match(ghost.stderr, /SMARTME_NOTIFY_USER=smartme-receptor-inexistente: usuário inexistente neste host/);
  for (const [values, missing] of [
    [
      { ...without, SMARTME_NOTIFY_HOME: home },
      /SMARTME_NOTIFY_HOME sem SMARTME_NOTIFY_USER: as duas vêm em par\. Para manter o receptor como até a 1\.12, acrescente ao smartme\.env a linha SMARTME_NOTIFY_USER=root; para não instalá-lo, remova SMARTME_NOTIFY_HOME/,
    ],
    [{ ...without, SMARTME_NOTIFY_USER: user }, /SMARTME_NOTIFY_USER sem SMARTME_NOTIFY_HOME: as duas vêm em par/],
  ]) {
    const half = run(t, envText(values));
    assert.equal(half.status, 1, half.stderr);
    assert.match(half.stderr, missing);
    assert.equal(half.stdout, '');
    assert.throws(() => readdirSync(half.output), 'nada gravado');
  }
});

test('render: SMARTME_SSL_CIPHERS vai para ssl_ciphers com conjunto fechado de caracteres', t => {
  const mozilla =
    'ECDHE-ECDSA-AES128-GCM-SHA256:ECDHE-RSA-AES128-GCM-SHA256:ECDHE-ECDSA-AES256-GCM-SHA384:' +
    'ECDHE-RSA-AES256-GCM-SHA384:ECDHE-ECDSA-CHACHA20-POLY1305:ECDHE-RSA-CHACHA20-POLY1305';
  const custom = run(t, envText({ ...synthetic, SMARTME_SSL_CIPHERS: mozilla }));
  assert.equal(custom.status, 0, custom.stderr);
  const nginx = readFileSync(join(custom.output, 'nginx.conf'), 'utf8');
  assert.equal(nginx.match(/^\s+ssl_ciphers .*$/gm).length, 1);
  assert.match(nginx, new RegExp(`^\\s+ssl_ciphers ${mozilla};$`, 'm'));
  assert.equal(
    resolveVariables({ ...synthetic, SMARTME_SSL_CIPHERS: 'HIGH:!aNULL:@SECLEVEL=2' }).SMARTME_SSL_CIPHERS,
    'HIGH:!aNULL:@SECLEVEL=2',
  );
  // Nada que encerre a diretiva ou abra outra no nginx.
  for (const value of ['HIGH;return 200', 'HIGH:{x}', 'HIGH#x', '"HIGH"x', 'HIGH:$x', 'HIGH,MEDIUM', 'HIGH\\x'])
    assert.throws(
      () => resolveVariables({ ...synthetic, SMARTME_SSL_CIPHERS: value }),
      error =>
        error instanceof RenderError &&
        error.message.includes('SMARTME_SSL_CIPHERS=') &&
        /lista de cifras do OpenSSL/.test(error.message),
      value,
    );
  // PROFILE=SYSTEM só onde há crypto-policies: fora da família RHEL o render (como root) recusa o padrão.
  const vars = resolveVariables(synthetic);
  assert.match(cipherProblem(vars, false), /PROFILE=SYSTEM \(o padrão\) exige as crypto-policies/);
  assert.equal(cipherProblem(vars, true), null);
  assert.equal(cipherProblem({ ...vars, SMARTME_SSL_CIPHERS: mozilla }, false), null);
  // Qualquer item da lista com esse nome, em qualquer caixa, também depende das crypto-policies.
  for (const value of ['PROFILE=SYSTEM:', 'HIGH:PROFILE=SYSTEM', 'profile=system', 'PROFILE=SYSTEM:PROFILE=SYSTEM'])
    assert.match(
      cipherProblem({ ...vars, SMARTME_SSL_CIPHERS: value }, false) ?? '',
      /exige as crypto-policies/,
      value,
    );
  assert.equal(cipherProblem({ ...vars, SMARTME_SSL_CIPHERS: 'HIGH:!PROFILE=SYSTEMX' }, false), null);
  // Cada nome é conferido no OpenSSL (falso aqui: só os argumentos e a resposta importam).
  const seen = [];
  // Como o OpenSSL: uma lista com algum nome válido passa; o nome errado sozinho, não.
  const fake = args => (
    seen.push(args.at(-1)),
    { status: !args.at(-1).includes(':') && /SHA265|FOO/.test(args.at(-1)) ? 1 : 0 }
  );
  assert.equal(cipherSyntaxProblem(mozilla, fake), null);
  assert.match(
    cipherSyntaxProblem('ECDHE-RSA-AES128-GCM-SHA256:ECDHE-RSA-AES128-GCM-SHA265', fake),
    /não reconhece ECDHE-RSA-AES128-GCM-SHA265/,
  );
  assert.match(cipherSyntaxProblem('FOO', fake), /não reconhece a lista/);
  seen.length = 0;
  cipherSyntaxProblem('HIGH:!aNULL:-MD5:@SECLEVEL=2', fake);
  assert.deepEqual(seen, ['HIGH:!aNULL:-MD5:@SECLEVEL=2', 'HIGH'], 'operadores não vão sozinhos');
  assert.match(
    cipherSyntaxProblem('HIGH', () => ({ error: new Error('ENOENT') })),
    /sem o comando openssl/,
  );
  // Com o openssl de verdade, quando houver.
  if (spawnSync('openssl', ['version']).status === 0) {
    assert.equal(cipherSyntaxProblem(mozilla), null);
    assert.match(cipherSyntaxProblem(`${mozilla}:ECDHE-RSA-AES128-GCM-SHA265`) ?? '', /não reconhece/);
  }
});

test('render: variável faltando ou inválida falha com mensagem que a nomeia, sem gravar nada', t => {
  const cases = [
    [{ ...synthetic, SMARTME_ORIGIN: '' }, /SMARTME_ORIGIN não definida/],
    [{ ...synthetic, SMARTME_ORIGIN: 'http://smartme.example.test' }, /SMARTME_ORIGIN=.*https:\/\//],
    [{ ...synthetic, SMARTME_ORIGIN: 'https://smartme.example.test/painel' }, /SMARTME_ORIGIN=.*sem caminho/],
    [
      { ...synthetic, SMARTME_ORIGIN: 'https://smartme.example.test/' },
      /SMARTME_ORIGIN=.*use https:\/\/smartme\.example\.test$/m,
    ],
    // Só a forma canônica (o que server.mjs compara com Origin): a mensagem sugere a certa.
    [
      { ...synthetic, SMARTME_ORIGIN: 'https://Smartme.Example.Test' },
      /SMARTME_ORIGIN=.*canônica.*use https:\/\/smartme\.example\.test$/m,
    ],
    [
      { ...synthetic, SMARTME_ORIGIN: 'https://smartme.example.test:443' },
      /SMARTME_ORIGIN=.*use https:\/\/smartme\.example\.test$/m,
    ],
    [
      { ...synthetic, SMARTME_ORIGIN: 'https://smartme.example.test:8443/' },
      /use https:\/\/smartme\.example\.test:8443$/m,
    ],
    // Espaço em branco dentro do valor: a URL descartaria o TAB e ele chegaria cru à unidade.
    [
      { ...synthetic, SMARTME_ORIGIN: 'https://smartme.example.test\tfoo' },
      /smartme\.env:2: SMARTME_ORIGIN contém espaço, TAB ou CR/,
    ],
    [{ ...synthetic, SMARTME_ROOT: '/home/smartme\rteste' }, /smartme\.env:1: SMARTME_ROOT contém espaço, TAB ou CR/],
    [{ ...synthetic, SMARTME_TLS_CERT: '"/etc/ssl/x y.pem"' }, /SMARTME_TLS_CERT contém espaço, TAB ou CR/],
    // Serviço nunca como root; backups fora da instalação e num subdiretório dedicado.
    [{ ...synthetic, SMARTME_USER: 'root' }, /SMARTME_USER=root: o serviço não roda como root/],
    [
      { ...synthetic, SMARTME_BACKUP_DIR: '/home/smartme-teste/backups' },
      /SMARTME_BACKUP_DIR=.*fica dentro de SMARTME_ROOT \(\/home\/smartme-teste\)/,
    ],
    [
      { ...synthetic, SMARTME_BACKUP_DIR: '/var/backups' },
      /SMARTME_BACKUP_DIR=\/var\/backups: é um diretório compartilhado.*\/var\/backups\/smartme/,
    ],
    [
      { ...synthetic, SMARTME_BACKUP_DIR: managerHome },
      new RegExp(
        `SMARTME_BACKUP_DIR=${escape(managerHome)}: é um diretório compartilhado do sistema ou a home de uma conta`,
      ),
    ],
    [{ ...synthetic, SMARTME_BACKUP_DIR: '/home' }, /SMARTME_BACKUP_DIR=\/home: é um diretório compartilhado/],
    [{ ...synthetic, SMARTME_ROOT: 'home/smartme' }, /SMARTME_ROOT=home\/smartme: precisa ser um caminho absoluto/],
    [{ ...synthetic, SMARTME_ROOT: '/home/smartme%teste' }, /SMARTME_ROOT=.*caminho absoluto/],
    [{ ...synthetic, SMARTME_ROOT: '/home/smartme/' }, /SMARTME_ROOT=.*barra final/],
    [{ ...synthetic, SMARTME_LISTEN: '192.0.2.1' }, /SMARTME_LISTEN=.*porta/],
    [{ ...synthetic, SMARTME_LISTEN: '192.0.2.1:70000' }, /SMARTME_LISTEN=.*porta/],
    [{ ...synthetic, SMARTME_USER: 'smartme.sh-User' }, /SMARTME_USER=.*nome de usuário/],
    [{ ...synthetic, SMARTME_BACKUP_KEEP: '0' }, /SMARTME_BACKUP_KEEP=0: precisa ser um inteiro/],
    [
      { ...synthetic, SMARTME_STARTUP_RETENTION_MS: '3600001' },
      /SMARTME_STARTUP_RETENTION_MS=3600001: precisa ser milissegundos, de 0 a 3600000/,
    ],
    [
      { ...synthetic, SMARTME_STARTUP_RETENTION_MS: '10s' },
      /SMARTME_STARTUP_RETENTION_MS=10s: precisa ser milissegundos/,
    ],
    [{ ...synthetic, SMARTME_CLAUDE_BIN: 'bin/claude' }, /SMARTME_CLAUDE_BIN=.*caminho absoluto ou o nome/],
    // Limite por IP do /mcp: só dígitos, num intervalo (nada que mude a diretiva no nginx).
    [{ ...synthetic, SMARTME_MCP_RATE: '0' }, /SMARTME_MCP_RATE=0: precisa ser um inteiro de 1 a 10000/],
    [{ ...synthetic, SMARTME_MCP_RATE: '10r/s' }, /SMARTME_MCP_RATE=10r\/s: precisa ser um inteiro de 1 a 10000/],
    [{ ...synthetic, SMARTME_MCP_BURST: '5;deny' }, /SMARTME_MCP_BURST=5;deny: precisa ser um inteiro de 1 a 100000/],
    // Máscaras do host: lista de caminhos absolutos que não escondem o que as unidades usam.
    [{ ...synthetic, SMARTME_EXTRA_MASKS: '/etc/a,etc/b' }, /SMARTME_EXTRA_MASKS=.*lista de caminhos absolutos/],
    [{ ...synthetic, SMARTME_EXTRA_MASKS: '/etc/a,/home' }, /SMARTME_EXTRA_MASKS: \/home esconderia SMARTME_ROOT/],
    [
      { ...synthetic, SMARTME_EXTRA_MASKS: '/var/backups' },
      /SMARTME_EXTRA_MASKS: \/var\/backups esconderia SMARTME_BACKUP_DIR/,
    ],
    [
      { ...synthetic, SMARTME_EXTRA_MASKS: dirname(unitNode) },
      new RegExp(`SMARTME_EXTRA_MASKS: ${escape(dirname(unitNode))} esconderia SMARTME_NODE`),
    ],
    // Nem o que as unidades usam (bibliotecas, DNS, TLS), nem as pastas do CLI montadas da home do worker.
    [{ ...synthetic, SMARTME_EXTRA_MASKS: '/usr/lib64' }, /SMARTME_EXTRA_MASKS: \/usr\/lib64 esconderia \/usr\/lib64/],
    [{ ...synthetic, SMARTME_EXTRA_MASKS: '/etc/ssl' }, /SMARTME_EXTRA_MASKS: \/etc\/ssl esconderia \/etc\/ssl/],
    [
      { ...synthetic, SMARTME_EXTRA_MASKS: '/home/smartme-worker/.codex' },
      /SMARTME_EXTRA_MASKS: \/home\/smartme-worker\/\.codex esconderia \/home\/smartme-worker\/\.codex/,
    ],
    // "." e ".." não passam (/var/backups/. é /var/backups; /home/. é /home).
    [
      { ...synthetic, SMARTME_BACKUP_DIR: '/var/backups/.' },
      /SMARTME_BACKUP_DIR=\/var\/backups\/\.: precisa ser um caminho/,
    ],
    [{ ...synthetic, SMARTME_BACKUP_DIR: '/home/.' }, /SMARTME_BACKUP_DIR=\/home\/\.: precisa ser um caminho/],
    [{ ...synthetic, SMARTME_BACKUP_DIR: '/var/x/../backups' }, /SMARTME_BACKUP_DIR=.*precisa ser um caminho/],
    [{ ...synthetic, SMARTME_EXTRA_MASKS: '/etc/./a' }, /SMARTME_EXTRA_MASKS=.*lista de caminhos absolutos/],
    // Sob uma máscara fixa da unidade o bind seria ignorado pelo systemd.
    [
      { ...synthetic, SMARTME_ROOT: '/srv/smartme' },
      /smartme-agent@\.service: \/srv\/smartme ficaria sob a máscara \/srv/,
    ],
    [
      { ...synthetic, SMARTME_BACKUP_DIR: '/var/lib/smartme-backups' },
      /smartme-backup\.service: \/var\/lib\/smartme-backups\/auto ficaria sob a máscara \/var\/lib/,
    ],
    [
      { ...synthetic, SMARTME_NODE: `${managerHome}/.nvm/node` },
      new RegExp(`${escape(managerHome)}/\\.nvm/node fica no tmpfs ${escape(managerHome)} sem bind`),
    ],
  ];
  for (const [values, message] of cases) {
    const { status, stdout, stderr, output } = run(t, envText(values));
    assert.equal(status, 1, JSON.stringify(values));
    assert.match(stderr, message);
    assert.equal(stdout, '', 'nada exportado');
    assert.throws(() => readdirSync(output), 'nada gravado');
  }
  const unknown = run(t, envText() + 'SMARTME_FOO=1\n');
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr, /smartme\.env:17: variável desconhecida SMARTME_FOO/);
  const repeated = run(t, envText() + 'SMARTME_ROOT=/x\n');
  assert.match(repeated.stderr, /SMARTME_ROOT repetida/);
  const garbage = run(t, envText() + 'export SMARTME_ROOT=/x\n');
  assert.match(garbage.stderr, /smartme\.env:17: esperado NOME=valor/);
  const missing = spawnSync(process.execPath, [script, '--env', '/nao/existe/smartme.env', '--no-host-check'], {
    encoding: 'utf8',
  });
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /não foi possível ler \/nao\/existe\/smartme\.env.*smartme\.env\.example/);
});

test('render: conferência do host recusa usuário, grupo e diretório inexistentes', t => {
  const { status, stderr } = run(t, envText(), ['--host-check']);
  assert.equal(status, 1);
  assert.match(stderr, /SMARTME_USER=smartme-svc: usuário inexistente/);
  assert.match(
    stderr,
    /SMARTME_GROUP=www-data: grupo inexistente|SMARTME_AGENT_USER=smartme-worker: usuário inexistente/,
  );
  assert.match(stderr, /SMARTME_ROOT=\/home\/smartme-teste: diretório inexistente/);
  const tolerant = run(t, envText(), ['--host-check', '--allow-new-accounts']);
  assert.doesNotMatch(tolerant.stderr, /SMARTME_USER=/, 'o install.sh cria o usuário do serviço depois');
});

test('render: smartme.env.example é completo e genérico; os marcadores são recusados até serem trocados', () => {
  const values = parseEnvFile(example, 'smartme.env.example');
  assert.deepEqual([values.SMARTME_ORIGIN, values.SMARTME_LISTEN], ['https://SEU-SMARTME', 'IP-INTERNO:443']);
  assert.throws(
    () => resolveVariables(values, 'smartme.env.example'),
    error =>
      error instanceof RenderError &&
      /SMARTME_ORIGIN=https:\/\/SEU-SMARTME: precisa ser a origem canônica.*use https:\/\/seu-smartme/.test(
        error.message,
      ) &&
      /SMARTME_LISTEN=IP-INTERNO:443: precisa ser porta ou endereço:porta deste host .*troque o marcador/.test(
        error.message,
      ),
  );
  // A instalação mínima do exemplo não tem workers; o padrão do CLI só existe com eles.
  const vars = resolveVariables({
    ...values,
    SMARTME_ORIGIN: 'https://smartme.example.test',
    SMARTME_LISTEN: '192.0.2.5:443',
    SMARTME_WORKERS: 'claude',
    SMARTME_AGENT_USER: 'smartme-agent',
    SMARTME_AGENT_GROUP: 'nginx',
    SMARTME_AGENT_HOME: '/home/smartme-agent',
  });
  assert.equal(vars.SMARTME_LISTEN_HTTP, '192.0.2.5:80');
  assert.equal(vars.SMARTME_CLAUDE_BIN, '/home/smartme-agent/.local/bin/claude');
  assert.equal(vars.SMARTME_CODEX_BIN, 'codex');
  assert.equal(vars.SMARTME_NOTIFY_USER, undefined, 'receptor opcional: sem padrão');
  assert.equal(vars.SMARTME_SSL_CIPHERS, 'PROFILE=SYSTEM');
  assert.equal(vars.SMARTME_HOST, 'smartme.example.test');
  const files = render(vars);
  assert.doesNotMatch(files['nginx.conf'], /@SMARTME_/);
  assert.equal(files['smartme-notify@.service'], undefined, 'o exemplo não liga o receptor');
  // Comentado no exemplo mas aceito: todas as opcionais.
  const commented = new Set(example.match(/^#(SMARTME_[A-Z_]+)=/gm).map(line => line.slice(1, -1)));
  assert.deepEqual([...commented].sort(), [
    'SMARTME_AGENT_GROUP',
    'SMARTME_AGENT_HOME',
    'SMARTME_AGENT_USER',
    'SMARTME_ALERT_GROUPS',
    'SMARTME_BACKUP_KEEP',
    'SMARTME_CLAUDE_BIN',
    'SMARTME_CODEX_BIN',
    'SMARTME_EXTRA_MASKS',
    'SMARTME_LISTEN_HTTP',
    'SMARTME_MCP_BURST',
    'SMARTME_MCP_RATE',
    'SMARTME_NOTIFY_HOME',
    'SMARTME_NOTIFY_USER',
    'SMARTME_PROXY_GROUP',
    'SMARTME_SSL_CIPHERS',
    'SMARTME_STARTUP_RETENTION_MS',
    'SMARTME_WORKERS',
  ]);
  // As cifras do exemplo para Debian/Ubuntu passam na validação.
  for (const line of example.match(/^#SMARTME_SSL_CIPHERS=.*$/gm))
    assert.equal(
      resolveVariables({ ...vars, SMARTME_SSL_CIPHERS: line.split('=').slice(1).join('=') }).SMARTME_SSL_CIPHERS
        .length > 0,
      true,
    );
  const quoted = resolveVariables(
    parseEnvFile(
      'SMARTME_ROOT="/x/y"\nSMARTME_ORIGIN=\'https://h\'\n' +
        envText({ ...synthetic, SMARTME_ROOT: undefined, SMARTME_ORIGIN: undefined }).replace(
          /^SMARTME_(ROOT|ORIGIN)=undefined\n/gm,
          '',
        ),
    ),
  );
  assert.equal(quoted.SMARTME_ROOT, '/x/y');
  assert.equal(quoted.SMARTME_ORIGIN, 'https://h');
  assert.throws(() => resolveVariables({}), RenderError);
  // %h é a home do gerenciador (passada aqui, sintética); %% é um "%" literal, não especificador.
  assert.deepEqual(
    checkUnit(
      'x.service',
      'InaccessiblePaths=-/opt\nBindPaths=/opt/a\nTemporaryFileSystem=%h:ro\nExecStart=%h/bin/x\n',
      { home: '/raiz-sintetica' },
    ),
    [
      'x.service: /opt/a ficaria sob a máscara /opt',
      'x.service: /raiz-sintetica/bin/x fica no tmpfs /raiz-sintetica sem bind que o traga de volta',
    ],
  );
  assert.deepEqual(
    checkUnit('x.service', 'TemporaryFileSystem=%h:ro\nBindReadOnlyPaths=%h/bin\nExecStart=%h/bin/x\n', {
      home: '/raiz-sintetica',
    }),
    [],
    'um bind sob %h traz o executável de volta',
  );
  assert.deepEqual(checkUnit('x.service', 'TemporaryFileSystem=/a%%h:ro\nExecStart=/a%h/x\n', { home: '/r' }), []);
  // "%%h" é "%h" literal: /b%h/x não fica sob o tmpfs /b (com %% lido como %h, ficaria /b/rh/x).
  assert.deepEqual(checkUnit('x.service', 'TemporaryFileSystem=/b:ro\nExecStart=/b%%h/x\n', { home: '/rh' }), []);
  // Diretórios compartilhados: os do sistema e as homes do passwd (a lista vem por parâmetro).
  assert.deepEqual(checkRelations({ SMARTME_BACKUP_DIR: '/srv/alguem' }, { homes: ['/srv/alguem'] }), [
    'SMARTME_BACKUP_DIR=/srv/alguem: é um diretório compartilhado do sistema ou a home de uma conta; use um subdiretório dedicado (ex.: /var/backups/smartme)',
  ]);
  assert.deepEqual(checkRelations({ SMARTME_BACKUP_DIR: '/srv/alguem/smartme' }, { homes: ['/srv/alguem'] }), []);
});

test('deploy/ não traz dados de um host específico (smartme.env.example inclusive)', () => {
  // Marcas de uma instalação real e a forma dos segredos que ficam só no 50-privado.conf gerado:
  // arquivos .env, cópias .bak de /etc e arquivos soltos em /.
  const host = new RegExp(
    `${realHost.source}|\\/etc\\/[\\w.-]+\\.env\\b|\\/etc\\/[\\w.-]+\\.bak|InaccessiblePaths=[^\\n]*-\\/[\\w.-]+\\.txt`,
    'i',
  );
  for (const name of readdirSync(join(root, 'deploy'))) {
    if (name === 'HARDENING.md' || name === 'smartme.env') continue; // documento interno; arquivo do host (fora do git)
    const text = readFileSync(join(root, 'deploy', name), 'utf8');
    assert.doesNotMatch(text, host, `deploy/${name}`);
    // /home/smartme só como exemplo de SMARTME_ROOT (a home do worker, /home/smartme-agent, é outro usuário).
    for (const line of text.split('\n'))
      if (/\/home\/smartme(?!-agent)\b/.test(line))
        assert.match(line, /^SMARTME_ROOT=\/home\/smartme$/, `deploy/${name}: ${line}`);
  }
});

test('install.sh exige deploy/smartme.env e renderiza antes de qualquer mudança', () => {
  const install = readFileSync(join(root, 'deploy/install.sh'), 'utf8');
  const required = install.indexOf('Falta $env_file');
  const rendered = install.indexOf('render.mjs');
  // Primeiro comando que muda algo (no início da linha; texto de mensagens não conta).
  const firstChange = install.search(
    /^\s*(ensure_accounts |useradd|install |install_owned "|systemctl |semanage |restorecon |chcon |chown |chmod |"\$SMARTME_NODE" "\$task_root\/scripts\/bootstrap)/m,
  );
  assert(
    required > 0 && rendered > required && rendered < firstChange,
    'smartme.env e render vêm antes da primeira mudança',
  );
  assert.match(install, /smartme\.env\.example/, 'a mensagem aponta o modelo');
  // Só root:root 0600 vira unidade e vhost; a mensagem traz o conserto, e a checagem vem antes do render.
  const mode = install.indexOf(`!= '0:0 600'`);
  assert(mode > required && mode < rendered, 'modo e dono do smartme.env conferidos antes de renderizar');
  assert.match(install, /chown root:root \$env_file && chmod 0600 \$env_file/);
  assert.match(install, /50-privado\.conf" 0600$/m, 'o drop-in de máscaras só é lido pelo systemd');
  assert.doesNotMatch(install, /50-privado\.conf" 0644/);
  assert.match(install, /"\$render_dir\/\$unit"/, 'instala as unidades rendidas');
  assert.match(install, /"\$render_dir\/nginx\.conf"/, 'instala o nginx.conf rendido');
  assert.match(install, /^export SMARTME_ORIGIN$/m, 'bootstrap.mjs exige SMARTME_ORIGIN');
  assert(install.indexOf('export SMARTME_ORIGIN') < install.indexOf('bootstrap.mjs'));
  assert.match(install, /^export SMARTME_BACKUP_DIR="\$backup_root\/auto"$/m);
  assert.match(
    install,
    /runuser -u "\$SMARTME_AGENT_USER" -g "\$SMARTME_AGENT_GROUP"/,
    'check-worker-cli roda como o usuário do worker',
  );
  assert.doesNotMatch(install, /\/home\/smartme/);
  assert.doesNotMatch(install, realHost);
  // Conta do serviço sem login, com o shell que existir neste host (nologin em /usr/sbin ou /sbin, ou false).
  const lib = readFileSync(join(root, 'deploy/install-lib.sh'), 'utf8');
  assert.match(install, /^ensure_accounts "\$workers"$/m);
  assert.match(lib, /^\s*useradd --system --gid "\$2" --home-dir "\$3" "\$4" --shell "\$nologin_shell" "\$1"$/m);
  assert.doesNotMatch(install, /--shell \/s?bin\/nologin/);
  assert(install.indexOf('nologin_shell=') < firstChange, 'shell resolvido antes de qualquer mudança');
});

test('install.sh roda a suíte isolada (run_suite) antes de qualquer mudança e testa o vhost antes das unidades', () => {
  const install = readFileSync(join(root, 'deploy/install.sh'), 'utf8');
  assert.match(install, /^\. "\$deploy_dir\/install-lib\.sh"$/m, 'as funções vêm do install-lib.sh (testadas à parte)');
  const suite = install.indexOf('run_suite "$task_root"');
  assert(suite > 0, 'a suíte roda pelo run_suite (run-suite.sh, com o sinal repassado)');
  assert.match(install, /tests\/\*\.test\.mjs' "\$SMARTME_NODE"$/m);
  assert.doesNotMatch(install, /runuser -u nobody/, 'nada de conta compartilhada nem do terminal deste shell');
  assert.doesNotMatch(install, /^\s*"\$SMARTME_NODE" --test/m, 'nada da suíte como root');
  const firstChange = install.search(
    /^\s*(useradd|install_owned "|install_vhost |systemctl |semanage |restorecon |chcon |chown |"\$SMARTME_NODE" "\$task_root\/scripts\/bootstrap)/m,
  );
  assert(suite < firstChange, 'suíte antes da primeira mudança');
  // O vhost passa no nginx -t (install_vhost) antes de qualquer unidade; recusado, a instalação para.
  const vhost = install.indexOf(
    'install_vhost "$render_dir/nginx.conf" /etc/nginx/conf.d/smartme.conf "$vhost_previous" || exit 1',
  );
  assert(vhost > 0 && vhost < install.indexOf('for unit in $units; do'), 'vhost testado antes das unidades');
  assert(vhost < install.search(/^systemctl daemon-reload$/m));
  assert.doesNotMatch(install, /^nginx -t$/m);
  assert.match(install, /^generate_dropins "\$private_dropin" "\$backup_dropin"$/m);
  // check-worker-cli roda os binários da home do worker sem o terminal deste shell root.
  assert.match(install, /^\s*setsid -w runuser -u "\$SMARTME_AGENT_USER" -g "\$SMARTME_AGENT_GROUP" -- \\$/m);
  assert.match(
    install,
    /check-worker-cli\.mjs" \$workers < \/dev\/null 2>&1 \| "\$SMARTME_NODE" "\$deploy_dir\/clean-output\.mjs"$/m,
  );
});

test('run-suite.sh: unidade transitória com usuário dinâmico, sem terminal, cópia por lista de permissão', () => {
  const runner = readFileSync(join(root, 'deploy/run-suite.sh'), 'utf8');
  for (const property of [
    'DynamicUser=yes',
    'PrivateTmp=yes',
    'PrivateDevices=yes',
    'PrivateIPC=yes',
    'PrivateNetwork=yes',
    'ProtectSystem=strict',
    'ProtectHome=yes',
    "'TemporaryFileSystem=/run:ro /var/lib:ro'",
    'BindReadOnlyPaths=/run/systemd/userdb',
    'ProtectProc=invisible',
    'NoNewPrivileges=yes',
    'CapabilityBoundingSet=',
    'RestrictSUIDSGID=yes',
    'RestrictNamespaces=yes',
    'IPAddressDeny=any',
    'SystemCallFilter=@system-service',
    'MemoryMax=3G',
    'TasksMax=1024',
    'UMask=0077',
    'RuntimeMaxSec=1800',
  ])
    assert(runner.includes(`-p ${property} `) || runner.includes(`-p ${property}\n`), property);
  assert.match(runner, /systemd-run --quiet --wait --pipe --collect /);
  assert.match(runner, /exec "\$@" < \/dev\/null' \\$/m, 'comando com entrada /dev/null');
  assert.match(runner, /^ {4}clean$/m, 'saída pelo filtro (clean-output.mjs)');
  assert.match(runner, /safe_git ls-files -z/, 'num checkout, só os arquivos rastreados');
  assert.match(runner, /GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=\/dev\/null/);
  assert.match(runner, /-c safe\.directory="\$source_dir"/);
  assert.match(runner, /realpath -e -- "\$source_dir\/\$path"/, 'caminho real dentro da origem');
  assert.match(runner, /--mode=u=rwX,go= -cf -/, 'modo normalizado na cópia');
  assert.match(
    runner,
    /smartme\.env \| startme\.env \| dots\.env \| \.env \| \.env\.\* \| \*\.token \| \*\.sqlite\* \| \*\.db \| \*\.bak/,
  );
  assert.match(runner, /^trap cleanup EXIT$/m);
  assert.doesNotMatch(runner, /chmod|chown/, 'nenhum modo ou dono da origem é afrouxado');
});

test('install.sh: smartme-notify@ só com o par no smartme.env; uma unidade já instalada fica, com aviso', () => {
  const install = readFileSync(join(root, 'deploy/install.sh'), 'utf8');
  assert.match(install, /^if \[ -f "\$render_dir\/smartme-notify@\.service" \]; then notify_rendered=yes; fi$/m);
  assert.match(
    install,
    /^units='smartme\.service smartme-alert@\.service smartme-backup\.service smartme-backup\.timer'$/m,
  );
  assert.match(install, /^if \[ "\$notify_rendered" = yes \]; then units="\$units smartme-notify@\.service"; fi$/m);
  assert.match(
    install,
    /Aviso: \/etc\/systemd\/system\/smartme-notify@\.service ficou como estava, sem atualização nem remoção/,
  );
  assert.doesNotMatch(install, /rm [^\n]*smartme-notify@/, 'o instalador nunca remove o receptor');
});

test('unidades rendidas passam no systemd-analyze verify', t => {
  if (spawnSync('systemd-analyze', ['--version']).status !== 0) {
    t.skip('sem systemd-analyze');
    return;
  }
  const { status, stderr, output } = run(t, envText());
  assert.equal(status, 0, stderr);
  const units = templates.filter(name => name !== 'nginx.conf');
  const verify = spawnSync('systemd-analyze', ['verify', ...units], { cwd: output, encoding: 'utf8' });
  // Só as linhas sobre estas unidades contam (o verify também lê as do host); o único aviso
  // tolerado é o do /usr/local/sbin/smartme-alert ausente, que o install.sh instala.
  const lines = (verify.stdout + verify.stderr)
    .split('\n')
    .filter(line => /^smartme[-a-z@]*\.(service|timer)/.test(line) && !line.includes('/usr/local/sbin/smartme-alert'));
  assert.deepEqual(lines, []);
  if (!(verify.stdout + verify.stderr).includes('/usr/local/sbin/smartme-alert'))
    assert.equal(verify.status, 0, verify.stderr);
});

test('render: sem padrão root no receptor; /lib64 por link e cada nome de cifra pelo OpenSSL (checkHost)', t => {
  assert.equal(variables.SMARTME_NOTIFY_USER.fallback, undefined, 'até a 1.12 era root; agora vem em par, sem padrão');
  assert.equal(variables.SMARTME_NOTIFY_HOME.fallback, undefined);
  // /lib64 costuma ser link para /usr/lib64: a máscara é recusada pelo caminho real.
  if (realOrSelf('/lib64') !== '/lib64')
    assert.throws(
      () => resolveVariables({ ...synthetic, SMARTME_EXTRA_MASKS: '/lib64' }),
      /SMARTME_EXTRA_MASKS: \/lib64 esconderia \/usr\/lib64/,
    );
  if (spawnSync('openssl', ['version']).status !== 0) return t.skip('sem openssl');
  // "-v" sem "--" seria uma opção do openssl e passaria.
  assert.match(cipherSyntaxProblem('-v') ?? '', /não reconhece/);
  // checkHost confere as cifras: o resto existe neste host (contas e grupos de sistema, diretórios temporários).
  // O grupo do usuário nobody se chama "nobody" na família RHEL e "nogroup" na Debian.
  const nobodyGroup =
    ['nobody', 'nogroup'].find(group => spawnSync('getent', ['group', group]).status === 0) ?? 'nobody';
  const dir = mkdtempSync(join(tmpdir(), 'smartme-ops-render-host-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const vars = {
    ...resolveVariables({ ...synthetic, SMARTME_ROOT: dir, SMARTME_AGENT_HOME: dir, SMARTME_NOTIFY_HOME: dir }),
    SMARTME_USER: 'nobody',
    SMARTME_WORKERS: 'claude,codex',
    SMARTME_AGENT_USER: 'nobody',
    SMARTME_GROUP: 'root',
    SMARTME_PROXY_GROUP: nobodyGroup,
    SMARTME_AGENT_GROUP: nobodyGroup,
  };
  assert.doesNotThrow(() => checkHost({ ...vars, SMARTME_SSL_CIPHERS: 'HIGH' }));
  assert.throws(
    () => checkHost({ ...vars, SMARTME_SSL_CIPHERS: 'HIGH:ECDHE-RSA-AES128-GCM-SHA265' }),
    /não reconhece ECDHE-RSA-AES128-GCM-SHA265/,
  );
});
