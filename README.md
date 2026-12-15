# a2afs: o A2A como sistema de arquivos 9P

Protótipo em que as duas pontas são programas do Plan 9 (plan9port, sem VM e sem tela):

- **ponta do agente**: `a2afs`, um servidor 9P em C com o lib9p, e o agente `pesquisador`, escrito em rc;
- **ponta do cliente**: o agente montado em `/n/agents/pesquisador` pelo `9pfuse`, o plumber e as ferramentas `a2a/*` em rc, no molde do upas: `marshal`, um `show` no formato do Mail, `seetask` e um `faces` de terminal.

Cada ponta tem o seu `$NAMESPACE` (o diretório onde o plan9port posta os serviços), e a única ligação entre elas é 9P por TCP. Não há HTTP, JSON, SSE nem Base64 em lugar nenhum.

```
 ponta do agente (/tmp/ns.agente)              ponta do cliente (/tmp/ns.cliente)
 ┌──────────────────────────────┐   9P/TCP    ┌───────────────────────────────────┐
 │ pesquisador (rc)             │             │ 9pfuse → /n/agents/pesquisador    │
 │   └ 9p: queue, in, out, ctl  │             │ a2a/marshal, a2a/show (cat, cp…)  │
 │ a2afs ── visão do agente ────┤             │ a2a/seetask ── plumb → seetask    │
 │       ── visão do cliente ───┼─────────────┤ plumber: seetask showtask edit    │
 └──────────────────────────────┘  127.0.0.1  │          image… → a2a/faces, …    │
                                    :5640     └───────────────────────────────────┘
```

## Como rodar

É preciso ter o plan9port em `/usr/local/plan9` e FUSE (`fusermount`), além de `setsid` e `pgrep`. Só funciona no Linux.

```sh
cd src && mk install && cd ..   # a2afs, barras e plumbcat em bin/
./rodar                         # sobe as duas pontas; logs em /tmp/a2afs.run
./demo                          # percorre tudo; a saída de referência está em demo.saida
./parar
```

Para usar à mão, no rc:

```rc
path=($PLAN9/bin `{pwd}^/bin `{pwd}^/cliente $path)
NAMESPACE=/tmp/ns.cliente
echo 'To: pesquisador

Analise /usr/local/plan9/src/cmd/cat.c' | a2a/marshal     # → /n/agents/pesquisador/tasks/1
cat /n/agents/pesquisador/tasks/1/wait                     # → input-required
a2a/show /n/agents/pesquisador/tasks/1
echo 'To: pesquisador
Task: 1

sim' | a2a/marshal
```

## A árvore

Visão do cliente, a que vai pela rede:

```
/n/agents/pesquisador/
├── card                      o AgentCard em ndb
├── skills/<id>/              name description tags examples
├── events                    log de todas as tarefas ("<n> state <s>", ...), nunca termina
└── tasks/
    ├── clone                 abrir aloca uma tarefa; o fd vira o ctl dela (como /net/tcp/clone)
    └── <n>/
        ├── ctl               part <tipo> [arquivo] | context <id> | ref <taskId> | send | cancel
        ├── draft             bytes da parte corrente da mensagem em composição
        ├── id  context       taskId e contextId do A2A
        ├── status            state, timestamp e message: um snapshot por open
        ├── statusmsg         o texto do input-required ou auth-required
        ├── events            log da tarefa; o offset é o cursor; EOF no estado terminal
        ├── wait              bloqueia até estado terminal ou interrompido
        ├── history/<k>/      role id ref <p>/{type,filename,body}
        └── artifacts/<k>/    id name type body
```

A visão do agente fica só no namespace dele (`a2afs.agent`). É a mesma árvore sem `clone` e `draft`, com mais três arquivos:

- `queue`: cada open+read devolve uma tarefa com mensagem nova e bloqueia se não houver;
- `tasks/<n>/in`: o texto da última mensagem do usuário;
- `tasks/<n>/out`: os bytes do artefato corrente.

O `ctl` do agente aceita `state <s> | say <texto> | ask <texto> | auth <texto> | artifact <nome> <tipo> | done`.

Como no upas/fs, um nome com ponto que não existe é truncado no ponto: `body.md` e `body.png` são `body`. É assim que o plumber reconhece o tipo do artefato.

