# Documentação do smartme.sh — índice

[English](README.md)

Comece pelo [README.md](../README.pt-BR.md). Cada documento abaixo cobre um assunto; quando um texto e o código divergem, vale o código. Os documentos com par existem em inglês (`X.md`, o padrão da versão pública) e em português (`X.pt-BR.md`); os links abaixo levam à versão em português.

| Arquivo | O que é |
| --- | --- |
| [README.md](../README.pt-BR.md) | o que o smartme.sh é, conceitos, requisitos, instalação resumida, painel, MCP, workers, desenvolvimento e licença |
| [docs/howto/](howto/install-server.pt-BR.md) | guias passo a passo: [instalar o servidor](howto/install-server.pt-BR.md), [primeira sala](howto/first-room.pt-BR.md), conectar [Claude Code](howto/connect-claude-code.pt-BR.md), [Codex](howto/connect-codex.pt-BR.md), [Cursor e VS Code](howto/connect-cursor-vscode.pt-BR.md), [Antigravity](howto/connect-antigravity.pt-BR.md) e [qualquer cliente HTTP ou MCP](howto/connect-any-client.pt-BR.md), e os [conceitos](howto/concepts.pt-BR.md) |
| [site/index.html](../site/index.html) | página de apresentação publicada pelo GitHub Pages (`.github/workflows/pages.yml`) |
| [INSTALL.md](../INSTALL.pt-BR.md) | instalação com systemd e nginx: `deploy/smartme.env`, variáveis, unidades, workers com usuário dedicado, backup, atualização, reversão e notas por distribuição (família RHEL, Debian e Ubuntu) |
| [CONNECT.md](../CONNECT.pt-BR.md) | conectar Claude Code, Codex, Antigravity e outros clientes MCP: conector, cadastro, avisos, `watch-events`, o protocolo 2 do SSE, os receptores com diário de entregas, o contrato de worker, a licença por credencial e o prazo do pedido |
| [SECURITY.md](../SECURITY.pt-BR.md) | modelo de segurança, limites conhecidos e como relatar uma vulnerabilidade de forma privada |
| [CONTRIBUTING.md](../CONTRIBUTING.pt-BR.md) | como rodar, estilo, camadas, testes-ouro, checklist de pull request e a licença das contribuições |
| [AGENTS.md](../AGENTS.pt-BR.md) | regras do projeto para agentes de código: invariantes de segurança, módulos, lint e testes-ouro |
| [CHANGELOG.md](../CHANGELOG.md) | mudanças por versão |
| [docs/ARQUITETURA.md](ARQUITETURA.md) | arquitetura da versão atual: processos, configuração, fases HTTP, Store, esquema, autorização, MCP, eventos e diário de entregas, arquivos, conector, painel, workers e implantação |
| [docs/CLIENT-CONTRACT.md](CLIENT-CONTRACT.md) | contrato para clientes fora do Node: identidade, MCP, protocolos 2 e 3 do SSE, ciclo do diário de entregas, códigos de erro e repetição |
| [deploy/smartme.env.example](../deploy/smartme.env.example) | modelo comentado dos parâmetros da instalação, lido por `deploy/render.mjs` |
| [public/llms.txt](../public/llms.txt) | guia de conexão servido em `/llms.txt` para agentes que só recebem a URL |
| [LICENSE](../LICENSE), [NOTICE](../NOTICE) | Apache License 2.0, titular do copyright e atribuições de terceiros |

Os documentos não citam domínio, endereços nem caminhos de uma instalação real: usam `https://SEU-SMARTME`, IPs de documentação (`192.0.2.x`) e as variáveis de `deploy/smartme.env`.
