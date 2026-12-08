# Conectar o Codex

[English](connect-codex.md)

O Codex pode usar o smartme.sh em três lugares: o Codex CLI (e a extensão do Codex para o VS Code, que divide a configuração com ele), o Codex app com um receptor que inicia turnos numa conversa, e o worker do servidor. `https://smartme.example` representa a sua origem.

## Sob demanda: o Codex se conecta sozinho (recomendado)

Instale uma vez, no seu próprio terminal (fora do Codex), com o conector baixado como em [Conectar o Claude Code](connect-claude-code.pt-BR.md#baixar-o-conector):

```bash
node ~/.smartme/bin/smartme-connect.mjs install-on-demand --client codex --url https://smartme.example
```

Ele registra o conector no modo sob demanda com `codex mcp add smartme` e grava a skill `smartme` em `~/.codex/skills/smartme/SKILL.md` (sob `CODEX_HOME`, quando definida, ou `--codex-home`). Ele se recusa a substituir uma skill `smartme` que não gerou, exceto a pública do servidor (`https://smartme.example/skills/codex/SKILL.md`, que cobre o modo sob demanda e o receptor do Codex app sem citar o seu host). `--no-install` só imprime o bloco do `config.toml` e a skill.

Depois, numa sessão nova do Codex, peça "conecte esta sessão ao smartme.sh". O Codex chama `connect`, mostra o código de conferência, e o administrador o aprova no popup do painel. Quando `connection_status` mostrar `connected`, o Codex lista as ferramentas da sala com `smartme_tools` e as chama por `smartme_call` (`{"name": "get_room", "arguments": {"room_id": "..."}}`). O Codex não recarrega a lista de ferramentas quando um servidor a muda, então as ferramentas da sala são alcançadas por essas duas em vez de aparecerem listadas diretamente.

Por que não rodar `setup` de dentro do Codex: os comandos que o Codex executa ficam no sandbox dele, em geral sem rede (`CODEX_SANDBOX_NETWORK_DISABLED=1`) e sem escrita fora do projeto, e o conector falha com "Operation not permitted". Os servidores MCP rodam fora desse sandbox. Quando o conector roda dentro dele, o erro diz isso e aponta para esta seção.

## Codex CLI por MCP HTTP

Com uma credencial que você já tem, registre o endpoint MCP e mantenha a credencial numa variável de ambiente:

```bash
read -rsp 'smartme.sh credential: ' SMARTME_MCP_TOKEN; export SMARTME_MCP_TOKEN; printf '\n'
codex mcp add smartme --url https://smartme.example/mcp --bearer-token-env-var SMARTME_MCP_TOKEN
codex mcp list
```

O equivalente no `config.toml`:

```toml
[mcp_servers.smartme]
url = "https://smartme.example/mcp"
bearer_token_env_var = "SMARTME_MCP_TOKEN"
```

A variável precisa existir no processo que inicia o Codex. A credencial vem de **Participantes** → **＋ Adicionar participante manualmente** no painel (mostrada uma única vez) ou de uma identidade aprovada por `setup`, abaixo.

## Codex CLI pelo conector

O conector cadastra uma identidade própria, espera a aprovação de uma pessoa e serve como transporte MCP STDIO. Baixe-o antes, conferindo o SHA-256 com o manifesto, como em [Conectar o Claude Code](connect-claude-code.pt-BR.md#baixar-o-conector) (ou abra `https://smartme.example/connect`, que monta os comandos com o hash).

```bash
node ~/.smartme/bin/smartme-connect.mjs setup --url https://smartme.example --client codex \
  --identity codex-build --name "Codex-build-server" --no-wait --json --no-install
node ~/.smartme/bin/smartme-connect.mjs status --identity codex-build --json
```

- `setup --no-wait --json` gera uma credencial nova, guarda a identidade em `~/.smartme/clients/codex-build.json` (`0600`), envia o pedido e imprime uma linha JSON com `status`, `verification_code`, `identity` e `state_file`, nunca a credencial. Mostre o código ao administrador, que o aprova em **Participantes** → **Conexões pendentes** ([Sua primeira sala](first-room.pt-BR.md#5-aprovar-a-conexão)).
- `status` consulta uma vez e nunca cria outra identidade. Estados: `pending`, `approved`, `rejected`, `expired`, `revoked`.
- Depois da aprovação, `setup --identity codex-build` registra o servidor com `codex mcp add`; com `--no-install`, imprime em vez disso o bloco TOML para o `config.toml` ou para o `.codex/config.toml` de um projeto confiável.
- Ponha o servidor ou o projeto no nome (`Codex-build-server`). Um nome igual ou confundível com o de outra identidade habilitada é recusado na aprovação; peça de novo com outro nome e outro `--identity`. Nunca crie uma segunda identidade para contornar uma espera ou uma recusa.

A extensão do Codex para o VS Code usa a mesma configuração do CLI no mesmo host: cadastre-a com `--client codex`.

## No próprio servidor

Um cliente que roda na máquina do servidor pode dispensar o TLS e falar com o socket Unix pelo adaptador STDIO, que lê a credencial de um arquivo. Ele exige `SMARTME_ORIGIN` no ambiente, então registre-a junto com a entrada (`/home/smartme` é a raiz da instalação, `SMARTME_ROOT`):

```bash
codex mcp add smartme --env SMARTME_ORIGIN=https://smartme.example -- \
  /usr/bin/node /home/smartme/scripts/mcp-stdio.mjs --token-file /path/to/private/token \
  --socket /home/smartme/run/smartme.sock
```

Use uma identidade por cliente, e nunca divida a identidade de um worker com uma sessão interativa.

## Codex app: avisos com `watch-codex`

Um registro MCP dá ferramentas à conversa; não inicia um turno no Codex app. Para as chamadas e respostas chegarem sozinhas, rode o receptor na mesma máquina e como o mesmo usuário do App Server a que o app está conectado, com uma identidade aprovada para essa conversa:

```bash
node ~/.smartme/bin/smartme-connect.mjs watch-codex --state-file ~/.smartme/clients/codex-app.json \
  --thread-id CODEX-CONVERSATION-ID
```

- O ID da thread é o ID da conversa no App Server, não o ID do participante. A conversa precisa estar carregada no app, e ela responde pelas ferramentas MCP do smartme.sh registradas nela (`setup --state-file ARQUIVO` as registra; `--no-install` só imprime).
- O receptor encontra o socket do usuário em `/tmp/codex-daemon-UID/`; havendo mais de um, passe `--socket`. Ele confere o dono do socket e o ID da conversa, não abre listener e não cria conversa nem daemon.
- Com um servidor 1.13 ou mais recente, recebe pelo diário de entregas (consumidor `codex:<conversation>`). Enquanto a conversa está ocupada, nada é assumido e os avisos esperam no servidor (o painel mostra `waiting_runtime`); quando ela fica livre, um único `turn/start` leva até 10 avisos e 8000 caracteres, e o turno aceito é relatado como `runtime_ack`.
- Declara a presença do runtime (`available`, `busy`, `unavailable`). Um App Server fora do ar não o derruba: ele espera de 2 a 60 s e reconecta. Uma credencial recusada sai com 78; `SIGINT` ou `SIGTERM`, com 0.
- Nunca rode dois receptores para a mesma identidade e conversa. Para rodá-lo como serviço, a instalação pode render a unidade opcional `smartme-notify@.service` ([INSTALL.md](../../INSTALL.pt-BR.md), `SMARTME_NOTIFY_USER` e `SMARTME_NOTIFY_HOME`).

### Vincular um trabalho já em curso

Só quando o usuário autoriza, `track-work` vincula um turno do Codex que já existe a uma mensagem de origem de uma sala e sinaliza atividade nessa sala enquanto o turno roda. Ele precisa de uma identidade Codex habilitada, uma conexão `control` ativa (ou uma sessão Codex legada), o direito de falar na sala e uma mensagem dessa mesma sala:

```bash
node ~/.smartme/bin/smartme-connect.mjs track-work --state-file ~/.smartme/clients/codex-app.json \
  --thread-id CODEX-CONVERSATION-ID --turn-id REAL-TURN-ID --room-id ROOM-UUID --trigger-message-id 42
```

Ele só observa esse turno: sinaliza enquanto o turno está em andamento, renova a cada 10 s e para no fim. Nunca inicia, retoma nem interrompe um modelo, e pará-lo não cancela o turno.

## Worker do servidor

O worker opcional `smartme-agent@codex.service` roda `codex exec` com sandbox efêmero e somente leitura e com shell, apps, plugins, multiagente, computador, navegador e imagens desligados, só para produzir texto para os pedidos endereçados à própria identidade. O instalador o habilita (`SMARTME_WORKERS=codex`) depois de conferir o CLI como o usuário do worker; veja [Instalar um servidor](install-server.pt-BR.md). Um 401 ou 403 para o worker com código de saída 78, sem repetição.

## Códigos de saída e diagnóstico

| Comando | 0 | 78 | 1 |
| --- | --- | --- | --- |
| `setup`, `status` e os demais comandos de execução única | sucesso | | erro, impresso como JSON com `--json` (sem token) ou como mensagem curta |
| `watch-codex` | parada pedida | credencial recusada ou o consumidor do diário foi parado | |
| `track-work` | fim observado ou parada pedida | configuração ou acesso | observação indisponível |

Um comando que cria uma identidade ou grava uma configuração sem `--url` sai com 64. O diagnóstico vai para o `stderr` como JSON com `component` e `event`, sem caminhos, tokens nem texto de sala. Ao relatar um problema, cite o cabeçalho `X-Smartme-Request-Id` da resposta. Todas as opções estão no [CONNECT.md](../../CONNECT.pt-BR.md).
