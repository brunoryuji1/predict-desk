# predict-desk

Mesa de operação de e-sports (Dota 2, CS2, LoL, Valorant) na Polymarket, focada em **latência baixa e zero erros de ordem**.

## Arquitetura

```
navegador (SolidJS) ──WebSocket direto──▶ Polymarket market WS   (books ao vivo, sem intermediário)
      │
      │ HTTP/WS local (127.0.0.1)
      ▼
servidor local (Bun + TS, SDK oficial @polymarket/client)
      ├─ conexão TLS sempre quente com o CLOB (keep-alive a cada 10 s)
      ├─ credenciais CLOB em cache (.secrets/, sem assinatura L1 a cada boot)
      ├─ ordens FAK/FOK com preço limite vindo do book ao vivo (sem ida extra para estimar)
      ├─ idempotência por clientId (clique duplo nunca vira ordem dupla)
      ├─ canal privado "user" (ordens/fills) com reconexão + ressincronização REST
      └─ partidas (Gamma), holders (Data API), saldo e posições em memória
```

Por que é mais rápido que a versão em Cloudflare Workers: cada ordem saía de um Worker sem conexão aberta
com o CLOB (Londres), pagando handshake TCP+TLS a cada envio. Aqui a conexão já está aberta, o preço limite
já é conhecido, e o book chega direto da Polymarket no navegador, renderizado no máximo 1x por frame.

## Rodando

Requisito: [Bun](https://bun.sh) 1.2+.

```bash
cp .dev.vars.example .dev.vars   # preencha (ou use o seu .dev.vars existente)
bun run setup                    # instala e compila a interface
bun run start                    # abre em http://127.0.0.1:8787
```

Ordens reais ficam **desligadas** até você colocar `TRADING_ENABLED=1` no `.dev.vars` e reiniciar.

### Uso
- Clique numa partida à esquerda para abri-la na mesa (até 3 ao mesmo tempo).
- **Clique numa linha do book** = compra o stake aceitando até aquele preço (varre os níveis acima).
- **Botão "Comprar"** = compra no melhor preço + tolerância de slippage (3 ticks por padrão).
- **Cashout** = vende a posição inteira no melhor bid (valor de cashout calculado ao vivo no book).
- Atalhos: `1`–`4` escolhem o stake, `P` abre todas as posições.
- O topo mostra a saúde de tudo: servidor, conta, ping do book, RTT do CLOB, lag do último evento, canal de fills.
- Cada ordem mostra o tempo total (clique → confirmação) e o tempo no servidor.

### Envio de ordens (estados)
Cada ordem mostra um aviso ao vivo e sempre termina num destes estados. O book nunca fica travado: o servidor responde em no máximo ~25 s.
- **enviando…** → **processando na corretora…** (atraso de matching dos mercados de esporte) → **enviada** (executada, parcial, nada executado ou no book).
- **falhou**: com o motivo e se chegou ou não à corretora. Botão **Tentar de novo** (manda uma ordem nova; só aparece quando nada foi executado).
- **sem resposta, verificando na corretora…**: a resposta do envio se perdeu; o servidor pergunta à corretora pelo ID da ordem (hash calculado na assinatura) se ela chegou e quanto executou.
- **sem confirmação** (travada): nem a verificação respondeu. Botões **Verificar de novo** e **Reenviar a mesma ordem** (reenvia a ordem já assinada: a corretora nunca executa o mesmo ID duas vezes, então não duplica). Enviar outra ordem no mesmo lado pede confirmação antes.

Para ver na tela sem chaves: `MOCK_ORDER=travada bun run mock` (ou `falhou`).

### Testar sem chaves
`bun run mock` sobe um servidor com dados falsos. No console do navegador:
`localStorage.setItem("pd:marketWs","ws://127.0.0.1:8787/mock-market"); location.reload()`
(para voltar ao real: `localStorage.removeItem("pd:marketWs")`).

## Segurança
- `.dev.vars` e `.secrets/` estão no `.gitignore`. Nenhuma chave vai para o navegador.
- O servidor só escuta em `127.0.0.1` e exige um token local + checagem de Origin, para que nenhum site
  aberto no seu navegador consiga mandar ordens para ele.
- Limite por ordem configurável (`MAX_ORDER_USD`) e confirmação para stakes grandes.
