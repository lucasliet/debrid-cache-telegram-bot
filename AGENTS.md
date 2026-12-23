# AGENTS.md — Real-Debrid + TorBox Cache Telegram Bot

Fonte única de verdade para agentes neste repositório. Leia também `README.md` para visão de produto, variáveis de ambiente e deploy.

## Visão geral

Bot pessoal de Telegram para gerenciar **Real-Debrid** e/ou **TorBox**, executado em **Cloudflare Workers** (TypeScript nativo, sem `nodejs_compat`).

- **Runtime e libs:** Cloudflare Workers (`workerd`), grammY (`Bot<Context>`), Hono (webhook HTTP), Cloudflare Queue (`max_concurrency: 1`), Workers AI (Clef, busca semântica opcional).
- **Linguagem:** respostas ao usuário, documentação e commits em **português (pt-BR)**; código, identificadores, tipos e nomes de testes em **inglês**.

## Comandos obrigatórios

```bash
npm run verify     # obrigatório antes de concluir: biome check + wrangler types && tsc --noEmit + vitest run + wrangler deploy --dry-run
npm test           # suíte Vitest dentro do workerd (@cloudflare/vitest-plugin)
npm run lint       # Biome (tabs, aspas simples, ponto e vírgula, linha até 160 colunas)
npm run typecheck  # gera worker-configuration.d.ts e valida TypeScript strict
npm run build      # bundle seco do Worker em dist/
```

## Arquitetura e fronteiras de módulos

```
Telegram → http/createWebhookApp.ts → queue.ts → bot/createBot.ts → bot/handlers/* → services/* → realdebrid/* | torbox/*
```

- `src/worker.ts`: entrada do Worker (`fetch` e `queue`). Reutiliza o bot por `SingleValueCache` indexado pela configuração serializada.
- `src/queue.ts`: faz `ack()` **antes** de processar (trabalho não é idempotente; reentrega adicionaria torrents de novo).
- `src/config/environment.ts`: valida `BOT_TOKEN`, `ALLOWED_USER_ID` e exige ao menos um provedor (`RD_TOKEN` e/ou `TORBOX_API_KEY`).
- `src/providers/model.ts`: modelo neutro (`ProviderId`, `ProviderRef`, `UnifiedTorrent`, `ProviderFailure`) e roteamento de IDs.
- `src/realdebrid/` e `src/torbox/`: clientes HTTP finos, erros, tipos e normalização (`model.ts`) de cada provedor. Não conhecem Telegram.
- `src/services/`:
  - `TorrentIngestionService.ts`: exclusivo do Real-Debrid (expande pacotes só de ROMs Switch/`pkg`/`fpkg` em um torrent por arquivo; demais viram bundle com todos os arquivos).
  - `TorBoxIngestionService.ts`: pacote único no TorBox (`allow_zip=false` na criação — só evita pré-zip de pacotes de 100+ arquivos no armazenamento —, sem sobrescrever `seed`, sem expansão em vários torrents e sem pré-checagem de cache).
  - `LibraryService.ts`: consultas unificadas, busca literal + fallback de IA, links e limpeza em massa (`previewBulkDelete` / `executeBulkDelete`).
- `src/bot/`:
  - `createBot.ts`: composition root; instancia apenas os clientes dos provedores configurados.
  - `handlers/`: comandos (`library.ts`), listagens e ações (`listings.ts`), arquivos TorBox (`torbox.ts`), `/clean_by` (`cleanBy.ts`), entrada (`ingestion.ts`) e escolha de destino (`ingestionDestination.ts`).
  - `views/`: funções puras de formatação HTML.
  - `prompts.ts` e `listingModel.ts`: primitivas de prompts temporários e protocolo de callbacks das listagens.

Mantenha arquivos pequenos e coesos por domínio. Evite imports circulares e estado global mutável; injete `fetch`, `sleep`, `now` e `ai` via `BotOptions`/construtores.

## Provedores, namespaces e IDs compostos

- **Habilitação:** pela presença das chaves, sem variável extra de seleção. Com apenas RD, preserve exatamente o comportamento legado (paginação remota, callbacks simples e `/clean_by` imediato).
- **Comandos exclusivos do RD** (`/status_download`, `/stream`, `/unrestrict`, `/delete_download`, `/clean_nsw`, `/update_tinfoil`): proteja com `requireRealDebrid` e oculte do menu/ajuda quando RD não estiver configurado.
- **IDs em comandos digitados (`parseRef`):** `tb:<id>` (ativo TorBox), `tbq:<id>` (fila TorBox), `rd:<id>` (RD). ID simples vai para o único provedor ativo, ou para RD quando ambos existem.
- **IDs em callbacks (`parseCallbackRef`):** ID simples é **sempre** legado do RD; se RD não estiver ativo, rejeite. Botões do TorBox são **sempre** emitidos com `tb:` ou `tbq:`, mesmo em instalações só TorBox.
- **Namespaces do TorBox:** ativos (`tb:`) e fila (`tbq:`) têm sequências numéricas independentes. Exclusões e confirmações devem agir estritamente no namespace do callback (`controltorrent` vs `controlqueued`); nunca use `all` nem reconsulte para trocar de namespace.
- **Download no TorBox oferece Compactado e Expandido:** torrents ativos com mais de um arquivo abrem escolha entre **Compactado (ZIP)** (callback `tbz:<id>` → `requestdl` com `zip_link=true` e sem `file_id`) e **Expandido** (`tbf:` → seletor paginado de arquivos, links individuais `tbd:tb:<id>:<file_id>`). `zip_link=true` funciona junto com `allow_zip=false` na criação. Nunca remova um modo em favor do outro: o usuário escolhe a cada download. No Real-Debrid, `x:dl`, `g:` e `/download` permanecem inalterados gerando links diretos liberados.
- **Falhas parciais:** consultas unificadas usam `allSettled`/leituras isoladas para preservar o provedor saudável. A busca com IA só roda se a busca literal estiver vazia **e** todas as leituras tiverem sucesso. A primeira página da busca literal reutiliza os itens já carregados (`PrefetchedPage`).

