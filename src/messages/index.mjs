// Catálogos do servidor por área (src/i18n.mjs). Dados puros: nenhum catálogo importa outro módulo.
import core from './core.mjs';
import store from './store.mjs';
import contracts from './contracts.mjs';
import mcp from './mcp.mjs';
import http from './http.mjs';
import services from './services.mjs';

export default [
  ['core', core],
  ['store', store],
  ['contracts', contracts],
  ['mcp', mcp],
  ['http', http],
  ['services', services],
];
