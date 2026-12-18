# a2afs: o A2A como sistema de arquivos 9P

Protótipo em que as pontas são programas do Plan 9 (plan9port, sem VM e sem tela):

- **ponta do agente**: `a2afs`, um servidor 9P em C com o lib9p, e o agente `pesquisador`, escrito em rc;
- **mais dois agentes**, cada um com o seu a2afs: o `graficos`, que desenha o gráfico de barras de uma tabela CSV, e o `coordenador`, que não faz o trabalho e divide cada tarefa entre os outros dois (veja [Dividir uma tarefa entre agentes](#dividir-uma-tarefa-entre-agentes));
- **ponta do cliente**: os agentes montados em `/n/agents/<nome>` pelo `9pfuse`, o plumber e as ferramentas `a2a/*` em rc, no molde do upas: `marshal`, um `show` no formato do Mail, `seetask` e um `faces` de terminal.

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
./rodar                         # sobe os três agentes e o cliente; logs em /tmp/a2afs.run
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
├── skills/<id>/              name description tags examples inputmodes outputmodes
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
        └── artifacts/<k>/    id name type body; artifacts/<id> é o mesmo diretório
```

Os `inputmodes` e `outputmodes` de uma skill são os tipos de parte que ela aceita e produz. Sem eles no ndb, valem o `defaultinput` e o `defaultoutput` do card.

A visão do agente fica só no namespace dele (`a2afs.agent`). É a mesma árvore sem `clone` e `draft`, com mais três arquivos:

- `queue`: cada open+read devolve uma tarefa com mensagem nova e bloqueia se não houver;
- `tasks/<n>/in`: o texto da última mensagem do usuário;
- `tasks/<n>/out`: os bytes do artefato corrente.

O `ctl` do agente aceita `state <s> | say <texto> | ask <texto> | auth <texto> | artifact <nome> <tipo> [id] | done [k|id]`. O id é o artifactId do A2A; sem ele, o a2afs cria um. Além do `out`, o agente pode escrever direto em `artifacts/<k>/body` ou `artifacts/<id>/body`, e assim vários artefatos crescem ao mesmo tempo.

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

## Dividir uma tarefa entre agentes

O `rodar` sobe mais dois agentes, cada um com o seu a2afs e o seu namespace:

- o `graficos` (`tcp!127.0.0.1!5642`), que lê uma tabela CSV anexada e devolve um gráfico de barras em PNG. Se a tabela tem mais de uma coluna numérica, ele pergunta qual desenhar;
- o `coordenador` (`tcp!127.0.0.1!5641`), que não faz o trabalho: divide cada tarefa entre os agentes que sabem fazê-lo e devolve o que eles produzem.

Os agentes não escolhem no lugar de quem pediu. O pesquisador analisa um arquivo `.c` por tarefa: recusa o pedido sem arquivo, com mais de um ou com um caminho que não existe, e diz por quê na última fala. O graficos faz o mesmo com as tabelas. Se a resposta a uma pergunta não for sim nem não, ou citar mais de uma coluna, o agente pergunta de novo.

Para o cliente, o coordenador é um agente como outro qualquer, montado em `/n/agents/coordenador`:

```rc
echo 'To: coordenador
Attach: /usr/local/plan9/src/cmd/cat.c
Attach: medidas.csv

Analise o código e desenhe o gráfico.' | a2a/marshal     # → /n/agents/coordenador/tasks/1
```

```
                                                        ┌─ 9P ─ a2afs :5640 ─ pesquisador
/n/agents/coordenador ─ 9P ─ a2afs :5641 ─ coordenador ─┤
                                                        └─ 9P ─ a2afs :5642 ─ graficos
```

O coordenador é a porta de entrada. Pela skill, um modelo manda a ele todo pedido que não cite outro agente, e manda direto a um agente só quando o pedido diz qual.

A especificação do A2A não tem uma operação de encaminhar nem de dividir: um agente que delega vira cliente dos outros. No a2afs, isso não exigiu nada novo no protocolo:

- **A ligação:** o `rodar` faz `srv` do pesquisador e do graficos no namespace do coordenador. Eles viram serviços ali, como depois de um `import` no Plan 9, e só o coordenador os vê. Quem pediu a tarefa não sabe que ela foi dividida.
- **Os arquivos:** o coordenador usa os mesmos arquivos de qualquer cliente (`card`, `skills/`, `clone`, `ctl`, `draft`, `events`), pelo `9p(1)`.

**A escolha, pelo AgentCard.** Cada serviço do namespace do coordenador que tem `card` é um agente, e os `inputmodes` das skills dele dizem que tipos de parte ele aceita. Cada parte vai ao primeiro agente que aceita o tipo dela, começando pelo agente padrão (`-r`, o pesquisador), e o texto (`text/plain`) vai a todos os escolhidos. Uma mensagem só de texto vai ao padrão. Uma parte que nenhum agente aceita, como um PDF, faz o coordenador recusar a tarefa sem abrir tarefa em agente nenhum.

**Tudo assíncrono.** Nenhum agente espera pelo outro. Os agentes escolhidos recebem as suas tarefas ao mesmo tempo, e um processo do coordenador acompanha o `events` de cada uma:

- **as partes, para lá:** `part <tipo> <nome>` no `ctl` de lá e o `body` no `draft`, com os bytes como estão;
- **as perguntas, para cá, na hora:** um `ask` ou `auth` de lá vira um daqui assim que chega, mesmo com outro agente ainda trabalhando. O `ask` daqui lista todas as perguntas abertas, uma por linha. Se o cliente via uma só, a resposta vai ao dono dela; com mais de uma, a resposta começa pelo nome do agente (`graficos: funcoes`), e o nome não segue para lá. Uma resposta sem o nome volta como pergunta, com a lista e uma dica. Depois de cada fala de um agente, as perguntas abertas dos outros voltam ao fim da conversa: com a tarefa em `input-required`, a última fala é sempre a pergunta;
- **os artefatos, para cá, pedaço por pedaço e ao mesmo tempo:** um `artifact <k> append <offset> <n>` de lá vira a cópia desses n bytes do `body` de lá para o `body` do artefato daqui que tem o mesmo id. Por isso o a2afs passou a aceitar escrita em `artifacts/<k>/body`: com um `out` só, o artefato de um agente teria de esperar o do outro terminar;
- **o fim, para cá:** cada estado terminal de lá fica anotado. Quando todos terminam, a tarefa daqui fica `completed` se todos completaram, `rejected` se todos recusaram e `failed` nos outros casos;
- **o cancelamento, para lá:** um `cancel` aqui vira um `cancel` em cada agente, todos ao mesmo tempo;
- **o `context` e o `ref`, traduzidos:** cada a2afs tem os seus ids. As tarefas daqui num mesmo `context` vão, em cada agente, para um mesmo `context` lá, e um `ref` vira o id da tarefa de lá correspondente.

Quando a tarefa vai a um agente só, nada muda de nome, e o `events` daqui repete o de lá, linha por linha. Quando vai a mais de um, o que volta leva o nome do agente: `pesquisador: Encontrei 2 funções…` nas falas e `graficos-grafico` nos artefatos.

Vários processos mudam as perguntas de uma tarefa: um por agente e mais o que trata a resposta do cliente. Uma trava, um diretório que o `mkdir` só cria se não existir, deixa um de cada vez mexer nelas. Enquanto uma resposta do cliente não foi tratada (`submitted`), ninguém pergunta, para que uma pergunta já respondida não volte.

A memória do coordenador fica em `/tmp/coordenador`. Para cada tarefa dele, guarda os agentes escolhidos e, para cada um, as partes, o número e o id da tarefa de lá e a pergunta aberta. Para cada `context` dele, guarda o `context` de lá em cada agente.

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

O gráfico que o agente produz é desenhado pelo `bin/barras` com a libmemdraw e uma subfonte do plan9port, sem tela; veja `exemplos/tamanhos-exec.png`. O graficos usa o mesmo programa, com `-t` para dar à medida o nome da coluna.

## Testes no Pi

Em `testes/pi/` ficam testes de ponta a ponta em que o cliente A2A é o [Pi](https://pi.dev), um harness de agente de código. O `pi` roda de verdade (`pi --mode json`) e fala com os agentes só pelas ferramentas `read`, `write`, `ls` e `bash` sobre `/n/agents/`, sem SDK do A2A e sem ferramenta própria.

Só o modelo é trocado. A extensão `roteiro.mjs` registra o provedor faux do `pi-ai`, e quem responde é um roteiro de `cenarios.mjs`. O roteiro é um gerador: cada `yield` é uma chamada de ferramenta, e o passo seguinte depende do que ela devolveu, como faria um modelo (o número da tarefa sai do `clone`, o estado sai do `wait`). Não há chave de API nem rede, e cada execução dá o mesmo resultado.

```sh
cd src && mk install && cd ..
cd testes/pi && npm install     # o Pi e o pi-ai, fixos na 1.10.0
npm test                        # cerca de dois minutos e meio
```

É preciso Node 22.19 ou mais novo. Cada teste sobe as pontas com `./rodar` e as derruba com `./parar`; por isso a suíte se recusa a começar se o protótipo já estiver rodando. Os testes conferem o que as ferramentas devolveram ao modelo e o estado que ficou no a2afs:

1. **descoberta**: `ls` e `read` no `card` e em `skills/`;
2. **tarefa**: `clone`, `write` no `draft` e no `ctl`, `read` no `wait` até `input-required`, a resposta e três artefatos; o PNG chega ao modelo como imagem, com os bytes do artefato;
3. **anexo**: duas partes compostas pelo `bash`, com os bytes do arquivo como estão (o `cmp` confere);
4. **streaming**: um cancelamento depois do primeiro pedaço do relatório; o agente para no pedaço seguinte;
5. **continuação**: a tarefa recusada não aceita `send`, e outra abre no mesmo `context`, com `ref`;
6. **pontuação**: o agente acha o caminho citado com ponto final, entre crases ou entre parênteses, como um modelo escreve;
7. **marshal**: `a2a/marshal`, `a2a/show` e a linha `cp` pelo `bash` do Pi, como no Mail;
8. **prazo**: um `timeout 2 9p read` no `events` sai em 2 s. Pelo mount, o `cat` com o timeout do `bash` do Pi só sai no prazo se o 9pfuse transformar `FUSE_INTERRUPT` em Tflush; aí o roteiro responde e acompanha a tarefa pelo mount até o EOF. Com o 9pfuse do plan9port, o `cat` fica preso até o teste cancelar a tarefa, aos 5 s. O relatório do teste diz qual dos dois 9pfuse encontrou.
9. **encaminhamento**: um anexo mandado ao coordenador chega ao pesquisador com os mesmos bytes; a pergunta, os três artefatos e o `events` voltam iguais aos de lá, linha por linha;
10. **cancelamento encaminhado**: um `cancel` no coordenador cancela a tarefa de lá, e o pesquisador para no pedaço seguinte;
11. **continuação encaminhada**: a recusa de lá vira a do coordenador, e a continuação vai para o mesmo `context` lá, com o `ref` traduzido para o id de lá; o pedido com acento chega inteiro ao `in` do agente;
12. **divisão**: o `.c` vai ao pesquisador e o CSV ao graficos, cada um com o texto. O gráfico chega inteiro com a pergunta do pesquisador aberta, e ela volta a ser a última fala. Os quatro artefatos voltam com o nome do agente na frente, o mesmo id e os mesmos bytes;
13. **duas perguntas**: as duas aparecem juntas, uma por linha. A resposta sem o nome do agente volta como pergunta, e `graficos: funcoes` chega ao graficos como `funcoes`;
14. **recusas**: um PDF, que nenhum agente aceita, é recusado sem abrir tarefa lá. Se o graficos recusa a tabela e o pesquisador completa, a tarefa termina `failed`;
15. **cancelamento dividido**: um `cancel` cancela as duas tarefas de lá, e o graficos para no pedaço seguinte;
16. **recusa**: o pesquisador recusa dois anexos `.c`, dois caminhos numa frase só e um caminho que não existe, e o graficos recusa duas tabelas, cada um dizendo por quê. Pelo coordenador, os dois `.c` vão juntos ao pesquisador, e a recusa de lá chega como está;
17. **pergunta de novo**: "talvez" ao pesquisador e "linhas e funcoes" ao graficos voltam como pergunta; com "não" e com "funcoes", os dois terminam.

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
4. **continuação**: depois de uma tarefa `rejected`, a análise termina numa tarefa nova, no mesmo `context`;
5. **divisão**: uma tarefa só no coordenador, com os bytes de `echo.c` e de um CSV; o pesquisador recebe o "não", o graficos recebe a coluna `funcoes`, e a resposta cita os quatro artefatos;

Os três pedidos seguintes não citam agente, e pela skill o modelo os manda ao coordenador:

6. **encaminhamento**: o coordenador encaminha a análise de `tail.c` inteira ao pesquisador. Os três artefatos voltam sem o nome dele, o graficos não recebe nada, e a resposta cita o número de funções;
7. **mal especificada**: "Melhore o código.", repassado sem nada a mais, é recusado pelo pesquisador, e a recusa chega pelo coordenador. Ninguém manda o pedido de novo, e a resposta conta o motivo;
8. **tipo recusado**: um PNG anexado, que nenhum agente aceita, é recusado pelo coordenador sem abrir tarefa em outro agente, e a resposta conta por quê.

O modelo recebe um `bash` na máquina que roda os testes, então rode este modo num contêiner ou numa VM. `A2A_PRAZO` muda o prazo de cada pedido, em segundos (o padrão é 300). Numa fila lenta, aumente o prazo: na fila gratuita da NVIDIA, cada resposta do GLM 5.3 Flash levou de 85 a 160 s, e dois dos quatro primeiros testes passaram de 600 s; com `A2A_PRAZO=1200`, os quatro passaram. A divisão, com uma pergunta de cada agente, levou 741 s.

Se o provedor falha no meio da conversa, com um 503 de fila cheia por exemplo, o Pi repete a chamada até três vezes. O teste só falha se a última resposta também falhar. As falhas repetidas aparecem no relatório, mas saem do trace (veja abaixo). Numa fila gratuita congestionada, os testes podem falhar assim, com 429 Too Many Requests, sem que o a2afs tenha errado nada. Também podem passar do prazo: numa rodada de 18 de dezembro, a NVIDIA deixou chamadas esperando 5 minutos até estourar o tempo, três seguidas num teste, e a continuação e a divisão passaram de 1200 s, enquanto os outros três testes passaram. Repetidas com `A2A_PRAZO=2400` quando a fila melhorou, as duas passaram em menos de 5 minutos cada.

Nos três pedidos sem agente, a primeira rodada achou uma ambiguidade na skill. Com "Mande aos agentes em /n/agents a imagem ... e diga o que eles responderam", o GLM leu o plural como "a cada agente" e abriu uma tarefa em cada um dos três. Com a skill corrigida, os oito testes passaram numa rodada só, de 248 a 628 s cada.

### Traces

Cada execução do `pi` nos testes, com o roteiro ou com um modelo, fica guardada para virar dados de SFT. A pasta `testes/pi/traces/<início>-<origem>/`, em que a origem é `roteiro` ou o modelo, recebe dois arquivos por teste:

- `<cenário>.jsonl`: a sessão que o próprio Pi grava, no formato descrito em `testes/pi/node_modules/@earendil-works/pi-coding-agent/docs/session-format.md`. Ela traz a mensagem de sistema com o prompt e as ferramentas, cada mensagem da conversa, o modelo e o uso de tokens.
- `<cenário>.json`: só o que a sessão não tem. São o nome do teste, se ele passou e a falha, quando falhou, além da versão do Pi, do commit do a2afs, de como o `pi` saiu e das falhas do provedor que saíram da sessão. Ele também conta o que pesa contra o trace num dataset: `erros_de_ferramenta`, com a ferramenta e a última linha de cada chamada que deu erro; `binario`, os caracteres da conversa que não são texto, como os de um PNG lido com `cat`; e `imagens`, as imagens que a conversa leva, como a de um PNG lido com o `read`.

As respostas que o provedor não deu, como um 502 ou uma conexão que caiu, não entram no trace. Na sessão do Pi, cada uma é uma mensagem do assistente com `stopReason` `"error"`, e o Pi, quando repete a chamada, grava um `context_edit` que a tira do contexto. As duas entradas saem, e a entrada seguinte passa a descender da que vinha antes da falha: o modelo vê a mesma conversa, sem a falha. As mensagens de erro ficam no `.json`, em `falhas_do_provedor`. O `npm test` confere esse filtro e se algum trace guardado ainda tem uma dessas falhas.

Para montar um dataset, escolha os traces pelo `.json`. Por exemplo, os que passaram, vieram de um modelo e não têm erro de ferramenta, binário nem imagem:

```sh
cd testes/pi/traces
jq -r 'select(.resultado == "passou" and (.erros_de_ferramenta | length) == 0 and .binario == 0 and .imagens == 0) | input_filename' */*.json | grep -v roteiro
```

O `npm test` também confere se o `.json` de cada trace guardado conta os defeitos da sessão dele.

`A2A_TRACES` muda a pasta; vazia, nada é gravado. Os traces não estão no `.gitignore`: os que forem para o dataset entram num commit.

O `pi` não recebe os segredos do ambiente. Das variáveis de chaves, tokens e senhas, só passa a do provedor: `<PROVEDOR>_API_KEY`, ou a que `A2A_CHAVE` indicar. O próprio prompt do Pi convida o modelo a olhar as variáveis `PI_*`, e um `env` mostraria todas; um token não deve chegar assim a um provedor de terceiros. Se ainda assim o valor de uma dessas variáveis aparecer numa sessão, ele vira `«NOME»` antes de ir para o trace, e o `.json` conta quantas vezes isso aconteceu.

**Licenças.** As respostas dos traces com modelo de verdade vieram da API de teste da NVIDIA, regida pelos [NVIDIA API Trial Terms of Service](https://assets.ngc.nvidia.com/products/api-catalog/legal/NVIDIA%20API%20Trial%20Terms%20of%20Service.pdf), na versão de 7 de outubro de 2025. As licenças dos modelos não limitam as respostas: o GLM 5.3 Flash é MIT, e o Nemotron 3 Ultra é OpenMDW-1.1, que não impõe "any restrictions or obligations with respect to any use, modification, or sharing of any outputs". Os termos da NVIDIA limitam:

- a API de teste e o que ela gera servem só para teste e avaliação internos, não para produção (§1.2 e §1.4);
- o que ela gera não pode ser usado para desenvolver produtos ou serviços que concorram com a API (§4.12);
- a NVIDIA pode usar os pedidos e as respostas para melhorar os produtos dela, inclusive modelos (§3.3).

Pela leitura dos textos, treinar com estes traces um modelo para avaliação parece caber nos termos, e usar esse modelo em produção não. Isto não é uma orientação jurídica. Para um dataset sem essa limitação, gere os traces com uma assinatura paga da NVIDIA ou com os pesos abertos do GLM 5.3 Flash, fora da API de teste.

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
  - A correção está no [PR #818](https://github.com/9fans/plan9port/pull/818), ainda aberto. Ao receber `FUSE_INTERRUPT`, o 9pfuse manda um Tflush da chamada pendente e devolve EINTR ao processo; para isso, o libmux e o lib9pclient ganharam um jeito de cancelar uma chamada em andamento. As leituras que bloqueiam continuam bloqueando: `cat events` acompanha o streaming até o EOF, como antes, e só passa a obedecer a um sinal, como no devmnt do Plan 9. Com ela, o `cat` do teste 7 sai no prazo, e a tarefa segue até o fim pelo mount.
- **No fmt do Plan 9, a precisão de `%.*s` conta runas, e não bytes.** O a2afs montava o `in` com `fmtprint("%.*s", n, corpo)`, e o corpo de uma parte não termina em zero. Um texto com acento lia além do fim: "Então analise …/echo.c" chegava ao pesquisador como "…/echo.ci", e a tarefa era recusada. Agora o `in` copia os bytes, e o teste da continuação encaminhada confere o `in` byte a byte.
- **No rc, um `exit` sem argumento sai com o `$status` do último comando**, que depois de um `if` falso é 1. Um subshell `@{ … exit }` cujo status importa precisa de `exit ''`.
- **As ferramentas do Pi funcionam no mount sem mudança.** O `read` lê os arquivos sintéticos, que têm tamanho 0, e os que bloqueiam; o `write` escreve no `ctl` e no `draft`; e o PNG de um artefato chega ao modelo como imagem. Os erros chegam como em qualquer programa sobre o FUSE: o `write` do Pi só diz `ERANGE`, e quem quer a mensagem do a2afs usa o `9p write` pelo `bash`.
- **Erros 9P são strings, e o FUSE os reduz a um errno.** Pelo `9p(1)`, `task not cancelable` chega intacto. Pelo FUSE, vira `ERANGE` ("Numerical result out of range"). O passo 8 do demo mostra os dois.
- **O rc do plan9port procura no `$path` um script dado por caminho relativo com `/`**, como no Plan 9 (`a2a/show`). Por isso `rc agente/pesquisador` falha e `./agente/pesquisador` funciona.

## Limitações

- As pontas rodam na mesma máquina; o que as separa é o `$NAMESPACE` e o TCP. Não há autenticação no Tattach (factotum) nem TLS. No Plan 9 de verdade, isso seria `import`/`aan` com `tlssrv`.
- Não há persistência: as tarefas vivem na memória do a2afs, e a memória do agente fica em `/tmp/pesquisador/<taskId>`.
- Uma tarefa aberta pelo `clone` e nunca enviada não é liberada, e os números de tarefa nunca são reutilizados.
- Cada artefato tem uma parte só, e não há partes `data` (JSON estruturado).
- O coordenador escolhe só pelo tipo das partes, e não pelo texto do pedido: um texto sem anexo vai sempre ao agente padrão, e cada anexo vai a um agente só. Dois anexos do mesmo tipo vão juntos ao mesmo agente, que recusa a tarefa, porque o coordenador não os divide em duas. O card dele é fixo e não acompanha os agentes que entram ou saem do namespace dele.
- O `events` global e a porta `seetask` pressupõem um cliente conectado; não há caixa de entrada para clientes desligados.
- O código C é lib9p comum, mas levá-lo ao 9front exige alguns ajustes:
  - postar em `/srv` e exportar com `listen1` + `exportfs`;
  - tirar o `foreground` do `Srv` e o `unsharp`, que são do plan9port;
  - dispensar o `lib9psrv.c`.

  Os scripts trocariam o `9p(1)` por `mount` e acesso direto aos arquivos.

## Arquivos

| arquivo | linhas | o quê |
|---|---:|---|
| `src/a2afs.c` | 1406 | o servidor: duas visões, clone, fila, leituras bloqueantes, Tflush, artefatos que crescem juntos |
| `src/lib9psrv.c` | 917 | `srv.c` do lib9p com o wstat corrigido |
| `src/barras.c` | 212 | gráfico de barras em image(6) com a libmemdraw; `-t` dá nome à medida |
| `src/plumbcat.c` | 33 | escuta uma porta do plumber, uma linha por mensagem |
| `agente/pesquisador` | 221 | o agente: fila, `analise_codigo`, `ask`, artefatos em streaming |
| `agente/pesquisador.ndb` | | o AgentCard |
| `agente/graficos` | 175 | o segundo agente: o gráfico de barras de uma tabela CSV, com `ask` se a tabela tiver mais de uma coluna numérica |
| `agente/graficos.ndb` | | o AgentCard do graficos |
| `agente/coordenador` | 519 | o terceiro agente: divide cada tarefa pelo AgentCard dos outros e repassa, sem que um espere pelo outro, as perguntas, os artefatos, o fim e o cancel |
| `agente/coordenador.ndb` | | o AgentCard do coordenador |
| `cliente/a2a/marshal` | 149 | compõe e envia; `Task:` responde ou continua |
| `cliente/a2a/show` | 98 | a conversa no formato do Mail |
| `cliente/a2a/seetask` | 29 | `events` → plumber (porta `seetask`) |
| `cliente/a2a/faces` | 25 | os avisos da porta `seetask` no terminal |
| `cliente/plumbing` | 19 | `seetask`, `showtask` e o `basic` |
| `cliente/skills/a2afs/SKILL.md` | 99 | a skill que ensina o a2afs a um modelo |
| `rodar`, `parar`, `demo` | | sobem, derrubam e percorrem o protótipo |
| `testes/pi/a2afs.test.mjs` | 516 | os dezessete testes de ponta a ponta no Pi |
| `testes/pi/modelo.test.mjs` | 226 | os testes com um modelo de verdade |
| `testes/pi/cenarios.mjs` | 429 | os roteiros que fazem o papel do modelo |
| `testes/pi/roteiro.mjs` | 50 | extensão do Pi: o provedor faux que segue o roteiro |
| `testes/pi/apoio.mjs` | 433 | sobe e derruba o protótipo, roda o `pi`, lê os eventos e grava os traces, sem as falhas do provedor e com os defeitos contados |
| `testes/pi/traces.test.mjs` | 122 | confere que as falhas do provedor saem da sessão, que nenhum trace guardado as tem e que o `.json` de cada um conta os defeitos |
| `testes/pi/traces/` | | as sessões do Pi de cada teste, para SFT |
| `PENDENCIAS.md` | | onde cada trabalho parou e o que falta |
| `DESCOBERTA.md` | | a descoberta dos agentes a partir do `ndb`, do `cs` e do `dns` do Plan 9 |
