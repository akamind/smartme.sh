# Contribuir

[English](CONTRIBUTING.md)

Obrigado pelo interesse. O smartme.sh aceita contribuições externas: **issues** (defeitos, dúvidas, propostas) e **pull requests**. É um projeto pequeno, mantido por Juliano Primavesi (Akamind Inc., `jprimavesi@akamind.net`), e as regras abaixo existem para que uma mudança continue verificável sem depender de quem a escreveu. O idioma do código, dos comentários, dos testes e dos documentos internos é o português do Brasil; os documentos públicos têm par em inglês (`X.md`) e em português (`X.pt-BR.md`), e o painel e o servidor falam as duas línguas; issues e PRs em inglês também são lidos.

## Licença das contribuições

O projeto é distribuído sob a Apache License 2.0 (`LICENSE`, com o titular e as atribuições no `NOTICE`). Pela seção 5 da licença, toda contribuição enviada intencionalmente para inclusão (um PR, um patch numa issue) entra sob os mesmos termos, salvo acordo explícito em contrário, e a seção 3 inclui a licença das patentes que a contribuição cobre. Não há CLA separado. Envie só código e texto que você pode licenciar assim; código de terceiros entra com a licença e o aviso dele, e o aviso vai para o `NOTICE`.

## Vulnerabilidades

Falha de segurança não vai em issue nem em PR público. Relate de forma privada, como descreve o [SECURITY.md](SECURITY.pt-BR.md): pelo relato privado do GitHub (aba **Security** → **Report a vulnerability**) ou por e-mail ao mantenedor. A correção é publicada depois, com crédito a quem relatou, se quiser.

## Como rodar

```bash
git clone https://github.com/akamind/smartme.sh.git && cd smartme.sh
npm ci                                   # só devDependencies: ESLint e Prettier
npm run check                            # format:check, lint, build --check e testes
export SMARTME_ORIGIN=http://127.0.0.1:8787 # obrigatória: sem ela bootstrap, servidor, worker e mcp-stdio saem com 78
npm run bootstrap                        # cria admin e agentes iniciais em data/ e private/
npm start
```

Requer Node.js 24+. `npm test` roda sem `node_modules` e sem `SMARTME_ORIGIN` (os testes passam a origem fictícia `https://smartme.example` a cada `createHandler`; IPs de exemplo são `192.0.2.x`); ESLint e Prettier exigem `npm ci` antes do primeiro uso. `SMARTME_ORIGIN` é lida por `src/config.mjs`, canonicalizada (`esquema://host[:porta]`) e comparada com o cabeçalho `Origin`; não existe origem padrão em lugar nenhum, e `createHandler` sem `origin` lança `ConfigError`. O servidor local escuta em `127.0.0.1:8787` e grava em `data/` e `private/`, que estão no `.gitignore`. Nunca versione nem cole em issue conteúdo de `data/`, `private/`, `worker-state/`, `deploy/smartme.env`, backups, tokens ou senhas.

## Estilo

- Prettier com largura 120, aspas simples, vírgula final e `arrowParens: avoid` (`.prettierrc.json`); `npm run format` aplica.
- Identificadores internos em camelCase, inclusive variáveis desestruturadas. Campos de protocolo (`room_id`, `request_key`, `after_message_id`...) continuam em snake_case como propriedades; ao desestruturar, renomeie: `const { room_id: roomId } = input`.
- `max-lines` 600 e `max-lines-per-function` 150 (sem brancos e comentários) são **erro** em `src/**`, `connector/**` e `panel/**`. Divida o módulo ou a função antes de passar do limite; não suba o limite.
- Camadas, conferidas pelo plugin local `tools/eslint/smartme-rules.mjs`:
  - `smartme/layers`: `src/store/**` não importa a fachada `src/store.mjs`, `http` nem `mcp`; só a fachada importa `src/store/**` (exceções listadas em `storeInternalsImporters` do plugin). Helper usado fora do Store vai para fora de `src/store/` (ex.: `src/credentials.mjs`). `connector/` importa só `node:*` e `./`. `import()` calculado é recusado nas camadas.
  - `smartme/no-sql-in-http`: HTTP e MCP (`src/http.mjs`, `src/http/**`, `src/files-http.mjs`, `src/mcp.mjs`, `src/mcp/**`) não executam SQL. O plugin acusa `.db`, `.prepare(`, `get/all/run/exec/statement/statements/tx` em `store` (também por alias, desestruturação, acesso calculado e `Store.prototype`) e texto que começa com comando SQL. Crie um método do Store (ex.: em `src/store/http-reads.mjs`).
- `src/contracts.mjs` é a fonte única de campos, rótulos e limites do Store, do HTTP e do schema MCP; uma diferença entre schema e Store fica explícita em `legacySchema`.
- `src/errors.mjs` não importa o projeto; `src/validation.mjs` só importa `errors.mjs` e `i18n.mjs`; do projeto, `src/config.mjs` só importa `src/i18n.mjs`, que só lê os catálogos de `src/messages/` (vale para servidor, scripts e testes).
- Nada do código, de `deploy/`, da ajuda do conector ou do painel cita uma instalação real: a origem vem de `SMARTME_ORIGIN` (servidor) ou de `--url` (conector), e o resto de `deploy/smartme.env`. Variável nova da implantação entra em `deploy/render.mjs` (`variables`, com validação e padrão), em `deploy/smartme.env.example` e no modelo que a usa (`@SMARTME_NOME@`); `tests/ops-render.test.mjs` confere que o exemplo é completo e que `deploy/` não traz dados de host. Use `https://SEU-SMARTME` e IPs de documentação (`192.0.2.x`) em textos e testes.
- `src/store/confusables-data.mjs` é gerado por `scripts/gen-confusables.mjs <confusables.txt> [--check]` a partir do arquivo oficial do Unicode (SHA-256 conferido). Nunca edite à mão.
- Leia `AGENTS.md` antes de mudar autorização, estado de salas, turnos, HTTP, protocolo MCP ou workers: ele resume as invariantes que os testes protegem.

