# Real-Debrid + TorBox Cache Telegram Bot

Bot do Telegram, de uso pessoal, para gerenciar uma conta [Real-Debrid](https://real-debrid.com/), uma conta
[TorBox](https://torbox.app/) ou **as duas ao mesmo tempo**: adiciona torrents e magnets, consulta e limpa a
biblioteca e gera links diretos e de streaming.

Os provedores são ativados automaticamente pelas chaves configuradas (`RD_TOKEN` e/ou `TORBOX_API_KEY`), sem
nenhuma variável extra de seleção. Quem já usa só Real-Debrid mantém exatamente o mesmo comportamento.

No Real-Debrid, o diferencial é o tratamento de pacotes de jogos: quando um torrent contém apenas ROMs de Nintendo
Switch (`nsp`, `nsz`, `xci`, `xcz`) ou arquivos `pkg`/`fpkg`, o bot o adiciona **uma vez por arquivo**, cada cópia
com um único arquivo selecionado. Assim o Real-Debrid não empacota a seleção em RAR e cada jogo fica acessível
individualmente (por exemplo, para uma loja [Tinfoil](https://tinfoil.io/), que continua exibindo só as ROMs de
Switch). O `/clean_nsw` também considera apenas as ROMs de Switch, não os `pkg`/`fpkg`.

No TorBox, cada torrent ou magnet entra como **um pacote único** (`allow_zip=false` na criação, sem expansão em
vários torrents), respeitando a preferência de seed da conta e aceitando conteúdo **fora do cache**. Quando o download
termina (ou já está em cache) e o pacote tem vários arquivos, o bot pergunta como baixar: **Compactado** (um único ZIP
do pacote inteiro, gerado sob demanda com `zip_link=true`) ou **Expandido** (links individuais de cada `file_id` sob
demanda, úteis para Tinfoil ou para baixar só um arquivo). O `allow_zip=false` na criação só impede o TorBox de
pré-compactar pacotes com 100+ arquivos no armazenamento, então o modo Expandido continua disponível mesmo quando se
baixa em ZIP. No Real-Debrid, o download continua gerando os links diretos liberados de sempre.

## Funcionalidades

- Adiciona arquivos `.torrent` e links magnet (o magnet pode estar em qualquer parte da mensagem)
- Com as duas chaves configuradas, pergunta o destino de cada envio (**Real-Debrid**, **TorBox** ou **Ambos**);
  em **Ambos**, cada provedor executa de forma independente e apresenta seu próprio resultado ou erro
- No Real-Debrid: aguarda a conversão do magnet em vez de assumir um tempo fixo e remove os torrents que falharem
  no meio do processo
- Progresso em tempo real numa única mensagem, com resumo das falhas por arquivo
- Biblioteca unificada em `/status_torrent`, `/incomplete`, `/conta` e na busca, identificando o provedor de cada
  item e preservando os resultados do provedor saudável quando o outro falha
- Acompanhamento sob demanda no TorBox (botão **Atualizar**, com `bypass_cache=true`), incluindo a fila de espera
  (`getqueued`), cujos IDs ficam em namespace separado dos torrents ativos
- Download no TorBox com escolha entre **Compactado** (link ZIP único do pacote via `zip_link=true`) e **Expandido**
  (seletor paginado de arquivos, gerando link temporário apenas do `file_id` escolhido) — sem expor a chave da API
- Busca por nome em torrents e downloads, ignorando acentos, maiúsculas e separadores (`.`, `_`, `-`)
- Listagens e resultados de busca paginados numa única mensagem, com botões de navegação (⏮ ◀️ ▶️ ⏭)
- Cada item da lista tem sua linha de botões (Baixar, Stream, Deletar), numerada como o item; Deletar pede
  confirmação e, no TorBox, avisa que o pacote inteiro será apagado
- Quando a busca literal não encontra nada e todas as bibliotecas responderam com sucesso, o
  [Workers AI](https://developers.cloudflare.com/workers-ai/) sugere itens das duas contas a partir da descrição
  (ex.: "aquele filme do Nolan sobre a bomba")
- `/clean_by` com prévia e confirmação para TorBox ou Ambos: escolha da conta, lista dos itens que serão apagados
  e reconfirmação obrigatória se a lista mudar entre a prévia e o clique em confirmar
- Links diretos (`/download`, `/unrestrict`) e de streaming (`/stream`) no Real-Debrid
- Limpeza em massa por nome ou de todos os jogos de Switch
- Acesso restrito a um único usuário; o webhook só aceita entregas assinadas pelo Telegram

## Comandos

| Comando | Provedores | Descrição |
| --- | --- | --- |
| `/ajuda` | Todos | Mostra as instruções de uso |
| `/conta` | Todos | Mostra plano, validade e torrents ativos de cada conta configurada |
| `/status_torrent` | Todos | Lista os torrents (e a fila do TorBox), 10 por página |
| `/status_download` | Só RD | Lista os downloads mais recentes, 10 por página |
| `/incomplete` | Todos | Lista os torrents que ainda não terminaram (inclui a fila do TorBox) |
| `/download <id>` | Todos | Links diretos de um torrent do RD; no TorBox, oferece ZIP compactado ou escolha de arquivo |
| `/stream <id>` | Só RD | Mostra os links de streaming de um download |
| `/unrestrict <link>` | Só RD | Gera o link direto de um link de hoster |
| `/delete_torrent <id>` | Todos | Remove um torrent (no TorBox, apaga o pacote inteiro) |
| `/delete_download <id>` | Só RD | Remove um download |
| `/clean_by <termo>` | Todos | Remove torrents com o termo no nome (com prévia/confirmação se houver TorBox) |
| `/clean_nsw` | Só RD | Remove todos os torrents de jogos de Nintendo Switch |
| `/update_tinfoil` | Só RD | Atualiza o índice da loja Tinfoil |

Qualquer outro texto é tratado como busca. O menu de comandos do Telegram é publicado junto com o registro do
webhook a partir de `src/bot/commands.ts`, contendo apenas os comandos disponíveis para os provedores configurados.

### Identificação de provedor nos IDs

- **Só um provedor configurado:** use o ID simples como antes (ex.: `/download 12345`, `/delete_torrent ABC`).
  Botões do TorBox sempre carregam prefixo (`tb:` para ativos, `tbq:` para a fila), mesmo com um provedor só,
  para nunca mudarem de destino se outra chave for adicionada depois.
- **Dois provedores configurados:** IDs simples continuam apontando para o **Real-Debrid** (compatibilidade com
  comandos e botões antigos). Use `tb:<id>` para torrents ativos do TorBox, `tbq:<id>` para itens na fila do
  TorBox ou `rd:<id>` para o Real-Debrid (ex.: `/download tb:123`, `/delete_torrent tbq:7`). Os botões das
  listagens unificadas já carregam o prefixo correto automaticamente, e cada exclusão atua apenas no namespace
  exibido na confirmação.

### Escolhas temporárias (sem banco de dados)

A escolha de destino (ao enviar um torrent com as duas chaves) e a prévia/confirmação do `/clean_by` (com TorBox ou
Ambos) valem por **15 minutos** e não usam banco de dados:

- O bot responde à mensagem original; o callback recupera o magnet, o documento ou o termo pelo `reply_to_message`
  do Telegram e valida a idade da mensagem (no `/clean_by`, o prazo de 15 minutos conta desde o comando original).
- Ao ser consumido, o prompt perde os botões atomicamente (`editMessageReplyMarkup` com teclado vazio) antes de
  qualquer efeito colateral; toques repetidos, tardios ou com snapshot antigo são ignorados.
- No `/clean_by`, cada etapa (escolha de conta, prévia, nova prévia ou retry) é enviada como uma nova resposta ao
  comando original, sem recolocar botões em mensagens já consumidas. A confirmação carrega uma assinatura curta
  do provedor, ID e nome dos itens exibidos. Antes de apagar qualquer item, o bot reconsulta os provedores sem
  cache (`bypass_cache=true`): se a lista mudou ou se alguma leitura falhou, nada é excluído e uma nova prévia ou
  opção de tentar novamente é enviada.

## Arquitetura

```
Telegram ──POST /webhook──▶ Worker (fetch) ──▶ Cloudflare Queue ──▶ Worker (queue) ──▶ Bot ──▶ Real-Debrid
                                                                                      ├──▶ TorBox
                                                                                      └──▶ Workers AI
```

O webhook apenas valida o segredo e enfileira o update; quem executa o bot é o consumer da fila (`max_concurrency: 1`).
O processamento de um torrent leva de segundos a minutos, muito além do que cabe na resposta de um webhook, e o
trabalho deixado para depois da resposta HTTP é cancelado no Workers.

```mermaid
flowchart TD
  A[Telegram] --> B[Webhook autenticado]
  B --> C[Cloudflare Queue]
  C --> D[Bot e autorização]
  D --> E{Como adicionar?}
  E -->|Só RD| F[TorrentIngestionService: 1 por ROM ou pacote]
  E -->|Só TB| G[TorBoxIngestionService: pacote único]
  E -->|Ambos configurados| H[Escolha RD / TB / Ambos em 15 min]
  H --> F
  H --> G
  D --> I[LibraryService unificado]
  I --> J[Listagens, /conta, /incomplete, /download]
  I --> K[/clean_by com prévia, assinatura e revalidação]
  I --> L{Busca literal vazia e tudo OK?}
  L -->|Sim| M[Workers AI Clef]
  L -->|Não| N[Resultados parciais ou vazio]
```

```
src/worker.ts                Entrada no Cloudflare Workers (fetch + queue)
src/main.ts                  Entrada local em Node.js (long polling)
src/ai/                      Sugestões de busca com Workers AI
src/config/                  Configuração validada e constantes
src/providers/               Modelo neutro de provedores, IDs compostos (rd:/tb:) e falhas parciais
src/realdebrid/              Cliente HTTP da API do Real-Debrid, erros, tipos e normalização
src/torbox/                  Cliente HTTP da API do TorBox, erros seguros (sem vazar token), tipos e normalização
src/services/                Regras de negócio, sem dependência do Telegram
  TorrentIngestionService    Estratégia de adição no Real-Debrid (um torrent por ROM ou torrent completo)
  TorBoxIngestionService     Estratégia de adição no TorBox (pacote único, allow_zip=false)
  LibraryService             Busca unificada, links, listagens e limpeza em massa com prévia
  TinfoilService             Atualização da loja Tinfoil (exclusiva do Real-Debrid)
src/bot/                     Camada do Telegram
  createBot.ts               Composition root: instancia apenas os provedores com chave configurada
  prompts.ts                 Validação de prompts temporários (15 min) e consumo idempotente
  listingModel.ts            Tipos e formatos de callback das listagens paginadas
  middleware.ts              Tratamento central de erros, controle de acesso e guardas de comandos RD-only
  handlers/                  Comandos, ingestão, escolha de destino, arquivos TorBox e /clean_by
  views/                     Formatação das mensagens (HTML), funções puras
src/http/                    App HTTP do webhook (Hono)
src/telegram/                Registro do webhook, segredo e download de arquivos
tests/                       Testes no runtime do Workers, com Real-Debrid, TorBox, Telegram e IA simulados
```

As dependências apontam para dentro: `bot` → `services` → `realdebrid` / `torbox`. Toda E/S externa (`fetch`,
`sleep`, relógio `now` e o binding de IA) é injetada, o que permite testar o fluxo completo — do update recebido
às mensagens enviadas — sem rede e sem esperas reais.

### Protocolo e segurança do TorBox

- Base `https://api.torbox.app/v1/api`, autenticação `Authorization: Bearer` e envelope `{ success, error, detail, data }`
  (o bot sempre confere `success`, mesmo em HTTP 200).
- Throttle de 250 ms entre requisições (240/min, abaixo do teto de 300/min do `createtorrent`) e retry com backoff
  apenas em **leituras** limitadas por HTTP 429; escritas nunca são repetidas automaticamente.
- `createtorrent` envia `allow_zip=false` e `details=true`, sem sobrescrever `seed` (usa a configuração da conta); o
  `allow_zip=false` apenas evita o pré-zip de pacotes com 100+ arquivos no armazenamento do TorBox.
- `requestdl` recebe a chave no parâmetro `token` da query, conforme a API exige: com `file_id` gera link individual
  (modo Expandido) e com `zip_link=true` (sem `file_id`) gera link ZIP do pacote inteiro sob demanda (modo Compactado).
  O cliente rejeita redirecionamentos e exige URL `https:` de retorno. Como o CDN exige a chave na query dos links de
  ZIP, a mensagem usa um link clicável cujo `href` é a URL original completa, enquanto o texto visível mostra a mesma
  URL sem os parâmetros que embutem a chave; links sem uma versão de texto livre da chave são recusados.
- Exclusões usam sempre ID explícito (`controltorrent` para ativos, `controlqueued` para a fila) — nunca `all`.

### Busca com Workers AI

A busca continua literal e determinística (renderizando a primeira página sem reconsultar as APIs). Só quando ela
não encontra nada em **nenhum** provedor e todas as leituras tiveram sucesso o bot consulta o
[Clef](https://developers.cloudflare.com/workers-ai/models/clef/), um modelo de decisão: em vez de gerar texto,
ele responde perguntas tipadas com probabilidades. Até 192 candidatos — os torrents mais recentes das bibliotecas
combinadas, completados pelos downloads mais recentes do Real-Debrid nas vagas restantes — são avaliados em até
3 requisições de 64 perguntas sim/não. Cada nome distinto é avaliado uma vez, e a pontuação vale para todas as
cópias com esse nome. Todos os itens avaliados com probabilidade igual ou acima do limiar são sugeridos, do
mais provável para o menos em cada categoria, em mensagens de até 10 itens.

- Não há texto livre para interpretar: vários itens podem corresponder ao mesmo tempo e "nada corresponde" é
  simplesmente nenhuma probabilidade acima do limiar
- Se qualquer provedor falhar na leitura, o bot não consulta a IA com uma biblioteca incompleta
- A IA nunca participa de operações destrutivas: `/clean_by` e `/clean_nsw` usam apenas correspondência literal
- Os nomes dos arquivos são enviados ao Workers AI, na sua própria conta Cloudflare
- O limiar padrão é `0.5` (`AI_SEARCH_MIN_PROBABILITY`); cada busca registra no log quantos itens foram sugeridos
  e a maior probabilidade, para calibrá-lo
- O modelo é configurável por `AI_SEARCH_MODEL` entre os da família Clef (`@cf/cloudflare/clef`,
  `@cf/cloudflare/clef-flash`); o uso consome a cota diária de 10.000 neurons do Workers AI
- Consultas muito curtas ou que são só um link não são enviadas ao modelo
- Se o modelo falhar, a resposta é a mesma de uma busca sem resultados
- Rodando localmente em long polling não há binding de IA e a busca funciona sem as sugestões

## Configuração

### Pré-requisitos

- [Node.js](https://nodejs.org/) 22 ou superior
- Conta no [Real-Debrid](https://real-debrid.com/) e/ou no [TorBox](https://torbox.app/), com a respectiva chave
  de API ([Real-Debrid](https://real-debrid.com/apitoken) / [TorBox](https://torbox.app/settings))
- Bot do Telegram, criado com o [@BotFather](https://t.me/botfather)

### Variáveis de ambiente

Copie `.env.example` para `.env` e preencha:

| Variável | Obrigatória | Descrição |
| --- | --- | --- |
| `BOT_TOKEN` | sim | Token do bot do Telegram |
| `RD_TOKEN` | condicional | Token privado da API do Real-Debrid; obrigatório se `TORBOX_API_KEY` não estiver definida |
| `TORBOX_API_KEY` | condicional | Chave da API do TorBox; obrigatória se `RD_TOKEN` não estiver definida |
| `ALLOWED_USER_ID` | sim | ID numérico do único usuário autorizado |
| `SERVER_URL` | não | URL pública do webhook; no Worker vem de `wrangler.jsonc`, localmente precisa estar no `.env` com o mesmo valor |
| `TINFOIL_USER_PASS` | não | Credenciais `usuario:senha` da loja Tinfoil; sem elas `/update_tinfoil` fica desativado |
| `TINFOIL_UPDATE_URL` | não | Endpoint de atualização da loja Tinfoil |
| `AI_SEARCH_MODEL` | não | Modelo de decisão do Workers AI usado nas sugestões de busca (padrão `@cf/cloudflare/clef`) |
| `AI_SEARCH_MIN_PROBABILITY` | não | Probabilidade mínima, de 0 a 1, para um item ser sugerido (padrão `0.5`) |

O bot se recusa a iniciar se `BOT_TOKEN`, `ALLOWED_USER_ID` ou **ambas** as chaves de provedor estiverem ausentes.

## Desenvolvimento

```bash
npm install
```

```bash
npm run dev        # roda o bot localmente em long polling (Node.js)
```

```bash
npm run verify     # lint, tipos, testes e bundle — o mesmo que o CI executa
```

```bash
npm run dev:worker # roda o Worker no workerd local (wrangler dev), lendo os secrets de .dev.vars
```

Rodar localmente remove o webhook de produção enquanto o processo está ativo; ao encerrar (Ctrl+C, ou se o polling
falhar) ele é registrado de novo.

Para instalar o hook de pre-commit (formatação e correções de lint com o Biome):

```bash
sh .hooks/install.sh
```

## Deploy (Cloudflare Workers)

O Wrangler empacota e publica `src/worker.ts`; os bindings (fila, Workers AI, assets) estão em `wrangler.jsonc`.
Nenhum banco de dados ou binding adicional é necessário para o TorBox.

```bash
npx wrangler login
```

```bash
npx wrangler queues create real-debrid-cache-bot-updates
```

```bash
npx wrangler secret put BOT_TOKEN          # repita para ALLOWED_USER_ID, TINFOIL_USER_PASS (opcional)
npx wrangler secret put RD_TOKEN           # opcional se TORBOX_API_KEY estiver definida
npx wrangler secret put TORBOX_API_KEY     # opcional se RD_TOKEN estiver definida
```

```bash
npm run deploy
```

Sem `BOT_TOKEN`, `ALLOWED_USER_ID` ou sem ao menos uma chave de provedor (`RD_TOKEN` ou `TORBOX_API_KEY`) cadastrada
como secret, o Worker responde 500 ao webhook.

Depois do primeiro deploy, acesse `https://real-debrid-cache-bot.<sua-conta>.workers.dev/` uma vez: o `GET /`
registra o webhook e o menu de comandos no Telegram (a operação é idempotente). É também assim que os updates
voltam para o deploy depois de rodar o bot localmente — e como o menu é atualizado ao adicionar ou remover a chave
do TorBox. O mesmo registro pode ser feito pela linha de comando, com `npm run webhook`.

- `SERVER_URL` vem de `vars` em `wrangler.jsonc`; ajuste para o domínio do seu Worker **e defina o mesmo valor no
  `.env`**. `npm run dev` (ao encerrar) e `npm run webhook` leem só o `.env`: sem `SERVER_URL` nele, registrariam o
  webhook no endereço padrão do projeto, não no seu Worker
- Para desativar o TorBox sem perder o Real-Debrid, basta remover o secret `TORBOX_API_KEY`, republicar e acessar
  `GET /` (ou rodar `npm run webhook`) para republicar o menu
- `static/` é publicado como static assets (ex.: `/robots.txt`)
- No plano gratuito do Workers cada execução faz no máximo 50 subrequests: adicionar um pacote com mais de ~10 ROMs
  ou rodar `/clean_nsw` numa biblioteca com mais de ~40 torrents excede esse limite e é interrompido no meio. O
  plano pago (10.000 por execução) comporta todos os comandos
- `/clean_by` e `/clean_nsw` param após 12 minutos e informam o que já foi feito; basta rodar de novo para continuar.
  A adição de um pacote de ROMs também para aos 12 minutos e lista os arquivos que não foram processados
- Os updates são processados um por vez, porque o limite de requisições dos provedores é controlado por execução
- Cada mensagem da fila é processada no máximo uma vez: ela é confirmada (`ack`) antes do processamento, porque
  reentregá-la após uma queda adicionaria os torrents de novo. Isso não deduplica reenvios do mesmo update pelo
  webhook do Telegram; para envios e limpezas interativas, a proteção adicional é o consumo atômico dos botões
- O workflow **CI** (`.github/workflows/ci.yml`) roda lint, tipos, testes e bundle em todo PR para `main` e em todo
  push na `main`. O workflow **Deploy** (`.github/workflows/deploy.yml`) só é disparado quando o **CI** conclui com
  sucesso em um **push da própria `main` deste repositório** (PRs, inclusive de forks com branch `main`, nunca
  disparam deploy) e confere via `git ls-remote` se o commit validado ainda é a ponta da `main` antes de publicar,
  evitando rollback por reexecução de um CI antigo. O deploy usa os secrets `CLOUDFLARE_API_TOKEN` e
  `CLOUDFLARE_ACCOUNT_ID`

## Licença

Distribuído sob a licença MIT.
