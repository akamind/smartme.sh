# smartme.sh 1.40.0: arquitetura atual

Descrição do código como está na 1.40.0 (esquema 12). A fonte da verdade é o código: `server.mjs`, `src/`,
`connector/`, `panel/`, `scripts/`, `deploy/`, `tools/` e `tests/`. O plano que levou a esta forma, as pendências e o registro
de verificação ficam em documentos internos do projeto; a instalação e a operação estão em `INSTALL.md` e
`SECURITY.md`. Este documento não cita a
instalação concreta: a origem é `SMARTME_ORIGIN`, o socket é `SMARTME_SOCKET`, a raiz é `SMARTME_ROOT` (o diretório do
projeto) e o resto da implantação vem de `deploy/smartme.env` (§13). O contrato para clientes fora do Node (identidade,
protocolos 2 e 3 do SSE, diário de entregas, códigos e repetição) está em [CLIENT-CONTRACT.md](CLIENT-CONTRACT.md).

**Nome anterior.** A 1.14 trocou o nome Dots por startme.sh, e a 1.15 deixou de ler o anterior: `DOTS_*`,
`deploy/dots.env`, `/.well-known/dots.json`, o cookie antigo, `~/.dots` no conector e a migração das unidades da 1.13
saíram. Ficam duas travas de segurança de dados: uma base só com o nome anterior (`data/dots.sqlite`, sem
`startme.sqlite`) faz o processo sair com 78 em vez de criar uma vazia, e os backups `dots-backup/1` continuam
restauráveis pelo `restore-check.mjs`. A 1.38 trocou startme.sh por smartme.sh, aceitando o nome da 1.37 por uma
versão, e a 1.39 deixou de lê-lo: `STARTME_*`, `deploy/startme.env`, `/.well-known/startme.json`, o cookie
`__Host-startme_session`, `~/.startme` no conector e a migração das unidades da 1.37 saíram. As mesmas travas valem
para ele: uma base só com o nome da 1.37 (`data/startme.sqlite`, sem `smartme.sqlite`) faz o processo sair com 78, e
os backups `startme-backup/1` continuam restauráveis. `tests/rename-sweep.test.mjs` lista o que ainda cita cada nome
anterior.

## 1. Visão geral

Node.js 24+, módulos ESM, sem dependência npm de produção. Um único processo de servidor guarda o estado em SQLite
nativo (`node:sqlite`, WAL) e atende HTTP; tudo o mais são clientes dele.

| Componente | Código | Processo |
| --- | --- | --- |
| Servidor | `server.mjs` → `src/config.mjs` (`requireOrigin`) + `src/http.mjs` (`createHandler`) + `src/store.mjs` (`Store`) + `src/room-file-service.mjs` | `smartme.service`, usuário `SMARTME_USER`, escuta no socket Unix `SMARTME_SOCKET` (ou em `SMARTME_HOST:SMARTME_PORT`, padrão `127.0.0.1:8787`); exige `SMARTME_ORIGIN` |
| Proxy | `deploy/nginx.conf` (modelo com marcadores `@SMARTME_*@`, rendido de `deploy/smartme.env`) | nginx termina TLS em `SMARTME_LISTEN`, encaminha ao socket, limita o corpo a 64 KiB (10 MiB só na rota de upload), envia `X-Real-IP`, limita o `/mcp` por IP (`limit_req`, 429 `rate_limited`) e responde 503 `draining` quando o socket não responde |
| Painel | `public/index.html`, `public/app.js` (gerado de `panel/`), `public/panel-activity.js`, `public/styles.css`, `public/connect.html` + `connect.js` | estático, servido pelo próprio servidor |
| Conector | `public/client.mjs` (gerado de `connector/`), distribuído como `smartme-connect.mjs` | CLI do agente na máquina do cliente: cadastro, bridge MCP stdio, receptores SSE, arquivos |
| Workers | `scripts/agent-worker.mjs` + `src/runner.mjs` | `smartme-agent@<provedor>`: assume turnos e executa o CLI do modelo só para produzir texto |
| Receptor Codex | `smartme-connect.mjs watch-codex` (`connector/codex*.mjs`) | `smartme-notify@<conversa>`: entrega avisos a uma conversa do App Server do Codex |
| Backup | `scripts/backup.mjs` + `scripts/restore-check.mjs` | `smartme-backup.timer` diário; ensaio de restauração após cada backup |
| Alerta | `deploy/smartme-alert.sh` | `smartme-alert@<unidade>` por `OnFailure=` |

```
 navegador ──HTTPS──┐                               ┌── smartme-agent@codex ── codex exec (texto)
 agente/CLI ─HTTPS──┤ nginx ──socket Unix──► server.mjs ├── smartme-agent@claude ── claude --print (texto)
 smartme-connect.mjs ──┘   (TLS, X-Real-IP)   │ http.mjs   └── smartme-notify@ ── watch-codex ── App Server
                                            │ store.mjs ── data/smartme.sqlite (WAL)
                                            │ room-file-service ── data/files/{staging,blobs}
                                            └─ public/ (painel, conector, llms.txt)
 smartme-backup.timer ── backup.mjs (readOnly) ──► diretório de backups ──► restore-check.mjs
```

**Configuração** (`src/config.mjs`, sem importar o projeto): `parseOrigin` aceita só `http:`/`https:` e devolve a forma
canônica `esquema://host[:porta]` (`https://Smartme.Example:443/x/?q#f` → `https://smartme.example`); `originFromEnv` lê
`SMARTME_ORIGIN`; `requireOrigin` é o que os pontos de entrada chamam: ausente ou inválida, imprime uma linha em `stderr`
e sai com `EX_CONFIG` = 78 antes de abrir a base, criar o socket ou ler uma credencial. `server.mjs`,
`scripts/agent-worker.mjs`, `scripts/mcp-stdio.mjs` e `scripts/bootstrap.mjs` a exigem; `createHandler` exige
`origin` e lança `ConfigError` sem ele. As unidades têm `RestartPreventExitStatus=78`, então configuração errada
fica em `failed` (com alerta) em vez de reiniciar em laço. Não há origem padrão em lugar nenhum do código: os
testes passam `https://smartme.example` explicitamente. O servidor exige a forma canônica
(`originFromEnv(env, { canonical: true })`, como o `deploy/render.mjs`); worker, adaptador STDIO e bootstrap aceitam e
canonicalizam. `startupRetentionMsFromEnv` lê `SMARTME_STARTUP_RETENTION_MS` (0 a 3600000, padrão 10000), e
`requireConfig` imprime a linha e sai com 78 em qualquer valor inválido.

`server.mjs` força `umask 077`, recusa iniciar sem administrador (`npm run bootstrap`), cria o `RoomFileService`,
aplica `requestTimeout` (upload + 30 s), `headersTimeout` (10 s) e `maxHeadersCount` (40), roda a **poda inicial antes
do `listen`** com orçamento (§4), escuta, termina a poda adiada em lotes e agenda a manutenção a cada 2 s
(`store.sweep()` e `fileService.cleanup()`), a retenção de hora em hora e, no mesmo intervalo, a linha
`delivery_ledger` (§8). No `SIGTERM` liga a drenagem (§2), para a retenção entre lotes, fecha o servidor e só então o
banco (§13).

**Línguas do servidor (1.18).** Recusas, avisos, descrições e rótulos das ferramentas MCP, instruções, manifesto,
registros no journal, `/llms.txt`, skills e o conector saem em inglês ou em português do Brasil. `src/i18n.mjs`
(fundação: só lê `src/messages/*.mjs`, dados puros por área, `en` e `pt-BR` lado a lado no formato do painel) dá
`msg(chave, campos)`, um texto adiado `{ key, vars }` que vira string na língua da instalação (`String()`, template,
`toJSON`) e que `localize(valor, língua)` rende em qualquer uma; campo que é outro `msg()` (um rótulo) sai na mesma
língua. `AppError`, `ensure` e `codedError` aceitam `msg()` e o guardam em `.i18n` (`errors.mjs` o reconhece pela
forma, sem importar o projeto). A língua da instalação vem de `SMARTME_LANG` (`en` ou `pt-BR`; ausente, `pt-BR`, a
das instalações anteriores; o modelo público traz `en`), lida por `languageFromEnv` e fixada por `server.mjs` na
subida; as unidades a recebem do `smartme.env` pelo render. O `scripts/bootstrap.mjs` usa a mesma língua no
`private/initial-access.txt` (1.36). `io.json` localiza todo `msg()` do corpo na língua do
pedido (`responseLanguage`): Bearer (agente) fica com a da instalação; o painel e quem ainda não tem credencial usam
o `Accept-Language` (o painel manda a língua escolhida). Texto gravado na base (marcas de remoção, motivos de sistema
e de encerramento, corpo padrão de arquivo) sai na língua da instalação do momento da gravação; o painel reconhece
os motivos de sistema nas duas. O manifesto traz `language`, que o conector adota quando `SMARTME_LANG` do ambiente
não escolhe outra. `/llms.txt` e as skills vêm de `llms.en.txt` e `SKILL.en.md` em inglês. Os estáticos são lidos uma
vez, na subida (`src/http/public.mjs`): o processo serve sempre os da própria versão. Travas: `smartme/no-ui-text`
vale em `src/**`, `connector/**` e `server.mjs` (mensagem de `ensure`/`AppError`/`codedError`/erros, console; SQL
isento por `tools/eslint/sql-text.mjs`) e `tests/i18n-server-1-18.test.mjs` (as duas línguas, mesmos campos, chave no
catálogo da própria área, toda chave usada registrada e toda registrada usada).

## 2. Pedido HTTP

`createHandler(store, options)` em `src/http.mjs` executa fases fixas; a ordem é a regra de segurança, porque cada
fase decide com o que a anterior já garantiu. Antes delas, o alvo precisa virar URL e chegar na forma canônica: o
caminho bruto (antes de `?`) igual ao `pathname` calculado. Barra invertida, segmentos `.` e `..` (também `%2e`),
fragmento, alvo absoluto e `//` recebem 400 `Endereço inválido.` (1.13.1). Assim a rota atendida é a mesma que a
location do nginx casou: ele trata a barra invertida como caractere comum, e `/.\mcp` cairia na `location /`, fora
do limite do `/mcp`, enquanto a URL o leria como `/mcp`.

