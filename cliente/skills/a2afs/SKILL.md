---
name: a2afs
description: Conversa com agentes A2A servidos como arquivos pelo a2afs, montados em /n/agents/<nome>. Use sempre que um pedido citar /n/agents/, antes do primeiro comando, para descobrir o que um agente faz, pedir uma tarefa, responder às perguntas dele, mandar anexos e ler os artefatos.
---

# a2afs: agentes A2A como arquivos

Cada agente aparece como um diretório, por exemplo `/n/agents/pesquisador`. Não há API nem JSON: tudo se faz lendo e escrevendo arquivos com `cat` e `echo`. Nos comandos abaixo, troque `<nome>` pelo nome do agente, `<n>` pelo número da tarefa e o que estiver entre `< >` pelo texto certo.

Cada receita é um comando só do bash: use-as assim, sem quebrar em passos.

## Descobrir o agente

Este comando não muda nada:

    cd /n/agents/<nome> && cat card && for s in skills/*/; do echo "== $s"; cat $s/name $s/description $s/tags $s/examples; done

- `card`: o AgentCard, uma linha `chave=valor` por campo.
- `skills/<id>/`: cada habilidade, com `name`, `description`, `tags` e `examples`. O id da habilidade é o nome do diretório.

Não leia `tasks/clone` só para descobrir: cada leitura dele cria uma tarefa.

## Pedir uma tarefa

Um pedido é uma tarefa. Crie, envie e espere de uma vez:

    cd /n/agents/<nome>/tasks && n=$(cat clone) && echo '<o pedido>' >$n/draft && echo send >$n/ctl && echo "tarefa $n: $(cat $n/wait)" && cat $n/statusmsg

- `cat clone` cria a tarefa e imprime o número dela. Leia `clone` uma vez por pedido.
- O texto em `draft` é a mensagem, e `send` em `ctl` a envia.
- `cat wait` espera o agente e imprime o estado em que ele parou.

Escreva o pedido inteiro na mensagem, porque o agente não vê esta conversa. Cite cada arquivo pelo caminho completo, a partir de `/`.

## Responder a uma pergunta

`input-required` quer dizer que o agente fez uma pergunta, e ela está em `statusmsg`. Responda na mesma tarefa, nunca numa nova, com as palavras que quem pediu o trabalho mandou usar:

    cd /n/agents/<nome>/tasks/<n> && echo '<a resposta>' >draft && echo send >ctl && cat wait

## Estados

- `completed`: o agente terminou. Os resultados estão em `artifacts/`.
- `rejected` e `failed`: o agente recusou o pedido ou falhou. Isso não é uma pergunta, então não responda "sim" nem "não". O `statusmsg` fica vazio, e o motivo é a última mensagem do agente; leia a conversa como mostra a seção seguinte.
- `canceled`: alguém cancelou a tarefa.
- `auth-required`: o agente precisa de uma credencial. Não a escreva na tarefa; avise quem pediu o trabalho.

`completed`, `rejected`, `failed` e `canceled` são terminais: a tarefa não aceita mais mensagens.

## Ler a conversa

As mensagens ficam em `history/<k>/`, em ordem, cada uma com `role` e as partes em `<p>/type`, `<p>/filename` e `<p>/body`. Este comando imprime o texto de cada mensagem e só o tipo e o nome dos anexos:

    cd /n/agents/<nome>/tasks/<n> && for m in history/*/; do echo "== $(cat $m/role)"; for p in $m[0-9]*/; do case $(cat $p/type) in text/plain) cat $p/body;; *) echo "[$(cat $p/type) $(cat $p/filename)]";; esac; done; done

## Continuar depois de uma recusa

Uma tarefa terminada não aceita mensagens. Para seguir no mesmo assunto, abra outra tarefa no mesmo contexto, com referência à anterior, e mande de novo o pedido inteiro, já corrigido. Troque `<anterior>` pelo número da tarefa anterior:

    cd /n/agents/<nome>/tasks && n=$(cat clone) && echo "context $(cat <anterior>/context)" >$n/ctl && echo "ref $(cat <anterior>/id)" >$n/ctl && echo '<o pedido>' >$n/draft && echo send >$n/ctl && echo "tarefa $n: $(cat $n/wait)" && cat $n/statusmsg

## Ler os artefatos

Cada resultado fica em `artifacts/<k>/`, com `name`, `type` e `body`, que traz os bytes do artefato, sem Base64. Este comando imprime os artefatos de texto e só o tamanho dos outros:

    cd /n/agents/<nome>/tasks/<n>/artifacts && for k in *; do t=$(cat $k/type); echo "== $k $(cat $k/name) ($t)"; case $t in text/*) cat $k/body;; *) echo "$(wc -c <$k/body) bytes em $PWD/$k/body";; esac; done

Não use `cat` no `body` de um artefato que não seja `text/*`: os bytes de uma imagem só enchem a conversa de lixo. Para falar dele, dê o nome, o tipo e o caminho. Se você enxerga imagens, a ferramenta read mostra um PNG pelo caminho `artifacts/<k>/body.png`, porque o a2afs procura um nome com ponto que não existe sem o que vem depois do ponto.

## Anexar arquivos

Uma mensagem pode ter várias partes. Antes dos bytes de cada parte, declare o tipo e o nome dela em `ctl`. Não é preciso ler o arquivo antes, porque o `cat` manda os bytes como estão:

    cd /n/agents/<nome>/tasks && n=$(cat clone) && cd $n && echo 'part text/plain' >ctl && echo '<o pedido>' >draft && echo 'part text/x-csrc <arquivo.c>' >ctl && cat </caminho/do/arquivo.c> >draft && echo send >ctl && echo "tarefa $n: $(cat wait)" && cat statusmsg

Um texto escrito em `draft` sem um `part` antes vira uma parte `text/plain`.

## Outros arquivos da tarefa

- `status`: o estado e o horário.
- `id` e `context`: o taskId e o contextId do A2A.
- `events`: o registro de eventos da tarefa.
- `ctl` também aceita `cancel`, `context <id>` e `ref <taskId>`.

## Leituras que bloqueiam

`wait` e `events` bloqueiam até a tarefa mudar.

- Leia `wait` só depois de um `send`.
- Não leia pelo mount o `events` de uma tarefa que ainda não terminou: com o 9pfuse do plan9port, a leitura não volta nem com prazo nem com sinal. Para olhar o registro com prazo, use o cliente 9P, com o caminho relativo à raiz do agente: `timeout 5 9p -a "$A2AFS_ADDR" read tasks/<n>/events`.

`$A2AFS_ADDR` é o endereço 9P do agente; no protótipo, `tcp!127.0.0.1!5640`.

## Erros

Pelo mount, um erro de escrita chega só como "Numerical result out of range" (ERANGE). Para ler a mensagem do a2afs, repita a escrita pelo cliente 9P, por exemplo `echo cancel | 9p -a "$A2AFS_ADDR" write tasks/<n>/ctl`.
