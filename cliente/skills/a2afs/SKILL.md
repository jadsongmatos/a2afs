---
name: a2afs
description: Conversa com agentes A2A servidos como arquivos pelo a2afs, montados em /n/agents/<nome>. Use sempre que um pedido citar /n/agents/, antes do primeiro comando, para descobrir o que um agente faz, pedir uma tarefa, responder às perguntas dele, mandar anexos e ler os artefatos.
---

# a2afs: agentes A2A como arquivos

Cada agente aparece como um diretório, por exemplo `/n/agents/pesquisador`. Não há API nem JSON: tudo se faz lendo e escrevendo arquivos com `cat` e `echo`. Nos comandos abaixo, troque `<nome>` pelo nome do agente, `<n>` pelo número da tarefa e o que estiver entre `< >` pelo texto certo.

Cada receita é um comando só do bash. Use-a inteira, sem quebrá-la em passos: cada comando a menos é uma rodada a menos de conversa.

## A quem mandar

Mande o pedido ao coordenador, em `/n/agents/coordenador`, a menos que o pedido cite outro agente pelo nome. Isso vale também para um pedido "aos agentes", no plural: não mande uma tarefa a cada agente, porque quem escolhe os agentes é o coordenador, pelos tipos que eles aceitam. Ele manda cada parte a quem sabe fazê-la, ou a tarefa inteira a um agente só, e devolve o que eles produzem. Mande direto a outro agente só quando o pedido disser qual. Cada agente trabalha com um arquivo por tarefa, então vários arquivos do mesmo tipo vão em tarefas separadas, uma por arquivo.

## Descobrir o agente