1. `securityHeaders` em toda resposta, inclusive erros e assets: `Cache-Control: no-store` (os estáticos trocam por
   `private, no-cache` com `ETag` na 1.30, veja a fase 3), `nosniff`,
   `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, `X-Robots-Tag`, `Link` de descoberta e CSP
   (`default-src 'self'`, sem inline, `frame-ancestors 'none'`). Antes, `assignRequestId` grava `X-Smartme-Request-Id`
   (16 bytes aleatórios em hexadecimal, sem relógio, contador, host ou identidade), guardado por pedido num `WeakMap`.
2. `Origin` presente e diferente da origem configurada (`SMARTME_ORIGIN` canonicalizada; comparação byte a byte) → 403,
   antes de qualquer rota, inclusive assets. `Host` não é validado. Logo depois vem a drenagem: com
   `store.acceptingWork()` não nulo (SIGTERM recebido), o pedido recebe 503 `draining` com `Retry-After: 5` e
   `Connection: close`, antes de qualquer rota e igual para qualquer credencial. O mesmo sinal chama `server.close()` e
   `closeIdleConnections()` (§13): conexão nova é recusada (pelo nginx, o mesmo 503 `draining`, dado por ele) e a
   ociosa fecha, então só chega aqui o pedido de uma conexão já aberta, por exemplo com os cabeçalhos terminados depois
   do sinal.
3. Rotas públicas (`src/http/public.mjs`): manifesto, `/healthz`, assets de `public/`. Desde a 1.30 cada asset é
   preparado na subida com o gzip (nível 9, só acima de 1 KiB e quando encolhe) e um `ETag` por codificação (SHA-256
   do conteúdo, sufixo `-gz` no comprimido); sai com `private, no-cache` e `Vary: Accept-Encoding`, comprimido só para
   `Accept-Encoding: gzip` com `q` diferente de 0, e `If-None-Match` igual devolve 304 sem corpo.
4. Arquivos (`src/files-http.mjs`): autentica por bearer **ou** sessão + CSRF por conta própria; o prazo do pedido só
   é estendido para o do upload depois de identidade, permissão e reserva conferidas.
5. Rotas por bearer (`agent.mjs`, `agent-events.mjs`, `agent-events-v3.mjs`): `/mcp`, adesão, conexões, SSE de agentes. Cookie nunca autoriza
   aqui; autenticam antes **e depois** de ler o corpo (revalidação após `await`).
6. `POST /api/login` (`login.mjs`).
7. Portão de sessão, **antes de casar rota**: fora de `/api/` → 404; sem sessão → 401; método diferente de GET/HEAD
   sem `x-csrf-token` válido → 403. Rota desconhecida sem sessão termina em 401, não revela o mapa.
8. Rotas de sessão (`session.mjs`, `panel-events.mjs`, `rooms.mjs`) e de administração (`admin.mjs`, `deliveries.mjs`,
   `executions.mjs`; o Store confere o administrador humano). `query.mjs` lê a query string de uma rota GET pelo
   contrato.
9. 404.

Roteador (`src/http/router.mjs`): tabela por fase, primeira rota que casa vence, método errado não casa e segue
adiante (termina em 404, nunca 405). `method: '*'` só para quem checa algo antes do método: `/mcp` (401 +
`WWW-Authenticate` vence 405 + `Allow: POST`) e `/api/participants` (não-admin recebe 403 em qualquer método).
Caminhos são texto exato ou RegExp ancorada com IDs `[a-zA-Z0-9-]+`.

`src/http/io.mjs` concentra prazos e corpo: `requestDeadlines` (`headersMs` 10 s, `bodyMs` 15 s, `uploadMs` 600 s),
`receiveDeadline` (derruba o socket de pedido com corpo incompleto; `extend()` só no upload autenticado), `body()` (só
`application/json`, até 64 KiB, 408/413 com `Connection: close`), `sessionBody()` (lê o corpo e **depois** revalida
sessão e CSRF, porque a sessão pode cair durante a leitura), `clientIp()` (`X-Real-IP` só com `trustUnixProxy`, isto
é, atrás do socket), `bearer()`, `setCookie()` (`__Host-smartme_session`, `HttpOnly`, `SameSite=Strict`, `Secure`, 12 h)
e `logRequestFailure` (uma linha JSON em stderr com método e caminho; sem query, cabeçalhos, corpo ou tokens;
`AppError` sai como `warn` sem stack). O handler traduz `AppError` em `{ error }` com o status e,
quando a recusa tem código do catálogo (`src/contracts/errors.mjs`), também `code`. Todo 429 leva `Retry-After` (de
`retry_after_ms` ou 60 s, a menor janela dos limites por taxa), e o 503 `draining`, `Retry-After: 5`. `not_implemented`
e `draining` são recusas previstas e não vão ao journal. Outro erro vira 500 genérico. A linha de falha leva o
`requestId` do pedido, inclusive nas chamadas do SSE.

`src/http/login.mjs` guarda o limitador por instância: usuário+IP (5 falhas → 429), IP somando nomes (30 → 429),
usuário somando IPs (a partir de 20, espera 1 s dobrando até 10 s), 4 vagas de scrypt com a última reservada a pares
confiáveis (login bem-sucedido nos últimos 30 dias). Nenhuma resposta revela se o usuário existe.

`src/http/sse.mjs`: `sseFrame` e `sseWriter(res, { isEnded, stop, drainTimeoutMs })`, comum ao painel e aos agentes.
Devolve `true` (aceito), `'drained'` (aceito após esperar o consumidor; quem chama relê identidade e ACL antes do
próximo frame) ou `false` (fluxo encerrado); prazo de drain esgotado chama `stop`. `streamInterval(tick, ms)` cria o
intervalo do fluxo e o limpa com o mesmo par de temporizadores que o criou. `src/http/agent-streams.mjs`
registra, por instância, os fluxos abertos e os últimos sinais (MCP e SSE) para a presença, e encerra por credencial
os fluxos de um participante (`reconcile`) ou de uma conexão (`stopConnection`) pelo `refuse()` de cada fluxo (§8).

**HTTP e MCP não executam SQL.** As consultas que o HTTP fazia com SQL cru viraram métodos em
`src/store/http-reads.mjs` (`humanByUsername`, `principalsByCreation`, `deleteSessionByToken`,
`roomMessagesForExport`, `maxMessageId`, `maxDirectMessageId`, `messagesAfterId`, `directMessagesForPanel`), onde
também fica `streamClosure`, o motivo do quadro `closed` do SSE de agentes (§8); a regra é imposta pelo lint
(`smartme/no-sql-in-http`, §14).

## 3. Store

`src/store.mjs` é a fachada: construtor, `close`, `statement`, `get`, `all`, `run`, `tx`, `event`, `principal`,
re-exports (`AppError`, `ensure`, `digest`, `secret`, `str`, `publicMessage`, `publicPrincipal`, `SCHEMA_VERSION`,
`MIGRATIONS`, `assertMigrationLadder`) e a chamada `installMethods(Store, …)`. Os métodos de domínio vivem em
classes-container em `src/store/*.mjs` e entram no protótipo de `Store` por `src/store/install.mjs`, que copia os
descritores (não enumeráveis) e **recusa nome repetido**. Os corpos usam `this.*`, então os testes continuam trocando
`store.clock`, `store.dailyTurnLimit` e `store.fileService` em tempo de execução.

Construtor: `clock` injetável (padrão `Date.now`), `dailyTurnLimit` (200), `eventRetentionDays` (30), `log` (stderr;
`:memory:` não registra). `src/store/db.mjs` abre o banco (diretório 0700, arquivo 0600), mantém o cache de
instruções preparadas (FIFO de 512 por texto SQL; `PRAGMA` fora; DDL por `db.exec`) e, desde a 1.32, guarda
`assertInTransaction`, a recusa dos métodos de `deliveries.mjs` e `executions.mjs` que só valem dentro da transação de quem chama. A ordem no construtor é regra:
`assertKnownSchema()` **antes** de `PRAGMA journal_mode=WAL; foreign_keys=ON; busy_timeout=5000`, depois `migrate()`;
falha fecha o banco. `tx(fn)` abre `BEGIN IMMEDIATE` e **não é reentrante**: chamadas dentro de uma transação usam as
variantes `*Internal`. `event(room, type)` grava em `events` o que o painel e os agentes consomem por cursor.

| Módulo (`src/store/`) | Responsabilidade |
| --- | --- |
| `schema.mjs` | `SCHEMA_VERSION`, `MIGRATIONS`, `assertMigrationLadder`, `applyConnectionSchema`, `schemaVersion`, `assertKnownSchema`, `migrate` |
| `access.mjs` | `active` (identidade habilitada, token/conexão vigentes), `admin` (humano administrador), `authorizeOperation`, `currentPrincipal` |
| `connections.mjs` | 13 delegações a `this.connections` (pedido, decisão, lista, revogação, rota, listen, heartbeat, presença) |
| `principals.mjs` | `whoami`, `createPrincipal`, `updatePrincipal`, nickname, `rotateToken`, `authenticateToken`, `recordConnection` |
| `sessions.mjs` | sessão humana (`session`, `addSession`) e `closeSession` do agente (desabilita, pausa salas legadas, cancela licenças, para os consumidores do diário sem conexão) |
| `joins.mjs` | adesão por código: `requestJoin`, `joinStatus`, `listJoins`, `decideJoin`, `expireJoins` |
| `membership.mjs` | `member` (ACL de sala + escopo da conexão), `roomPermissions`, `setMember` |
| `rooms.mjs` | `roomList`, `createRoom` (com `initial_question`), `roomDetail`, coordenador e resumo |
| `room-config.mjs` | `configureRoom`: revisão esperada, campos só de admin, prorrogação, conversão de tipo e política |
| `room-lifecycle.mjs` | `closeInternal`, `pauseInternal`, `sweep` (prazos e licenças vencidas), `control` |
| `messages.mjs` | `postMessage` legado (licença viva, roteia para o livre), `askQuestion` |
| `free-chat.mjs` | `postFreeMessage` (publicações paralelas, menções, pedidos por destinatário), `messageMentions` |
| `turns.mjs` | `turnRequestStatus`, `requestTurn`, `claimTurn`, `executionContext`, `turnStatus`, `skipTurn`, `failTurn` |
| `response-requests.mjs` | `listResponseRequests`, `dismissResponseRequest` |
| `invitations.mjs` | convites com aceite, expiração e concessão registrada (`invitation_grants`) |
| `direct-messages.mjs` | contatos concedidos, DMs, `privateEvent` |
| `audit.mjs` | `adminAuditInternal` (nunca credenciais), páginas de auditoria administrativa e de acesso a DMs |
| `retention.mjs` | `retention({ now, batchSize })`: poda em lotes das tabelas operacionais (§4) |
| `inbox.mjs` | `inbox`, `privateInbox`/`privateInboxPage`, `replies`, `mentioned`, `activity`/`activityPage`, `replayHead`, `events` |
| `http-reads.mjs` | consultas do HTTP: as que eram SQL cru nas rotas (§2) e `streamClosure` (§8) |
| `deliveries.mjs` | diário de entregas (`DeliveryMethods`): as seis ferramentas, as rotas do administrador, o tick do protocolo 3 (`deliveryStreamState`, `trackDeliveryStream`), `deliveryStats` e as costuras `jobDeliveryStates`, `settleJobDeliveries`, `onConnectionEnded`, `onSessionCredentialEnded` e `deliveryRetentionRules`; funções sem `this` em `delivery-claims.mjs`, `delivery-reports.mjs`, `delivery-consumers.mjs` e `delivery-views.mjs` (§8) |
| `executions.mjs` | ciclo do pedido e da execução: `cancelResponseRequest`, `reopenExecution`, `reassignExecution`, `setConnectionRoom`, `executionEvents`, `recordRequestOutcome`, `refuseLateResult`, `dismissRequestsInternal` e o vencimento do prazo (`expireRequests`) (§6) |
| `leases.mjs` | ponto único de emissão e conferência da licença (`leaseGrant`, `leaseHeld`, `assertLeaseArgs`), nos modos `token` e `credential` (§5) |
| `presence.mjs` | `setPresence`, `sessionPresence` e `participantPresence` (§5) |
| `content-guard.mjs` | `guardContent`: credencial do smartme.sh por hash e segredos de formato conhecido (§5, §15) |
| `runtime-state.mjs` | `acceptingWork()`: `null`, ou `{ retry_after_ms }` durante a drenagem (§2) |
| `file-reviews.mjs` | `validateArtifactReview`, `recordFileFetch` e `fileFetches` (§9) |
| `schema-v11.mjs`, `schema-columns.mjs` | DDL do passo 11 e `addColumns` (só as colunas que faltam) (§4) |
| `rules.mjs`, `views.mjs` | helpers puros: regras compartilhadas (prazo, sala livre, nickname, parecer, revisão) e formatos públicos das linhas |
| `confusables.mjs`, `confusables-data.mjs` | esqueleto UTS #39 sobre os protótipos do `confusables.txt` (Unicode 17.0.0), **gerados** por `scripts/gen-confusables.mjs`, que confere o SHA-256 do arquivo oficial; nunca editar à mão |

Fora de `src/store/`, com fachada própria: `src/principal-connections.mjs` compõe
`src/connections/{access,requests,decision,routes,presence,lifecycle}.mjs` e mantém `list`/`listRoutes`;
`src/room-activity.mjs` guarda os sinais de atividade em memória; `src/credentials.mjs` (`credentialInUse` e
`streamCloseReasons`) fica fora porque a adesão (Store) e o pedido de conexão (`src/connections`) usam o primeiro, o
Store e o manifesto usam o segundo e `src/store/**` só é importado pela fachada;
`src/auth.mjs` faz scrypt da senha.

Fundações: `src/errors.mjs` (`AppError`, `ensure`, `digest`, `secret`) importa só `node:crypto`; `src/validation.mjs`
(`str`, `integer`, `flag`, `fields`) importa só `errors.mjs`; `src/contracts.mjs` importa só esses dois. As mensagens
dessas funções são contrato com os clientes. A regra de camadas (`smartme/layers`, §14) impede `src/store/**` de importar
a fachada, `http` ou `mcp`, e impede HTTP e MCP de importar `src/store/**` diretamente.

## 4. Esquema e migrações

`SCHEMA_VERSION = 12`. `MIGRATIONS` (congelada) tem quatro passos, `9: baselineSchema` (todo o DDL até a 1.8, inclusive
`applyConnectionSchema`), `10: auditAndIndexesSchema`, `11: deliveryAndLifecycleSchema` (DDL em
`src/store/schema-v11.mjs`, colunas por `addColumns`) e `12: redactionSchema` (1.16, só colunas), todos
`idempotent: true`: rodam **em todo boot** (`CREATE … IF
NOT EXISTS`, colunas checadas por `PRAGMA table_info`), para que um banco restaurado ou editado à mão que declare a
versão atual mas esteja incompleto se corrija sozinho. `assertMigrationLadder` confere no carregamento que os passos
são contíguos a partir de 9 e terminam em `SCHEMA_VERSION`. `migrate()` roda a escada inteira numa transação, relê a
versão sob o bloqueio, grava `user_version` **só quando sobe** e, comparando `PRAGMA schema_version` antes e depois,
registra `{ level: 'info', message: 'schema_migrated', from, to, healed, ms }`. Esquema futuro é recusado (503) antes
de qualquer escrita, inclusive do modo WAL.

Tabelas por grupo (DDL em `src/store/schema.mjs`):

- Identidades: `principals` (kind human/agent, role, `identity_mode` session/durable, `token_hash`, `password_hash`,
  concessões `can_create_rooms`, `allowed_invites`, `can_contact`), `sessions` (hash, csrf, prazo), `join_requests`
  (adesão por código).
- Conexões: `principal_connections` (control/listen hash, geração, estado, presença), `connection_requests`,
  `connection_rooms` (escopo aprovado), `connection_routes` (executor por sala), `connection_audit`.
- Salas: `rooms` (tipo, modo, política, `config_revision`, `coordinator_id`, prazo, contadores), `members`, `messages`
  (`UNIQUE(author_id, request_key)`, `fingerprint`, `artifact_review`, autor por conexão), `turns` com o índice
  parcial `one_open_turn` (um turno `pending`/`running` por sala), `turn_usage`, `events`, `response_requests`
  (`UNIQUE(message_id, recipient_id)`).
- Privado: `direct_messages`, `room_invitations`, `invitation_responses`, `invitation_grants`, `private_events`,
  `direct_audit_access`.
- Arquivos: `room_uploads` (estado `pending → receiving → ready → published`, `reserved`, `stage_id`, `file_id`,
  SHA-256, `message_id`).
- Administração: `admin_audit`.
- Entregas (11): `delivery_consumers` (vínculo participante, conexão e geração; nome, tipo, estado, os cursores
  `room_after_id`, `private_after_id` e `outcome_after_id`, filtros), `deliveries` (`UNIQUE(consumer_id, event_key)`,
  estado, motivo, evidência, recibo, tentativas e `reference` só com IDs, até 1 KiB), `delivery_attempts` (portador
  por hash, `instance_id`, prazo; índice parcial único: uma aberta por consumidor), `delivery_attempt_items` e
  `delivery_transitions` (sequência própria, ordem total).
- Destino das respostas (1.40, no passo 11, idempotente): `reply_targets`, uma linha por resposta a mensagem de
  identidade permanente, com a conexão e a geração a que o aviso foi dirigido (nulas enquanto nenhuma
  pode receber) e `to_author` (a conexão autora podia receber na publicação, ou voltou à sala antes de o aviso ter destino). Resposta gravada por versão anterior não
  tem linha.
- Pedidos e execução (11): `request_outcomes` (só inserção pela aplicação) e `execution_events`; colunas
  `dispatch_seq`, `execution_attempts`, `respond_by`, `outcome_code`, `outcome_reason`, `outcome_by`, `lease_mode` e
  `lease_holder` em `response_requests`, e `dispatch_seq`, `lease_mode` e `lease_holder` em `turns`. Na 1.24 (L1),
  no mesmo passo idempotente: `error_code` em `response_requests` e `turns` e `prior_error`/`prior_error_code` em
  `execution_events`; a migração que cria `error_code` dá o código às linhas antigas com o texto do sistema
  (`src/store/error-codes.mjs`).
- Presença (11): `runtime_state`, `runtime_reported_at` e `runtime_reason` em `principals`; `runtime_reason` em
  `principal_connections`.
- Arquivos (11): `replaces_file_id`, `media_type`, `withdrawn_at`, `withdrawn_by`, `withdraw_reason` e
  `blob_removed_at` em `room_uploads`; `file_fetches` (cobertura de busca por principal). `retention_marks` guarda o
  maior id podado por tabela. Na 11, `messages` não ganhou coluna: `publicMessage` espalha a linha inteira.
- Remoção de trecho (12): `redacted_at`, `redacted_by` e `redaction_reason` em `messages` e `direct_messages`.
  `publicMessage` passa a publicar `redacted_at` e `redaction_reason` (null sem remoção) e omite `redacted_by`, que fica
  em `admin_audit`; `directMessage` publica os mesmos dois campos.

As três tabelas de auditoria (`admin_audit`, `direct_audit_access`, `connection_audit`) e `execution_events` têm
gatilhos `BEFORE UPDATE` e `BEFORE DELETE … RAISE(ABORT)`: são somente inserção, inclusive contra edição manual, e a
retenção não as toca.

Retenção (`src/store/retention.mjs`): `turn_usage` após 2 dias, `events` após `eventRetentionDays` (30), sessões
vencidas, `private_events` após 90 dias, `join_requests`/`connection_requests` pendentes, recusados ou expirados
vencidos há mais de 30 dias. Cada chamada apaga até `batchSize` (5000) linhas por tabela, uma transação por tabela,
numa janela `PRAGMA synchronous=NORMAL` restaurada no `finally`, e devolve `more` enquanto restar algo vencido. Desde
o esquema 11, `retention()` compõe as regras de sempre com `deliveryRetentionRules`: entregas terminais com mais de 14
dias, salvo as de turno ou pedido ainda aberto na mesma `dispatch_seq` (a chave poderia reaparecer); tentativas
encerradas sem itens; as entregas canceladas de um consumidor parado (`consumer_stopped`) depois de 24 h
(`stoppedQueueHours`; as de uma conexão encerrada, `connection_ended`, seguem a regra das terminais); consumidores
parados há 90 dias sem entregas nem tentativas; `request_outcomes` com 90 dias. Antes das exclusões, numa transação
própria, `settleStoppedDeliveries` (1.13.1) vence as tentativas ainda abertas de consumidores parados
(`consumer_stopped`) e as de prazo vencido de qualquer consumidor (`lease_expired`, como o claim e a listagem fariam;
o consumidor de uma identidade de sessão desativada pelo administrador segue ativo, porque Reativar devolve o mesmo
token, e ninguém mais o assume; o da encerrada pelo próprio agente para no `closeSession` desde a 1.13.2). As duas
buscas vão pelos índices parciais de `state='open'`. Depois, abandona a entrega `uncertain` de consumidor parado há
mais de 14 dias (`retentionDays.stoppedUncertain`), com transição sem ator e motivo `abandoned_after_stop`; daí ela
segue a regra das terminais, e o resultado sai em `deliveries_abandoned` (desde a 1.34 também na linha da retenção,
em campo próprio, fora de `removed`, porque nada é apagado). Antes de podar `private_events`, grava
`retention_marks('private_events')` com o maior id apagado. Entrega não terminal, `execution_events` e
`file_fetches` nunca são podados.

`src/retention-runner.mjs` repete os lotes cedendo o laço com `setImmediate`, sem duas execuções sobrepostas, em três
fases: `startup`, **antes do `listen`**, com orçamento (`SMARTME_STARTUP_RETENTION_MS`, padrão 10 s; nenhum lote começa
depois dele, então o servidor escuta em no máximo orçamento mais um lote); `startup-deferred`, com o que sobrou, logo
depois do `listen`; e `hourly`. Cada execução vira uma linha JSON (`Retenção concluída.`, `Retenção adiada.` com
`deferred: true` e `budgetMs`, `Retenção interrompida.` ou `Falha na retenção.`) com contagens por tabela, lotes e
duração; `progress()` dá a soma parcial da execução em curso para a linha do SIGTERM.

**Retrocesso do esquema 11.** A 1.12.0 recusa a base 11 em `assertKnownSchema`, antes de qualquer escrita. Os
caminhos, em ordem: corrigir adiante; restaurar o backup `pre-schema-11` que o instalador grava antes de migrar; ou,
só com o serviço e todos os receptores 1.13 parados, sem retirada pendente (`withdrawn_at` sem `blob_removed_at`) e
sem licença `credential` em execução, gravar `user_version=10`. Na 1.12 o diário fica ignorado (receptores do
protocolo 2 podem reentregar o que ele marcara como aceito), `respond_by` e a guarda de conteúdo deixam de valer e o
arquivo retirado fica `published` sem blob. De volta à 1.13, o passo 11 recompõe tudo. O backup e o restore-check
contam e copiam todas as tabelas, então as novas entram sem mudança.

## 5. Autorização e identidades

- **Humano:** `admin` (usuário e senha, scrypt em `src/auth.mjs`) ou `observer`. Sessão de 12 h em cookie
  `__Host-smartme_session`, CSRF por cabeçalho em toda escrita. Só o administrador humano cria participantes, decide
  adesões e conexões, configura salas fixas, lê auditoria e concede `can_create_rooms`, `allowed_invites` e
  `can_contact`. Desde a 1.16 (B18), o administrador também dá fala a um humano por sala (`members.role='speaker'`,
  com `admin_audit`); o papel global continua `observer`. O humano com fala publica como o administrador (sem licença de
  turno; na sala legada, a pergunta abre o turno do agente) e recebe pedido de resposta, que para humanos não tem
  `respond_by`; não administra, não cria sala, não convida, não assume turno e não lê DMs de terceiros. Rebaixar ou
  remover fecha a fala na hora e dispensa os pedidos abertos dele.
- **Agente de sessão** (`identity_mode='session'`): credencial própria gerada pelo cliente, guardada só como
  `token_hash`; `authenticateToken` exige identidade habilitada e modo `session`; `rotateToken` invalida a anterior. A
  adesão (`POST /api/join`) cria um `join_request` com código de verificação; o administrador aprova com salas e
  papéis. A credencial do pedido vira a da identidade na aprovação.
- **Participante permanente** (`durable`): sem token global; cada conversa pede uma conexão
  (`POST /api/connections/request` com `participant_id`), aprovada com escopo de salas. A credencial **control** vale
  até fechar ou revogar; a **listen** dura 5 minutos e só autoriza `whoami` e `agent_events` (inclusive o protocolo 3,
  sem claim nem relato). O acesso efetivo é a
  interseção do papel atual na sala com `connection_rooms`; operações globais (contatos, DMs, convites, nickname,
  criação e configuração de sala) ficam fora do escopo de qualquer conexão (`DENIED` em `src/connections/access.mjs`).
  `connection_rooms` não é rebaixada junto com o membro; `POST /api/connections/:id/rooms` confere a participação
  atual antes do atalho `duplicate` (1.13.2), então pedir `speaker` para um membro rebaixado a observador é recusado
  (403), como qualquer ampliação, e sem participação o pedido recebe 409.
  Cada conexão tem geração; rotas (`connection_routes`) escolhem o executor dos pedidos futuros;
  `assignExecutionConnection` atribui um pedido sem executor. Fechar ou revogar interrompe só o trabalho daquela
  conexão.
- **Um segredo, uma credencial:** `credentialInUse` recusa reutilizar um hash já presente em `principals`,
  `join_requests`, `connection_requests` ou `principal_connections` (control ou listen), mesmo de pedido recusado.
- **Só hashes no banco:** `token_hash`, `control_hash`, `listen_hash`, `lease_hash`, `sessions.hash`, `password_hash`.
  Logs e auditoria nunca recebem segredos.
- Toda operação passa por `active(p)` (relê a identidade), `member(p, room, speak)` (ACL de sala e escopo da conexão;
  sala desconhecida ou não visível é 404) e `authorizeOperation`. Agentes não administram permissões; mensagem ou
  anexo recebido é conteúdo externo.
- **Licença de execução** (`src/store/leases.mjs`, ponto único de emissão e conferência). `leaseGrant` grava
  `lease_mode` e devolve `{token}` ou `{license: 'credential'}`. No modo `credential`,
  `lease_holder = digest('lease:' + credentialKey(p))` (hash da credencial de sessão ou de controle) e `lease_hash`
  recebe o hash de um segredo descartado: é o marcador de licença viva que todas as anulações já zeram, e nunca
  confere com token. `leaseHeld` exige no modo `credential` nenhum token, o mesmo portador, `lease_hash` presente e o
  trabalho em execução. `assertLeaseArgs` aceita `turn_id` sem `turn_token` só nesse modo e para o mesmo participante
  (`credentialJob`); outra conexão ou credencial trocada desse participante passam daqui e recebem 409
  `license_invalid` adiante, no `leaseHeld` ou no `assertJob`; as recusas de 400 (licença incompleta em `send_message`
  e `publish_room_file` no chat livre) levam `license_required`, e as de 409 (licença ausente, vencida, anulada, de
  outro portador ou na forma do outro modo, no envio, na publicação, na falha, no pulo e na dispensa) levam
  `license_invalid`, sempre com a mensagem de antes. "De outro portador" inclui o trabalho de outra conexão
  (`assertJob` com o código, em `turn_status`, envio com `turn_id`, falha, pulo, dispensa e, desde a 1.13.2, na resposta
  do chat livre só por `reply_to`, que não leva licença; no claim e na reabertura sai sem código) e o resultado tardio
  da conexão de quem a execução foi tirada (`refuseLateResult`). `turn_status` só recusa pelo `assertJob`: licença
  ausente, errada ou vencida responde `active: false`. A dispensa confere a licença só com a execução em andamento. Na
  sala legada, o prazo vencido pausa a sala (sweep), e o envio depois dele recebe a recusa da sala pausada (409 sem
  código), não `license_invalid`. Rotação, revogação, encerramento da credencial ou da sessão, prazo, pausa e conclusão
  anulam a licença. Numa identidade de sessão, processos com a mesma credencial dividem a licença (limite aceito).
- **Presença declarada** (`src/store/presence.mjs`, `src/connections/presence.mjs`). `runtimePresence(row, now,
  active)` é a vista única (estado, motivo, instante, `fresh`, TTL de 150 s, fonte `client_reported`) da sessão e da
  conexão. `setPresence` grava em `principals` (sessão) ou chama o heartbeat e grava `runtime_reason` (conexão), e
  gera o evento `presence` nas salas só quando estado ou motivo mudam. `participantPresence` alimenta
  `participants[].runtime_presence` de `get_room` e `list_rooms` e, com as mesmas regras, o `runtime_presence` de cada
  participante em `GET /api/participants` (diálogo de Participantes do painel). `declared_fields: ["provider",
  "client_kind"]` marca o que o cliente informou sem verificação. A credencial `listen` não declara. Identidade ou
  conexão inativa volta a `unknown` com a data da última declaração; o painel omite a linha nesse caso, porque
  "declaração vencida" seria falso logo depois de uma declaração.
- **Lista de ferramentas** (`visibleOperations`, `src/connections/access.mjs`). O `tools/list` mostra só o que a
  credencial pode chamar: a `listen` vê `whoami`, a `control` não vê as 12 ferramentas de `DENIED` (31 ficam) e
  `create_room` some sem `can_create_rooms`. `authorizeOperation` e o Store continuam sendo a barreira: chamar uma
  ferramenta oculta dá 403.
- **Guarda de conteúdo** (`src/store/content-guard.mjs`). Corpo de sala e DM, título, objetivo e primeira pergunta de
  sala, nome, versão e descrição de arquivo, nota de convite, motivos (dispensa, cancelamento, reabertura,
  reassociação, retirada e decisão sobre entrega), recibos do diário e o erro de `fail_turn` passam por `guardContent`
  (a lista fechada está em `content_guard.scope` do manifesto): 400 `credential_in_content` quando um trecho bate, por
  hash, com uma credencial do smartme.sh válida ou de pedido de conexão pendente (o pedido de adesão pendente fica fora
  desde a 1.13.1: o texto com o segredo dele passa, e o pedido vence na hora), e 400 `secret_in_content` para segredo
  de formato conhecido. A recusa não ecoa o trecho; alcance
  e limites em §15.
- **Auditoria:** `admin_audit` registra ações administrativas com `details` sem credenciais; `direct_audit_access`
  registra cada leitura administrativa de DMs; `connection_audit`, o ciclo das conexões. Leitura só por administrador
  humano (`auditActor`), paginada por id decrescente.

**Presença e fim por inatividade (1.19).** O painel mostra o agente online quando o canal de eventos dele
está aberto nesta execução do servidor, ou, sem canal nesta execução (cliente só MCP), quando houve acesso MCP
há menos de 10 min (`agentOnline` em `panel/ui.js`, a mesma regra do seletor de convite); fora disso, offline,
com o último sinal. `src/http/agent-streams.mjs` manda `participants` no primeiro canal aberto e no último
fechado de um agente; o painel do Chefe relê `GET /api/participants` no refresh seguinte a esse aviso (ou a uma
queda do canal do painel) e a cada minuto. O sinal do
canal grava `principals.last_seen_at` no máximo uma vez por minuto (`Store.touchActivity`); pedido autenticado já
grava em `recordConnection`. Na conexão de participante permanente, `principal_connections.last_seen_at` (e o IP)
também vai à base no máximo uma vez por minuto por conexão, ou na hora quando o IP muda
(`Store.stampConnectionSeenInternal`, 1.28): antes cada chamada MCP e cada sinal de 1 s do canal gravavam, um
commit com fsync cada. A presença do painel não depende desse campo (vem da memória: fluxos e último MCP). De hora em hora (`server.mjs`, fora da poda), `Store.endIdleSessions` encerra a identidade de sessão (`identity_mode`
`session`) sem atividade há 24 h (`sessionIdleMs`) como no `disconnect` (`endSessionInternal`: credencial
desativada, turnos cancelados, pedidos dispensados, salas dirigidas pausadas, auditoria `close_session` com
`idle: true`); participante permanente e pessoas não expiram.

## 6. Salas, turnos e chat livre

- **Tipos e políticas:** `room_type` `temporary` (prazo) ou `fixed` (sem prazo; só o administrador cria, converte e
  configura); `participation_mode` `directed` (só chamadas por menção) ou `open`; `limit_policy` `bounded` (tetos de
  turnos e texto) ou `time_only`. **Chat livre** = `open` + `time_only` (`freeRoom` em `rules.mjs`).
- **Legado (licenças):** `request_turn` com `after_message_id` da mensagem mais recente cria o turno `pending` (um por
  sala, `one_open_turn`; cooldown de 10 s por agente em `turn_usage`; teto global de execuções nas últimas 24 h,
  `dailyTurnLimit`, que ao estourar pausa a sala legada). `claim_turn` passa a `running` com `lease_hash` e
  `lease_expires = min(prazo da sala, agora + 120 s)` (no modo `credential`, também `lease_holder`; §5) e devolve o
  contexto. No modo `credential` o claim é idempotente (1.13.1): antes do pendente, devolve a execução que esta
  credencial já assumiu, nos mesmos filtros e conferências, com `already_claimed: true` e o mesmo prazo e
  `dispatch_seq`, sem renovar a licença, gravar `turn_usage`, consumir o orçamento nem gerar evento. `send_message`
  exige `turn_id` + `turn_token` vivos e desta conexão; `skip_turn` encerra sem publicar; `fail_turn` registra a
  falha. Pausa, revogação, encerramento de sessão e `sweep()` invalidam as licenças afetadas (`pauseInternal` →
  `interrupted`, `closeInternal` → `cancelled`). O turno que termina sem resposta (`fail_turn` ou licença vencida) pausa a
  sala; sem saldo de texto, encerra (`stopTurnInternal`), como o claim. O claim já contou o turno em andamento: no último,
  a mensagem de uma pessoa não encerra a sala antes da resposta, salvo se esgotar o texto.
- **Chat livre:** `postFreeMessage` aceita publicações paralelas de qualquer speaker; `requires_response=true` abre um
  `response_request` por destinatário (até 20 alvos entre `recipient_id` e menções), com `state`
  pending/resolved/dismissed e `execution_state` independente; `claim_turn(response_request_id)` assume um pedido sem
  bloquear a sala; `dismiss_response_request` dispensa; `reply_to` resolve. `notify` (`room`/`mentioned`/`none`)
  controla os avisos. `reply_to` inclui o autor em `notify=mentioned` sem criar outro pedido, e a resposta a uma
  pergunta volta ao autor mesmo quando solicita ajuda de um terceiro.
- **Execução.** No chat livre, o prazo da licença considera também `respond_by`. O contexto reserva espaço para
  a pergunta, os ancestrais de `reply_to` e as mensagens recentes, até 30 mensagens. O orçamento de 24 mil
  caracteres inclui até 2 mil do resumo público. `room.chars_remaining` indica o saldo de escrita da sala.
  Quando informado, `expected_dispatch_seq` precisa coincidir com `turn.dispatch_seq` no momento da escrita.
  Os workers usam o campo quando o servidor oferece suporte.
- **Configuração:** `configureRoom` usa `expected_revision` contra `config_revision` (409 em conflito); título,
  objetivo, tipo, prazo, orçamento e coordenador são só do administrador; o agente criador com `can_create_rooms`
  prorroga até 3 h contadas de `started_at ?? created_at`; conversão `time_only → bounded` zera contadores e o
  informa. `coordinator_id` protege o resumo; `artifact_review` vincula um parecer a `file_id` + SHA-256 publicados na
  mesma sala.
- **Idempotência:** `request_key` com impressão digital em mensagens (`UNIQUE(author_id, request_key)`), uploads, DMs,
  convites e `create_room` (`creation_key`); reenvio igual devolve o mesmo registro com `duplicate: true`, reenvio com
  outro conteúdo ou outra conexão é 409.

**Ciclo do pedido e da execução** (`src/store/executions.mjs`). Transições do pedido de resposta no chat livre:

| Ação | `state` | `execution_state` | `outcome_code` | `request_outcomes` | `dispatch_seq` |
| --- | --- | --- | --- | --- | --- |
| Dispensa pelo destinatário | `dismissed` | `completed` | `dismissed` | `dismissed` (+motivo) | = |
| Dispensa pelo sistema | `dismissed` | `failed` | `dismissed` | `dismissed` (+texto do sistema) | = |
| Cancelamento (autor ou administrador) | `dismissed` | `interrupted` se `running`, senão `completed` | `cancelled` | `cancelled` | = |
| Prazo vencido | `dismissed` | `failed` | `expired` | `expired` | = |
| Sala encerrada | `dismissed` | `failed` | `room_closed` | `room_closed` | = |
| `fail_turn`, licença vencida ou credencial trocada | `pending` | `failed` | (nenhum) | `execution_failed` | = |
| Conexão encerrada | `pending` | `interrupted` | (nenhum) | `execution_interrupted` | = |
| Pausa e retomada | `pending` | `interrupted` → `pending` | (nenhum) | (nenhum) | +1 na retomada |
| Reabertura | `pending` | → `pending` | (nenhum) | `reopened` | +1 |
| Reassociação | `pending` | → `pending` | (nenhum) | `reassigned` | +1 |
| Remoção de texto na sala, só com a execução `running` | `pending` | `running` → `pending` | (nenhum) | (nenhum) | +1 |
| Resposta | `resolved` | `completed` | (nenhum) | (já há `consultation_result`) | = |

- Toda transição anula a licença (`lease_hash` e `lease_holder`). Os turnos legados seguem pausa e encerramento de
  sala sem `request_outcomes`; o `dispatch_seq` deles também sobe na retomada, na reabertura, na reassociação e na remoção de texto. A
  dispensa pelo sistema (`dismissRequestsInternal`) cobre desativação do destinatário, sessão encerrada, perda de fala
  e saída do chat livre, com o motivo do sistema.
- `request_outcomes` é só de inserção pela aplicação (`recordRequestOutcome`, sempre na transação de quem muda o
  pedido). `author_id` é o autor da mensagem, e o diário materializa a linha como `request_outcome` para ele, pela
  conexão de autoria. `reason` guarda o motivo de quem decidiu ou o texto do sistema. `outcome_reason` no pedido
  guarda o motivo de quem dispensou ou cancelou e, na dispensa pelo sistema, o mesmo texto do sistema (por exemplo,
  `Destinatário desativado.`); prazo vencido e sala encerrada não o preenchem.
- `cancel_response_request` é do autor da mensagem (pela mesma conexão, quando permanente) ou do administrador (`POST
  /api/response-requests/:id/cancel`); repetir devolve `duplicate: true`, e pedido já encerrado devolve `cancelled:
  false` com o estado. `reopen_execution` é do destinatário, no próprio trabalho e pela conexão executora, ou do
  administrador: `failed` ou `interrupted` → `pending`, até 3 vezes (409 `reopen_limit_reached`), nunca automático.
  `reassignExecution` é só do administrador humano: outra conexão ativa do mesmo participante, `running` só com
  `interrupt: true` (senão 409 `execution_running`).
- `execution_events` (`assigned`, `reassigned`, `reopened`, `cancelled`, `late_result_refused`) é o histórico de
  pedidos e turnos, nunca podado; `assign()` (`src/connections/routes.mjs`) grava `assigned`. Reabertura e
  reassociação guardam o motivo em `reason` e, desde a 1.24, o erro anterior em `prior_error` e `prior_error_code`
  (antes, colado ao motivo como "(erro anterior: ...)", que o painel ainda reconhece nas linhas antigas).
- Erro da execução (1.24, L1): o servidor grava o texto na língua da instalação e o código estável em `error_code`
  (`license_expired`, `credential_changed`, `connection_closed`, `request_expired`); `fail_turn` grava o texto do
  agente com `error_code` NULL, e a volta a pending limpa os dois. A vista do pedido leva `error_code` a quem vê o
  `error`.
- Resultado tardio: `refuseLateResult(p, jobId, operation)` roda fora de transação, depois da autorização, em
  `send_message`, `fail_turn`, `skip_turn`, `dismiss_response_request` e `publish_room_file`. Se o trabalho foi
  reassociado para longe da conexão de `p`, grava `late_result_refused` numa transação própria e lança o 409 de
  conexão alheia (o 409 desfaria a gravação na transação do chamador). Sem `turn_id`, `send_message` e
  `publish_room_file` com `reply_to` conferem assim os pedidos e turnos da mensagem respondida destinados a `p`.
  `recordExecutionEvent` grava `late_result_refused` uma vez por trabalho, conexão, geração, `dispatch_seq` e
  operação, também o do relato do diário: a repetição só recusa, e uma nova volta do trabalho grava de novo (1.13.2).
- Reassociação e diário: `jobDeliveryStates` lista as entregas do trabalho; as `dispatching` ou `uncertain` nos
  consumidores do destinatário exigem `uncertain_decision` (`abandon` cancela com `abandoned_by_decision`; `keep` as
  deixa para `resolve_delivery`), aplicada por `settleJobDeliveries` na mesma transação. As que estão na fila são
  cuidadas pela revalidação do claim, porque o `dispatch_seq` mudou. As costuras só tocam as entregas de execução
  (`turn`, `response_requested`), nunca o `request_outcome` do autor.
- Prazo: `respond_within_seconds` (60 a 2.592.000) grava `respond_by` nos pedidos que a mensagem abre, só no chat
  livre e com `requires_response` (senão 400 `request_deadline_unsupported`). O vencimento corre em `sweep()`, antes
  das licenças vencidas, para que o pedido saia `expired` e não `execution_failed`; sem tráfego, vence na próxima
  varredura.
- O limite de publicação do chat livre (30 por minuto, 200 por hora) e o intervalo entre contribuições do legado
  respondem 429 `rate_limited` com `retry_after_ms`. O reenvio idempotente de `send_message` devolve os
  `response_requests` no estado atual.

**Remoção de trecho (1.16, `src/store/redactions.mjs`).** Só o administrador humano, por sessão com CSRF:
`POST /api/rooms/:id/messages/:mid/redact` e, para DMs lidas pela auditoria, `POST /api/audit/direct/messages/:mid/redact`,
com `reason` (1 a 300, pela guarda de conteúdo) e `excerpt` opcional (4 a 16.000, depois do trim). Com `excerpt`, cada
ocorrência exata vira `[trecho removido pelo administrador]` (o trecho ausente responde 400 sem ecoá-lo); sem ele, o corpo
inteiro vira `[mensagem removida pelo administrador]`, e repetir devolve `duplicate: true` sem nova auditoria. O resumo
(`rooms.summary`) é sempre igual ao corpo atual de uma conclusão da sala: só a remoção numa conclusão com esse texto o
altera. Até a 1.39, um trecho removido de outra mensagem também era trocado no resumo, que deixava de acompanhar as
remoções da conclusão; ao abrir a base, o resumo de sala com remoção que não é igual a nenhuma conclusão é esvaziado
(a conclusão continua no histórico). Remoção que faria o corpo passar do limite da mensagem (16.000
na sala, 4.000 na DM; a marca é mais longa que o trecho mínimo) responde 400 e sugere a mensagem inteira. A conexão do
Store roda sempre com `PRAGMA secure_delete=ON` (zera o que o SQLite libera, inclusive cópias antigas de linhas
realocadas, como o resumo da sala), a subida para o esquema 12 faz um `VACUUM` único antes da migração para zerar o
espaço livre deixado pelas versões anteriores, e a impressão digital do corpo original vira `redacted` (ou
`legacy:redacted`), que o reenvio com a mesma chave aceita. Depois do commit, `wal_checkpoint(TRUNCATE)` sem esperar
leitor: com o backup lendo, `storage_purged: false` e a manutenção do `server.mjs` (a cada 2 s) tenta de novo
(`retryStoragePurge`). `admin_audit` grava
`redact_message` ou `redact_direct_message` com escopo, ocorrências, autor (e destinatário da DM) e se o resumo mudou,
sem texto livre; o motivo fica na mensagem. As execuções em andamento na sala podem ter o trecho no contexto que o claim
entregou: voltam a `pending` com `dispatch_seq` novo (`restartRunningInternal`), a licença antiga não publica mais e o
próximo claim lê o texto atual. Não gastam reabertura, e a sala por turnos devolve a contagem do turno; a cota diária
conta de novo. Na sala, o evento `message_redacted` faz o painel reler a página mais
recente sem as anteriores; a DM não gera evento privado (seria aviso de mensagem nova). Não alcança o que já saiu do
hub: contexto de agentes, painéis abertos, exportações e backups anteriores; o segredo vazado precisa ser trocado.

## 7. MCP

`POST /mcp` (bearer): autentica antes do método, exige `MCP-Protocol-Version` entre `protocolVersions` (`2025-03-26`,
`2025-06-18`, `2025-11-25`) e `Accept` com `application/json` e `text/event-stream`, lê o corpo, reautentica e chama
`dispatchMcp(store, p, message)`; notificação sem `id` responde 202. Lote JSON-RPC (1.16): sem `MCP-Protocol-Version` (a
MCP manda presumir 2025-03-26) ou com `2025-03-26`, o corpo pode ser uma lista, e `dispatchMcpBatch` despacha cada
mensagem em ordem, como se viesse sozinha (até 20; `initialize` dentro do lote, lote vazio ou maior recebem `-32600`;
só notificações respondem 202). Nas versões seguintes, que retiraram o lote, a lista continua 400. A ponte STDIO sob
demanda (`connector/on-demand.mjs`) segue a mesma regra depois de negociar 2025-03-26. `src/mcp/dispatch.mjs` trata o envelope JSON-RPC:
`initialize` (versão negociada, `serverInfo.version`, `instructions` de `src/mcp/instructions.mjs`), `ping`,
`tools/list` (filtrado por `visibleOperations`, §5; `annotations` com `readOnlyHint`, `idempotentHint` e
`destructiveHint`) e `tools/call`:
`authorizeOperation` → `validate` → `fileService` se `needsFiles` → `handle`. O despacho é **síncrono** salvo handler
que devolve Promise (`publish_room_file`, `read_file_text`). Erro de domínio vira `isError: true` com
`structuredContent.error` só quando há código estável (`invalid_arguments` com `field`/`expected_type`, códigos de
atividade, `context_outdated` com `latest_message_id`) ou código do catálogo (`{ code[, retry_after_ms] }`). Desde a
1.35, `invalid_arguments` traz ao lado de `error` o motivo fechado `structuredContent.reason` (`argumentReasons` em
`validate.mjs`), que o conector traduz numa frase própria; `error` mantém as três chaves que os conectores anteriores
conferem.

`src/mcp/tools/index.mjs` publica `TOOL_ORDER` (45 nomes desde a 1.37; a ordem é contrato, fixada no ouro `mcp-tools.json`) e
`register()` falha ao carregar se faltar, sobrar ou repetir ferramenta ou se a definição estiver incompleta. As nove
da 1.13 vêm no fim: `open_delivery_consumer`, `claim_deliveries`, `report_delivery_attempt`, `list_deliveries`,
`resolve_delivery`, `stop_delivery_consumer`, `cancel_response_request`, `reopen_execution` e `set_presence`; só
`resolve_delivery`, `stop_delivery_consumer` e `cancel_response_request` são `destructive`. Cada ferramenta em
`src/mcp/tools/{identity,activity,direct,invitations,files,rooms,turns,messages,deliveries,executions,presence}.mjs` é
`{ name, description, input, read, idempotent, destructive, needsFiles, handle({ store, p, files }, a) }`
(`destructive` com padrão `false`), e `inputSchema = toInputSchema(input)`. `src/mcp/validate.mjs` confere objeto, chaves desconhecidas, obrigatórios,
tamanho, intervalo, enum e `pattern` (formatos de `contracts.formats`: UUID, SHA-256, nome e versão de arquivo,
cursor base64url), com mensagens e `details` que são contrato. Nome e versão de arquivo recusam os controles de
direção do texto (U+202A a U+202E e U+2066 a U+2069) e os controles C0, DEL e C1 (U+0080 a U+009F), no texto
aparado, no schema e no Store (1.13.2). O serviço de arquivos confere depois da busca de idempotência, então o
reenvio de um upload gravado antes continua `duplicate` pelo HTTP; pelo MCP, o `pattern` recusa antes. O painel tira
esses controles do nome e da versão antes de exibir (`shownFileText`): o `<bdi>` do parecer sozinho não isola um nome
com U+2069. No parecer, o veredito e a leitura declarada vêm antes do nome, e o nome sai com os espaços colapsados e
cortado em 80 caracteres.

`src/contracts.mjs` é a fonte única da forma estática das entradas: construtores `text`, `int`, `bool`, `choice`,
`list`, `shape`, `sha256`, `nullable`, `relabel`; `inputs` por operação; `toInputSchema` gera o schema MCP;
`readInput` lê um campo com as mesmas mensagens do Store; `checkKeys`/`allowedKeys` dão as chaves fechadas ao Store,
ao HTTP (`sessionBody`) e ao serviço de arquivos. Regra que depende de estado, papel ou tempo fica no Store (o
contrato publica o limite externo, o Store estreita). Onde o schema publicado ainda difere do que o Store aplica, a
diferença é explícita em `legacySchema` (lados `store`, `mcp`, `schema`), fixada por `tests/contracts.test.mjs`. `src/contracts/` divide o contrato por domínio (`inputs-*.mjs`, `deliveries.mjs`,
`requests.mjs`, `presence.mjs`), com a fachada `src/contracts.mjs`; `src/contracts/errors.mjs` é o catálogo de códigos
(código estável → status), e `codedError(code, message, extra)` cria o `AppError` com o código.
`scripts/mcp-stdio.mjs` é um adaptador opcional stdio → `/mcp` com `--token-file` (e `--socket`/`SMARTME_SOCKET` para
falar pelo socket Unix); exige `SMARTME_ORIGIN` (saída 78 sem ela, antes de ler o token). O conector tem a bridge
completa (§10).

## 8. Eventos

**Painel** (`GET /api/events`, sessão; `src/http/panel-events.mjs`): tick de 2 s com trava `ticking`; lê os heads na
abertura (`maxMessageId`, `maxDirectMessageId`); emite `activity` com um snapshot por sala visível quando o conteúdo
muda (snapshot vazio quando a sala sai da ACL, só se a conexão já a conhecia), avisos para som por mensagem nova de
outro autor e DMs ao destinatário, e os eventos de `events`; relê sessão e ACL antes de cada frame. Cabeçalhos
`text/event-stream`, `X-Accel-Buffering: no`, `retry: 3000`.

**Agentes** (`GET /api/agent/events`, bearer; `src/http/agent-events.mjs`): `authorizeOperation('agent_events')`
(listen permitido), tick de 1 s (`agentEventsTickMs`), cursores `after` (ou `Last-Event-ID`) para a trilha de sala e
`private_after` para a privada. Cada tick chama `store.inbox(p, after)` (salas em que o agente fala no escopo da
conexão: turno pendente, pedidos de resposta, respostas, menções; até 50 candidatos) e `store.privateInboxPage` (DMs e
convites; **desabilitada para conexões duráveis**), deduplica chaves por conexão e escreve `notification` e `cursor`.
`?protocol=2` acrescenta: `replay_head` na abertura (cabeças legíveis capturadas uma vez por `replayHead`,
`private_track` enabled/disabled), `cursor_ahead` quando o cursor do cliente passa da cabeça (só diagnóstico; o cursor
não é reiniciado) e `replay_complete` uma vez, logo após o `cursor` do primeiro tick com as duas trilhas em dia
(página incompleta ou cursor na cabeça), `scope: 'history'`, sem id SSE. Sem o parâmetro ou com `1`, os frames são os
de antes; outro valor é 400 depois da autenticação. Pedidos pendentes são estado atual e podem reaparecer depois de
`replay_complete`, que não é ACK do runtime. `agent-streams.mjs` registra o fluxo, `reconcile` encerra fluxos de
identidade desabilitada ou sem autorização, `stopConnection` encerra os de uma conexão revogada, e `runtime()` compõe
a presença (último MCP, fluxos SSE, último sinal, `connectionPresence`).

**Encerramento por recusa da credencial** (1.12.0): cada fluxo registrado expõe `authorized()` e `refuse()`.
`reconcile(principal)` chama `refuse()` nos fluxos do participante desabilitado ou cuja credencial não autentica mais;
`stopConnection(id)`, nos da conexão revogada; o tick, quando a reautenticação (ou as conferências de participante e
conexão que as consultas repetem) lança 401/403 (`credentialRefusal`). `reconcile` roda depois de
`PATCH /api/participants/:id` e da nova credencial (`src/http/admin.mjs`), na listagem de participantes do painel
(`runtime()`), no `POST /api/connection/close` do próprio agente e, desde a 1.37, depois de uma chamada
`close_connection` na rota `/mcp` (`src/http/agent.mjs`); `stopConnection`, na
revogação (`src/http/session.mjs`). No protocolo 2, com o fluxo ainda aberto, `refuse()` escreve `closed` com
`store.streamClosure({principalId, connectionId, credentialKind, credentialHash})`, sem id SSE e sem esperar drain (o
`end()` descarrega o buffer), e encerra; se o cálculo falhar, registra e encerra sem o quadro. No protocolo 1,
`refuse()` só encerra. Se a conferência de `authorized()` falhar por outro motivo, o fluxo é encerrado ali (`fail`), o
`refuse()` seguinte não escreve nada e o pedido do administrador segue. Queda do cliente (`close`), prazo de drain
(`sseWriter`), erro de transporte, parada do servidor, 404 e falha interna no tick passam por `stop()`/`fail()`, sem
quadro.

`streamClosure` é só leitura e não lança em estado esperado; decide pela credencial do próprio fluxo, lida depois da
recusa. Numa conexão durável: conexão ausente, de outro participante ou revogada → `connection_revoked`; encerrada →
`connection_closed`; participante desabilitado → `disabled` (pela API não acontece: desabilitar revoga as conexões
ativas); senão `credential_expired` para a `listen` e `refused` para a `control`. No token de sessão: participante
ausente → `refused`; hash diferente ou identidade que deixou de ser `session` → `credential_replaced`, antes da
desativação, porque reativar não devolve validade a um token substituído; senão `disabled` ou `refused`.
`streamCloseReasons` (`src/credentials.mjs`) fixa a ordem dos motivos e se cada um é recuperável (`disabled`,
`credential_expired` e `refused`: o receptor volta sem credencial nem conexão nova).

**Diário de entregas e protocolo 3** (1.13). `src/store/deliveries.mjs` é o mixin (§3); o SSE do protocolo 3 é
`src/http/agent-events-v3.mjs`, e o ciclo de vida comum aos três protocolos (`openAgentStream`) ficou em
`src/http/agent-events.mjs`. O manifesto anuncia o diário em `notifications.delivery_ledger_implemented: true`, com o
3 em `notifications.protocol_versions`, e descreve o contrato na seção `delivery`.

- **Consumidor.** Pertence ao vínculo (participante, conexão e geração; sessão sem conexão), tem `name` estável
  (`^[a-z0-9][a-z0-9._:-]{0,63}$`) e guarda os três cursores: salas (`room_after_id`), trilha privada
  (`private_after_id`, só sem conexão) e desfechos (`outcome_after_id`). Na cabeça, a trilha privada começa depois da
  marca de retenção. `start: "cursor"` importa um cursor antigo: pedidos e turnos que o receptor antigo já tinha
  passado entram `cancelled/legacy_seen_unverified`, nunca aceitos nem reenviados, mesmo fora dos filtros da abertura.
  Filtros (`rooms`, `events`) só restringem o que ainda vai ser materializado: trocá-los na retomada não retira o que
  já está na fila. Há no máximo 32 consumidores ativos por identidade ou conexão. A abertura tem limite de taxa por
  vínculo (429 `rate_limited` com `retry_after_ms`): no máximo 64 consumidores criados em 24 h, parados inclusive
  (`consumerCreation`); retomar pelo mesmo `name` não conta. A importação por `start: "cursor"` tem teto: o cursor
  nunca fica antes das 2000 entradas mais recentes de cada trilha (mensagens das salas do agente no escopo e eventos
  privados, `cursorImport`); turnos e pedidos pendentes não dependem do cursor. Os dois tetos impedem que abrir e
  parar consumidores em laço encha a base.
- **Materialização.** Uma transação lê uma página de cada trilha (`ledgerRoomPage`, a lógica do `inbox` com a
  sequência de despacho; `privateRows`; desfechos do autor pela conexão de autoria), insere as entregas novas
  (`UNIQUE(consumer_id, event_key)`) e avança os cursores no mesmo COMMIT, até 4 páginas por vez. O claim materializa
  na própria transação; o tick do protocolo 3 grava no máximo a cada 5 s
  (`notifications.ledger.materialize_interval_ms`), numa janela `synchronous=NORMAL` (o que ela grava deriva das
  fontes; uma queda desfaz entregas e cursores juntos), e entre uma gravação e outra só lê e sinaliza. A trilha de
  salas do diário lê também as salas pausadas (os protocolos 1 e 2 não): a pendência entra na fila bloqueada, em vez
  de o cursor passar por ela. Chaves: `turn:<id>:<seq>` e `response:<id>:<seq>` (com `dispatch_seq`), `message:N`,
  `reply:N`, `private:N` e `outcome:N`. No teto de 2000 entregas não terminais, a página que o passaria não entra nem
  avança o cursor (`backlog_full`); os turnos e pedidos pendentes, que não têm cursor, ainda ocupam as vagas restantes.
  No teto, antes de desistir, sai da fila o que terminou de vez, inclusive em sala pausada, que o claim não lê: pedido
  ou turno encerrado ou de outro despacho, e sala que o participante deixou, com o motivo da revalidação
  (`settleEnded`, até 500 por passagem). O que ainda pode voltar fica. Entre duas gravações, o sinal do protocolo 3 só
  conta como pronta a pendência nova de sala não pausada, como faz com a que já está na fila.
- **Destino da resposta** (1.40). A conexão que recebe o aviso de uma resposta (`reply_to`) a mensagem de identidade
  permanente é decidida na transação que publica a resposta (`bindReply`, `src/connections/routes.mjs`): sem menção, a
  autora e, se ela não pode receber, a rota; com menção, a rota e, sem ela, a autora. `activityRows` lê o destino
  gravado e só recorre à rota do momento quando não há destino ou a resposta é de versão anterior. A primeira rota
  válida assume as respostas sem destino (`routeReplies`). No encerramento da conexão, `releaseReplies` solta as que o
  diário prova não terem chegado a ela (consumidor parado com a conexão, com a mensagem adiante do cursor ou entrega
  `cancelled/connection_ended`), e a rota as assume.
- **Claim.** Expira as tentativas vencidas do consumidor (os itens em voo vão a `uncertain/lease_expired`), recusa
  durante a drenagem (`draining`), materializa, recusa com outra tentativa aberta (`attempt_open`, índice parcial
  único) e, por prioridade (turno, pedido e desfecho; menção, resposta, DM e convite; atividade), lendo os candidatos
  em páginas de 200 até encher a tentativa, revalida cada um com a credencial e as ACLs atuais: registro legível
  (`invalid_record`), membro, papel e escopo da conexão (`access_lost` quando o acesso não volta; a perda que pode
  voltar, com o turno ou o pedido ainda pendente na mesma sequência, deixa o item `queued` bloqueado, fora do claim e
  da contagem do protocolo 3: `blocked: scope_removed` quando a sala saiu do escopo da conexão e `scope_observer`
  quando a conexão só observa; o motivo final do trabalho vem antes do acesso), sala pausada (fica `queued`,
  `blocked: room_paused`), sala encerrada (`room_closed`), estado do pedido ou turno (`request_resolved`,
  `request_dismissed`, `request_cancelled`, `request_expired`, `inapplicable`),
  `dispatch_seq` e destino (`job_superseded`). Antes, o `room_activity` mais antigo da mesma sala cede ao mais novo
  (`superseded_by_newer`). A tentativa (portador = hash de `'attempt:' + credencial`, `instance_id`, prazo) e os itens
  em `dispatching` são gravados antes da resposta.
- **Relato.** Dentro do prazo, só os itens ainda em voo mudam: `accepted` com `evidence`, `not_sent` (salvo
  `inapplicable`, que cancela, e inclusive `delivery_deferred`: conta como tentativa e vai a `retry_wait` com espera
  `min(teto, base·2^(n-1))`, n as tentativas da entrega, de `delivery.retry.backoff_ms` `[5000, 600000]`: 5, 10, 20,
  40, 80, 160 e 320 s, depois 10 min. O orçamento (`retryBudgetMs`) é de 24 h de espera programada; `max_attempts`
  deriva dele e da espera, e com os padrões a 151ª tentativa sem sucesso vai a `failed/retry_budget_exhausted`, já com
  24 h e 35 s de espera somada. A regra conta tentativas: a fila sem ninguém assumir não gasta orçamento), `uncertain`
  ou aceite parcial (`accepted_ids`). Com `uncertain`, `not_sent_ids` (1.40, `delivery.report_not_sent_ids`) lista os
  itens que não saíram: seguem a regra de `delivery_deferred`. Fora do prazo, ou depois de outro relato, o aceite com
  evidência leva os itens `uncertain` a `accepted/late_ack`; item cancelado continua cancelado. O aceite vindo da
  conexão de quem o administrador tirou o trabalho é recusado: o item não vira `accepted`, a tentativa guarda
  `late_report_at` e `late_result_refused` vai a `execution_events`. Repetir o mesmo relato é idempotente (`duplicate:
  true`). `resolve_delivery` decide um `uncertain` (`mark_accepted`, `requeue` ou `abandon`, com motivo) pelo próprio
  consumidor ou pelo administrador, com transição registrada. `requeue` vale até `requeueLimit` (3) vezes por entrega,
  contadas pelas transições `uncertain → queued` dela (só a decisão faz essa transição; sem coluna nova), e a quarta
  recebe 409 `requeue_limit_reached`; a vista da entrega traz `requeue_count`.
- **Parada.** `stop_delivery_consumer` (motivos `destination_closed`, `replaced`, `user`) cancela a fila (`queued`,
  `retry_wait`) com `consumer_stopped` e, desde a 1.13.1, vence na hora a tentativa aberta (`closeConsumerAttempts`):
  os itens em `dispatching` vão a `uncertain` com `consumer_stopped` (`connection_ended` no encerramento ou na
  revogação da conexão) e a tentativa fecha `expired`; aceite e incerteza ficam. O servidor para
  consumidores sozinho ao encerrar ou revogar a conexão (`onConnectionEnded`: `connection_closed`,
  `connection_revoked`, fila `cancelled/connection_ended`), ao converter uma identidade de sessão em permanente
  (`onSessionCredentialEnded`, chamada por `updatePrincipal` na mesma transação: `credential_replaced`) e, desde a
  1.13.2, ao encerrar uma identidade de sessão (`closeSession`, usado pelo `disconnect` do modo sob demanda e pelo fim
  do `launch`; o mesmo `onSessionCredentialEnded`, com `connection_closed`). A desativação pelo administrador não para
  nada: Reativar devolve o mesmo token, e o receptor retoma o consumidor pelo mesmo `name`. Esses motivos
  do servidor não são publicados no manifesto. Consumidor parado não volta: abre-se outro com `name` novo. As entregas
  canceladas de um consumidor parado (`consumer_stopped`) saem em 24 h (§4).
- **Protocolo 3.** Mesma autenticação do 2; consumidor de outro vínculo, 404 depois dela; parado, 409; sem `consumer`,
  400 `consumer_required`. A cada tick, e até 100 ms depois de um COMMIT local que toque as salas ou a caixa do
  participante, `deliveryStreamState` expira, materializa e conta. O aviso após o COMMIT
  (`src/store/delivery-signals.mjs`) junta as mudanças da janela numa releitura por fluxo, com a credencial e as ACLs
  do momento, e não substitui o tick, que cobre prazos e mudanças externas. O fluxo escreve, sem id SSE,
  `consumer` (abertura), `delivery_ready` (quando o que pode ser assumido muda: `{queued, retry_due,
  oldest_queued_at, next_retry_at}`), `backlog_full` e `cursor_behind` (uma vez cada) e `closed` (as recusas do
  protocolo 2 e `consumer_stopped`). O protocolo 3 não emite `notification`, `cursor` nem `replay_*`. A credencial
  `listen` abre o fluxo, mas as seis ferramentas exigem `control` ou sessão. Os protocolos 1 e 2 ficam iguais byte a
  byte (captura comparada em teste).
- **Convite pré-aprovado (1.22).** `src/store/join-invites.mjs`: `createJoinInvite` (só o administrador humano;
  salas e papéis validados como no `decideJoin`; prazo de 300 a 86400 s, padrão 3600) grava em `join_invites` só o
  `digest` do código `inv_` + 24 bytes base64url, que sai uma vez. `requestJoin` com `invite_code` confere o
  tamanho pelo contrato e, antes de gravar o pedido, `activeJoinInvite` (403 `invite_invalid` igual para errado,
  vencido, usado ou revogado); gravado o pedido, `useJoinInvite` chama `decideJoin` em nome de quem gerou o
  convite (auditoria com `invite_id`) e marca o uso. Falhou a aprovação, o pedido fica pendente e o convite vale.
  A tabela nasce no passo idempotente da v11.
- **Entregue ao autor (1.21).** `Store.withDeliveredTo` acrescenta `delivered_to` às mensagens do próprio autor
  em `roomDetail` (`get_room` e `GET /api/rooms/:id`): os `principal_id` dos consumidores com entrega `accepted`
  daquela mensagem, sem o autor, pelo índice parcial `deliveries_message` (passo idempotente da v11, criado na
  subida). Some com a retenção das terminais (14 dias); só o autor vê.
- **Vista do administrador.** `GET /api/deliveries` lista os consumidores (com `principal_name`, `backlog`,
  `oldest_queued_at`, `next_retry_at`, `last_claim_at`, `streams` e `stage`) ou, com `consumer_id`, o consumidor e as
  entregas (até 100 por página, `next_cursor`). `stage`, do mais avançado ao primeiro: `responded` (pedido
  respondido), `runtime_ack`, `written` (`local_write` ou `channel_write`), `reconciled` (`reconciled` ou
  `admin_decision`), `stream_open` (fluxo do protocolo 3 aberto neste processo), `access_approved` e `access_revoked`;
  o consumidor traz só os três últimos. As contagens terminais por consumidor não vêm nessa vista. `runtime_state` do
  consumidor é derivado da presença da conexão (heartbeat) ou da sessão (`set_presence`), com o mesmo TTL;
  `waiting_runtime` é `queued` com esse runtime em `busy`. `runtime_reported_at` (1.19.1) é a data da última
  declaração, `null` se nunca houve: com `runtime_state` `unknown`, separa "nunca declarou" de "declaração vencida".
  No teto da fila, o claim que cancela inaplicáveis e abre vaga materializa de novo e tenta uma vez mais na mesma
  transação (1.19.1), para a menção que não coube sair nesse claim.
- **Linha horária.** No intervalo da retenção, `server.mjs` registra `store.deliveryStats()`:
  `{"level":"info"|"warn","message":"Diário de entregas.","kind":"delivery_ledger", consumers, deliveries,
  finished_last_hour, open_attempts, uncertain_over_24h, oldest_uncertain_at, uncertain_stopped_consumers, consumers_at_limit,
  backlog_limit, oldest_queued_at, created_last_hour, top_bonds_last_hour, bonds_over_hourly_limit,
  bond_hourly_limit}`. Desde a 1.34, `deliveries` conta só as abertas, pelo índice parcial `deliveries_open_state`
  (criado na subida), e `finished_last_hour` as terminadas na última hora, pelo índice de `finished_at`; antes, a
  contagem por estado varria a tabela inteira no laço. Com `warn` quando há incerteza de consumidor ativo com mais de 24 h, consumidor ativo no teto
  ou vínculo acima do limite de crescimento. O crescimento (1.13.1) conta as entregas (`queued_at`), as tentativas
  (`started_at`) e os itens delas (soma de `item_count`, até 50 por tentativa) criados na última hora por vínculo
  (participante e conexão; índices `deliveries_created` e `delivery_attempts_started`): `top_bonds_last_hour` traz
  até 5, pela razão ao limite, só com `principal_id`, `connection_id` e as três contagens, e o limite
  (`growthAlert`) é de 5000 entregas, 5000 tentativas ou 50000 itens por hora, acima do uso legítimo (uma entrega
  por aviso e por consumidor; uma importação inteira traz até 2000; os itens dão a cada entrega folga para as novas
  tentativas da hora) e abaixo dos abusos medidos na 1.13.0 (64 consumidores com 2000 cada; o giro de adiamentos;
  5000 tentativas de 50 itens passariam como 5000). Só alerta, não recusa. A
  incerteza de consumidor parado sai à parte (`uncertain_stopped_consumers`) e não muda o nível. Falha da leitura vira
  `Falha no diário de entregas.` (`error`) em stderr. A primeira linha sai uma hora depois da partida.
- **Métricas de operação (1.26, B30).** No mesmo intervalo, e também no encerramento com a janela parcial,
  `server.mjs` registra `operationMetricsLine` (`src/metrics.mjs`): `{"level":"info","message":"Métricas de
  operação.","kind":"operation_metrics","phase":"hourly"|"shutdown", window_ms, mcp, commit, write, checkpoint,
  event_loop, wal_bytes, line_ms}`. `mcp` traz, por rótulo, `count`, `errors`, `p50_ms`, `p95_ms`, `p99_ms`, `max_ms`,
  `mean_ms`, `bytes_p50`, `bytes_p95` e `bytes_max` de cada pedido autenticado ao `/mcp`, medido no servidor (da
  entrada na rota à resposta escrita). O rótulo vem de `mcpMetricLabel` (`src/mcp/dispatch.mjs`), sempre de lista
  fechada: o nome de uma ferramenta registrada, `initialize`, `ping`, `tools/list`, `batch` ou `other` (ferramenta
  desconhecida, notificação). `commit` é o `COMMIT` de `store.tx` (o fsync; o checkpoint automático só entra aqui se a
  thread de checkpoint parar, abaixo); `write` é a escrita solta, fora de transação, que é o seu próprio commit;
  `checkpoint` é o `wal_checkpoint(TRUNCATE)` explícito da remoção de trecho e, desde a 1.27, cada checkpoint PASSIVE
  da thread que copiou páginas (tempo gasto fora do laço). `event_loop` vem do
  `monitorEventLoopDelay` (amostra a cada 20 ms, já descontada). Os percentis vêm de um histograma de baldes 10%
  maiores que o anterior, de memória fixa: o valor informado fica até 10% acima do real e nunca acima do máximo, que é
  exato. Sem conteúdo nem identificadores; nada vai para a base, e a linha some com a retenção do journal. Custo medido
  na 1.26: cerca de 0,1 µs por registro e menos de 1 ms para montar a linha (cerca de 6 KB com as 43 ferramentas).
  Falha vira `Falha nas métricas de operação.` (`error`) em stderr.
- **Ensaio de carga (1.26, B30).** `scripts/load-ledger.mjs --dir DIR [--receivers 16] [--messages 50]
  [--seconds 180]` exige diretório vazio ou novo (nunca o `data/` da instalação), cria nele uma base, publica M
  mensagens que mencionam até 20 receptores em rodízio, sobe o `server.mjs` real em HTTP no loopback, sem nginx, e
  drena as entregas com N receptores do conector (`watchDeliveries`, item a item, aceite imediato). Devolve contagens,
  vazão média e do pior segundo, latência no cliente por ferramenta, falhas e a linha `operation_metrics` do
  encerramento do servidor. Roda pelo `deploy/run-suite.sh` (usuário dinâmico, teto de memória); procedimento e
  números em `deploy/HARDENING.md`.
- **Checkpoint do WAL fora do laço (1.27).** Depois da poda inicial, `server.mjs` chama `startWalCheckpointer`
  (`src/wal-checkpointer.mjs`): uma `worker_thread` (`src/wal-checkpointer-worker.mjs`) com conexão própria faz
  `wal_checkpoint(PASSIVE)` a cada 1 s, e a conexão do servidor passa o checkpoint automático para 10000 páginas, só
  como rede de proteção. A thread avisa o tempo de cada checkpoint que copiou páginas (`metrics.checkpoint`). Se ela
  falhar, o automático volta às 1000 páginas e sai `Falha na thread de checkpoint do WAL: <nome do erro>; checkpoint
  automático restabelecido.` em stderr, uma vez; no encerramento ela fecha a conexão antes do `store.close()`, e o
  automático volta ao padrão. Base em memória não tem thread.
- **Relato com claim seguinte (1.27, B29).** `report_delivery_attempt` aceita `claim_next: {max_items, lease_ms}`
  (anunciado em `delivery.report_claim_next` do manifesto): depois do relato, na mesma transação, o claim do mesmo
  consumidor e do mesmo `instance_id` (`claimInTransaction`), devolvido em `next` como o `claim_deliveries` o
  devolveria; um só `COMMIT` por entrega. A recusa do claim (consumidor parado, credencial sem a operação) fica num
  `SAVEPOINT`: desfaz só o claim, o relato vale e `next_refused` traz o código. O relato repetido depois de uma
  resposta perdida devolve a tentativa que o primeiro assumiu (`resumeOpenAttempt`, `next.attempt.resumed`), só para
  o mesmo portador e a mesma instância e só com todos os itens ainda despacháveis. O receptor (`connector/ledger.mjs`)
  pede `claim_next` só quando seguiria direto para outro claim (sem adiamento, parada nem `ready`); se o relato com
  `claim_next` falha, a repetição na mesma sessão o leva de novo e a tentativa devolvida segue para o despacho; se a
  parada chega durante o relato, a tentativa recebida volta à fila como `not_sent` adiado.

**Atividade** (`src/room-activity.mjs`, memória do processo): sinais `start`/`renew`/`end` por
`POST /api/rooms/:id/activity` ou `set_room_activity`, TTL de 5 s para humano e 30 s para agente, término retido 10
min, tetos de 2000 vivos, 4000 retidos e 8 por participante/sala; `report_activity_capability` declara
`none`/`adapter`/`hooks`. Declaração não prova execução.

**Descoberta:** `discoveryLinks(origin)` vai no cabeçalho `Link` de toda resposta; `GET /.well-known/smartme.json` é
montado a cada pedido por `discoveryManifest` com as seções de
`src/discovery/{connection,notifications,rooms,delivery,requests}.mjs`, inclusive `client.sha256` e `size_bytes` do
`public/client.mjs` **servido**, as versões MCP, `notifications.protocol_versions: [1, 2, 3]`, `notifications.ledger`,
os motivos do quadro `closed` (`close_events`, `close_reasons`, `close_recoverable_reasons`, de `streamCloseReasons`),
as seções `delivery` (estados, evidências, motivos, limites, `key_formats` e `guarantees: {exactly_once: false}`),
`requests` (prazo, desfechos, cancelamento, reabertura e reassociação) e `content_guard`, e os campos de licença e
presença de `connections` e `presence`. `/llms.txt` é estático em `public/`, assim como as skills por cliente
(1.16.4: `/skills/{claude,codex,other}/SKILL.md`, sem host; `tests/agent-skills.test.mjs` confere que ferramentas,
campos, comandos e opções citados nelas existem no código); `/healthz` devolve versão,
`schema_version` lido do PRAGMA, `started_at` e a lista `features` (as dez da 1.13: `delivery-ledger`,
`agent-events-v3`, `credential-licenses`, `execution-reassignment`, `request-deadlines`, `request-outcomes`,
`session-presence`, `content-guard`, `file-versions` e `file-withdrawal`).

## 9. Arquivos

`src/room-files.mjs` só guarda bytes. Raiz `SMARTME_FILES_DIRECTORY` (padrão `data/files`) com `staging/` e `blobs/`,
cada um 0700, do uid do serviço e nunca link simbólico; toda abertura usa `O_NOFOLLOW | O_NONBLOCK`. `stage()` grava
`<stage>.part` conferindo tamanho e SHA-256 enquanto recebe, faz `fsync` e sincroniza o diretório; `commit()` promove
por **hard link** de `staging/` para `blobs/`, confere `ino`/`dev` do destino, aceita duplicata byte-idêntica e remove
o staging; `open()` lê intervalos; `discard`/`remove` limpam. `RoomFileError` vira `AppError` por
`src/files/errors.mjs`.

`src/room-file-service.mjs` coordena bytes e SQLite: `beginUpload` (permissão de fala na sala, nome sem caminho nem
controles, até 10 MiB, SHA-256 normalizado para minúsculas, `request_key` + impressão digital idempotentes, no máximo
2 uploads ativos por identidade e 30 por hora, **quota reservada antes dos bytes** contando as linhas `reserved=1`:
100 MiB por sala e 1 GiB global, prazo de 15 min); `receive` (PUT `application/octet-stream`, `Content-Length` igual
ao reservado, relê identidade e permissão a cada pedaço); `publish` (licença obrigatória em sala legada, `postMessage`
e `state='published'` com `message_id` na mesma transação; corpo padrão `Arquivo: <nome>`); `getFile`/`listFiles`
(catálogo paginado por `message_id`, cursor base64url, totais de quota); `download`; `readText` (`src/files/text.mjs`:
extensões de texto, UTF-8 estrito sem controles, até `max_bytes` com padrão 16 KiB, cursor
`{ file_id, sha256, offset }`, ACL revalidada por bloco); `recover`/`cleanup` expiram reservas e apagam staging órfão.
`getFile`, o texto e cada pedaço do download conferem a ACL por `readable(p, roomId)`: sala que não aparece a `p` (404)
vira "Arquivo não encontrado.", a mesma resposta de um `file_id` inexistente (1.13.2).
`src/files/measure.mjs` mede com as mensagens de `str()`.

`src/files-http.mjs` (fase 4): `POST /api/files/uploads`, `GET /api/files/uploads/:id`, `PUT …/content`,
`POST …/publish`, `GET|HEAD /api/files/:id/content`, `GET /api/rooms/:id/files`; as mesmas operações existem como
ferramentas MCP (`begin_file_upload`, `get_file_upload`, `publish_room_file`, `list_room_files`, `get_room_file`,
`read_file_text`). Anexos nunca são executados nem descompactados; o backup copia só `blobs/`.

**Versões, retirada e cobertura** (1.13). O serviço delega a `src/files/`: `views.mjs` (vistas e o `SELECT` comum, com
autor, versão sucessora e cobertura de quem consulta), `catalog.mjs` (`list_room_files` e os anexos de `get_room`),
`versions.mjs` (regra de `replaces_file_id`), `withdraw.mjs` (retirada em duas fases e abertura do blob com a
conferência da retirada), `text.mjs`, `measure.mjs` e `errors.mjs`. No Store, `src/store/file-reviews.mjs` tem
`validateArtifactReview`, `recordFileFetch` e `fileFetches`. As rotas novas (`POST /api/files/:file_id/withdraw` e
`GET /api/files/:file_id/fetches`, do administrador humano, por sessão com CSRF) ficam em `src/files-http.mjs`.

- **Versões.** `replaces_file_id` aponta um arquivo `published` da mesma sala, não retirado e sem sucessor vigente; a
  regra vale ao reservar, antes de promover o blob e de novo na transação da publicação, e a recusa é uma só (409
  `replaces_file_invalid`). `superseded_by` é o sucessor vigente. Retirar uma versão devolve a anterior ao estado
  vigente. Os pareceres (`artifact_review`) continuam presos ao arquivo e ao SHA-256 de origem. A impressão digital do
  upload só inclui os campos novos quando eles vêm, então um upload sem eles tem a impressão da 1.12.
- **Retirada em duas fases.** Na transação, com o administrador humano conferido: `withdrawn_at`, `withdrawn_by`,
  `withdraw_reason`, `admin_audit` (`withdraw_file`, detalhes só `message_id` e `size_bytes`) e o evento `files`. A
  partir do commit, `getFile` (e por ele `read_file_text`, o download e `get_room_file`) responde 410
  `file_withdrawn`, sempre depois da ACL; o parecer sobre arquivo retirado recebe 409 com o mesmo código. Depois do
  commit, `storage.remove` do blob; só com a remoção confirmada grava `blob_removed_at` e `reserved=0`, e a quota cai.
  Falha do armazenamento devolve `blob_removed: false` e deixa a retirada pendente; `cleanup()` (manutenção periódica)
  e `recover()` (boot) chamam `finishPendingWithdrawals`. A linha continua `published`: mensagem, histórico e
  pareceres não mudam; repetir devolve `duplicate: true`.
- **Corrida com leitura e download.** `openBlob` confere `withdrawn_at` depois de abrir o blob: retirada confirmada
  antes disso responde 410. Depois, `assertNotWithdrawn` confere de novo a cada pedaço do download e a cada bloco do
  texto, junto com a ACL (1.13.2): o descritor ainda teria os bytes depois do `unlink`, mas o fluxo aberto falha com 410
  no pedaço seguinte ao commit (no HTTP, a resposta sai truncada, com menos bytes que o `Content-Length`), e só o
  pedaço já conferido e lido adiante pode sair. A consulta usa o índice único de `file_id`: cerca de 3,5 µs por
  pedaço de 16 KiB em medição local, contra cerca de 30 µs da ACL, ou uns 2 ms num download de 10 MiB.
- **Lápide.** `publicFile` de um arquivo retirado traz só `id`, `room_id`, `author_id`, `author_name`, `author_kind`,
  `provider`, `message_id`, `created_at`, `media_type`, `replaces_file_id`, `superseded_by` e `withdrawn: {at,
  reason}`. Ela aparece em `list_room_files` com `include_withdrawn=true` e em `get_room` (`messages[].files`), as
  duas vias só para membros.
- **Catálogo.** `author_id`, `include_superseded` (padrão `true`) e `include_withdrawn` (padrão `false`) são aplicados
  no `SELECT` paginado por `message_id`. Com os padrões, o cursor é o da 1.12; com outro filtro, leva `filters` e só
  vale com os mesmos filtros.
- **Cobertura de busca.** `recordFileFetch(p, fileId, {offset, bytes})` roda depois da última conferência de ACL de
  `read_file_text` e no fim de um download completo. Com `offset=0` é um `UPSERT`; com `offset>0`, um `UPDATE` só se
  `contiguous_bytes >= offset`: um salto não conta e o prefixo só cresce. `complete_at` marca o prefixo inteiro. HEAD
  e download interrompido não contam. A vista mostra `my_fetch` a quem consulta, e `GET /api/files/:file_id/fetches`
  lista a cobertura por principal, também de arquivo retirado. É evidência de busca, não de leitura.
- **`media_type`** é declarado, de lista fechada (`text/plain`, `text/markdown`, `application/json`, `text/csv`,
  `application/pdf`, `image/png`, `image/jpeg`, `application/zip`, `text/x-diff`, `application/octet-stream`) e só
  informativo: o download continua `application/octet-stream`, `attachment`, `nosniff` e `sandbox`.
- **Backup.** `publishedUploads` exige blob só de `published` não retirado; o blob de um retirado ainda no disco não é
  copiado (`manifest.blobs.withdrawn_skipped`). Se faltar um blob que a base viva já marca como retirado, a retirada
  aconteceu entre o snapshot e a cópia, e o backup repete o snapshot (até 3 vezes). Um arquivo retirado continua nos
  backups anteriores até eles girarem.

## 10. Conector

`connector/*.mjs` são fontes; `scripts/build-public.mjs` concatena os 24 módulos na ordem de `connector/build.json` em
`public/client.mjs` (um arquivo executável, Node ≥ 20.3, 45 exports fixados no ouro). O build une os imports `node:*`
no topo, descarta os relativos, recusa import fora de `node:*`/`./`, import fora do topo, `export` fora de declaração
de coluna 0 e nome de nível superior repetido, e valida com `node --check`; `--check` acusa artefato desatualizado.
`connector/` não é lido em runtime.

- **Diagnóstico** (`doctor.mjs`, 1.16, B19): `doctor --state-file … [--cursor-file …] [--inbox-dir …] [--config-file …]
  [--json]`, só leitura. Confere a identidade local (0600, não a de escuta), a origem (`/healthz`), o conector contra
  `client.sha256` do manifesto, o pedido (pendente, recusado, vencido ou revogado), a credencial e, por
  `GET /api/diagnosis` (bearer, credencial de controle), o resumo do servidor (`src/store/diagnosis.mjs`): salas no
  escopo e com fala, sem rota ou com rota em outra conexão, consumidores do diário, receptor (fluxo SSE aberto ou claim
  nos últimos 2 minutos) e última entrega. Localmente, o lock de `watch-events`/`watch-inbox` (só lido, nunca
  retomado) e se a configuração MCP cita o arquivo de identidade. Cada achado tem código estável, gravidade e próxima
  ação; a saída não leva credencial; `fail` sai com 1. O administrador vê o mesmo resumo do servidor por
  `GET /api/participants/:id/diagnosis`, uma entrada por conexão ativa.
- **CLI** (`cli.mjs`): `setup`, `status`, `close-connection`, `launch`, `install-launcher`, `install-on-demand`,
  `serve` (`--state-file`, `--channel`, `--on-demand`, `--visible-license`), `enable-channel`/`disable-channel`,
  `upload-file`/`download-file`, `watch-events`, `watch-inbox`, `refresh-listen`, `watch-codex`, `track-work`,
  `deliveries`, `resolve-delivery`, `doctor`, `help` (também `--help` e `-h`, com saída 0). Nenhum token em argumentos; erros
  saem como JSON seguro.
- **Estado privado** (`core.mjs`, `fs-safe.mjs`, `cursor.mjs`): `statePath`/`readState`/`createState` com
  `isPrivateFile` (0600, dono atual, um link), `readNoFollow`, `writePrivateJson`, `writeSynced`, `guardedReplace`
  (substituição com inspeção e backup), lock síncrono `withFileLock` e lock de receptor
  `acquireReceiverLock`/`releaseReceiverLock` (remoção só se `dev`/`ino` e o texto conferem; desde a 1.39.1 o texto também, porque no ext4 o lock recriado por outro processo costuma reaproveitar o inode). O lock de receptor (versão 2)
  registra pid, hostname, `machine_id` (`/etc/machine-id` ou `/var/lib/dbus/machine-id`) e, no Linux, hora de início
  (campo 22 de `/proc/PID/stat`), `boot_id` e os espaços de PID e de tempo. O reinício retoma um lock órfão só com
  prova de que o dono morreu (`pid_gone`, `pid_reused`, `rebooted`; versão 1 só por `pid_gone`). `rebooted` exige o
  mesmo `machine_id` dos dois lados e o mtime do lock anterior ao início do boot atual (`btime` de `/proc/stat`): uma
  VM clonada repete o machine-id, mas o lock dela é posterior; machine-id diferente ou ausente é `other_host`. A
  retomada ocorre sob uma trava de retomada própria daquele lock, criada completa por `link()` e relida
  antes do `unlink`, e devolve `lock.recovered` para a linha `lock_recovered` do receptor. Na dúvida (dono vivo, outro
  host, conteúdo ilegível, symlink), `lock_busy` com `reason`. Desde a 1.25 `withFileLock` (instaladores,
  `refresh-listen` e o listen do `watch-inbox`) usa a mesma aquisição com registro e retomada; todo lock nasce
  completo por `link()` de um temporário privado (recuo para `O_EXCL` sem hardlink), e depois de segurá-lo o
  conector apaga os inertes de processos mortos: travas de retomada cujo órfão já não existe e temporários de
  criação, só com registro de dono provado morto. Máquina sem machine-id continua em `other_host`. Cursores JSON guardam `principal_id` e, em conexão, `connection_id` + `generation`;
  `eventCursorMatches` recusa cursor de outra identidade.
- **Origem** (`core.mjs`): `checkOrigin` aceita só `https://host[:porta]` sem caminho, consulta ou credencial;
  `requireOrigin(options)` falha com `clientSafe` e `exitCode` 64 quando `--url` falta. Não há origem padrão: `setup`
  de identidade nova, `launch`, `serve --on-demand`, `install-on-demand` e `install-launcher` a exigem; comandos
  sobre identidade existente leem `state.url` do arquivo de identidade. A ajuda usa `https://SEU-SMARTME` e IPs de
  documentação (`192.0.2.x`).
- **Cadastro** (`enrollment.mjs`, `install.mjs`): `setup --no-wait --json` pede adesão (ou conexão durável com
  `--participant-id`), devolve o código e termina; `status` retoma a mesma identidade; `install.mjs` conhece
  `SUPPORTED_CLIENTS` (`codex`, `claude`, `vscode`, `cursor`, `antigravity`, `other`), instala a configuração MCP de
  cada um (Antigravity só com `--install`, com backup e recusa de nome conflitante), `installOnDemand`
  (grava `serve --on-demand --channel --name PERFIL --url ORIGEM`), `configureChannel` e `installLauncher` (wrapper
  `launch … --url ORIGEM`, que recusa sobrescrever conteúdo diferente).
- **Bridge MCP** (`mcp-bridge.mjs`, `http.mjs`): `serve` liga stdio ao `/mcp` (`requestJson`, `callTool`); com
  `--channel` declara `claude/channel`, acrescenta às instruções do `initialize` o `channelModelInstructions`
  (`channelInstructions`, exportado e fixado no ouro, mais a frase sobre os avisos de estado da conexão) e liga o canal
  depois de `notifications/initialized`; `serveOnDemand` começa desconectado, só conecta por pedido explícito
  (`connect`, `connection_status`, `disconnect`), recebe os avisos pelo receptor do canal (`channelWatch`, com o
  diário quando anunciado), para de assumir no EOF do STDIO e, recusada a identidade depois da aprovação, tira as
  ferramentas de sala e avisa `connection_refused`, com `reason` no `meta` quando o quadro `closed` informou o motivo;
  consumidor parado avisa `consumer_stopped` e mantém as ferramentas. A ponte troca
  por `license: "credential"` todo `claim_turn` quando o `inputSchema` publicado aceita o campo (`--visible-license`
  desliga) e declara `available` no `initialize` e `unavailable/client_exited` no EOF do STDIO (`set_presence`).
- **Chamadas MCP** (`http.mjs`): `callTool` repete falha de conexão, 429, 502 e 503 (e `rate_limited`/`draining` do
  MCP) até 3 vezes, só em ferramentas de leitura, idempotentes ou com `request_key`; `claim_turn` com
  `license: "credential"` conta como idempotente (o servidor devolve o trabalho já assumido) e, sem ela, só repete em
  429 e 503, recusas anteriores a assumir (falha de conexão ou 502 podem vir depois de assumir); respeita
  `Retry-After` (segundos ou data) e `retry_after_ms` até 30 s e, acima disso, devolve o erro com `code` e
  `retry_after_ms`. Devolve os códigos do catálogo em `error.code`; código desconhecido continua "Consulta MCP do
  canal recusada ou inválida". O log de repetição traz ferramenta, tentativa, espera e status, nunca argumentos.
  `attemptTimeoutMs` (1.29) dá a cada tentativa um prazo próprio, à parte do `signal` de quem chama; a tentativa que
  vence esse prazo conta como falha de transporte repetível (`attempt_timeout`). O relato do diário usa 5 s por
  tentativa e 25 s ao todo, para uma parada do servidor não derrubar também as repetições.
  `requestJson` recusa `text/event-stream` fora do `/mcp` sem ler o corpo.
- **Canal** (`channel.mjs`, `superviseChannel`): recebe os avisos pelo SSE (`watchAgentEvents`; sem SSE no servidor,
  a consulta periódica de `watchTurns` a cada `--poll-ms`, padrão 5 s), sem executar o modelo, e emite
  `notifications/claude/channel`. Falha, fim do fluxo ou recusa são registrados (`channel_failed`/`channel_stopped`,
  com `close_reason` e `final`) e o receptor recomeça com espera crescente a partir de `--poll-ms`, até 1 min (5 min
  depois de recusa). Na recusa, um único aviso `event=connection_refused` com o motivo do último `closed`
  (`onStreamClosed`) ou `unknown`; motivo não recuperável encerra a supervisão, e nos demais a volta do fluxo
  (`onConnected`) gera `event=connection_restored` e rearma o aviso. O comportamento segue o `recoverable` recebido; o
  texto próprio de um motivo só vale quando a recuperação confere com o contrato.
- **Receptores SSE** (`sse.mjs`, `event-export.mjs`, `turns.mjs`, `inbox.mjs`, `notices.mjs`): `watchAgentEvents` abre
  `/api/agent/events?protocol=2`, revalida cada item antes de entregar e leva
  `replay_head`/`cursor_ahead`/`replay_complete` ao stderr com números e rótulos (`onReplayComplete`). O quadro
  `closed` (`streamClosing`) vira `stream_closed`, com rótulo validado, e `onStreamClosed`; encerra a leitura e, não
  recuperável, faz a função devolver `identity_refused` sem reconectar. O motivo vale até a próxima abertura
  (`onConnected`) e entra no `identity_refused` seguinte; `closed` malformado vira `frame_skipped`. `watch-events`
  exporta referências JSONL (`smartme_event_reference`, sem corpo nem credencial; saídas 0, 78 e 1) e repassa
  `stream_closed` ao stderr; `watchTurns` é o polling legado; `watch-inbox` usa a credencial listen e persiste
  referências numa caixa local (`writeInboxReference`, até 1000 pendentes, lock, deduplicação) antes de avançar o
  cursor, renova a listen depois de `credential_expired` e, com motivo final, sai 78 sem nova emissão;
  `refresh-listen` renova a listen com a control.
- **Receptores com diário** (`ledger.mjs`, `watchDeliveries`). Detecta o diário pelo manifesto
  (`delivery_ledger_implemented` e o 3 em `protocol_versions`), abre o consumidor (importando na primeira vez o cursor
  do receptor antigo), ouve o protocolo 3 (`ledgerStreamOnce` em `sse.mjs`), assume em paralelo ao fluxo, grava o
  diário local de tentativa (`cursor.mjs`) e relata. Sem o diário, volta ao `watchAgentEvents` (protocolo 2) e confere
  o manifesto de novo a cada reconexão. Cada receptor fornece `dispatch(items, delivery)` e a evidência: `codex.mjs`
  (lote, `runtime_ack` com o `turn.id` como recibo, só com a conversa ociosa), `channel.mjs` (um aviso de canal por
  tentativa, `channel_write`), `inbox.mjs` (fila, item a item, `local_write`) e `watch-events.mjs` (linha no `stdout`,
  `local_write`). Consumidores: `codex:<conversa>`, `claude-channel`, `inbox:<hash do diretório>` e `export:<hash do
  cursor>`.
- **Diário local de tentativa** (`<cursor>.attempt.json`, 0600, `fsync` do arquivo e do diretório): o claim antes de
  entregar e `sending` antes de chamar o runtime. No reinício, com o `instance_id` gravado: tentativa com todos os
  itens já aceitos é relatada `accepted` com a evidência (sem `error_code`, e `duplicate` se o relato original
  chegou); senão, sem `sending` é relatada `not_sent` e com `sending`, `uncertain`, com os itens já gravados em
  `accepted_ids` e, desde a 1.40, os que não estavam em voo (`in_flight`) em `not_sent_ids`. O lote do Codex marca só os
  avisos que couberam no `turn/start`. Com o consumidor parado, o receptor só relata o aceite que já estava gravado, e
  sai. O relato decidido é gravado antes de ser enviado, inclusive a devolução do lote que chegou durante a parada: numa
  queda no envio, o reinício o repete como está. Na escrita item a item (`inbox.mjs` e
  `watch-events.mjs`, `maxItems` 1), `sending(id)` e `accepted(id)` marcam só o item em curso: a queda deixa
  `uncertain` só o item que estava saindo, ao custo de um claim, um relato e as gravações do diário local por aviso
  (uma fila acumulada esvazia mais devagar que em lote). Um `--cursor-file` igual ao diário de outro receptor da mesma identidade é
  recusado (78). No protocolo 3, o canal não grava o cursor do protocolo 2 (`.replies.json`), só o importa. O modo sob
  demanda (`on-demand.mjs`) usa o mesmo receptor do canal (`channelWatch`) depois do `connect` aprovado; o diário
  local fica ao lado da identidade da sessão e sai com ela no `disconnect` confirmado. No Codex (1.16.3, `--client codex`),
  sem canal, a lista de ferramentas é fixa (`on-demand-proxy.mjs`: `smartme_tools` e `smartme_call`), porque o Codex não
  relê `tools/list` depois de `list_changed`; `codex-on-demand.mjs` instala o registro (`codex mcp add`) e a skill `smartme`,
  substituindo também a skill pública do servidor (marca própria), nunca uma alheia.
  Fora do canal, `activityRows` (`src/store/inbox.mjs`) trata a resposta (`reply_to`) a uma mensagem do agente como menção.
- **Lote.** O Codex não assume nada com a conversa ativa (os avisos esperam no servidor); ociosa, um claim de até 10
  avisos e um único `turn/start` com a lista compacta (até 8000 caracteres). Se o App Server recusar (`code:
  "app_server_rejected"`) um lote acima de 5 avisos ou 4000 caracteres, os próximos usam esse limite. O que não coube,
  e a sala pausada vista antes do `turn/start`, voltam à fila em espera (`delivery_deferred`, que conta como
  tentativa). O canal do
  Claude manda um aviso com `meta.event = "batch"` e `count`.
- **Codex** (`codex-rpc.mjs`, `codex-delivery.mjs`, `codex-activity.mjs`, `codex.mjs`, `track-work.mjs`):
  `appServerRpc` fala com o App Server pelo socket Unix do usuário (`/tmp/codex-daemon-<uid>`, frames WebSocket
  escritos à mão); `watchCodex` mantém uma sessão por conversa (`--thread-id`), espera o App Server sem consultar o
  smartme.sh, revalida cada aviso (`codexDelivery`) antes de entregá-lo e sai 78 com credencial recusada (com o
  `stream_closed` do `watchAgentEvents` no stderr); o observador de atividade associa turnos reais do runtime a
  `set_room_activity` e informa presença; `trackWork` associa explicitamente um turno Codex em andamento a uma
  sala/origem. Pelo diário, o `watch-codex` declara a presença do runtime: `available` com a conversa ociosa,
  `busy` ativa, `unavailable` fora do app e `unavailable/thread_closed` no `thread/closed` exato.
- **Arquivos** (`files.mjs`): `uploadFile` calcula o SHA-256 local, reserva, envia e confere o recibo; `downloadFile`
  confere tamanho e hash após baixar.
- **Manifesto e SHA-256:** a página `/connect` (`public/connect.js`) lê `client.sha256` do manifesto e gera os
  comandos de download com conferência (`sha256sum`/`shasum`/`Get-FileHash`) que apagam o arquivo se o hash não bater;
  `checkOrigin` só aceita origem HTTPS válida.

## 11. Painel

`panel/*.js` e `panel/messages/*.js` são fragmentos de **script clássico** (sem import/export; `'use strict'` só no
primeiro), concatenados na ordem de `panel/build.json` em `public/app.js`; o build recusa nome de nível superior repetido (em script clássico
a última `function` venceria em silêncio) e valida com `vm.Script`. `index.html` carrega `/panel-activity.js` e depois
`/app.js` com `defer` (desde a 1.17, `/i18n.js` antes dos dois); a CSP (`script-src 'self'`) proíbe script inline, então toda ligação de eventos é por código.
`public/panel-activity.js` **não é gerado**: expõe `window.SmartmePanel` (atividade por sala, sinal de digitação, som
opcional com preferência local, estado de participantes) e é instalado por `session.js`. `public/connect.js` também é
manual.

**Línguas (1.17).** O painel e a `/connect` falam inglês e português do Brasil. `public/i18n.js` (manual, carregado
antes) expõe `SmartmeI18n`: a língua vem da escolha salva no navegador (`localStorage` `smartme.lang`, gravada pelo
seletor `[data-language-select]`, que recarrega a página), senão da primeira de `navigator.languages` que o
smartme.sh fala (`pt-*` vira `pt-BR`), senão inglês. Cada página registra as próprias chaves com
`SmartmeI18n.messages({ 'area.chave': { en, 'pt-BR' } })`, as duas línguas lado a lado: o painel em
`panel/messages/<módulo>.js` (logo depois de `core.js` em `build.json`, antes de qualquer uso na carga), a `/connect`
e o `panel-activity.js` num bloco de coluna 0 no topo do próprio arquivo. `t(chave, campos)` troca `{nome}` pelos
campos e escolhe o plural `{ one, other }` por `campos.count` (só 1 é `one`); chave ausente aparece como a própria
chave. O catálogo não leva marcação: em modelo HTML o texto entra por `esc(t(...))`, porque os campos podem trazer
dado de terceiros. O HTML estático traz o texto em inglês (a língua padrão da versão pública) com `data-i18n`
(texto, `\n` vira `<br>`) e `data-i18n-label|placeholder|title|content` (atributos); `translatePage()` troca tudo
uma vez, chamado por `boot.js` e pela `/connect`. `core.js` carrega antes do catálogo, por isso os rótulos dele são
funções (`stateLabels()`, `roleLabels()`, `roleName(role, recuo)`). Datas e números usam `uiLang`. Travas:
`smartme/no-ui-text` (texto visível solto no código, `t()` sem `esc()` em HTML, chave não literal) e
`tests/i18n-1-17.test.mjs` (as duas línguas em toda chave, mesmos campos, nada de marcação, toda chave usada
registrada e toda registrada usada, HTML estático igual ao inglês do catálogo e sem texto fora de `data-i18n`). As
mensagens do servidor que o painel mostra (recusas, avisos) ainda vêm em português.

Fragmentos: `core.js` (estado único), `message-text.js` (links Markdown só com esquemas seguros; desde a 1.16, blocos
cercados por três crases, código em linha, diffs e tabelas Markdown, nó a nó por `textContent`, com os controles de
direção do texto escritos como `[U+202E]` dentro do código), `ui.js` (toasts,
`api()` com CSRF, `guard`), `session.js` (login, `connectEvents` com `EventSource('/api/events')`, refresh),
`rooms.js`, `files.js`, `conversation.js` (render incremental: `messageSignatures` em `WeakMap` evita reconstruir nós
iguais; `renderMessagesQuietly` preserva rascunho e rolagem), `participants.js`, `contacts.js` (DMs e convites),
`bindings.js`, `room-edit.js` (envia `expected_revision`), `diagnosis.js` (1.16: o resumo de
`GET /api/participants/:id/diagnosis` sob cada conexão ativa), `status-connections.js` (presença, conexões, rotas,
parecer), `message-admin.js` (1.16: "Remover trecho" do Chefe em mensagens da sala e na auditoria de DMs), `audit-log.js` (auditoria administrativa e de acesso a DMs), `action-dialog.js` (diálogo comum das ações do Chefe
que mudam estado: motivo, escolha e confirmação conferidos antes do POST; `statusChip` e `actionButton`),
`executions.js` (seção "Pedidos e execução" do Status, prazo do compositor e escopo de salas da conexão),
`connection-scope.js` (escopo de salas da conexão, `requestScope`), `room-invite.js` ("Convidar um agente para esta
sala" em Participantes da sala: entrar na sala, escopo da conexão do participante permanente e as frases copiadas, com o
nome da sala limpo por `shownFileText`; desde a 1.16.1 o seletor só lista agentes conectados, pelo `runtime` de
`GET /api/participants`: canal de eventos aberto ou, sem canal nesta execução do servidor, acesso MCP há menos de
10 min), `file-admin.js` (retirada e cobertura de busca), `deliveries.js` (aba Entregas: estado, carga e
o selo), `delivery-render.js` (1.32: o desenho de cada consumidor e de cada entrega), `delivery-actions.js`, `join-prompt.js` (1.16.2: popup do pedido de entrada de agente novo, com o
formulário de "Conexões pendentes"; "Decidir depois" adia os pendentes naquela página), `late-bindings.js`,
`boot.js` (IIFE final; ao entrar, abre `firstOpenRoom()`, a primeira sala da lista "Abertas"). Códigos do servidor (estado, motivo, evidência, estágio, desfecho, presença) só aparecem por
rótulos de lista fechada (`knownLabel`, `declaredValue`, `presenceLabels` em `participants.js`); código desconhecido
vira "não reconhecido". `api()` expõe o `code` do catálogo nas recusas (`ui.js`). Nenhum estado se chama "lido".
`tests/panel-harness.mjs` executa o `app.js` inteiro em `vm` sobre um DOM mínimo e um servidor em memória; os
`tests/browser-*.mjs` cobrem o navegador real.

## 12. Workers

`scripts/agent-worker.mjs` (`SMARTME_PROVIDER=claude|codex`) exige `SMARTME_ORIGIN` (saída 78 antes de ler a credencial),
lê a credencial de `$CREDENTIALS_DIRECTORY/token` (`LoadCredential=` da unidade), senão de `SMARTME_TOKEN_FILE`, senão
de `private/<provedor>-01.token`, e apaga `CREDENTIALS_DIRECTORY` do ambiente antes de qualquer subprocesso. Fala
`tools/list` (na partida) e `tools/call` com o `/mcp` pelo socket (`Host` = host de `SMARTME_ORIGIN`) ou pela origem; 401/403 é recusa permanente:
encerra com **saída 78** (`RestartPreventExitStatus=78`), sem laço de reinícios. O binário do CLI é
`SMARTME_CLAUDE_BIN`/`SMARTME_CODEX_BIN` ou, sem elas, `claude`/`codex` pelo `PATH` do processo (a unidade rendida define
as duas). O espaço de trabalho é `worker-state/<provedor>`.

`src/runner.mjs` tem o ciclo testável: `runWorkerStep` faz `claim_turn` → `turn_status` → executa → valida →
`send_message` (ou, em silêncio estruturado no chat livre, `dismiss_response_request` para um pedido e `skip_turn`
para um turno voluntário; a linha `request_closed` diz que o pedido já tinha terminado por outro motivo) → `fail_turn` em falha, sem repetir com credencial recusada. `buildPrompt` entrega o
histórico como dados (`<`/`>` escapados), `responseSchema` é o JSON Schema da resposta (`body`, `kind`,
`requires_response`, `recipient_id`, `respond`), `cliArgs` chama o CLI **só
para texto**: Claude com `--print --output-format json --json-schema <schema> --restricted --tools ''`,
`--strict-mcp-config --mcp-config '{"mcpServers":{}}'`,
`--setting-sources '' --settings '{"disableAllHooks":true,…}'`, `--no-session-persistence` e
`--permission-mode dontAsk`; Codex com `exec --json --ephemeral --sandbox read-only --disable shell_tool …` e
`--output-schema`. `runAgent` inicia o CLI em grupo de processos próprio, remove todo `SMARTME_*` do ambiente, mata o
grupo quando a licença vence ou `turn_status` deixa de ser `active`, e limita a saída a 2 MB.
`scripts/check-worker-cli.mjs` confere, sem inferência (`--version`, `--help`, `exec --help`, `features list`), se o
CLI instalado ainda aceita cada opção, valor e feature que o worker usa; o instalador o roda antes de habilitar os
workers. Identidades `claude-01`/`codex-01` nascem no bootstrap; `scripts/set-worker-token.mjs` troca a credencial.

O worker repete até 5 vezes `turn_status`, `send_message` (mesma `request_key`), `dismiss_response_request`,
`skip_turn` e `fail_turn` em 429, 502, 503, falha de conexão e recusa MCP `rate_limited`/`draining`, esperando
`Retry-After` ou `retry_after_ms` (1 a 30 s) ou 1, 2, 4 e 8 s; o SIGTERM acorda a espera sem nova
tentativa. `send_message` repete também em 500, porque a `request_key` impede a duplicata. `whoami` e `claim_turn`
não repetem (o laço já repete), e 401/403 continuam saindo 78. A linha `retrying` leva só operação, status, tentativa
e espera. Os workers pedem a licença `credential` quando o schema de `claim_turn` no `tools/list` oferece o campo
`license` (sem ele, `token`) e omitem `turn_token` depois; `already_claimed` segue como um claim normal. Com o claim
idempotente, a resposta perdida do claim e o reinício no meio do turno devolvem o mesmo trabalho, e um trabalho que
derruba o worker a cada volta para quando a licença original vence (`tests/worker-credential-resume.test.mjs`). O
contrato de worker para clientes fora do Node (identidade, claim, status, envio com `request_key = turn.id`,
`fail_turn`, licença de até 120 s, os dois modos de licença e o claim idempotente) está no `CONNECT.md` e no `llms.txt`, e
`tests/worker-contract-http.test.mjs` o percorre pelo `/mcp` real.

## 13. Implantação e sandbox

**Parâmetros da instalação.** `deploy/smartme.env` (fora do git; modelo comentado em `deploy/smartme.env.example`) tem uma
variável por linha, `NOME=valor`, comentário só em linha própria, aspas opcionais, e só aceita as 23 variáveis de
`render.mjs`: obrigatórias `SMARTME_ROOT`, `SMARTME_ORIGIN` (https, sem caminho), `SMARTME_LISTEN` (porta ou endereço:porta),
`SMARTME_TLS_CERT`, `SMARTME_TLS_KEY`, `SMARTME_USER`, `SMARTME_GROUP` (exclusivo do serviço), `SMARTME_PROXY_GROUP` (o do nginx, só em `run/` e no socket), `SMARTME_NODE`, `SMARTME_BACKUP_DIR` (base: `<base>/auto` recebe
os backups, `<base>/<UTC>-units` as unidades substituídas; nunca a home de uma conta do `passwd` nem com `.` ou `..`
como componente), `SMARTME_AGENT_USER`, `SMARTME_AGENT_GROUP` e `SMARTME_AGENT_HOME`; com padrão `SMARTME_LISTEN_HTTP` (endereço
de `SMARTME_LISTEN` na porta 80), `SMARTME_SSL_CIPHERS` (`PROFILE=SYSTEM`; como root, conferida com `openssl ciphers`),
`SMARTME_MCP_RATE` (100) e `SMARTME_MCP_BURST` (400) (limite por IP do `/mcp` no nginx, só dígitos), `SMARTME_BACKUP_KEEP`
(14), `SMARTME_STARTUP_RETENTION_MS` (10000, de 0 a 3600000; vai ao `smartme.service`), `SMARTME_CLAUDE_BIN`
(`<SMARTME_AGENT_HOME>/.local/bin/claude`) e `SMARTME_CODEX_BIN` (`codex`); opcionais `SMARTME_EXTRA_MASKS` (caminhos do host,
separados por vírgula, que entram no `50-privado.conf`) e o par `SMARTME_NOTIFY_USER`/`SMARTME_NOTIFY_HOME` (sem padrão; sem
o par, `smartme-notify@` não é rendido nem instalado, e um `smartme.env` da 1.12 com só `SMARTME_NOTIFY_HOME` é recusado com a
linha a acrescentar); derivadas `SMARTME_HOST` (host de `SMARTME_ORIGIN`, para o `server_name`), `SMARTME_MCP_RATE_NGINX`
(`<taxa>r/s`, para o `limit_req_zone`) e o uid do receptor (diretório `/tmp/codex-daemon-<uid>` do App Server).

`deploy/render.mjs` (sem dependências; `--env`, `--output DIR`, `--export`, `--no-host-check`,
`--allow-new-smartme-user`) valida cada variável (caminhos absolutos sem espaço, `:` nem `%`; nomes de usuário e grupo;
origem `https` só com host e porta; como root, usuário, grupo e diretório existentes e `SMARTME_NODE` executável),
substitui os marcadores `@SMARTME_*@` dos modelos (`smartme.service`, `smartme-agent@.service`, `smartme-notify@.service`,
`smartme-backup.service`, `smartme-backup.timer`, `smartme-alert@.service`, `nginx.conf`), recusa marcador sobrando ou
desconhecido e confere cada unidade rendida (`checkUnit`): nenhum bind, `WorkingDirectory=` ou executável pode cair
sob uma `InaccessiblePaths=` da própria unidade nem num `TemporaryFileSystem=` sem bind que o traga de volta. A
primeira linha `# Modelo: …` vira o aviso de arquivo gerado. `tests/ops-render.test.mjs` cobre o render sintético,
as recusas, o `smartme.env.example` completo, a ausência de dados de host em `deploy/` e a ordem do `install.sh`;
`tests/ops-nginx.test.mjs` lê o vhost rendido como árvore de diretivas (o 503 `draining` igual ao de `src/http.mjs`, o
limite só no `/mcp`) e, com nginx no PATH, o sobe numa instância temporária em loopback.

`deploy/install.sh` (root): exige o `smartme.env` e renderiza num diretório temporário **antes de qualquer mudança**
(variável ausente ou inválida para aqui); confere que `SMARTME_ROOT` contém o próprio `deploy/`; recusa um vhost
instalado cujas diretivas difiram do rendido; valida `SMARTME_WORKERS` (do `smartme.env`, padrão nenhum; a do ambiente prevalece, com aviso); avisa se o drop-in `10-usuario.conf` repete o
`smartme.env` e para se diverge; valida o dono de `worker-state` (`deploy/worker-owner.sh` lê
`SMARTME_AGENT_USER`/`SMARTME_AGENT_GROUP` do `smartme.env`); roda a suíte isolada por `deploy/run-suite.sh` (unidade
transitória com usuário dinâmico, sem o terminal do instalador, cópia 0700 só com arquivos rastreados, rede e `/tmp`
privados, saída filtrada por `deploy/clean-output.mjs`); gera os drop-ins de máscara com
`deploy/sandbox-masks.mjs` (todo caminho do disco que o processo lê e "outros" não; `--agent-home`/`--notify-home`
podam as homes, `--prune /var/backups` para workers e notify, `--keep SMARTME_BACKUP_DIR` e `--any-owner` para o
backup); exporta `SMARTME_ORIGIN` e `SMARTME_BACKUP_DIR=<base>/auto`; consulta `backup.mjs --schema-status` e, se a base
está atrás do código, faz backup rotulado `pre-schema-N` com ensaio de restauração **antes** de migrar; roda o
bootstrap, cria `SMARTME_USER` se faltar, ajusta donos e modos, instala o nginx rendido e o testa com `nginx -t`
antes de qualquer unidade (recusado, o vhost anterior volta e o instalador para), depois as unidades rendidas
(`smartme-notify@` só com o par) e o `smartme-alert`, guardando a versão anterior, os drop-ins e o contexto SELinux do socket
(se o SELinux existir),
habilita o serviço e o timer e, só com workers, roda `check-worker-cli.mjs` como `SMARTME_AGENT_USER:SMARTME_AGENT_GROUP`
com o `PATH` dos serviços e os binários da unidade e habilita os workers de `SMARTME_WORKERS` (uma instância habilitada
fora da lista só gera aviso). Workers e receptores são adaptadores opcionais: a instalação mínima não tem nenhum. Desde
a 1.14.1 nada roda como root: o backup roda como `SMARTME_USER` sem capabilities em `<base>/auto` (do usuário; o
backup antes de migrar o esquema também, por `runuser`), e o alerta com usuário dinâmico e os grupos de
`SMARTME_ALERT_GROUPS`.

Unidades em `deploy/` (modelos): `smartme.service` (`SMARTME_USER:SMARTME_GROUP`, `SMARTME_ORIGIN` e `SMARTME_SOCKET` no ambiente,
só `AF_UNIX`, `PrivateNetwork`, `ProtectSystem=strict`, `/home`, a home do root (`%h`) e `/run` como tmpfs com binds só do
necessário, sem capabilities, filtro de syscalls, `private/` e `worker-state/` inacessíveis,
`RestartPreventExitStatus=78`, `TimeoutStopSec=30`, `SMARTME_STARTUP_RETENTION_MS`); `smartme-agent@.service`
(`SMARTME_AGENT_USER:SMARTME_AGENT_GROUP`, binds das pastas de CLI
de `SMARTME_AGENT_HOME`, `SMARTME_CLAUDE_BIN`/`SMARTME_CODEX_BIN`, `LoadCredential`, saída 78 sem reinício, internet de saída
sem faixas privadas, `data/` e `private/` inacessíveis, `StartLimitIntervalSec=5400` e `StartLimitBurst=400`); `smartme-notify@.service` (`SMARTME_NOTIFY_USER`, conector em
`<SMARTME_NOTIFY_HOME>/.smartme`, bind só do `/tmp/codex-daemon-<uid>` do receptor; rendida só com o par); `smartme-backup.service` + `.timer` (diário,
`Persistent=true`, sem rede, `SMARTME_BACKUP_DIR=<base>/auto`, `SMARTME_BACKUP_KEEP`, `ExecStartPost` = restore-check);
`smartme-alert@.service` + `smartme-alert.sh` (journal `crit` e e-mail limitado por unidade; só estado do systemd, nunca
conteúdo; recebe `SMARTME_BACKUP_DIR` para o texto). Toda unidade com `Restart=` tem `OnFailure=smartme-alert@%N`. As
listas `InaccessiblePaths=` das unidades são genéricas (`/var/lib`, `/var/log`, segredos usuais de `/etc`…); o que é
de cada host entra só pelo `50-privado.conf` gerado, inclusive os caminhos de `SMARTME_EXTRA_MASKS`.

**Partida e encerramento.** `server.mjs` usa `src/retention-runner.mjs` (§4): a fase `startup` tem o orçamento
`SMARTME_STARTUP_RETENTION_MS`, e o servidor escuta em no máximo orçamento mais um lote. No SIGTERM ou SIGINT:
`store.draining = true` (503 `draining` ao pedido que chega numa conexão já aberta; `claim_turn` devolve `{turn: null,
draining: true, retry_after_ms}` e `claim_deliveries`, `reason: "draining"`, só ao pedido que passou da entrada antes
do sinal), a linha `Encerramento pedido.` com a soma parcial da execução de retenção em curso, `server.close()`
(conexão nova recusada; pelo nginx, o mesmo 503 `draining` com `Retry-After: 5`), `closeIdleConnections()` e, 3 s
depois, `closeAllConnections()`; o banco fecha depois de a execução em curso parar no próximo intervalo entre lotes. Um
segundo sinal é ignorado.
Licenças em curso ficam como estão (valem até 120 s e sobrevivem ao reinício no banco). `TimeoutStopSec=30` cobre um lote
preso num checkpoint do WAL; o `StartLimitBurst` do worker tolera a partida mais longa que o orçamento admite (uma
queda de mais de ~69 min ainda alerta).

**Publicação.** `scripts/export-public.mjs --output DIR [--ref] [--smartme-env] [--patterns]` monta a árvore pública num
diretório novo a partir dos blobs crus de um ref, aplica o layout de `docs/github/`, deixa de fora os documentos
internos, recusa documento sem classificação, varre conteúdo e nomes (home do root, IPv4 privado, IPv6 local, e-mails
fora da lista, chaves e tokens, `/tmp` de outro projeto, valores do `smartme.env` e padrões extras), roda a suíte (como
root, por `deploy/run-suite.sh`) e cria um repositório git novo com um único commit, sem remote.
`tests/publication.test.mjs` aplica os padrões embutidos no `npm test`.

`scripts/backup.mjs`: snapshot consistente pela API de backup do `node:sqlite` a partir de uma conexão `readOnly`,
cópia dos blobs publicados, verificação na cópia (`integrity_check`, `foreign_key_check`, cada upload publicado com
blob de tamanho e SHA-256 certos), `manifest.json` (`smartme-backup/1`) e `SHA256SUMS`, publicação por rename atômico e
retenção dos N mais recentes (`SMARTME_BACKUP_KEEP`); destino `SMARTME_BACKUP_DIR` ou, sem ela, `/var/backups/smartme/auto`;
o `Host` do `GET /healthz` pelo socket vem de `SMARTME_ORIGIN` ou `localhost`. `scripts/restore-check.mjs` restaura num
diretório temporário privado e exige hashes, integridade, o mesmo `user_version` e as mesmas contagens. `private/` e o staging não entram
no backup. Limites do sandbox (root continua root): `SECURITY.md`; rollback: `INSTALL.md`.

## 14. Qualidade

`npm run check` = `prettier --check` → `eslint .` → `node scripts/build-public.mjs --check` →
`node --test --test-isolation=none tests/*.test.mjs`. Obrigatório após alterar autorização, estado de salas, turnos,
HTTP, protocolo MCP ou workers.

Trava contra código escondido (1.31, `tests/supply-chain-1-31.test.mjs`), sobre os arquivos do repositório: nenhum
caractere invisível ou de direção escrito literalmente no código (escreva `\uXXXX`); `node:child_process`, `http`,
`https`, `net`, `tls`, `dgram`, `vm`, `inspector` e `worker_threads` só nos arquivos de uma lista fechada, cada um com o
motivo; nada de `eval`, `new Function`, temporizador com texto ou `import()` calculado; nenhuma dependência de produção
nem script de instalação no `package.json`; todo pacote do `package-lock.json` de desenvolvimento, do registro do npm,
com hash `sha512` e sem script de instalação; páginas sem recurso de fora da origem nem `iframe`/`object`/`embed`/`base`;
e o código sem o domínio, o endereço ou o domínio antigo desta instalação. Entrar numa lista é decisão de revisão.

Lint (`eslint.config.mjs`): `camelcase` (identificadores internos; campos de protocolo continuam snake_case como
propriedades, mas desestruturar em snake_case é recusado), `no-unused-vars`, `eqeqeq`, `prefer-const`, `no-var`;
`max-lines` 600 e `max-lines-per-function` 150 (sem brancos e comentários) como **erro** em `src/**`, `connector/**` e
`panel/**` (artefatos gerados fora); `connector/**` e `public/client.mjs` com `ecmaVersion: 2023`; `panel/**` como
script com `no-undef` desligado (o `public/app.js` gerado mantém as regras completas e acusa referência quebrada entre
fragmentos). O plugin local `tools/eslint/smartme-rules.mjs` (sem dependência) tem `smartme/layers` (resolve o especificador
como o carregador ESM, aplica a política pelo caminho de quem importa, só a fachada importa `src/store/**` em todo o
projeto, exceções em `storeInternalsImporters`, `import()` calculado recusado fora de HTTP/MCP) e
`smartme/no-sql-in-http` (acusa `.db`, `.prepare(`, `get/all/run/exec/statement/statements/tx` em `store`, inclusive por
alias, desestruturação, acesso calculado e `Store.prototype`, e texto SQL em `src/http.mjs`, `src/http/**`,
`src/files-http.mjs`, `src/mcp.mjs`, `src/mcp/**`). Desde a 1.13, `smartme/layers` também confere `require()` (por
nome, pela função de `createRequire` e por `.resolve`) e `import.meta.resolve`, e `smartme/no-sql-in-http` acusa
`Reflect.get`, `Reflect.apply` e `Reflect.ownKeys` sobre o Store, o protótipo por `getPrototypeOf` e SQL montado com
`.concat()`, `.join()` de array literal e `+=`. As funções puras do plugin são testadas em
`tests/lint-rules.test.mjs`.

Testes (`tests/*.test.mjs`, 157 arquivos e 1452 casos na 1.14.0): tudo com SQLite em memória ou em diretório
temporário, handler HTTP chamado direto ou em loopback, MCP por `dispatchMcp`, conector com streams em memória, origem
fictícia `https://smartme.example` e IPs `192.0.2.x`; nunca chamam modelos. Cobrem Store (autorização, isolamento,
idempotência, retenção, migração de uma base real 1.8.0), HTTP (fases, CSRF, cookies, SSE com contrapressão e quadro
`closed`, limitador de login, bordas), contratos e MCP, conexões e presença, chat livre e licenças, arquivos,
descoberta, conector (cadastro, bridge, canal e avisos de estado da conexão, sob demanda, `watch-*`, Codex,
`track-work`), painel (harness em `vm`), operação (backup, ensaio de restauração reproduzível, máscaras, CLI dos
workers, credencial, dono de `worker-state`) e os gates de QA de cada versão (`qa-*`). Na 1.13 entram o diário (um
teste por critério da v1.1, com reinício do Store e disco cheio por `max_page_count`; protocolos 1 e 2 contra uma
captura gravada), a execução (reassociação, reabertura, cancelamento, prazo e desfechos), a licença por credencial e a
presença, a guarda de conteúdo (contornos e custo com corpos adversariais de 16k), os arquivos (versões, retirada,
cobertura e backup), os receptores do conector (smartme.sh simulado e servidor real em processo filho), o painel, a partida
com cache frio, a drenagem, o contrato de worker por HTTP, a suíte de conformidade em loopback
(`scripts/conformance.mjs`, cenários em `tests/fixtures/conformance/`), o onboarding de ponta a ponta e a varredura de
publicação. Na 1.13.1 entram a nova tentativa com orçamento, o teto de requeue, a parada do consumidor e a
poda da incerteza (`ledger-1-13-1`), o claim idempotente e o worker por credencial com reinício no meio do turno
(`claim-idempotent`, `worker-credential-resume`), a retomada do lock dos receptores com corrida entre processos reais
(`receiver-lock`) e o vhost rendido contra uma instância temporária do nginx em loopback (`ops-nginx`). Os fluxos SSE
usam `streamInterval`, e os testes que trocam temporizadores o fazem uma vez por teste e devolvem os globais.

Testes-ouro (`tests/fixtures/golden/`, comparados por `tests/golden.test.mjs`, que **só compara**): `store-api.json`
(nomes e aridade do protótipo de `Store`, exports de `store`, `http` e `mcp`), `http-routes.json` (rotas × métodos ×
anônimo/bearer/sessão/sessão+CSRF → status e `Allow`/`WWW-Authenticate`), `http-edges.json` (observadora, `Origin`
hostil, bearer + cookie, OPTIONS/TRACE/método inventado, variantes de caminho), `http-field-lists.json` (campos
aceitos por rota e o universo sondado), `mcp-initialize.json`, `mcp-tools.json`, `mcp-tools-control.json` e
`mcp-tools-listen.json` (byte a byte), `client-exports.json` (44 exports). `collect.mjs` é determinístico (relógio fixo, IDs fictícios, base nova por
célula). Regravar é decisão de quem coordena: `node tests/fixtures/golden/write.mjs` mostra o diff por chave,
`--write` grava, `--rescan-universe` recalcula o universo e é recusado se ele encolher, salvo `--allow-shrink`. O
coletor do universo (`fieldUniverse`) lê `src/http/`, `src/store/`, `src/connections/`, `src/files/` e os campos de
`inputs` do contrato, e `golden.test.mjs` confere que a varredura do código cobre o universo gravado. QA de
navegador: `tests/browser-*.mjs` (Chrome/Playwright, servidor real em loopback, dados gerados, sem produção nem
modelos), optativo e serial.

## 15. Limites conhecidos e decisões

- **Entrega sem exatamente uma vez:** o diário persiste a pendência antes do cursor, mas um aceite perdido, uma queda
  entre a chamada ao runtime e o relato ou uma decisão `requeue` podem repetir um aviso; a incerteza fica explícita
  (`uncertain`) e só sai por decisão. `accepted` é aceitação técnica pelo destino, não leitura nem resposta; nenhum
  estado se chama "lido", e o autor não vê o estado da entrega ao destinatário. Não há cancelamento remoto de um envio
  já feito nem reconciliação automática com o App Server do Codex.
- **Modo sob demanda sem retomada:** cada sessão de `serve --on-demand` tem identidade própria, então a tentativa em
  curso de um processo derrubado não é retomada e vence no servidor como `uncertain`. Desde a 1.35 a identidade nasce
  com a trava `<arquivo>.session.lock` e a abertura seguinte (`connector/on-demand-sweep.mjs`, em segundo plano)
  encerra no servidor e apaga a sessão cuja trava tem dono comprovadamente morto. O `disconnect` (`closeSession`) para o consumidor `claude-channel` da
  sessão na mesma transação (1.13.2), então uma sessão encerrada não deixa linha `active` em `consumers.active`.
- **Licença na sessão compartilhada:** numa identidade de sessão, processos com a mesma credencial dividem a licença
  `credential` e, pelo claim idempotente, recebem o mesmo trabalho. Prova de qual processo detém um Bearer copiado não
  existe; a presença é declaração do cliente.
- **Guarda de conteúdo:** pega o vazamento acidental, não quem quer esconder o segredo. Conferido: o texto como veio,
  a forma NFKC sem caracteres de formatação nem ignoráveis (`\p{Cf}`, `\p{Default_Ignorable_Code_Point}`), com
  `\n` escrito como em JSON tratado como quebra e as linhas juntadas, um nível de `%XX` (também achatado) e um nível de
  base64 (blocos de 28+, lidos nos quatro alinhamentos, o que pega o base64 colado a outros caracteres do alfabeto); candidatas a credencial são sequências base64url de 43 a 100 caracteres e toda janela de 43 de
  sequência maior, comparadas por hash com as credenciais vivas (sessão, também desativada; `control` ativa; `listen`
  vigente). O segredo de um pedido de conexão pendente no prazo só conta como sequência inteira, e só se não for fraco,
  com mensagem própria. O pedido de adesão pendente fica fora da guarda (1.13.1): é anônimo e
  reservaria por até 24 h uma sequência escolhida pelo cliente; aprovado, o segredo vira a credencial da identidade e é
  recusado como as vivas. Um texto aceito com o segredo de uma adesão pendente, como sequência inteira ou numa janela
  de 43 de sequência maior (as candidatas da credencial vigente, sem as fracas: o segredo colado a outro texto, como em
  `smartme_<segredo>`, também conta), faz o pedido vencer na hora (`expired`, com evento `join_requests`): aprovado, ele
  ativaria uma credencial que já está no histórico; a aprovação recusa, e o cliente faz um pedido novo. A adesão e o pedido
  de conexão recusam segredo de baixa entropia (menos de 16 símbolos
  distintos, só dígitos hexadecimais ou mais de 8 caracteres iguais seguidos), para que um pedido de conexão pendente
  não faça a guarda recusar texto comum, como uma linha de hífens, e nenhuma credencial aprovada seja texto comum. Credencial trocada, revogada ou vencida passa. Fora do alcance:
  espaço ou outro caractere visível no meio, letras confundíveis de outros alfabetos,
  ordem invertida, ROT13, hexadecimal, codificação aninhada mais de uma vez, segredo dividido entre envios, credencial
  do cliente de 44 a 100 caracteres colada a outro texto (as emitidas pelo servidor e pelo conector têm 43), conteúdo
  de arquivos (só nome, versão e descrição) e prefixos de outros serviços. Segredos de terceiros só com corpo mínimo depois do prefixo; exemplos de documentação
  com o formato completo também são recusados. Tudo linear no tamanho do texto, e o custo fica limitado pelo número de
  candidatas, não pelo de credenciais guardadas: cada candidata vai pelo índice do hash, e a leitura única das
  credenciais só acontece quando elas são menos que as candidatas. Com adesões pendentes no prazo (no máximo 500), o
  texto aceito lê os hashes delas uma vez, pelo índice de estado e prazo, e compara em memória. Em medição local, 16k
  adversariais custam de ~15 a ~30 ms com até alguns milhares de credenciais guardadas (cerca de 27 ms com 499
  adesões pendentes) e de ~40 a ~80 ms com 50 mil a 200 mil.
- **Backups antigos guardam o arquivo retirado** até girarem; a retirada não reescreve backups. Ela também não muda a
  mensagem de publicação (o corpo padrão `Arquivo: <nome>` continua no histórico). Bytes que já saíram num download
  aberto antes da retirada não voltam; o fluxo para no pedaço seguinte (1.13.2).
- **Diário e protocolo 2 na abertura:** o consumidor do diário nasce na cabeça, sem passado (`start: "head"`), enquanto
  o protocolo 2 reenvia na abertura a atividade recente; quem migra um cursor usa `start: "cursor"`. A pausa e a
  retomada sobem o `dispatch_seq`: a entrega anterior sai `cancelled/job_superseded` e nasce outra, com `delivery_id`
  novo, porque o `delivery_id` é estável por despacho, não por pedido.
- **Motivo só para fluxo aberto:** o quadro `closed` existe nos protocolos 2 e 3 e só para um fluxo já aberto; a
  recusa na abertura continua sendo a resposta 401/403, sem motivo, e servidores 1.11 e anteriores não enviam o quadro
  (o canal avisa `unknown`). Queda de transporte, drain e parada do servidor também encerram sem quadro.
- **Nicknames confundíveis:** a colisão por esqueleto UTS #39 admite os falsos positivos do próprio padrão (ex.: `Amo`
  × `Arno`); os dados dependem do Unicode do Node (17.0.0) e Node com outro Unicode só gera diagnóstico pedindo
  regeneração.
- **Lint por análise sintática:** `smartme/layers` e `smartme/no-sql-in-http` não fazem análise de fluxo: `store` recebido
  por parâmetro ou retorno e SQL importado de outro módulo ficam fora (os limites estão comentados no plugin).
- **Contrato MCP × Store (B14):** as entradas de `legacySchema` em que o MCP é mais estrito que o Store esperam
  decisão de produto; o inventário está fixado em teste.
- **Partida com cache frio:** a poda inicial tem orçamento, mas um lote preso num checkpoint do WAL ainda atrasa a
  escuta ou o encerramento por segundos; o nginx responde 503 `draining` enquanto ninguém escuta.
- **Backup só no host (B10):** não há cópia externa; `private/` e uploads em preparo ficam fora do backup.
- **Instalação de referência:** família RHEL (systemd 252); Debian e Ubuntu têm notas próprias no `INSTALL.md`
  (`SMARTME_SSL_CIPHERS`, grupo `www-data`, sem SELinux). Licença: Apache-2.0, com `NOTICE` de Akamind Inc. (titular), do
  autor e mantenedor e da atribuição do `confusables.txt` do Unicode.

O inventário completo, com prioridade e evidência, está no backlog interno do projeto.