## Como o Mail se traduz

| upas/Mail | a2afs |
|---|---|
| `upas/fs` em `/mail/fs` | `a2afs` montado em `/n/agents/<agente>` |
| `/mail/fs/mbox/42/` | `/n/agents/pesquisador/tasks/1/` |
| `upas/marshal` (`To:`, `Attach:`) | `a2a/marshal` (`To:`, `Task:`, `Attach:`) |
| janela de mensagem do Mail | `a2a/show`: cabeçalho, conversa, `===>` e `cp` |
| `===> 2/ (image/jpeg) [file]` + `cp …/body.jpg` | `===> 3/ tamanhos (image/png) [artifact]` + `cp …/body.png` |
| porta `seemail`, faces | porta `seetask`, `a2a/seetask` + `a2a/faces` |
| porta `showmail` | porta `showtask` |
| abrir anexo: plumb → `edit`/`image` | abrir artefato: as mesmas regras do `basic` |

## O que o demo mostra

O arquivo `demo.saida` é a transcrição de uma execução completa:

0. as duas pontas, cada uma no seu namespace, e as duas visões;
1. a descoberta: `card` e `skills/` são arquivos;
2. uma tarefa nova: o `marshal` abre `clone`, compõe no `draft`, manda `send`, e o `wait` devolve `input-required`;
3. a resposta na mesma tarefa, que termina com três artefatos (`text/markdown`, `text/csv`, `image/png`);
4. o streaming: `events` é um log, e quem guardou o offset continua do byte seguinte (`dd -iseek`);
5. abrir os artefatos: `plumb body.md` vai para `edit`, `plumb body.png` para `image`, `plumb tasks/1` para `showtask`, e a linha `cp` funciona;
6. um anexo: os bytes de um arquivo do cliente vão numa parte `text/x-csrc`, sem Base64;
7. o Tflush: matar um `9p read` bloqueado cancela a leitura no servidor;
8. um cancelamento no meio do streaming: o `out` seguinte do agente falha com `task canceled`, e ele para;
9. a continuação: responder a uma tarefa terminal abre outra no mesmo `context`, com `history/1/ref` apontando para a antiga;
10. a rejeição: sem arquivo `.c`, o agente devolve `rejected`.

O gráfico que o agente produz é desenhado pelo `bin/barras` com a libmemdraw e uma subfonte do plan9port, sem tela; veja `exemplos/tamanhos-exec.png`.

## Testes no Pi

