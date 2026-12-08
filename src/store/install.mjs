import { msg } from '../i18n.mjs';

// Instala no protótipo do Store os métodos de cada classe-container (src/store/*.mjs).
// Copia os descritores como estão (métodos de classe: não enumeráveis) e recusa nome repetido.
export function installMethods(target, ...mixins) {
  for (const mixin of mixins)
    for (const name of Object.getOwnPropertyNames(mixin.prototype)) {
      if (name === 'constructor') continue;
      if (Object.hasOwn(target.prototype, name)) throw new Error(msg('store.install.duplicateMethod', { name }));
      Object.defineProperty(target.prototype, name, Object.getOwnPropertyDescriptor(mixin.prototype, name));
    }
}
