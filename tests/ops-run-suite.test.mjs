// deploy/run-suite.sh de verdade (só como root, com systemd-run): o comando roda com uid dinâmico,
// sem terminal (stdin /dev/null, sem /dev/tty), numa cópia 0700 do próprio usuário dinâmico que só
// leva os arquivos permitidos (num checkout, só os rastreados, qualquer que seja o modo; fora dele,
// só os legíveis por "outros"), sempre dentro da origem pelo caminho real; a saída perde controles
// C0, CR, C1 e marcas bidi sem perder acentos; o código de saída volta; e um processo que se
// desliga da sessão morre com a unidade.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { clean } from '../deploy/clean-output.mjs';

const runner = fileURLToPath(new URL('../deploy/run-suite.sh', import.meta.url));
const usable = process.getuid?.() === 0 && spawnSync('systemd-run', ['--version'], { stdio: 'ignore' }).status === 0;
const candidates = [
  'tests/probe.mjs',
  'tests/fechado.mjs',
  'tests/nao-rastreado.mjs',
  'tests/link.mjs',
  'tests/x.bin',
  'tests/a.mjs~',
  'tests/b.mjs.orig',
  'tests/copia.orig/c.mjs',
  'tests/velho~/d.mjs',
  'deploy/.env.example',
  'tests/base.sqlite.json',
  'deploy/smartme.env',
  'deploy/startme.env',
  'deploy/dots.env',
  'backups/a.txt',
  'tests/x.db',
  'deploy/.env',
  'smartme.env~',
  'notas.txt',
];

const probe = `
import { openSync, fstatSync, statSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
const out = { uid: process.getuid() };
const stdin = fstatSync(0), devNull = statSync('/dev/null');
out.stdinDevNull = stdin.isCharacterDevice() && stdin.rdev === devNull.rdev;
try { openSync('/dev/tty', 'r+'); out.tty = 'aberto'; } catch (error) { out.tty = error.code; }
const here = statSync('.');
out.copyMode = (here.mode & 0o777).toString(8);
out.copyOwner = here.uid === process.getuid();
out.copied = ${JSON.stringify(candidates)}.filter(path => existsSync(path));
try { out.fechado = readFileSync('tests/fechado.mjs', 'utf8'); } catch (error) { out.fechado = error.code; }
writeFileSync('escrita.txt', 'x');
const child = spawn('sleep', ['302'], { detached: true, stdio: 'ignore' });
child.unref();
out.child = child.pid;
console.log(JSON.stringify(out));
process.stdout.write('\\u001b[31mação\\r\\u009b2J\\u202eok\\n');
process.exitCode = Number(process.argv[2] ?? 0);
`;

function git(cwd, ...args) {
  const out = spawnSync('git', ['-c', 'user.name=Sintético', '-c', 'user.email=s@smartme.example', ...args], {
    cwd,
    encoding: 'utf8',
  });
  assert.equal(out.status, 0, out.stderr);
}

// Árvore com o permitido e o que nunca deve entrar; com checkout, um repositório git em que só parte é
// rastreada, com um arquivo rastreado 0600 (como num clone com umask 077).
function tree(t, { checkout = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'smartme-run-suite-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const files = {
    'tests/probe.mjs': probe,
    'tests/fechado.mjs': 'rastreado e 0600\n',
    'tests/x.bin': 'x',
    'tests/a.mjs~': 'x',
    'tests/b.mjs.orig': 'x',
    'tests/copia.orig/c.mjs': 'x',
    'tests/velho~/d.mjs': 'x',
    'deploy/.env.example': 'x',
    'tests/base.sqlite.json': '{}',
    'deploy/smartme.env': 'SMARTME_ROOT=/x\n',
    'deploy/startme.env': 'STARTME_ROOT=/x\n',
    'deploy/dots.env': 'DOTS_ROOT=/x\n',
    'backups/a.txt': 'x',
    'tests/x.db': 'x',
    'deploy/.env': 'x',
    'smartme.env~': 'x',
    'notas.txt': 'x',
  };
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
    chmodSync(join(dir, path), 0o644);
  }
  // Fora de um checkout entram só os legíveis por "outros" em diretórios que eles atravessam: os modos
  // são explícitos porque a suíte roda com umask 077.
  for (const sub of ['', 'tests', 'deploy', 'backups', 'tests/copia.orig', 'tests/velho~'])
    chmodSync(join(dir, sub), 0o755);
  symlinkSync('/etc/hostname', join(dir, 'tests/link.mjs'));
  if (checkout) {
    chmodSync(join(dir, 'tests/fechado.mjs'), 0o600);
    git(dir, 'init', '--quiet');
    git(dir, 'add', '--all', '--force');
    git(dir, 'commit', '--quiet', '-m', 'sintético');
    writeFileSync(join(dir, 'tests/nao-rastreado.mjs'), 'x');
    chmodSync(join(dir, 'tests/nao-rastreado.mjs'), 0o644);
  } else rmSync(join(dir, 'tests/fechado.mjs'));
  return dir;
}
const report = out => JSON.parse(out.stdout.slice(out.stdout.indexOf('{'), out.stdout.indexOf('}') + 1));

