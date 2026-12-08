import { allowedKeys } from '../contracts.mjs';

// Parâmetros de consulta de uma rota GET com contrato: só as chaves do contrato presentes na query
// string, como texto (o Store mede e converte). Parâmetro fora do contrato é ignorado, como nas
// demais consultas do painel.
export function searchQuery(url, contract) {
  return Object.fromEntries(
    allowedKeys(contract)
      .filter(key => url.searchParams.has(key))
      .map(key => [key, url.searchParams.get(key)]),
  );
}