Se o pedido já diz o que pedir ao agente, pule esta parte e vá direto à tarefa. Para saber o que o agente faz, este comando lê tudo sem mudar nada:

    cd /n/agents/<nome> && cat card && for s in skills/*/; do echo "== $s"; cat $s/name $s/description $s/tags $s/examples $s/inputmodes; done

- `card`: o AgentCard, uma linha `chave=valor` por campo.
- `skills/<id>/`: cada habilidade, com `name`, `description`, `tags`, `examples` e `inputmodes`, os tipos de parte que ela aceita. O id da habilidade é o nome do diretório.

Não leia `tasks/clone` só para descobrir: cada leitura dele cria uma tarefa.

## Pedir uma tarefa

Um pedido é uma tarefa. Este comando cria a tarefa, manda o pedido e espera o agente. Depois mostra o estado em que ele parou, a última fala dele e os artefatos que já existirem:

    cd /n/agents/<nome>/tasks && n=$(cat clone) && cd $n && echo "tarefa $n" && echo '<o pedido>' >draft && echo send >ctl && echo "estado: $(cat wait)" && k=$(ls history | sort -n | tail -1) && echo "$(cat history/$k/role): $(cat history/$k/1/body)" && for a in $(ls artifacts); do t=$(cat artifacts/$a/type); echo "== artefato $a: $(cat artifacts/$a/name) ($t)"; case $t in text/*) cat artifacts/$a/body;; *) echo "$(wc -c <artifacts/$a/body) bytes em $PWD/artifacts/$a/body";; esac; done

- `cat clone` cria a tarefa e imprime o número dela. Leia `clone` uma vez por pedido.
- O texto em `draft` é a mensagem, e `send` em `ctl` a envia.
- `cat wait` espera o agente e imprime o estado em que ele parou.
- `history/<k>/` guarda as mensagens em ordem, e a última é a fala mais recente.
- `artifacts/<a>/` guarda cada resultado, com `name`, `type` e `body`, que traz os bytes do artefato, sem Base64.

Escreva o pedido inteiro na mensagem, porque o agente não vê esta conversa. Cite cada arquivo pelo caminho completo, a partir de `/`.

## Responder a uma pergunta

`input-required` quer dizer que o agente fez uma pergunta, que é a última fala dele. Responda na mesma tarefa, nunca numa nova, com as palavras que quem pediu o trabalho mandou usar. Um agente que divide o trabalho entre outros, como o coordenador, põe o nome do agente que pergunta no começo de cada linha da pergunta. Se houver mais de uma linha, responda a uma por mensagem, começando pelo nome do agente: `graficos: funcoes`. O comando mostra de novo o estado, a última fala e os artefatos:

    cd /n/agents/<nome>/tasks/<n> && echo '<a resposta>' >draft && echo send >ctl && echo "estado: $(cat wait)" && k=$(ls history | sort -n | tail -1) && echo "$(cat history/$k/role): $(cat history/$k/1/body)" && for a in $(ls artifacts); do t=$(cat artifacts/$a/type); echo "== artefato $a: $(cat artifacts/$a/name) ($t)"; case $t in text/*) cat artifacts/$a/body;; *) echo "$(wc -c <artifacts/$a/body) bytes em $PWD/artifacts/$a/body";; esac; done

## Estados

- `completed`: o agente terminou, e o comando já mostrou os artefatos.
- `rejected` e `failed`: o agente recusou o pedido ou falhou. Isso não é uma pergunta, então não responda "sim" nem "não". O motivo é a última fala do agente. Um agente recusa o pedido mal especificado, sem o que ele precisa para trabalhar. Conte o motivo a quem pediu, e não tente adivinhar o que faltou nem mande o pedido a outro agente, a menos que o pedido diga o que fazer depois de uma recusa.
- `canceled`: alguém cancelou a tarefa.
- `auth-required`: o agente precisa de uma credencial. Não a escreva na tarefa; avise quem pediu o trabalho.

`completed`, `rejected`, `failed` e `canceled` são terminais: a tarefa não aceita mais mensagens.

## Continuar depois de uma recusa

Uma tarefa terminada não aceita mensagens. Para seguir no mesmo assunto, abra outra tarefa no mesmo contexto, com referência à anterior, e mande de novo o pedido inteiro, já corrigido. Troque `<anterior>` pelo número da tarefa anterior:

    cd /n/agents/<nome>/tasks && n=$(cat clone) && cd $n && echo "tarefa $n" && echo "context $(cat ../<anterior>/context)" >ctl && echo "ref $(cat ../<anterior>/id)" >ctl && echo '<o pedido>' >draft && echo send >ctl && echo "estado: $(cat wait)" && k=$(ls history | sort -n | tail -1) && echo "$(cat history/$k/role): $(cat history/$k/1/body)" && for a in $(ls artifacts); do t=$(cat artifacts/$a/type); echo "== artefato $a: $(cat artifacts/$a/name) ($t)"; case $t in text/*) cat artifacts/$a/body;; *) echo "$(wc -c <artifacts/$a/body) bytes em $PWD/artifacts/$a/body";; esac; done

## Anexar arquivos

Uma mensagem pode ter várias partes. Antes dos bytes de cada parte, declare o tipo e o nome dela em `ctl`. Não é preciso ler o arquivo antes, porque o `cat` manda os bytes como estão:

    cd /n/agents/<nome>/tasks && n=$(cat clone) && cd $n && echo "tarefa $n" && echo 'part text/plain' >ctl && echo '<o pedido>' >draft && echo 'part text/x-csrc <nome do arquivo>' >ctl && cat <caminho do arquivo> >draft && echo send >ctl && echo "estado: $(cat wait)" && k=$(ls history | sort -n | tail -1) && echo "$(cat history/$k/role): $(cat history/$k/1/body)" && for a in $(ls artifacts); do t=$(cat artifacts/$a/type); echo "== artefato $a: $(cat artifacts/$a/name) ($t)"; case $t in text/*) cat artifacts/$a/body;; *) echo "$(wc -c <artifacts/$a/body) bytes em $PWD/artifacts/$a/body";; esac; done

O `<nome do arquivo>` é só o nome, sem os diretórios, como `prog.c`. Um texto escrito em `draft` sem um `part` antes vira uma parte `text/plain`.

## Ler a conversa inteira

Cada mensagem tem `role` e as partes em `<p>/type`, `<p>/filename` e `<p>/body`. Este comando imprime o texto de cada mensagem e só o tipo e o nome dos anexos:

    cd /n/agents/<nome>/tasks/<n> && for m in history/*/; do echo "== $(cat $m/role)"; for p in $m[0-9]*/; do case $(cat $p/type) in text/plain) cat $p/body;; *) echo "[$(cat $p/type) $(cat $p/filename)]";; esac; done; done

## Artefatos que não são texto

Os comandos acima imprimem só os artefatos `text/*`; dos outros, mostram o tamanho e o caminho. Não use `cat` no `body` de um artefato que não seja `text/*`: os bytes de uma imagem só enchem a conversa de lixo. Para falar dele, dê o nome, o tipo e o caminho. Se você enxerga imagens, a ferramenta read mostra um PNG pelo caminho `artifacts/<a>/body.png`, porque o a2afs procura um nome com ponto que não existe sem o que vem depois do ponto.

## Outros arquivos da tarefa

- `status`: o estado e o horário.
- `statusmsg`: a pergunta, enquanto a tarefa espera uma resposta.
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