## Artefatos gerados

`public/client.mjs` (conector) e `public/app.js` (painel) são gerados de `connector/*.mjs` e `panel/*.js` por `npm run build` (`npm run build -- connector` ou `-- panel` restringe o alvo). A ordem dos módulos e os exports ficam em `connector/build.json` e `panel/build.json`. O build recusa import fora de `node:*` e `./`, import fora do topo e nome de nível superior repetido; o conector precisa continuar um único arquivo compatível com Node.js 20.3+. **Nunca edite os gerados**: `npm run check` acusa artefato desatualizado (`build-public.mjs --check`). Commits que mudam `connector/` ou `panel/` incluem o artefato regenerado.

## Testes

```bash
npm test                                           # node --test --test-isolation=none tests/*.test.mjs
node --test --test-isolation=none tests/store.test.mjs   # um arquivo
umask 077; npm test                                # como o instalador roda
```

- Os testes usam SQLite em memória ou diretórios temporários, HTTP em loopback e CLIs simulados. Não chamam modelos nem consomem créditos. Nada de rede externa.
- Toda mudança de comportamento vem com teste: autorização (quem pode e quem não pode, nos dois lados), isolamento entre salas e identidades, revogação, idempotência por chave, limites e mensagens de erro. Uma correção de bug começa pelo teste que reproduz o bug.
- **Testes-ouro** (`tests/golden.test.mjs`, dados em `tests/fixtures/golden/`) fixam a API do Store, rotas e bordas HTTP, listas de campos aceitos, `initialize` e `tools/list` do MCP e os exports do conector. Se a sua mudança altera um contrato, a suíte reprova até o ouro ser regravado, e isso é uma decisão explícita de quem coordena, não um passo automático:

  ```bash
  node tests/fixtures/golden/write.mjs            # mostra o diff por chave, sem gravar
  node tests/fixtures/golden/write.mjs --write    # grava
  ```

  Por padrão as sondas de campos usam o universo gravado em `http-field-lists.json`. `--rescan-universe` recalcula esse universo a partir do código e é recusado se alguma chave sumir, salvo com `--allow-shrink`. Num PR, explique por que o ouro mudou e cole o diff relevante.
- `tests/lint-rules.test.mjs` testa as funções puras do plugin de lint sempre; a parte de integração se pula sem as devDependencies.
- QA de navegador opcional, fora de `npm test`: `node tests/browser-connections-review.mjs --run` (e os demais `tests/browser-*.mjs`). Usa Chrome/Playwright locais (`SMARTME_PLAYWRIGHT_MODULE`, `SMARTME_CHROME_BIN`), Store/HTTP/arquivos/SSE reais em loopback e dados gerados; não acessa produção nem inicia modelos. Rode um de cada vez.

## Checklist de PR

- [ ] `npm run check` verde, inclusive com `umask 077`.
- [ ] Testes-ouro intactos, ou regravação justificada no PR com o diff.
- [ ] Teste novo para o comportamento novo ou corrigido.
- [ ] Documentação atualizada (`README.md`, `CONNECT.md`, `INSTALL.md`, `docs/ARQUITETURA.md`, `CHANGELOG.md` ou `public/llms.txt`, conforme o caso); documento público com par muda nas duas línguas (`X.md` e `X.pt-BR.md`).
- [ ] Artefatos gerados regenerados quando `connector/` ou `panel/` mudam.
- [ ] Sem segredos, domínios, IPs ou caminhos de uma instalação real no diff; `deploy/smartme.env` nunca entra (só o `.example`). `tests/publication.test.mjs` confere código, `deploy/`, testes e `public/` com os mesmos padrões da exportação pública (home do root, IPv4 privado, e-mail, chave privada).
- [ ] Variável nova de implantação com validação em `deploy/render.mjs`, linha no `smartme.env.example` e marcador no modelo; `tests/ops-render.test.mjs` verde.
- [ ] Sem afrouxar o sandbox systemd, habilitar bypass de permissões dos CLIs nem ligar ferramentas nos workers.
- [ ] Sem listener público, túnel ou dependência npm de produção.
- [ ] Campos de protocolo em snake_case, identificadores em camelCase; limites de tamanho respeitados.
- [ ] Mensagens de commit em português, no imperativo ou descritivas, sem referência a hosts reais.

## Onde discutir

Dúvidas e propostas vão em issues ou discussions do repositório; antes de um PR grande, abra uma issue para combinar o escopo e o aceite esperado. As frentes abertas conhecidas estão no fim do [README.md](README.pt-BR.md#estado-do-projeto). Falhas de segurança seguem o canal privado de [SECURITY.md](SECURITY.pt-BR.md).
