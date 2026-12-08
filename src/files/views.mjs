// Vistas públicas do serviço de arquivos (RoomFileService) e as colunas que elas leem.

export const publicUpload = row => ({
  id: row.id,
  room_id: row.room_id,
  author_id: row.author_id,
  file_id: row.file_id,
  name: row.name,
  size_bytes: row.size_bytes,
  sha256: row.sha256,
  description: row.description,
  version: row.version,
  replaces_file_id: row.replaces_file_id ?? null,
  media_type: row.media_type ?? null,
  state: row.state,
  expires_at: row.expires_at,
  error_code: row.error_code,
  upload_url: '/api/files/uploads/' + row.id + '/content',
});

// Versão vigente que substitui u: publicada, não retirada e na mesma sala. Uma retirada devolve a
// anterior ao catálogo como vigente.
const liveSuccessor = `SELECT s.file_id FROM room_uploads s WHERE s.replaces_file_id=u.file_id
  AND s.room_id=u.room_id AND s.state='published' AND s.withdrawn_at IS NULL`;
export const supersededCondition = `EXISTS(${liveSuccessor})`;

// SELECT da vista do arquivo: autor (nome, tipo e provedor), versão sucessora e a cobertura de busca
// de quem consulta. O primeiro parâmetro é sempre o id do principal (file_fetches).
export const fileSelect = `SELECT u.*,a.name AS author_name,a.kind AS author_kind,a.provider AS author_provider,
  (${liveSuccessor} ORDER BY s.message_id DESC LIMIT 1) AS superseded_by,
  f.contiguous_bytes AS fetched_bytes,f.complete_at AS fetched_complete_at
  FROM room_uploads u JOIN principals a ON a.id=u.author_id
  LEFT JOIN file_fetches f ON f.file_id=u.file_id AND f.principal_id=?`;

// Arquivo publicado. Retirado sai como lápide: sem download_url, nome, SHA-256, tamanho, descrição,
// versão ou cobertura; só identificação, proveniência, versões e a retirada ({at, reason}).
export function publicFile(row) {
  const versions = {
    author_kind: row.author_kind,
    provider: row.author_provider,
    media_type: row.media_type ?? null,
    replaces_file_id: row.replaces_file_id ?? null,
    superseded_by: row.superseded_by ?? null,
  };
  if (row.withdrawn_at !== null)
    return {
      id: row.file_id,
      room_id: row.room_id,
      author_id: row.author_id,
      author_name: row.author_name,
      message_id: row.message_id,
      created_at: row.published_at,
      ...versions,
      withdrawn: { at: row.withdrawn_at, reason: row.withdraw_reason },
    };
  return {
    id: row.file_id,
    room_id: row.room_id,
    author_id: row.author_id,
    author_name: row.author_name,
    message_id: row.message_id,
    name: row.name,
    size_bytes: row.size_bytes,
    sha256: row.sha256,
    description: row.description,
    version: row.version,
    created_at: row.published_at,
    download_url: '/api/files/' + row.file_id + '/content',
    ...versions,
    withdrawn: null,
    // Evidência de busca (prefixo contíguo entregue a quem consulta), não de leitura.
    my_fetch: { contiguous_bytes: row.fetched_bytes ?? 0, complete: row.fetched_complete_at != null },
  };
}
