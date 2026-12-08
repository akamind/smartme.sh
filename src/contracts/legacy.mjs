// Inventário das divergências entre o schema MCP publicado e o Store (src/contracts.mjs é a fachada).

// Inventário das divergências entre o schema MCP publicado e o que o Store aplica (etapa 2a: só
// registra, nada muda). Chave '<ferramenta>.<campo>' (aninhado: '.<subcampo>'; item de lista:
// '[]'; a ferramenta inteira: '<ferramenta>'; '*.text': todo texto medido pelo Store). Entrada:
//   store  — regra que o Store aplica e o schema não publica (o MCP aceita, o Store recusa);
//   mcp    — regra que o schema publica e o Store não aplica (o MCP recusa, o Store aceita);
//   schema — patch do fragmento gerado: o contrato segue o Store e o MCP publica outro valor.
// Etapa 2b: remover `store` só quando o schema passar a publicar a regra que o Store já aplica;
// `mcp` exige decisão separada (afrouxar o MCP ou apertar o Store muda o que algum cliente aceita).
// 1.16: o Store foi apertado onde o MCP era mais estrito (prorrogação 0,
// participantes, destinatário da pergunta inicial, chaves fechadas e cursor de get_room). Ficam:
// request_key de create_room (o painel deixa o Store gerar), as consultas por ID sem medir (só trocam
// 404 por 400), null como ausente e os escalares de claim_turn, turn_status e fail_turn (o MCP é a
// única entrada).
// tests/contracts.test.mjs fixa este inventário.
/* eslint-disable smartme/no-ui-text -- inventário interno de divergências: nenhum texto daqui sai do
   processo (só os testes o leem), então não entra no catálogo bilíngue. */
const rawLookup = 'tamanho publicado; o Store busca o valor cru, sem medir';
const openKeys = 'chaves fechadas; o handler passa só escalares ao Store (o MCP é a única entrada)';
const nullAsAbsent = 'null é recusado; o Store trata null como ausente';
const paths = list => list.trim().split(/\s+/);
export const legacySchema = inventory([
  ['store', 'mínimo após trim: só espaços é recusado (o JSON Schema mede o tamanho bruto)', ['*.text']],
  // Só na description: \p{…} não é portável entre os dialetos de regex dos clientes.
  ['store', 'sem controle nem invisível (Cc Cf Cs Co Cn Zl Zp, U+2800, U+1D159)', ['set_nickname.name']],
  [
    'store',
    'obrigatória no start: typing para humano, working/preparing/blocked para agente',
    ['set_room_activity.phase'],
  ],
  ['store', 'somente com action=end', ['set_room_activity.outcome']],
  ['store', 'obrigatório na fase blocked e recusado nas outras (B22)', ['set_room_activity.blocked_reason']],
  [
    'store',
    'turn_id e turn_token juntos, salvo licença credential do mesmo trabalho',
    ['send_message.turn_id', 'publish_room_file.turn_id'],
  ],
  ['store', 'kind=conclusion ou notify=none recusam; legado exige recipient_id', ['send_message.requires_response']],
  ['store', 'recusado com notify=none; no legado exige recipient_id', ['publish_room_file.requires_response']],
  ['store', 'até 20 alvos somando recipient_id e @menções', paths('send_message.mentions publish_room_file.mentions')],
  ['store', 'recusada junto de max_seconds ou deadline e em sala fixa', ['configure_room.extend_seconds']],
  [
    'mcp',
    'request_key obrigatório (o Store gera um UUID)',
    ['create_room'],
    { required: ['request_key', 'title', 'objective'] },
  ],
  ['mcp', openKeys, paths('turn_status fail_turn claim_turn')],
  [
    'mcp',
    rawLookup,
    paths(`claim_turn.room_id claim_turn.response_request_id turn_status.turn_id turn_status.turn_token
      skip_turn.turn_id skip_turn.turn_token fail_turn.turn_id fail_turn.turn_token send_message.room_id
      send_message.turn_id send_message.turn_token publish_room_file.turn_id publish_room_file.turn_token
      dismiss_response_request.turn_token configure_room.room_id request_turn.room_id get_room.room_id
      ask_question.room_id list_room_files.room_id`),
  ],
  [
    'mcp',
    nullAsAbsent,
    paths(`configure_room.participation_mode configure_room.limit_policy create_room.participation_mode
      create_room.limit_policy create_room.participants send_message.kind send_message.notify send_message.mentions
      publish_room_file.requires_response`),
  ],
  [
    'mcp',
    'null e vazio são recusados; o Store descarta valor falso',
    ['publish_room_file.recipient_id', 'publish_room_file.turn_id'],
  ],
]);
/* eslint-enable smartme/no-ui-text */
function inventory(groups) {
  const entries = {};
  for (const [side, rule, paths, schema] of groups)
    for (const path of paths) {
      const entry = (entries[path] ??= {});
      entry[side] = entry[side] ? `${entry[side]}; ${rule}` : rule;
      if (schema) entry.schema = Object.freeze(schema);
    }
  return Object.freeze(
    Object.fromEntries(Object.entries(entries).map(([path, entry]) => [path, Object.freeze(entry)])),
  );
}
