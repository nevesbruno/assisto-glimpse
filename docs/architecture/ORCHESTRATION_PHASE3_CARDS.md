# Partição da fase 3 da orquestração

Cards da fase 3 do [ADR de despacho e superfície](ADR-orchestration-dispatch-and-surface.md). As regras de execução são as da [partição da fase 2](ORCHESTRATION_PHASE2_CARDS.md): TDD, `pnpm build:cli` antes do vitest quando o card toca CLI ou contratos, `pnpm arch:test` e `pnpm verify:quick` antes do commit, revisão por agente diferente do autor, e o ADR atualizado no mesmo diff quando o contrato muda.

Ordem: F3-02b1 (backend do pedido) precede F3-02b2 (cartão na janela). F3-04 (ponta a ponta) consome os dois. Peer e mensagem entre orquestradores ficam no F3-05.

### F3-02b1 Pedido de conexão por conversa

| Campo | Valor |
| --- | --- |
| Objetivo | O orquestrador pede ligação por conversa (`opencove orch connect`), a ligação nasce `requested` e só o clique do usuário a ativa. TTL de 30 minutos. |
| Papel | dev-backend |
| Depende de | F3-02a, entregue em `afc10edb` |
| Decisão | D021 em `docs/knowledge/11-decisoes-e-criticas.md`: TTL de 30 min checado na resposta e na leitura, com varredura no boot; peer no F3-05. O L5 do ADR ainda diz "sem prazo" e é atualizado neste card. |

**Escopo**

- Operações novas: `orch.link.request` (kind `command`, scope `interact`) e `orch.link.respond` (kind `command`, scope `admin`).
- `orch.link.request`: `requestId` (uuid), `to` (título ou id do nó, 1 a 200), `reason` (1 a 500), `kind` opcional com padrão `executor`. `peer` é recusado com `common.invalid_input` até o F3-05.
- `orch.link.respond`: `linkId` (uuid), `decision` (`accept` ou `decline`).
- CLI: `opencove orch connect --to <alvo> --reason <texto>`. Sem subcomando de resposta: responder é só do usuário, pela interface.
- Fora do escopo: cartão na janela de aprovações (F3-02b2), peer, mensagem, e qualquer coluna nova.

**Desenho**

- TTL derivado de `requested_at` mais `ORCHESTRATION_LINK_REQUEST_TTL_MS` (30 min) em `domain/agentLink.ts`. Sem coluna de expiração, sem bump de `DB_SCHEMA_VERSION`: o banco já em 16 não muda de forma.
- `close_reason` ganha `expired`, tipado em `agentLink.ts` e no enum do DTO. Pedido vencido fecha com `expired`, nunca com `declined`.
- Domínio: `createRequestedLink` reusa a validação L2 de `createExecutorLink` (provedor, nós distintos, mesmo projeto, executor nunca despacha) e gera `state: 'requested'`, `origin: 'conversation_request'`, `requestReason` e `requestedAt`. A exclusividade L1 de ligação ativa não se aplica ao pedido, e é revalidada na aceitação.
- Dedupe: dentro de `ctx.runExclusive(executorNodeId)`, pedido existente do mesmo par (`requested` ou `active`) devolve `{ linkId, state, duplicate: true }` sem inserir linha nova. Nenhum índice único novo: a criação de índice falharia no boot de um banco com par duplicado, e o `runExclusive` já serializa o alvo.
- `respond` accept: revalida estado `requested`, TTL, L1 e L2 na mesma seção exclusiva, muda para `active` por CAS de `revision` e chama `activateLinkedExecutor`. Falha de runtime fecha com `spawn_failed`, igual ao `linkCreate`.
- `respond` decline: CAS para `closed` com `declined`.
- Pedido vencido na resposta: fecha com `expired` e devolve `orch.link_invalid` com `details.reason = 'expired'`. Pedido em outro estado: `orch.link_invalid` com `details.state`.
- Leitura e boot: `expireRequestedLinks(ctx)` roda em `finishBoot` e antes de `listLinks`, fechando vencidos por CAS e publicando `linksRevision`.
- Espelho e canvas seguem só com `active`. `listRequested()` é leitura nova do repositório, usada pelo sweep e entregue pronta para o F3-02b2.
- Resolução de `to`: id do nó primeiro, depois título exato no projeto do orquestrador. Ambíguo ou ausente devolve `common.invalid_input` com `details.candidates` (id, título, provedor).
- Autorização: `orch.link.request` exige grant de agente com provedor de orquestrador (o CLI do agente); executor e usuário por bearer caem em `orch.forbidden`, e o `sessionGrantPolicy.ts` permite a operação ao grant para o gate fino ficar em `orchestrationAuthorization.ts`. `orch.link.respond` é admin, só do usuário. `SESSION_GRANT_POLICY_VERSION` não muda: a operação é nova e nenhuma permissão existente afrouxa.
- Contrato do ADR: L5 reescrito com o TTL, `expired` na lista de motivos, e as duas operações saem da marca "(fase 3)" da tabela.

