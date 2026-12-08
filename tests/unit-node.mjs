// Node para os smartme.env sintéticos dos testes de operação: o que roda a suíte, salvo se ele ficar sob
// uma máscara fixa do sandbox. No runner do GitHub ele fica em /opt/hostedtoolcache, e o render recusa,
// com razão, um binário que a unidade esconderia; aí vale o primeiro node do sistema fora das máscaras.
import { accessSync, constants } from 'node:fs';
import { staticMasks } from '../deploy/sandbox-masks.mjs';

const masked = path => staticMasks.some(mask => path === mask || path.startsWith(mask + '/'));
const executable = path => {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
};
export const unitNode =
  [process.execPath, '/usr/bin/node', '/usr/local/bin/node'].find(path => !masked(path) && executable(path)) ??
  process.execPath;