test('clean-output: tira C0, CR, DEL, C1 e bidi, mantém acentos, TAB e LF', () => {
  assert.equal(clean('a\u001b[1mç\r\u0007ã\t\u0085\u009b‮x⁦y\u007f\n'), 'a[1mçã\txy\n');
  const out = spawnSync(process.execPath, [fileURLToPath(new URL('../deploy/clean-output.mjs', import.meta.url))], {
    input: Buffer.from([0x61, 0x9b, 0x62, 0xc3, 0xa7, 0x0d, 0x0a]),
    encoding: 'utf8',
  });
  assert.equal(out.stdout, 'a�bç\n', 'byte solto vira U+FFFD; acento passa');
});

test(
  'run-suite.sh isola o comando: uid dinâmico, sem terminal, cópia 0700 só com o permitido, nada sobrevive',
  { skip: !usable },
  t => {
    const dir = tree(t);
    const out = spawnSync('bash', [runner, dir, process.execPath, 'tests/probe.mjs', '3'], { encoding: 'utf8' });
    assert.equal(out.status, 3, out.stderr + out.stdout);
    for (const control of ['\u001b', '\r', '\u009b', '‮'])
      assert(!out.stdout.includes(control), JSON.stringify(control));
    assert.match(out.stdout, /\[31mação2Jok\n/, 'acentos inteiros');
    const result = report(out);
    assert.notEqual(result.uid, 0);
    assert.equal(result.stdinDevNull, true);
    assert.equal(result.tty, 'ENXIO', 'sem terminal de controle');
    assert.deepEqual([result.copyMode, result.copyOwner], ['700', true], 'cópia 0700 do usuário dinâmico');
    assert.deepEqual(
      result.copied,
      ['tests/probe.mjs'],
      'nem link, extensão fora da lista, cópias, smartme.env, .db, .env',
    );
    assert.equal(existsSync(join(dir, 'escrita.txt')), false, 'a origem não muda');
    assert.throws(() => process.kill(result.child, 0), { code: 'ESRCH' }, 'o processo desligado morreu com a unidade');
  },
);

test('run-suite.sh num checkout: só os rastreados, inclusive um 0600 (legível na cópia)', { skip: !usable }, t => {
  const dir = tree(t, { checkout: true });
  const out = spawnSync('bash', [runner, dir, process.execPath, 'tests/probe.mjs'], { encoding: 'utf8' });
  assert.equal(out.status, 0, out.stderr + out.stdout);
  const result = report(out);
  assert.deepEqual(result.copied, ['tests/probe.mjs', 'tests/fechado.mjs'], 'não rastreado fica de fora');
  assert.equal(result.fechado, 'rastreado e 0600\n');
  // Checkout de outro dono: o git recusaria (dubious ownership); safe.directory vale só para a listagem,
  // e a cópia continua só com os rastreados (nunca cai na varredura do disco).
  assert.equal(spawnSync('chown', ['-R', '65534:65534', dir]).status, 0);
  const foreign = spawnSync('bash', [runner, dir, process.execPath, 'tests/probe.mjs'], { encoding: 'utf8' });
  assert.equal(foreign.status, 0, foreign.stderr + foreign.stdout);
  assert.deepEqual(report(foreign).copied, ['tests/probe.mjs', 'tests/fechado.mjs']);
});

test(
  'run-suite.sh recusa antes de rodar: 0600 fora de um checkout e diretório que é link para fora',
  { skip: !usable },
  t => {
    const dir = tree(t);
    writeFileSync(join(dir, 'tests/segredo.mjs'), 'x');
    chmodSync(join(dir, 'tests/segredo.mjs'), 0o600);
    const closed = spawnSync('bash', [runner, dir, process.execPath, 'tests/probe.mjs'], { encoding: 'utf8' });
    assert.equal(closed.status, 1);
    assert.match(
      closed.stderr,
      /arquivo recusado, nada rodou: tests\/segredo\.mjs \(fora de um checkout git, só entra o que outros leem\)/,
    );
    assert.equal(closed.stdout, '');
    rmSync(join(dir, 'tests/segredo.mjs'));
    const outside = mkdtempSync(join(tmpdir(), 'smartme-run-suite-fora-'));
    t.after(() => rmSync(outside, { recursive: true, force: true }));
    writeFileSync(join(outside, 'alheio.mjs'), 'x');
    chmodSync(join(outside, 'alheio.mjs'), 0o644);
    symlinkSync(outside, join(dir, 'tests/sub'));
    writeFileSync(join(dir, 'lista'), ['tests/probe.mjs', 'tests/sub/alheio.mjs', ''].join('\0'));
    const linked = spawnSync(
      'bash',
      [runner, '--files', join(dir, 'lista'), dir, process.execPath, 'tests/probe.mjs'],
      {
        encoding: 'utf8',
      },
    );
    assert.equal(linked.status, 1);
    assert.match(linked.stderr, /tests\/sub\/alheio\.mjs \(fora da origem pelo caminho real\)/);
  },
);