**Aceite verificável**

- Pedido de orquestrador para executor válido cria uma linha `requested` com `requested_at` e `request_reason`, e nenhum serviço sobe.
- Segundo pedido do mesmo par devolve a mesma linha com `duplicate: true` e uma linha só no banco, inclusive com as duas chamadas concorrentes.
- `accept` antes dos 30 min ativa a ligação e sobe o serviço; `decline` fecha com `declined`; nenhum dos dois altera outras ligações.
- Pedido com 30 min ou mais é fechado com `expired` na resposta, na leitura e no boot, e nunca ativa.
- `respond` repetido ou sobre ligação já fechada devolve `orch.link_invalid` sem efeito colateral.
- Alvo por título ambíguo devolve candidatos e não cria linha.
- `orch.link.request` exige identidade de agente orquestrador: usuário por bearer e agente executor recebem `orch.forbidden`; o grant de um orquestrador pede, e só o clique do usuário ativa. `orch.link.respond` é do usuário.
- CLI imprime o `linkId` e o estado `requested`; `--peer` sai 1 com `common.invalid_input`.
- Testes de contagem do registry e de help da CLI atualizados (170 para 172, 12 para 14 operações orch).

**Verificação**

`pnpm build:cli` e depois, no escopo: `vitest run tests/unit/contexts/orchestration tests/integration/orchestration tests/unit/app/orchestrationHandlers.spec.ts tests/unit/app/cliOrch.spec.ts tests/contract/controlSurface`. `pnpm arch:test`. `pnpm verify:quick` antes do commit.

### Críticas ao plano

- **TTL sem coluna** depende do relógio do Worker e de `requested_at`, que é sempre gravado pelo servidor. Se a máquina hibernar mais que o TTL, o pedido morre no boot seguinte, o que é o comportamento desejado. A alternativa com coluna `expires_at` custaria migração de schema 17 para ganhar nada.
- **Dedupe sem índice** deixa a garantia só no `runExclusive`. Dois processos Worker no mesmo banco (segunda instância do app) furariam a serialização em memória. É o mesmo risco que as outras operações de link já correm hoje, e o índice único de ativos também não cobre pedidos. Endurecer isso pede um índice parcial novo, avaliado no F3-02b2 junto com a UI.
- **Recusar peer agora** evita metade do contrato, mas deixa `kind` no input sem uso real e sem teste de caso positivo. O campo entra já validado para não mudar assinatura no F3-05.

### F3-02b2 Cartão do pedido na janela de aprovações

| Campo | Valor |
| --- | --- |
| Objetivo | O usuário vê o pedido de conexão na janela de aprovações e decide com um clique, sem consulta nova e sem polling. |
| Papel | dev-fullstack |
| Depende de | F3-02b1 (`ced28044`) |

**Escopo**

- `orch.approval.list` passa a devolver `requests` no topo do resultado, além de `links`. Schema estrito em `src/shared/contracts/dto/orchestrationAttention.ts`: `linkId`, `orchestratorNodeId`, `orchestratorTitle`, `executorNodeId`, `executorTitle`, `provider`, `reason`, `requestedAt` e `expiresAt`.
- `pendingAttention.ts` monta a lista a partir de `listRequested()` mais as títulos dos nós via `deps.nodes.findNode`. Pedido vencido pelo relógio do contexto é omitido, sem escrita: o fechamento continua no sweep do boot e do `orch.link.list`.
- Só principal `user` recebe `requests`; principal de agente recebe lista vazia, para não expor pedido de terceiros.
- Janela: seção nova acima das seções por link, oculta quando vazia, com `data-testid="orchestration-requests"`. Cartão com título "A quer se conectar a X", motivo, botão permitir (`primary`) e recusar (`ghost`), chave de `inFlight` própria `request:<linkId>`, e `data-testid="orchestration-request-accept-<linkId>"` e `...-decline-<linkId>`.
- A contagem de itens da janela e o auto-fechamento passam a considerar `requests`, para a janela não fechar sozinha com um pedido pendente e sem link ativo.
- O Control Center passa a mostrar o pedido pendente e a abrir a janela mesmo quando o executor não tem link ativo, senão o cartão fica inalcançável.
- Aceite e recusa chamam `orch.link.respond`. Erro `orch.link_invalid` com `details.reason = 'expired'` vira aviso e releitura; `orch.not_linked` também relê.
- Sem timer: o cartão some na próxima leitura (evento `orchestration.links.updated`, reabertura ou resposta). O caminho de erro cobre o clique em pedido vencido.
- i18n em `en.orchestration.ts` e `zh-CN.orchestration.ts`, sem chave nova só em inglês.