Em `testes/pi/` ficam testes de ponta a ponta em que o cliente A2A é o [Pi](https://pi.dev), um harness de agente de código. O `pi` roda de verdade (`pi --mode json`) e fala com o agente só pelas ferramentas `read`, `write`, `ls` e `bash` sobre `/n/agents/pesquisador`, sem SDK do A2A e sem ferramenta própria.

Só o modelo é trocado. A extensão `roteiro.mjs` registra o provedor faux do `pi-ai`, e quem responde é um roteiro de `cenarios.mjs`. O roteiro é um gerador: cada `yield` é uma chamada de ferramenta, e o passo seguinte depende do que ela devolveu, como faria um modelo (o número da tarefa sai do `clone`, o estado sai do `wait`). Não há chave de API nem rede, e cada execução dá o mesmo resultado.

```sh
cd src && mk install && cd ..
cd testes/pi && npm install     # o Pi e o pi-ai, fixos na 1.10.0
npm test                        # cerca de um minuto
```

É preciso Node 22.19 ou mais novo. Cada teste sobe as duas pontas com `./rodar` e as derruba com `./parar`; por isso a suíte se recusa a começar se o protótipo já estiver rodando. Os testes conferem o que as ferramentas devolveram ao modelo e o estado que ficou no a2afs:

1. **descoberta**: `ls` e `read` no `card` e em `skills/`;
2. **tarefa**: `clone`, `write` no `draft` e no `ctl`, `read` no `wait` até `input-required`, a resposta e três artefatos; o PNG chega ao modelo como imagem, com os bytes do artefato;
3. **anexo**: duas partes compostas pelo `bash`, com os bytes do arquivo como estão (o `cmp` confere);
4. **streaming**: um cancelamento depois do primeiro pedaço do relatório; o agente para no pedaço seguinte;
5. **continuação**: a tarefa recusada não aceita `send`, e outra abre no mesmo `context`, com `ref`;
6. **pontuação**: o agente acha o caminho citado com ponto final, entre crases ou entre parênteses, como um modelo escreve;
7. **marshal**: `a2a/marshal`, `a2a/show` e a linha `cp` pelo `bash` do Pi, como no Mail;
8. **prazo**: um `timeout 2 9p read` no `events` sai em 2 s. Pelo mount, o `cat` com o timeout do `bash` do Pi só sai no prazo se o 9pfuse transformar `FUSE_INTERRUPT` em Tflush; aí o roteiro responde e acompanha a tarefa pelo mount até o EOF. Com o 9pfuse do plan9port, o `cat` fica preso até o teste cancelar a tarefa, aos 5 s. O relatório do teste diz qual dos dois 9pfuse encontrou.

### Com um modelo de verdade

`modelo.test.mjs` troca o roteiro por um modelo de verdade, de qualquer provedor que o Pi conheça (`pi --list-models`). O pedido não explica o a2afs: o modelo aprende o protocolo pela skill `cliente/skills/a2afs/SKILL.md`, que também serve para usar o a2afs com o Pi, ou com outro agente, fora dos testes. Os pedidos são os de uma pessoa, como "peça uma análise de cat.c e, se ele perguntar, responda que sim".

```sh
cd testes/pi
export NVIDIA_API_KEY=nvapi-...                 # a variável do provedor escolhido
A2A_MODELO=nvidia/<modelo> npm run test:modelo  # alguns minutos
```

Sem `A2A_MODELO`, os testes são pulados. Um modelo não repete os mesmos passos, então os testes conferem o resultado no a2afs, e os passos que o modelo deu aparecem no relatório do teste:

1. **descoberta**: a resposta cita o agente e a habilidade `analise_codigo`, e nenhuma tarefa foi criada;
2. **tarefa**: uma tarefa `completed`, com o pedido, o "sim" à pergunta, os três artefatos e o número de funções na resposta;
3. **anexo**: o anexo tem os bytes de `echo.c`, e o "não" deixa a listagem de fora do relatório;
4. **continuação**: depois de uma tarefa `rejected`, a análise termina numa tarefa nova, no mesmo `context`.

O modelo recebe um `bash` na máquina que roda os testes, então rode este modo num contêiner ou numa VM. `A2A_PRAZO` muda o prazo de cada pedido, em segundos (o padrão é 300). Numa fila lenta, aumente o prazo: na fila gratuita da NVIDIA, cada resposta do GLM 5.3 Flash levou de 85 a 160 s, e dois dos quatro testes passaram de 600 s; com `A2A_PRAZO=1200`, os quatro passaram.

Se o provedor falha no meio da conversa, com um 503 de fila cheia por exemplo, o Pi repete a chamada até três vezes. O teste só falha se a última resposta também falhar. As falhas repetidas aparecem no relatório, mas saem do trace (veja abaixo). Numa fila gratuita congestionada, os testes podem falhar assim, com 429 Too Many Requests, sem que o a2afs tenha errado nada.

### Traces

Cada execução do `pi` nos testes, com o roteiro ou com um modelo, fica guardada para virar dados de SFT. A pasta `testes/pi/traces/<início>-<origem>/`, em que a origem é `roteiro` ou o modelo, recebe dois arquivos por teste:

- `<cenário>.jsonl`: a sessão que o próprio Pi grava, no formato descrito em `testes/pi/node_modules/@earendil-works/pi-coding-agent/docs/session-format.md`. Ela traz a mensagem de sistema com o prompt e as ferramentas, cada mensagem da conversa, o modelo e o uso de tokens.
- `<cenário>.json`: só o que a sessão não tem. São o nome do teste, se ele passou e a falha, quando falhou, além da versão do Pi, do commit do a2afs, de como o `pi` saiu e das falhas do provedor que saíram da sessão.

As respostas que o provedor não deu, como um 502 ou uma conexão que caiu, não entram no trace. Na sessão do Pi, cada uma é uma mensagem do assistente com `stopReason` `"error"`, e o Pi, quando repete a chamada, grava um `context_edit` que a tira do contexto. As duas entradas saem, e a entrada seguinte passa a descender da que vinha antes da falha: o modelo vê a mesma conversa, sem a falha. As mensagens de erro ficam no `.json`, em `falhas_do_provedor`. O `npm test` confere esse filtro e se algum trace guardado ainda tem uma dessas falhas.

`A2A_TRACES` muda a pasta; vazia, nada é gravado. Os traces não estão no `.gitignore`: os que forem para o dataset entram num commit.

O `pi` não recebe os segredos do ambiente. Das variáveis de chaves, tokens e senhas, só passa a do provedor: `<PROVEDOR>_API_KEY`, ou a que `A2A_CHAVE` indicar. O próprio prompt do Pi convida o modelo a olhar as variáveis `PI_*`, e um `env` mostraria todas; um token não deve chegar assim a um provedor de terceiros. Se ainda assim o valor de uma dessas variáveis aparecer numa sessão, ele vira `«NOME»` antes de ir para o trace, e o `.json` conta quantas vezes isso aconteceu.

## Achados no caminho

- **O lib9p do plan9port recusa todo Twstat vindo da rede em 64 bits.**
  - Em `swstat`, os testes `(ulong)~d.qid.vers` e `(ulong)~d.mode` usam `ulong` de 64 bits. Mas `convM2D` lê esses campos com `GBIT32`, que devolve `u32int`, e o "não mude" (~0 em 32 bits) nunca passa.
  - O `9pfuse` manda um wstat a cada `open` com `O_TRUNC` (o `>` do shell), então `echo cancel >ctl` falhava.
  - O `src/lib9psrv.c` é uma cópia do `srv.c` com essas duas linhas corrigidas, ligada só ao a2afs.
  - No 9front não acontece, porque lá `long` tem 32 bits.
  - Reportado ao plan9port na [issue #816](https://github.com/9fans/plan9port/issues/816), junto com o mesmo erro no `ramfs`. A correção está no [PR #817](https://github.com/9fans/plan9port/pull/817); quando ela for incorporada, o a2afs pode voltar ao `srv.c` original e dispensar o `lib9psrv.c`.
- **O 9pfuse transforma todo `open(O_CREAT)` em Tcreate, mesmo quando o arquivo existe.** O a2afs trata o Tcreate de um nome existente como Topen, que é a semântica de `create(2)` no Plan 9.
- **O 9pfuse ignora `FUSE_INTERRUPT`.**
  - Uma leitura bloqueada pelo FUSE (um `cat wait`) não morre nem com SIGKILL até o servidor responder ou a montagem sumir.
  - Por isso o agente e o `seetask` leem com o `9p(1)`, que manda Tflush ao morrer, e o `parar` derruba o 9pfuse antes de tudo.
  - Num harness de agente isso pesa mais. O timeout do `bash` do Pi não solta o `cat`, e o `pi` fica esperando por ele; nem um SIGTERM o tira dali. Com esse 9pfuse, o `cat` do teste 7, com prazo de 2 s, só sai aos 5 s, quando a tarefa é cancelada. Para um agente, o `wait` serve logo depois de um `send`, quando o outro lado vai responder; uma leitura com prazo vai pelo `9p read`.
  - Um modelo de verdade nem sempre segue o aviso da skill. Numa das rodadas do modo com modelo de verdade, o modelo leu `events` pelo mount numa tarefa que ainda esperava uma resposta, e o `pi` ficou preso até o prazo do teste. A skill reduz o risco; só um 9pfuse que transforme `FUSE_INTERRUPT` em Tflush resolve.
  - Essa correção já existe, mas ainda não foi enviada ao plan9port. Ao receber `FUSE_INTERRUPT`, o 9pfuse manda um Tflush da chamada pendente e devolve EINTR ao processo; para isso, o libmux e o lib9pclient ganharam um jeito de cancelar uma chamada em andamento. As leituras que bloqueiam continuam bloqueando: `cat events` acompanha o streaming até o EOF, como antes, e só passa a obedecer a um sinal, como no devmnt do Plan 9. Com ela, o `cat` do teste 7 sai no prazo, e a tarefa segue até o fim pelo mount.
- **As ferramentas do Pi funcionam no mount sem mudança.** O `read` lê os arquivos sintéticos, que têm tamanho 0, e os que bloqueiam; o `write` escreve no `ctl` e no `draft`; e o PNG de um artefato chega ao modelo como imagem. Os erros chegam como em qualquer programa sobre o FUSE: o `write` do Pi só diz `ERANGE`, e quem quer a mensagem do a2afs usa o `9p write` pelo `bash`.
- **Erros 9P são strings, e o FUSE os reduz a um errno.** Pelo `9p(1)`, `task not cancelable` chega intacto. Pelo FUSE, vira `ERANGE` ("Numerical result out of range"). O passo 8 do demo mostra os dois.
- **O rc do plan9port procura no `$path` um script dado por caminho relativo com `/`**, como no Plan 9 (`a2a/show`). Por isso `rc agente/pesquisador` falha e `./agente/pesquisador` funciona.

## Limitações

- As duas pontas rodam na mesma máquina; o que as separa é o `$NAMESPACE` e o TCP. Não há autenticação no Tattach (factotum) nem TLS. No Plan 9 de verdade, isso seria `import`/`aan` com `tlssrv`.
- Não há persistência: as tarefas vivem na memória do a2afs, e a memória do agente fica em `/tmp/pesquisador/<taskId>`.
- Uma tarefa aberta pelo `clone` e nunca enviada não é liberada, e os números de tarefa nunca são reutilizados.
- Cada artefato tem uma parte só, e não há partes `data` (JSON estruturado).
- O `events` global e a porta `seetask` pressupõem um cliente conectado; não há caixa de entrada para clientes desligados.
- O código C é lib9p comum, mas levá-lo ao 9front exige alguns ajustes:
  - postar em `/srv` e exportar com `listen1` + `exportfs`;
  - tirar o `foreground` do `Srv` e o `unsharp`, que são do plan9port;
  - dispensar o `lib9psrv.c`.

  Os scripts trocariam o `9p(1)` por `mount` e acesso direto aos arquivos.

## Arquivos

| arquivo | linhas | o quê |
|---|---:|---|
| `src/a2afs.c` | 1305 | o servidor: duas visões, clone, fila, leituras bloqueantes, Tflush |
| `src/lib9psrv.c` | 917 | `srv.c` do lib9p com o wstat corrigido |
| `src/barras.c` | 189 | gráfico de barras em image(6) com a libmemdraw |
| `src/plumbcat.c` | 33 | escuta uma porta do plumber, uma linha por mensagem |
| `agente/pesquisador` | 193 | o agente: fila, `analise_codigo`, `ask`, artefatos em streaming |
| `agente/pesquisador.ndb` | | o AgentCard |
| `cliente/a2a/marshal` | 149 | compõe e envia; `Task:` responde ou continua |
| `cliente/a2a/show` | 98 | a conversa no formato do Mail |
| `cliente/a2a/seetask` | 29 | `events` → plumber (porta `seetask`) |
| `cliente/a2a/faces` | 25 | os avisos da porta `seetask` no terminal |
| `cliente/plumbing` | 19 | `seetask`, `showtask` e o `basic` |
| `cliente/skills/a2afs/SKILL.md` | 95 | a skill que ensina o a2afs a um modelo |
| `rodar`, `parar`, `demo` | | sobem, derrubam e percorrem o protótipo |
| `testes/pi/a2afs.test.mjs` | 243 | os oito testes de ponta a ponta no Pi |
| `testes/pi/modelo.test.mjs` | 150 | os testes com um modelo de verdade |
| `testes/pi/cenarios.mjs` | 213 | os roteiros que fazem o papel do modelo |
| `testes/pi/roteiro.mjs` | 50 | extensão do Pi: o provedor faux que segue o roteiro |
| `testes/pi/apoio.mjs` | 388 | sobe e derruba o protótipo, roda o `pi`, lê os eventos e grava os traces, sem as falhas do provedor |
| `testes/pi/traces.test.mjs` | 88 | confere que as falhas do provedor saem da sessão e que nenhum trace guardado as tem |
| `testes/pi/traces/` | | as sessões do Pi de cada teste, para SFT |
