---
name: a2afs
description: Conversa com agentes A2A servidos como arquivos pelo a2afs, montados em /n/agents/<nome>. Use para descobrir o que um agente faz, pedir uma tarefa, responder às perguntas dele, mandar anexos e ler os artefatos.
---

# a2afs: agentes A2A como arquivos

Cada agente aparece como um diretório, por exemplo `/n/agents/pesquisador`. Não há API nem JSON: tudo se faz lendo e escrevendo arquivos, com `cat`, `echo` e as ferramentas de arquivo.

## Descobrir o agente

Estas leituras não mudam nada:

- `card`: o AgentCard, com uma linha `chave=valor` por campo.
- `skills/<id>/`: as habilidades, cada uma com `name`, `description`, `tags` e `examples`.
- `ls tasks`: as tarefas que já existem.

## Pedir uma tarefa

1. `cat tasks/clone` cria uma tarefa e imprime o número `n` dela. Cada leitura de `clone` cria uma tarefa nova: leia uma vez por tarefa.
2. Escreva o texto da mensagem em `tasks/n/draft`.
3. `echo send >tasks/n/ctl` envia a mensagem ao agente.
4. `cat tasks/n/wait` espera o agente e imprime o estado em que ele parou.
5. Os resultados ficam em `tasks/n/artifacts/<k>/`: `name`, `type` e `body`, com os bytes do artefato, sem Base64.

## Estados

- `completed`, `failed`, `rejected` e `canceled` são terminais: a tarefa não aceita mais mensagens.
- `input-required`: o agente fez uma pergunta, que está em `tasks/n/statusmsg`. Responda na mesma tarefa: escreva a resposta em `draft`, mande `send` em `ctl` e leia `wait` de novo.
- `auth-required`: o agente precisa de uma credencial. Não a escreva na tarefa; avise quem pediu o trabalho.

## Anexar arquivos

Uma mensagem pode ter várias partes. Antes dos bytes de cada parte, declare o tipo e o nome dela em `ctl`:

    cd /n/agents/pesquisador/tasks/n
    echo 'part text/plain' >ctl
    echo 'Analise o anexo.' >draft
    echo 'part text/x-csrc echo.c' >ctl
    cat /caminho/de/echo.c >draft
    echo send >ctl

Um texto escrito em `draft` sem um `part` antes vira uma parte `text/plain`.

## Outros arquivos da tarefa

- `status`: o estado e o horário.
- `id` e `context`: o taskId e o contextId do A2A.
- `history/<k>/`: as mensagens trocadas, em ordem. Cada uma tem `role` e as partes em `<p>/type`, `<p>/filename` e `<p>/body`.
- `events`: o registro de eventos da tarefa.
- `ctl` também aceita `cancel`, `context <id>` e `ref <taskId>`.

## Continuar uma conversa

Uma tarefa terminada não aceita mensagens. Para seguir no mesmo assunto, crie outra com `clone` e, antes do primeiro `send`, escreva em `ctl` o contexto e a referência da anterior:

    echo "context $(cat tasks/<anterior>/context)" >tasks/n/ctl
    echo "ref $(cat tasks/<anterior>/id)" >tasks/n/ctl

## Leituras que bloqueiam

`wait` e `events` bloqueiam. Pelo mount, uma leitura bloqueada ignora prazos e sinais: o processo só volta quando a tarefa muda de estado.

- Leia `wait` só logo depois de um `send`.
- Não leia `events` de uma tarefa que ainda não terminou. Para olhar o registro com prazo, use o cliente 9P, com o caminho relativo à raiz do agente: `timeout 5 9p -a "$A2AFS_ADDR" read tasks/n/events`.

`$A2AFS_ADDR` é o endereço 9P do agente; no protótipo, `tcp!127.0.0.1!5640`.

## Erros

Pelo mount, um erro de escrita chega só como "Numerical result out of range" (ERANGE). Para ler a mensagem do a2afs, repita a escrita pelo cliente 9P, por exemplo `echo cancel | 9p -a "$A2AFS_ADDR" write tasks/n/ctl`.