**Aceite verificável**

- Pedido pendente aparece na janela com os dois títulos e o motivo, sem link ativo do executor.
- Permitir ativa a ligação, o cartão sai e a seta aparece; recusar fecha com `declined` e o cartão sai.
- Pedido com 30 min ou mais não aparece em nenhuma leitura de atenção.
- Clique em pedido vencido devolve aviso, relê e o cartão desaparece, sem fechar a janela.
- Clique duplo em permitir envia uma única resposta e o botão fica `loading` durante o voo.
- Principal de agente chamando `orch.approval.list` recebe `requests` vazio.
- Testes: `pendingAttention.spec.ts`, `orchestrationAttentionStore.spec.ts`, `OrchestrationApprovalsWindow.spec.tsx` e o contrato `orch.attention.contract.spec.ts`.

**Verificação**

`pnpm build:cli` e depois `vitest run tests/unit/contexts/orchestration tests/contract/controlSurface/orch.attention.contract.spec.ts src/app/renderer/shell/components/OrchestrationApprovalsWindow.spec.tsx`. `pnpm arch:test` e `pnpm check` antes do commit.


### F3-04 Tarefa real de ponta a ponta

| Campo | Valor |
| --- | --- |
| Objetivo | Um maestro `claude-code` liga dois executores por conversa, despacha trabalho real, recebe o aviso e lê o resultado, sem tocar no terminal do app. Custo medido uma vez. |
| Papel | execução do Bruno, com o agente acompanhando e registrando evidência |
| Depende de | F3-02b1, F3-02b2 e o build de 3 dez 15:50 (`dist/linux-unpacked`, já com os dois cards) |

**Preparação**

- Projeto novo em `/tmp/opencode/glimpse/f3-04/run`, vazio.
- Três nós: `orq` (claude-code, Sonnet pelo `~/.claude/settings.json`), `exec-a` (codex) e `exec-b` (opencode). Os dois executores já estão autenticados na máquina.
- Abrir o terminal do `orq` e confirmar que `opencove orch status` responde com lista vazia.

**Roteiro**

1. Ligar o primeiro executor por conversa, do terminal do `orq`: `opencove orch connect --to "exec-a" --reason "F3-04 ligação A"`. O cartão aparece na janela de aprovações do Control Center; clicar Permitir. Conferir com `opencove orch status` que `exec-a` está ativo e sem despacho aberto.
2. Repetir para `exec-b`, com motivo próprio.
3. Despacho real A: `opencove orch dispatch --to exec-a --text "Crie o arquivo f3-04-a.md com um parágrafo explicando o que é um despacho de orquestração."`. Guardar o `dispatchId` impresso, esperar o aviso e ler o resultado com `opencove agent read --node exec-a`.
4. Despacho real B: `opencove orch dispatch --to exec-b --text "Crie o arquivo f3-04-b.md com três linhas listando os arquivos do diretório atual."`. Mesma coleta.
5. Fechar com `opencove orch close --to exec-a` e o mesmo para `exec-b`. Reabrir o projeto e conferir que a conversa e o scrollback continuam lá.

**Custo**

- Orquestrador: `/cost` no terminal do `claude` ou a soma dos campos `usage` em `~/.claude/projects/<projeto>/*.jsonl`.
- Executor codex: contagem de tokens nos JSONL de `~/.codex/sessions/2026/`.
- Executor opencode: `opencode stats`.
- Registrar total em dólar, por papel, e o tempo de parede de cada despacho.

**Aceite verificável**

- Duas ligações ativas criadas só pelo clique no cartão, sem terminal do app.
- Dois despachos aceitos, dois avisos recebidos e dois resultados lidos, com `dispatchId` inteiro no relatório.
- Nenhum despacho perdido ou duplicado depois de fechar e reabrir.
- Scrollback e conversa intactos no nó do executor.
- Custo total em dólar registrado, com token de entrada e saída por papel.
- Nenhum nó termina em `exited` por falha de serviço.

**Riscos**

- Pedido com mais de 30 minutos expira; repetir o `orch connect` devolve o mesmo `linkId` enquanto a linha existir.
- Executor com despacho em voo recusa o próximo; `orch status` mostra `admissao=bloqueada`.
- Nó aberto antes de hoje ainda herda Opus; reabrir para pegar Sonnet.
- Falha de runtime no aceite fecha a ligação com `spawn_failed`; nesse caso registrar o erro do serviço e não repetir às cegas.