## Segurança e segredos

- **Nunca** leia, imprima ou versione `.env`, `.dev.vars`, tokens ou arquivos de credenciais.
- **Nunca** adicione atribuição de agente/IA em commits (`Co-Authored-By`, `Claude-Session`, etc.). Use Conventional Commits (`feat(escopo): ...`, `fix(escopo): ...`, `ci: ...`).
- **TorBox `requestdl`:** a chave vai na query `token`. Use `redirect: 'manual'` (o `workerd` não suporta `redirect: 'error'`) e exija URL de retorno `https:`. O CDN **exige a chave na query dos links de ZIP**: entregue `TorBoxDownloadLink` com `href` = URL original completa (âncora clicável via helper `link()` de `html.ts`) e `label` = mesma URL sem os parâmetros que embutem a chave, usado como texto visível. Rejeite se não for possível gerar um `label` sem chave (ex.: chave no path). A chave pode existir **somente no `href`**, jamais no texto visível.
- **Erros e logs:** nunca interpole valores brutos de respostas externas em exceções ou diagnósticos (`TorBoxError` valida `error` por formato, sanitiza `detail` e `torboxId` não ecoa o valor recebido). A chave jamais pode aparecer em `message`, `diagnostic` ou `console.*`.
- **Operações destrutivas:** `/clean_by` usa apenas correspondência literal sobre `UnifiedTorrent.originalName` (nome real reportado pelo provedor; itens sem nome resolvido nunca casam por hash ou rótulo sintético), mínimo 3 caracteres normalizados, nunca IA nem arquivos internos/fila. A assinatura da prévia é o fingerprint de JSON canônico `[provider, id, name]` ordenado, revalidada com `bypass_cache: true` antes de excluir. Exclusões individuais (`x:ry`) também revalidam o alvo fresco no provedor antes de chamar a API.

## Limites do Telegram e prompts temporários (15 min)

- `callback_data` ≤ **64 bytes** UTF-8; mensagens ≤ **4096 caracteres já escapados em HTML** e ≤ **100 entidades** (`<b>`, `<code>`, `<a>`).
- Truncar texto antes de escapar não basta (`&` vira `&amp;`): use `escapeAndTruncate` em cards, seletor de arquivos e prévias.
- **Consumo atômico:** antes de qualquer efeito colateral, chame `claimPrompt(ctx)` (`editMessageReplyMarkup` com teclado vazio). Se retornar `false` ("message is not modified"), outro toque já consumiu o prompt — aborte sem repetir a operação.
- **Monotonicidade do teclado:** uma mensagem de prompt consumida **nunca** deve receber novos botões (nem ao cancelar). A confirmação de exclusão individual (`x:rm`) abre em mensagem própria (`x:cx` cancela consumindo-a), e próximas etapas (listagem pós-exclusão, nova prévia ou retry do `/clean_by`) são enviadas como **nova mensagem**, mantendo o `reply_to_message` e, no `/clean_by`, o prazo de 15 minutos ancorado à mensagem original.
- **Cosméticos não bloqueiam trabalho:** atualizações de progresso/texto (`editHtml`, `updatePrompt`) e `answerCallbackQuery` (`answerSilently`) devem capturar e logar falhas sem abortar a gravação nos provedores. Em "Ambos", use `Promise.allSettled` para independência real.

## Testes

- **100% offline:** jamais chame APIs reais de provedores, Telegram ou IA. Use `FakeRealDebrid`, `FakeTorBox` e o harness `startBot` (`tests/support/`), que valida HTML, 4096 chars, 100 entidades, 64 bytes de callback e entrega `reply_to_message` realista (sequencial único de `message_id`).
- Todo bug corrigido exige teste de regressão; todo novo comportamento exige cobertura.
- **Nomes de arquivos por domínio/comportamento** (`cleanBy.test.ts`, `torboxIngestion.test.ts`, `torboxLibrary.test.ts`, `TorBoxClient.test.ts`), nunca por rodada de revisão ou processo (`review*`, `round*`, `fix*`). Nomes de teste descrevem o comportamento esperado, sem códigos de achado (`R1:`, `S2:`).

## CI/CD

- `.github/workflows/ci.yml` (`CI`): roda em `push` na `main` e `pull_request` para `main` (lint, tipos, testes e bundle).
- `.github/workflows/deploy.yml` (`Deploy`): dispara via `workflow_run` somente quando `CI` conclui com `success`, `event == 'push'`, `head_branch == 'main'` e `head_repository.full_name == github.repository`. Antes de publicar, confere via `git ls-remote` se `head_sha` ainda é a ponta da `main`, evitando rollback por reexecução de CI antigo.
