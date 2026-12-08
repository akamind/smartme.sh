// Tabela de rotas de uma fase. A primeira rota que casa vence; caminho conhecido com
// método errado não casa e segue adiante (termina em 404, nunca 405). method '*' é só
// para rotas que checam algo antes do método (/mcp autentica; /api/participants
// exige admin). Caminho: texto exato ou RegExp ancorada; os grupos viram params.
export const route = (method, path, handler) => ({ method, path, handler });

export function match(routes, method, path) {
  for (const entry of routes) {
    if (entry.method !== '*' && entry.method !== method) continue;
    if (typeof entry.path === 'string') {
      if (entry.path === path) return { handler: entry.handler, params: [] };
      continue;
    }
    const found = path.match(entry.path);
    if (found) return { handler: entry.handler, params: found.slice(1) };
  }
  return null;
}
