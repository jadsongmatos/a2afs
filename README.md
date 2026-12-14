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
| `agente/pesquisador` | 184 | o agente: fila, `analise_codigo`, `ask`, artefatos em streaming |
| `agente/pesquisador.ndb` | | o AgentCard |
| `cliente/a2a/marshal` | 149 | compõe e envia; `Task:` responde ou continua |
| `cliente/a2a/show` | 98 | a conversa no formato do Mail |
| `cliente/a2a/seetask` | 29 | `events` → plumber (porta `seetask`) |
| `cliente/a2a/faces` | 25 | os avisos da porta `seetask` no terminal |
| `cliente/plumbing` | 19 | `seetask`, `showtask` e o `basic` |
| `rodar`, `parar`, `demo` | | sobem, derrubam e percorrem o protótipo |
