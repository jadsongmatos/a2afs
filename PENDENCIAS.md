# Pendências do swarmfs

Estado em 1º de janeiro de 2027. O swarmfs começou como fork do `huggingface/pi-swarm`, no commit `6e8b41d`, e substituiu o a2afs na `main`. O código do a2afs continua no histórico da `main`. As fases são as da "Proposta: evoluir o pi-swarm para uma arquitetura descentralizada inspirada no Plan 9", que o usuário enviou em 17 de dezembro de 2026 e que ainda não está no repositório.

## Para continuar

O ponto de partida para continuar à mão. As seções seguintes explicam cada parte.

### Onde está o código

- **`main`:** tudo o que está pronto. Nada está pela metade.
- **`pi-swarm`:** parou no `ccc2f4e`. O trabalho segue na `main`.
- **[`DESCOBERTA.md`](DESCOBERTA.md):** a proposta de descoberta inspirada no DNS do Plan 9, escrita sobre o a2afs antigo.

### Pronto

- A execução servida como arquivos por 9P, o ndb, os cartões e o registro do host ([Fase 1](#fase-1)).
- Uma chave por agente, cada post assinado, e os contatos com o `whois` ([identidade](#identidade-no-estilo-nostr), [contatos](#assinatura-transparente-e-contatos)).
- [Revogar e trocar chaves](#revogar-e-trocar-chaves): `/swarm revoke` e `/swarm new-key`.
- [Cada agente só vê o próprio trabalho](#cada-agente-só-vê-o-próprio-trabalho), até o colega mandar uma cópia ou os dois combinarem um espaço.
- [Revisão e conclusão como tarefas](#revisão-e-conclusão-como-tarefas): um agente confere o trabalho que outro abriu para ele, e uma regra só diz quando a execução pode acabar.
- Rascunhos e `inbox` no estilo de Hoare ([monitor](#postar-com-um-monitor-de-hoare)).
- SOUL.md, memory.md, AGENTS.md e a recusa de um pedido mal especificado ([agentes](#agentes-soulmd-e-memorymd), [hierarquia](#sem-hierarquia-rígida)).
- [Sem SWARM.md](#sem-swarmmd): cada agente faz o próprio prompt, e a execução só conta os fatos dela.
- A retomada depois de uma queda da API ([quedas](#quedas-da-api-do-modelo)).
- O arquivo [`post` de cada agente](#o-arquivo-post-de-cada-agente) e o [`/swarm mount`](#o-comando-swarm-mount).
- [Tarefas e artefatos como arquivos](#tarefas-e-artefatos-como-arquivos) e [dividir e encaminhar tarefas](#dividir-e-encaminhar-tarefas).
- Agente novo no meio de uma execução ([agentes](#agentes-soulmd-e-memorymd)) e [um agente apresenta outro](#um-agente-apresenta-outro).
- O vigia do modelo mudo ([quedas](#quedas-da-api-do-modelo)) e a [volta de um membro cujo processo morre](#um-membro-cujo-processo-morre).
- [Agentes em outro computador](#agentes-em-outro-computador).
- A [caixa postal](#caixa-postal), o [agente padrão e o template](#o-agente-padrão-e-o-template) e [o que se digita no Pi](#o-que-se-digita-no-pi).
- [Sem digitar `/swarm`](#sem-digitar-swarm): o agente da sessão propõe um enxame para o trabalho que você pede.
- O [agente da sua sessão](#o-agente-da-sua-sessão) com pasta como a dos outros, e `pi --agent <nome>` para abrir o Pi como outro agente.
- O [painel de todas as execuções](#painel-de-todas-as-execuções) e a [execução sem coordenador](#execução-sem-coordenador).
- [Um agente em vários projetos ao mesmo tempo](#um-agente-em-vários-projetos): ele sabe quais são. Para um agente de um projeto só, [`/swarm clone`](#um-agente-de-um-projeto-só).
- [Nada continua rodando quando o Pi fecha](#fechar-o-pi).

### Falta fazer

1. Orçamento por tarefa (Fase 4).
2. Um membro de uma execução daqui rodando no outro computador (grande; ver [Agentes em outro computador](#agentes-em-outro-computador)). Os [fatos da execução](#sem-swarmmd) são hoje um arquivo deste computador: para ele, teriam de ser servidos por 9P, como o resto.
3. Reabrir uma execução depois de fechar o Pi (ficou de lado: a escolha foi a execução sem coordenador).
4. Mandar uma cópia do trabalho a um agente de outro computador, ou combinar um espaço com ele. Hoje os dois [ficam na execução](#cada-agente-só-vê-o-próprio-trabalho).

### Nunca testado

- Com um modelo de verdade, um agente dividir ou encaminhar uma tarefa, sugerir um agente ou apresentar outro. Nas [execuções de 24 de dezembro a 1º de janeiro](#execução-com-modelo-de-verdade), nenhum fez isso por conta própria. Os pedidos entre eles eram de uma cópia ou de uma revisão, ou só um aviso.
- Entre duas máquinas de verdade, e no macOS.

### Decisões suas

- **Entrega a uma máquina fora do ar** (item 9). Recomendação: só quando houver duas máquinas em uso.
- **A2A por HTTP com agentes que não são o Pi** (item 10). Recomendação: esperar haver um.
- **Renomear o repositório** `a2afs` para `swarmfs`, e depois trocar a linha de instalação.
- **A memória dos agentes.** A comparação com o MEMORY.md do OpenClaw deu três ideias, ainda sem resposta sua: trocar uma nota errada em vez de só acrescentar outra, lembrar o agente de guardar o que importa antes de o Pi resumir a conversa, e o nome `MEMORY.md` em vez de `memory.md`.
- **Deixar um agente de plantão** para o outro computador. Hoje ele só fica no ar enquanto a execução dele roda, e o jeito é dar um prazo a ela (`timeLimitMinutes`; ver [docs/computers.md](docs/computers.md#use-its-agents)). Recomendação: um comando para isso só se o prazo incomodar no uso.

### Como trabalhar

```sh
git clone https://github.com/jadsongmatos/a2afs.git swarmfs
cd swarmfs
npm ci
npm run check
```

O `npm run check` roda o lint, os tipos e os testes com um modelo falso, sem chave. A CI faz o mesmo, só no Node mais novo, hoje o 26. Os testes com plan9port e FUSE só rodam onde os dois estão instalados. Para experimentar a extensão, `pi -e .`.

## Fase 0

| Item                                                                  | Estado                                                             |
| --------------------------------------------------------------------- | ------------------------------------------------------------------ |
| Linha de base com `npm run check`                                     | Feita                                                              |
| Testes de integração do fluxo atual do `/swarm`                       | Descartados: o projeto é novo e não precisa manter compatibilidade |
| Documento de compatibilidade obrigatória                              | Descartado, pelo mesmo motivo                                      |
| Contratos `AgentId`, `AgentCard`, `AgentMessage`, `Task` e `Artifact` | Feitos, em texto: veja abaixo                                      |

### Linha de base

- `npm run check` passou no Node 22.23.5:
  - lint (Biome): 59 arquivos, sem erros nem avisos, com uma sugestão (`useTemplate` em `test/prompts.test.ts:346`);
  - typecheck (`tsc --noEmit`): sem erros;
  - testes (Vitest): 265 passaram e 1 foi pulado, em 16 arquivos.
- O teste pulado, `test/folders.test.ts:73`, se desativa quando roda como root.
- `npm run check:lockfile` passou: as 195 versões travadas têm pelo menos 3 dias.

### Contratos

Seguem o modelo do A2A 1.0, lido do `specification/a2a.proto` do `a2aproject/A2A`. Cada um tem uma forma em texto, que é a que os arquivos do enxame servem.

- **`AgentId`** (`src/a2a.ts`): letras minúsculas, algarismos e hífens, até 32 caracteres. Não pode começar nem terminar com hífen.
- **`AgentCard`** (`src/card.ts`): os mesmos campos do A2A, como uma entrada do ndb. O endereço de cada interface é uma dial string (`unix!/caminho`, `tcp!host!porta`); na forma JSON do A2A ele vira URL.
- **`AgentMessage`** (`src/message.ts`): um post do quadro, com cabeçalhos como os de e-mail (`Seq`, `Date`, `From`, `To`, `Kind`, `Ref`, `Wake`), uma linha em branco e o texto. `entryToA2a` converte para a `Message` do A2A.
- **`Task` e `Artifact`** (`src/a2a.ts`): os tipos, os estados da tarefa e a conversão para JSON. O enxame serve as tarefas [como arquivos](#tarefas-e-artefatos-como-arquivos).

### Manutenção

- **Node:** a CI testa só no mais novo, o 26, desde 31 de dezembro de 2026, por escolha do usuário. Antes, testava no 22 e no 24. Quando sair outro, é trocar o `node-version` nos dois lugares do `.github/workflows/ci.yml`. O `package.json` continua aceitando do 22.19 em diante, como o Pi, mas nada mais confere as versões antigas.
- **Pi:** os testes usam o 1.12.0, desde 31 de dezembro de 2026. Antes, usavam o 1.9.1. Para trocar, é mudar os dois pacotes do Pi no `package.json` e a versão no `docs/llama-cpp.md`, que um teste confere.
- **Caminhos nas ferramentas do Pi:** as proteções julgam o arquivo que a ferramenta vai mesmo usar, e o Pi mudou essa regra na versão 1.11. O `src/tool-file.ts` segue as duas, conforme o Pi que o usuário tem:
  - até a 1.10, o Pi tirava o `@` do começo do caminho e trocava espaços especiais por comuns;
  - desde a 1.11, o `write` usa o caminho como foi escrito. As outras ferramentas usam o que existir primeiro: esse caminho, os jeitos do macOS de escrever o mesmo nome e, por fim, o caminho com espaços comuns.

  O Pi não exporta a regra dele. Por isso, o `test/tool-file.test.ts` compara o swarmfs com as ferramentas do Pi instalado: se uma versão nova mudar a regra, ele falha.
- **`npm audit`:** não acha nada. Os quatro avisos de 31 de dezembro eram todos de dependências de desenvolvimento, que vêm com o Pi, e saíram com a troca de versão e com a troca abaixo.
- **A troca do `overrides`:** o pi 1.12.0 fixa o `minimatch` 11.0.13, que tem três avisos. O `overrides` do `package.json` põe no lugar o 11.0.29, só dentro dele. Ela sai quando o pi trouxer o 11.0.25 ou mais novo. A do `semver` já saiu, porque o pi 1.12.0 traz o 7.8.6.
- **Por que não um fork do pi-coding-agent:** ele fica dentro do monorepo `earendil-works/pi`, e o npm não instala um pacote de dentro de um monorepo direto do git. O fork teria de ser publicado no npm com outro nome e atualizado a cada versão do pi. Além disso, o swarmfs declara o pi-coding-agent como `peerDependency`: quem usa o swarmfs roda o pi que tem instalado, então o fork só mudaria o ambiente de desenvolvimento.
- **Verificar depois se o pi já resolveu:** não foi aberta issue nem PR no pi. Para ver o que a versão mais nova do pi-coding-agent traz:

  ```sh
  npm view @earendil-works/pi-coding-agent@latest version dependencies.minimatch dependencies.semver
  ```

  Em 31 de dezembro de 2026, a mais nova é a 1.12.0, a mesma dos testes. Uma versão nova só entra com pelo menos 3 dias de publicada, por causa do `check:lockfile`. Vale olhar também se o `huggingface/pi-swarm` já fez essa atualização.

## Fase 1

A Fase 1 pede identidade persistente, `AgentCard` local, agenda e descoberta no mesmo host. O que foi feito aplicou a filosofia do Plan 9 à extensão.

| Item                     | Estado                                                                                                                                                             |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Identidade persistente   | Feita: cada agente tem uma chave no estilo Nostr na própria pasta, e cada post é um evento assinado. Ver [Identidade no estilo Nostr](#identidade-no-estilo-nostr) |
| `AgentCard` local        | Feito: cada membro tem o seu em `agents/<id>/card`                                                                                                                 |
| Agenda                   | Feita: `~/.pi/agent/ndb`, em `src/registry.ts`. No código, o nome é "registry"                                                                                     |
| Descoberta no mesmo host | Feita, de três formas: `/swarm agents`, `ndbquery` e o arquivo `cs` de cada execução                                                                               |

A referência, em inglês, está em [docs/files.md](docs/files.md). Ela descreve a árvore, os formatos e a agenda.

### O que veio do Plan 9

- **Tudo é arquivo.** Cada execução serve o quadro, os cartões e o estado dos membros como uma árvore de arquivos, por 9P2000.
  - O 9P foi escrito em TypeScript, sem dependências, em `src/ninep/`.
  - O socket de linhas JSON saiu. Os membros usam os mesmos arquivos que um shell lê com o `9p` do plan9port.
- **Texto.** Cartões e status são entradas do ndb (`src/ndb.ts`), e os posts são mensagens com cabeçalhos como os de e-mail.
- **Arquivos de pedido, como o `/net/cs`.** No `ctl` de cada membro e no `cs`, escreve-se o pedido e lê-se a resposta no mesmo arquivo aberto. Quando o pedido falha, a escrita falha com o erro.
- **O nome de attach escolhe a árvore de um agente,** como o `tenant` do A2A: `9p -A worker-1` vê só o `card`, o `status`, o `post` e o `ctl` dele.
- **Nomes resolvidos pelo ndb e por um cs.**
  - A agenda tem a mesma forma do banco de rede do Plan 9: a raiz `agents` lista `presence` (quem está no ar) e `local` (os cartões guardados).
  - O `cs` traduz `a2a!<agente>` em `<endereço> <tenant>`, como o `cs` do Plan 9 traduz `net!host!serviço`.
- **Endereços como dial strings:** `unix!/caminho` e `tcp!host!porta`.

### Testes

- São 1199 testes. Na última suíte completa, em 1º de janeiro de 2027, no Node 26 e no Pi 1.12.0, 1197 passaram e 2 foram pulados, porque não valem quando a suíte roda como root. A CI do GitHub não tem o plan9port, então pula também os que precisam dele. Lint e tipos passam sem erros.
- Alguns testes comparam o resultado com o do plan9port (`9p` e `ndbquery`). Eles só rodam onde o plan9port está instalado, então a CI os pula.

### Ainda falta

- ~~Descoberta entre hosts~~: feita em 22 de dezembro de 2026, com os passos 4 e 5 da proposta `DESCOBERTA.md`, da branch `claude/sharp-ptolemy-a266do`. Ver [Agentes em outro computador](#agentes-em-outro-computador).
- **O `9pfuse` foi testado:** ler pelo ponto de montagem funciona.
  - Um `cat` que espera o próximo post no `board/log` não para com Ctrl-C: ele só sai quando o próximo post chega ou a execução termina. Para acompanhar o quadro, use `9p read board/log`.
  - O `/swarm mount` monta a pasta sozinho: ver [O comando `/swarm mount`](#o-comando-swarm-mount).
  - Pelo ponto de montagem, só chega o tipo do erro, não o motivo. O motivo se lê no próprio arquivo: no `post` de um agente ([O arquivo `post` de cada agente](#o-arquivo-post-de-cada-agente)) e no `send` de um rascunho ([Postar com um monitor de Hoare](#postar-com-um-monitor-de-hoare)).

### Postar pelos arquivos: como o Plan 9 faz

Até 21 de dezembro, o `board/post` seguia o `cs` e o `rpc` do `factotum`: cada escrita era um pedido, e a resposta se lia no mesmo arquivo aberto. Para um shell no Unix, isso falhava de três jeitos: um post maior que 4 KiB ou escrito linha por linha chegava partido, o motivo da recusa se perdia, e o shell não conseguia ler a resposta. O Plan 9 tem quatro outros modelos:

- **A mensagem diz o próprio tamanho** (`plumber`, arquivo `send`): o cabeçalho traz `ndata`, o tamanho dos dados, e o servidor junta as escritas no mesmo arquivo aberto até os dados chegarem inteiros.
  - Testado no plan9port: uma mensagem de 5 KB escrita em três pedaços pelo `9pfuse` chegou inteira.
  - Quem escreve precisa saber o tamanho antes, o que é ruim no shell.
- **Rascunho e uma ação separada que envia** (`webfs`, que é como o Plan 9 faz POST de HTTP; o `acme` faz igual com `body` e `put` no `ctl`).
  - Abrir o `clone` dá uma pasta de conexão. O `postbody` é um arquivo comum, que aceita quantas escritas forem e pode ser lido de volta.
  - Abrir o `body` envia o pedido, e a resposta se lê nele. Se o pedido falha, a abertura falha. O 9front acrescentou o `errorbody`, com o texto do erro.
  - O `hget` do 9front faz o POST só com `rc`: abre o `clone`, grava o corpo com `cat` no `postbody` e lê o `body`.
- **Fim marcado por uma escrita vazia** (`wikifs`, arquivo `new`): o servidor junta as escritas, e uma escrita de tamanho zero grava a página e devolve o erro, se houver. Depois, lendo o `new`, sai o título da página.
  - O `wikifs` registra como autor o nome com que o cliente se conectou, junto com o endereço de rede.
  - Pelo `9pfuse` isso não funciona: testado, uma escrita vazia não chega ao servidor.
- **Fila de saída** (o correio). O `Post` do `Mail` no `acme` passa a janela ao `upas/marshal`, que monta a mensagem e chama o `upas/send`.
  - Para um endereço local, o `send` trava a caixa e acrescenta a mensagem ao fim de `/mail/box/<usuário>/mbox`, como o swarmfs faz com o `board.jsonl`.
  - Para um endereço remoto, o `upas/qer` grava a mensagem numa pasta comum, `/mail/queue/<usuário>/`: primeiro `D.<id>`, com a mensagem, e por último `C.<id>`, com o comando de entrega. O `upas/runq` só olha os `C.`, então uma entrada só aparece quando está inteira.
  - O erro de cada tentativa vai para `E.<id>`. Quando a entrega desiste, a mensagem volta ao remetente com esse texto.
  - Testado no plan9port: enquanto a mensagem era escrita, só havia o `D.`. Uma entrega com falha deixou o motivo no `E.` e manteve a entrada, e a seguinte entregou e apagou os três arquivos.
  - Não precisa de 9P nem de `9pfuse`: basta `cat >` e `mv`, sem limite de tamanho. Em troca, o erro chega depois, num arquivo ou numa mensagem de volta, e não na hora da escrita.
  - No Plan 9, o dono do arquivo diz quem escreveu. No swarmfs, os membros rodam com o mesmo usuário Unix que você, então isso não os separaria de você.

O que o `9pfuse` impõe:

- O `close` nunca recebe erro do servidor: o flush do `9pfuse` não faz nada, e o arquivo só é solto depois. Então um post enviado ao fechar o arquivo precisa deixar a resposta em outro lugar: o arquivo `post` a guarda, para ser lida depois.
- Do erro de uma escrita chega só o tipo, que o `9pfuse` escolhe por palavras do texto (`errstr.c`): `permission` vira `Permission denied`, `invalid` vira `Invalid argument`, e o que ele não reconhece vira `Numerical result out of range`.
- Cada escrita vai em pedaços de no máximo 4 KiB.

A primeira proposta foi o modelo do `webfs`, com um rascunho por autor. O que está feito é a versão com um monitor de Hoare, na [próxima seção](#postar-com-um-monitor-de-hoare). A proposta era:

- `draft/text` é o post, com cabeçalhos, linha em branco e texto, gravado com quantas escritas forem. Um `cat >` recomeça o rascunho.
- Abrir `draft/send` posta o rascunho; ler dá o `Seq` e o aviso. Se o post é recusado, a abertura falha.
- `draft/error` tem o motivo da última recusa, em palavras.
- O `board/post` continua para os membros e para programas.
- O risco: qualquer programa que abra `draft/send`, como um `grep -r`, posta o rascunho pendente. A variante do `acme`, que envia com `echo send > draft/ctl`, evita isso, mas pede dois comandos.

### Postar com um monitor de Hoare

O servidor 9P faz o papel do monitor: atende um pedido de cada vez. Um pedido que ele segura sem responder é a espera, e o cliente fica parado no próprio `read`. O pedido que torna a condição verdadeira é quem sinaliza: entrega na hora, a quem espera, o que satisfez a condição, e só depois recebe a própria resposta. Como no monitor de Hoare, quem acorda não confere a condição de novo, e nada acontece entre o sinal e a resposta.

- O `plumber` do Plan 9 já faz assim: ao receber uma escrita no `send`, responde às leituras paradas na porta (`drainqueue`) antes de responder a quem escreveu (`dispose`, em `fsys.c`).
- No swarmfs, o `board/log` segue o estilo Mesa: a leitura acorda a cada post e confere de novo, num laço (`logFile`, em `src/ninep/tree.ts`). Antes dos rascunhos, o limite de posts também seguia: o `post_message` respondia "espere 3 s", e quem postava tentava de novo.

Protótipo, fora do repositório, feito com o servidor 9P do swarmfs:

- `new`: ler dá o número de um rascunho seu, `n`.
- `draft/n/text`: o post, com cabeçalhos, linha em branco e texto, gravado com quantas escritas forem.
- `draft/n/send`: ler posta o rascunho e responde `Seq: k`, ou `Refused: <motivo>` em texto. Se o seu último post é recente demais, a leitura espera, e o temporizador que libera a sua vez posta o rascunho e responde a ela.
- `inbox`: ler dá o próximo post para você. Sem nenhum, a leitura espera.

Testado com o `9p` do plan9port e com montagens do `9pfuse`:

- O verificador esperava no `inbox`. O post do worker chegou a ele antes de o worker receber o `Seq`, e os eventos do servidor mostram essa ordem.
- Um segundo post logo depois esperou cerca de 3 s no `send` e saiu com `Seq`, sem erro e sem nova tentativa.
- Um post para quem não é membro voltou como `Refused: nobody is not a member of this swarm`, em texto, também pelo `9pfuse`.
- Um post de 9 KB, gravado em pedaços de 4 KiB, virou um post só.
- Uma leitura parada no `inbox` e interrompida com Ctrl-C (o `Tflush`) saiu da fila sem levar o post, e o post seguinte foi para a próxima leitura.
- Pelo `9pfuse`, o `cat` parado no `inbox` fica no estado `S`, mas um sinal não o para: ver o teste de 19 de dezembro, abaixo.
- O `9p` do plan9port sempre se conecta com o login do sistema. Por isso o protótipo tirou a identidade do nome de attach (`-A`), que qualquer um pode escolher. No swarmfs, a identidade agora vem da chave: ver [Identidade no estilo Nostr](#identidade-no-estilo-nostr).

Feito em 19 de dezembro de 2026, no swarmfs (`src/board/files.ts` e `src/ninep/tree.ts`):

- **`Condition`, a condição de um monitor de Hoare.** O `signal` entrega o valor à primeira leitura que espera, e ela é respondida antes de quem sinalizou. Um `Tflush` tira a leitura da fila sem lhe entregar nada. O `Change` do `board/log` continua no estilo Mesa, e o comentário dele agora diz isso.
- **`new`, `draft/<n>/text`, `draft/<n>/send` e `inbox`** na árvore da execução, como no protótipo.
  - O rascunho é só do autor: os outros não o veem em `draft` nem o abrem.
  - Quem entra como `none` não tem rascunho nem caixa de entrada.
  - Duas leituras do `send` ao mesmo tempo não postam duas vezes: a segunda é recusada.
- **O `post_message` dos membros passa pelos rascunhos:** lê `new`, grava o rascunho assinado e lê o `send`. Com `minPostGapS`, o post espera a vez, em vez de voltar "espere N s".
- **O `board/post` continuou,** para quem postava numa escrita só. Desde 22 de dezembro ele junta as escritas: ver a [próxima seção](#o-arquivo-post-de-cada-agente).

Escolhas que fiz (dá para mudar):

- A caixa de entrada do usuário recebe todos os posts dos outros, porque ele acompanha a execução. A de um membro recebe só os posts endereçados a ele.
- A caixa de entrada guarda a própria posição: ler nela não marca o post como lido no quadro do membro.
- Ler o `send` posta o rascunho, como pede o estilo de Hoare (a leitura é a espera). Por isso, num ponto de montagem, um `grep -r` lê todos os `send` e posta os rascunhos; a documentação avisa. A alternativa seria postar por escrita (`echo send > draft/n/ctl`), que uma leitura não dispara por engano.
- O coordenador continua postando pelo controlador, sem rascunho, então o limite de tempo entre posts ainda recusa o post dele.
- Um rascunho nunca enviado fica na memória até o fim da execução.

Testes:

- `test/office.test.ts`, 10 testes:
  - a `Condition`;
  - postar por rascunho uma vez só;
  - o rascunho privado, e `none` sem rascunho nem caixa de entrada;
  - a recusa em texto, e o rascunho consertado e enviado;
  - a espera pela vez com `minPostGapS`, na ordem dos envios;
  - o `Tflush` de um `send` que espera;
  - a ordem de Hoare: numa mesma conexão, a caixa de entrada é respondida antes do `send` que fez o post;
  - a caixa de entrada de um membro e a do usuário, e o fim do arquivo quando a execução acaba;
  - `contacts/<nome>`.
- O teste da ordem falha se a entrega for adiada, no estilo Mesa: conferi trocando o código.
- O teste de tempo rodou 6 vezes seguidas sem falhar.
- No `test/controller.test.ts`, o `9p` do plan9port posta por rascunho e lê a caixa de entrada pelo socket do usuário.

Conferido à mão com o `9pfuse`, montando o socket do usuário:

- `cat new`, `cat > draft/n/text` e `cat draft/n/send` postaram, e uma recusa voltou com o motivo.
- Um `cat inbox` que esperava recebeu o post seguinte.
- Um `cat inbox` que espera não para com sinal, nem com `timeout`. O `9pfuse` não repassa a interrupção do kernel (`FUSE_INTERRUPT`), e o kernel espera a resposta. A leitura só termina com o próximo post ou com o fim da execução.

### O arquivo `post` de cada agente

Feito em 22 de dezembro de 2026, para que mandar uma mensagem seja uma linha:

```sh
echo 'use só a biblioteca padrão' > ~/swarm/agents/worker-1/post
cat ~/swarm/agents/worker-1/post    # Seq: 12, ou Refused: <motivo>
```

- **O caminho é o endereço,** como a caixa de correio local do Plan 9. Um `To:` no texto acrescenta destinatários.
- **Fechar o arquivo envia.** O que se escreve numa abertura, em quantas escritas forem, vira um post só. O que não foi fechado não é enviado: se a conexão cai, o texto pela metade se perde.
- **Ler o arquivo diz o que houve com o seu último post ali.** Se ele ainda espera a vez (`minPostGapS`), a leitura espera junto, e é respondida antes de quem fechou o arquivo, no estilo de Hoare.
- **Uma recusa aparece já na escrita, assim que o texto a revela:** membro que não existe, texto longo demais, execução que não aceita posts do usuário. O shell mostra `Invalid argument` ou `Permission denied`, e o arquivo guarda o motivo em palavras.
- **O `board/post` funciona do mesmo jeito,** sem destinatário no caminho. Acabaram os limites de antes: uma escrita por post, 4 KiB e nada de `printf`.
- **Uma falha achada no shell e corrigida:** o `printf` do bash escreve linha por linha e continua depois de um erro. Com um `To:` recusado, o resto do texto virava um post para todos. Agora a recusa vale para o post inteiro.

Testes: 5 no `test/office.test.ts`, mais o `9p` do plan9port e um post assinado por um membro no `test/controller.test.ts`. Conferido à mão numa pasta montada pelo `9pfuse`:

- `echo`, `printf`, `cat` com `>` e `>>`, `cp` de 300 KB, `tee`, `dd` e o `vim` mandaram um post cada.
- Em 200 repetições de `echo` seguido de `cat`, o `cat` sempre deu a resposta do seu próprio post.
- Com 2 s entre posts, o `echo` voltou na hora, e o `cat` esperou a vez.

Escolhas que fiz (dá para mudar):

- Um post tem no máximo 1 MiB.
- Numa pasta montada, interromper um `cat > post` com Ctrl-C envia o que já foi escrito, porque o kernel fecha o arquivo. Para escrever com calma, use um rascunho.

### O comando `/swarm mount`

Feito em 22 de dezembro de 2026 (`src/mount.ts`). Na sessão do Pi, com um enxame rodando, `/swarm mount` põe os arquivos da execução em `~/swarm`, e `/swarm unmount` os tira. Antes, a cada execução era preciso achar o endereço e chamar o `9pfuse` à mão.

- **Desmonta sozinho** quando a execução acaba, e também se o Pi for morto.
- **Posta como você, com a sua confirmação.** Com o `userPosts` em `via-coordinator`, o comando pergunta uma vez se esta execução pode receber os seus posts direto. Vale só para ela.
- **A pasta é só sua.** As proteções dos membros e do coordenador recusam comandos que citem um arquivo dela.
- **O perigo que ele evita:** quem serve os arquivos é o próprio Pi. Se o Pi lê um deles com uma chamada síncrona, espera por si mesmo para sempre, e o Pi completa nomes de arquivos com chamadas assim. Há duas proteções:
  - O Pi não completa nomes dentro da pasta.
  - Um vigia (um `bash` à parte) nota em cerca de 3 s que o Pi parou, mata o `9pfuse`, e o Pi volta e conta o que houve.

Conferido no Pi de verdade, na tela do terminal:

- O `echo` no `post` acordou o agente.
- Com Tab e com `@` dentro da pasta, o Pi não parou. Por um link simbólico, que o texto digitado não revela, parou por 3 s e voltou.
- O `/swarm unmount` soltou um `cat inbox` que esperava, e o fim da execução esvaziou a pasta.

Testes: 9 no `test/mount.test.ts`, 6 deles com FUSE de verdade; 6 do comando, no `test/extension.test.ts`; um das proteções, no `test/home.test.ts`; e um com o controlador e o Pi, no `test/controller.test.ts`. A CI não tem o plan9port nem o FUSE, então lá os que montam são pulados.

Escolhas que fiz (dá para mudar):

- A pasta padrão é `~/swarm`. Ela não pode ficar dentro do projeto, porque uma busca ou um `git add` leria os arquivos.
- O comando não monta sozinho a cada execução. Uma configuração para isso é possível.

Limites:

- Numa pasta montada, Ctrl-C não para um `cat inbox` que espera, porque o `9pfuse` não repassa a interrupção. O próximo post para, o `/swarm unmount` também.
- No macOS nada foi testado. O código usa o `umount` e espera o macFUSE.

### Tarefas e artefatos como arquivos

Feito em 22 de dezembro de 2026 por um subagente e revisado na sessão principal (`src/board/tasks.ts`, `src/board/artifacts.ts`, `src/controller/deliveries.ts`). Cada brief é uma tarefa, com uma pasta em `tasks/<n>/`, em que `<n>` é o número do post do brief. A referência está em [docs/files.md](docs/files.md#tasks).

- **O quadro é a única fonte.** A pasta é uma vista de posts que já existem, e nada nela aceita escrita.
- **Os estados são os do A2A:** oferecida é `submitted`, aceita é `working` (quem começa já aceitou), bloqueada é `input-required`, e vencida ou cancelada é `canceled`, com o motivo em `why`.
- **Se o processo do membro morre,** a tarefa só vira `failed` quando o swarmfs desiste dele.
- **Esperar é ler:** `wait` dá o próximo estado, e `events`, todos. Numa pasta montada, um `grep -r` ou um `find -exec cat` para neles, como no `inbox`.
- **Os artefatos** são os commits do membro na branch da equipe ou, sem git, os arquivos da pasta dele. O que fica de fora aparece em `artifacts/ndb`, com o motivo.
- **Escolhas que dá para mudar:**
  - Um `result` sem `Ref` responde às tarefas de quem ele cita; senão, às do coordenador; senão, a todas as abertas que o autor conhece.
  - `completed` quer dizer entregue, não conferido.
  - Uma regra curta nos prompts diz quando dividir ou encaminhar uma tarefa. Fora isso, os agentes trabalham pelo quadro.
- **De um agente de fora da execução,** a tarefa mostra menos: `submitted` até ele escrever sobre ela, depois `working`, e `completed` ou `rejected` pela última palavra dele. `failed` quer dizer que o pedido não chegou. O que ele fez fica do lado dele.
- **Ficam guardadas** desde 31 de dezembro de 2026, a pedido do usuário. O `tasks/ndb` é regravado na pasta da execução, `.pi/swarms/<execução>/`, a cada mudança de uma tarefa. No fim, todos os arquivos de `tasks/` vão para lá. Testado com o Pi de verdade: morto com SIGKILL no meio da execução, ele deixa o `tasks/ndb` com o último estado de cada tarefa, e fechado, deixa tudo.
- **O conteúdo do que foi entregue não é copiado:** já está no git ou, sem git, em `swarm-output/<execução>/<agente>/`. O `artifacts/ndb` guarda quais commits ou arquivos eram.
- **Limite:** não dá para cancelar uma tarefa por um arquivo.

## Sem hierarquia rígida

Um agente especialista pode recusar uma tarefa mal especificada. Ninguém manda em ninguém sobre o que o trabalho precisa: o coordenador planeja e distribui o trabalho, mas um brief é um pedido, não uma ordem.

- **A recusa é um post do tipo `reject`** (o `rejected` do A2A), com `Ref` apontando o pedido recusado. Ela diz o que falta e recomenda a correção.
  - Vai para quem fez o pedido, qualquer que seja o papel. O coordenador também pode recusar o pedido de um membro.
  - Ninguém recusa o próprio post nem um post do sistema.
- **Quem ajusta a especificação** é quem tem a skill `spec` no cartão. O cartão do coordenador a tem, porque é ele quem escreve os briefs.
  - A regra é uma capacidade, não um cargo: um cartão persistente em `~/.pi/agent/ndb/local` decide pelo próprio id.
  - Quem recusa o pedido de um colega recomenda que ele peça o ajuste a quem tem a skill. Sem ninguém com a skill, quem pediu corrige o próprio pedido.
  - O `cs` acha essa pessoa: `!skill=spec`.
- **O `swarm_finish` espera** o coordenador responder a cada recusa de um pedido dele. Conta como resposta um post dele com `Ref` na recusa, ou um brief novo para aquele membro.
- **Os membros leem só AGENTS.md** entre os arquivos de contexto do Pi. Um CLAUDE.md é descartado, mesmo numa pasta sem AGENTS.md.

### Execução com modelo de verdade

Em 18 de dezembro de 2026, uma execução com o GLM 5.3 Flash, pela API da NVIDIA, terminou em 29 minutos com `swarm_finish` aceito. Isso foi antes da recusa existir.

- O coordenador montou a equipe: dois workers e um verificador. Os membros postaram pelos arquivos 9P, e o `9p` do plan9port leu o quadro e os status durante a execução.
- Os dois erros registrados foram `ECONNRESET` da API da NVIDIA, não do swarmfs.

Na mesma noite, uma segunda execução, com o mesmo modelo, resolveu uma tarefa do SmallMath, do projeto smolswarm. Ela já tinha a recusa, o SOUL.md e o memory.md.

- Três workers chegaram ao mesmo número por métodos diferentes, e o verificador conferiu. A resposta bateu com a de referência da tarefa.
- Levou 77 min, com no máximo dois turnos ao mesmo tempo, e terminou com `swarm_finish` aceito.

Em 22 de dezembro de 2026, duas execuções com o mesmo modelo testaram a identidade, os rascunhos, os contatos e a retomada, em dois outros problemas do SmallMath.

- **As respostas bateram com as de referência,** mas nenhuma das duas chegou ao `swarm_finish`: o teste as parou no limite dele, de 110 e de 117 min.
  - A API estava lenta: metade das respostas levou mais de 268 s para começar na primeira execução, e mais de 166 s na segunda.
  - Na primeira, só o verificador tinha a resposta. Os dois workers ainda não tinham entregado.
  - Na segunda, os dois workers e o verificador chegaram ao mesmo número por três métodos, e o verificador deu o aval. O coordenador ainda refazia a conta quando o tempo acabou.
- **Identidade:** os 45 posts saíram assinados, e todas as assinaturas conferem.
- **Contatos:** antes da segunda execução, o teste apagou a pasta do `worker-1`, e o Start criou um agente novo com o mesmo nome. O usuário perguntou, por um rascunho, quem era quem. O coordenador usou o `whois` e acertou: os outros eram os mesmos, e o `worker-1` era novo.
- **Rascunhos e `inbox`:** a pergunta foi enviada pelo `send`, e um script leu o `inbox` até o fim: todos os posts dos outros, na ordem, sem repetir.
- **Retomada:** o teste derrubou a API três vezes, por uns 25 s cada: no meio do trabalho e no aval. Os turnos voltaram na mesma sessão, e nada se perdeu.
- **Três defeitos apareceram, já corrigidos:**
  - Um agente não conseguia responder ao usuário: `@user` não era aceito. Agora é, e o post de um membro aparece na sessão do usuário.
  - A proteção derrubava um `python3 -c` com um script longo, porque tentava ler o script como nome de arquivo.
  - O monitor tratava a fila da API, e a dos turnos, como travamento. As regras estão no `docs/agents.md`, na seção "When a member stalls".
- **Com uma API lenta, dois limites pesam:**
  - O Pi desiste de um pedido que não começa a responder em 300 s. Na primeira execução, sete pedidos que só estavam na fila perderam o lugar assim. O remédio é aumentar o `httpIdleTimeoutMs`.
  - Só dois turnos andam ao mesmo tempo (`maxActiveTurns`). Uma retomada marcada para dali a 30 s esperou 59 min por uma vaga. Agora a linha do membro diz isso. O remédio é aumentar o `maxActiveTurns`.

Em 24 de dezembro de 2026, quatro execuções testaram o que veio depois: tarefas como arquivos, outro computador, caixa postal, agente padrão, agente que entra no meio e execução sem coordenador. A fila do GLM 5.3 Flash não andava (nenhum byte em 310 s), então o teste usou um modelo menor da NVIDIA, de 30 bilhões de parâmetros, em dois outros problemas do SmallMath. Foram duas rodadas: a primeira com a `main`, a segunda com os consertos do que a primeira mostrou.

|                                                  | Primeira rodada                                                           | Segunda rodada                                           |
| ------------------------------------------------ | ------------------------------------------------------------------------- | -------------------------------------------------------- |
| Sem coordenador, com um agente que entra no meio | Terminou sozinha em 18 min, mas a resposta não estava na branch da equipe | Terminou sozinha em 4 min, com a resposta na branch      |
| Dois computadores                                | O `swarm_finish` nunca foi aceito, e o teste parou a execução aos 10 min  | `swarm_finish` aceito em 5 min, com a resposta na branch |
| Chamadas de ferramentas nas duas                 | 374, com 10 recusas do `swarm_finish`                                     | 230, com 1 recusa do `swarm_finish`                      |

- **As respostas bateram com as de referência** nas duas rodadas.
- **Na segunda rodada, tudo o que o teste conferiu passou:** 15 de 15 na execução sem coordenador e 9 de 9 na dos dois computadores.
  - O texto para um agente que não estava no ar esperou na caixa dele, sem chamar o modelo, e ele o seguiu quando entrou na execução.
  - O que se digitou sem `@` foi só ao agente padrão, que guardou a nota na pasta do projeto.
  - Um agente entrou no meio com `/swarm add-agent` e entregou a parte dele.
  - O agente do outro computador respondeu ao usuário daqui e fez uma conferência que o coordenador daqui pediu. A tarefa apareceu nos arquivos dos dois lados.
  - Nada continuou rodando depois que o Pi fechou.
- **Assinaturas:** todas conferem, também as dos posts que passaram de um computador para o outro.
- **Os dois computadores eram dois Pi nesta máquina,** cada um com a sua pasta pessoal, ligados por TCP.
- **Nove defeitos apareceram, já corrigidos:**
  - Uma lista de destinatários escrita como um texto só, como `[@worker-1, verifier]`, era recusada.
  - Um aval sem destinatário não chegava ao coordenador, e o `swarm_finish` esperava por ele para sempre.
  - A recusa de uma escrita no checkout do usuário não dizia qual arquivo usar, e um membro insistiu nela. Agora diz.
  - O AGENTS.md do projeto aparecia com o caminho do checkout do usuário, e isso levava os membros a trabalhar lá.
  - Depois de um conflito, o git pedia um editor, e os membros não têm terminal.
  - A mesma nota entrava várias vezes no memory.md.
  - O modelo da sessão resolvia o problema e escrevia arquivos antes de planejar. Agora o turno que planeja não escreve arquivos, e o plano diz o que os membros não recebem porque está sem commit.
  - O verificador deu o aval a um arquivo que ninguém tinha commitado. Agora a resposta ao aval diz o que só existe no checkout dele.
  - Antes do primeiro commit, o verificador era mandado conferir um projeto vazio e dar o aval. Agora fica sabendo que ainda não há nada para conferir.

Na noite de 24 para 25 de dezembro de 2026, foram testadas as últimas partes: o enxame sem digitar `/swarm`, o `@all`, a revisão, a chave revogada e o `pi --agent`. O modelo foi outro, também pequeno, da API da NVIDIA. A API recusou cerca de metade dos pedidos (503 ou 429), e as novas tentativas do Pi resolveram.

- **Um trabalho pedido em palavras, com coordenador:** 11 de 12 conferências passaram, em 21 min.
  - Uma pergunta não gerou plano, e o trabalho gerou, sem comando nenhum. Nada foi escrito no projeto antes do seu sim.
  - O `@all` foi um post só, para os quatro agentes.
  - Os dois programas chegaram ao mesmo número, que é o de referência, o verificador deu o aval e o `swarm_finish` foi aceito.
  - Depois, um trabalho pequeno também gerou plano, e a opção "Do it in this session, without a swarm" o deixou na sessão.
  - O que falhou foi a revisão entre os dois workers (abaixo).
- **`pi --agent ana`, sem coordenador:** 14 de 15 conferências passaram, em 9 min. A outra era um erro do próprio teste, que esperava um SOUL.md na pasta da @ana.
  - O Pi criou a @ana depois do sim, e o modelo sabia que era ela. A nota foi para o memory.md dela.
  - A chave do `worker-2` foi revogada no meio. Ele parou, o `worker-1` assumiu a parte dele, e a execução terminou sozinha.
  - Depois, o `worker-2` ganhou uma chave nova, e o Pi abriu como `worker-1` em outra pasta.
- **Assinaturas:** 42 dos 43 posts conferem com a chave de quem escreveu. O outro é do `worker-2`, assinado com a chave que foi revogada depois.
- **Três defeitos apareceram, já corrigidos:**
  - O modelo da sessão punha os workers no seu checkout por conta própria. Agora só você escolhe isso, no menu do plano ou num arquivo de plano.
  - Com o checkout dividido, o verificador era mandado conferir o commit de antes da execução.
  - Os dois workers conferiram o trabalho um do outro, e a resposta formal era recusada, porque o pedido tinha sido feito em palavras. Agora [basta ter recebido o trabalho](#revisão-e-conclusão-como-tarefas).
- **Com os consertos, a primeira tarefa rodou de novo em 25 de dezembro:** as 7 conferências do enxame passaram, e ele terminou como `done` em 9 min. As do trabalho pequeno na sessão, que tinham passado na primeira vez, não rodaram de novo: a API passou a recusar todos os pedidos (429).
  - O plano deu uma worktree a cada worker, e não o seu checkout.
  - Cada worker conferiu o programa do outro e respondeu `good` sem pedido formal. As duas respostas foram aceitas. Isso foi antes da [regra das cópias](#cada-agente-só-vê-o-próprio-trabalho): hoje, cada um teria de receber a cópia primeiro.
  - A resposta bate com a oficial, e os 27 posts estão assinados com a chave de quem os escreveu.
  - O coordenador chamou `swarm_finish` com um worker no meio de um turno. A recusa o mandou procurar mais trabalho, e ele fez uma pergunta que gerou mais um turno. Quando só falta um turno acabar, a recusa agora diz isso e manda esperar.

De 25 a 31 de dezembro de 2026, três rodadas com modelos pequenos da API da NVIDIA testaram a regra de que [cada agente só vê o próprio trabalho](#cada-agente-só-vê-o-próprio-trabalho).

Na primeira, três execuções fizeram os arquivos certos, mas nenhuma chegou ao `swarm_finish`: a API passou a recusar tudo, e eu parei as três. A segunda e a terceira usaram outros dois modelos da mesma API, porque o primeiro não voltou. Cada execução usou a versão com os consertos feitos até ela começar:

| Trabalho                                                       | Fim                                                                         | Tempo       | Arquivos entregues                                            |
| -------------------------------------------------------------- | --------------------------------------------------------------------------- | ----------- | ------------------------------------------------------------- |
| Uma contagem, com git                                          | `swarm_finish` aceito                                                       | 21 min      | Certos, com a resposta de referência                          |
| Relatório de um CSV, sem git                                   | Ninguém tinha mais o que fazer, e a execução se encerrou                    | 12 min      | Total errado                                                  |
| O mesmo                                                        | `swarm_finish` aceito                                                       | 5 min       | Certos                                                        |
| O mesmo                                                        | `swarm_finish` aceito, mas começou um segundo enxame igual                  | 19 min      | Certos                                                        |
| Dois num arquivo comum, sem git                                | `swarm_finish` aceito                                                       | 21 min      | Certos                                                        |
| O mesmo                                                        | A API passou a recusar tudo, e o teste parou no limite dele                 | 45 min      | Certos                                                        |
| Dois num arquivo comum, com git                                | O coordenador encerrou antes da hora                                        | 6 min       | O programa não lia a linha de comando                         |
| O mesmo                                                        | O coordenador encerrou antes da hora                                        | 21 min      | Faltou o arquivo de testes                                    |
| O mesmo                                                        | Ninguém acordou o coordenador para encerrar, e o teste parou no limite dele | 40 min      | Certos                                                        |
| O mesmo, com os consertos até ali                              | `swarm_finish` aceito                                                       | 19 min      | Certos                                                        |
| O mesmo                                                        | Uma cópia recusada deixou um agente à espera até o limite do teste          | 40 min      | Só o programa, e sem os testes                                |
| O mesmo                                                        | `swarm_finish` aceito                                                       | 9 min       | O arquivo comum saiu em outro formato, e os testes não o liam |
| Relatório de um CSV, sem git                                   | `swarm_finish` aceito                                                       | 9 min       | Certos                                                        |
| Dois num arquivo comum, com git, já com as palavras do usuário | `swarm_finish` aceito, nas três                                             | 10 a 12 min | Certos, nas três                                              |
| Relatório de um CSV, sem git, também com elas                  | `swarm_finish` aceito                                                       | 9 min       | Certos                                                        |
| Dois num arquivo comum, sem git, também com elas               | `swarm_finish` aceito                                                       | 11 min      | Certos                                                        |
| Relatório de um CSV, sem git, com o furo fechado               | `swarm_finish` aceito                                                       | 6 min       | O programa só achava o CSV na pasta da execução               |
| O mesmo, já sem depender da pasta da execução                  | `swarm_finish` aceito, nas três                                             | 6 a 21 min  | Certos, nas três                                              |

- **Assinaturas:** os 631 posts das rodadas conferem com a chave de quem os escreveu.
- **Quem precisa do trabalho de outro pede uma cópia.** Cópias foram enviadas em todas as execuções sem git e em 7 das 12 com git. Nas outras, tudo passou pela branch da equipe. Elas serviram para revisar o programa do outro, para usar um arquivo dele e para dar a você uma opinião sobre o que ele escrevia.
- **As recusas ensinam o caminho.** Um agente deu parecer sobre um programa que só tinha visto na branch da equipe. O parecer foi recusado, ele pediu a cópia, recebeu e postou de novo. Outro esqueceu de anexar a cópia e a mandou na tentativa seguinte.
- **Um agente usou trabalho fechado, numa das execuções.** A leitura do arquivo do colega tinha sido recusada, e ele o usou por `PYTHONPATH=<pasta do colega>`, que a regra não enxergava. Nada vazou dessa vez: um minuto antes, o colega já lhe tinha mandado a cópia desse mesmo arquivo. O furo está fechado (abaixo), e nas outras execuções ninguém viu trabalho fechado.
- **Dois agentes combinaram um espaço por conta própria,** na segunda rodada: um ofereceu a pasta depois que o Pi recusou a escrita fora da dele, o outro concordou, e os dois puseram ali as suas linhas do arquivo comum. O verificador não entrou no espaço dos dois: foi recusado e pediu a cópia.
- **O espaço comum também funcionou como planejado,** já com todos os consertos: o plano dizia o nome dele e quem o oferecia. Os dois workers puseram ali as suas linhas sem esperar um pelo outro, e um deles levou o arquivo pronto para a branch da equipe.
- **Com as suas palavras no prompt de cada membro, o que se perdia chegou certo.** Antes, o plano perdia pelo caminho o formato de uma linha, o que o programa imprime ou o arquivo que os testes leem, e o verificador dava o aval assim mesmo. Das nove execuções com esse conserto, oito entregaram os arquivos como pedido. A outra entregou um programa que só rodava na pasta da execução (abaixo).
- **Um pedido seu sobre o jeito de trabalhar ainda se perde.** Você pediu que quem escreve o `report.py` o rodasse com o `table.py` de verdade. Numa das nove, ele só o rodou com um provisório e disse isso no quadro. O verificador rodou com o de verdade e deu o aval.
- **Sem git, o aval só saiu com as cópias na mão.** O `swarm_finish` foi recusado enquanto o verificador não tinha recebido o trabalho de todos.

Defeitos que apareceram, já consertados:

- **Sem git, um programa entregue só rodava dentro da pasta da execução.** A pasta de um agente não tem os arquivos do projeto, o `cd` para o projeto é recusado, e a recusa não dizia como rodar com eles. Um worker achou o CSV subindo cinco níveis a partir da pasta dele. A pasta do verificador fica na mesma altura, então ali também funcionava. Outros três programas traziam o caminho completo do projeto, que só vale enquanto ele estiver neste computador e no mesmo lugar.
  - Agora o prompt e a recusa do `cd` dão a receita: juntar o programa e o que ele lê numa pasta em `$TMPDIR` e rodar ali, como você vai rodar.
  - Quem manda uma cópia com um caminho desses fica sabendo em que arquivo e linha ele está. O aviso só olha o texto: um caminho montado de outro jeito passa.
  - Nas três execuções feitas depois, quem rodou o relatório juntou o programa e o CSV numa pasta em `$TMPDIR`. O que foi entregue roda a partir da pasta do projeto, também com o projeto copiado para outro lugar. O aviso não apareceu, porque nenhum programa trazia um caminho desses: ele só rodou nos testes e sobre os arquivos das execuções antigas.
- A proteção dos comandos procurava no disco cada parte de um texto longo, e um script de 60 KB num comando a segurava por 8 s. Agora leva 0,15 s.
- Um agente com uma tarefa sua e uma revisão que lhe pediram não conseguia pedir a revisão do que fez: o quadro não sabia de qual das duas ele falava. A revisão que lhe pediram não conta mais ao lado da tarefa dele.
- Um modelo perdido postava o mesmo texto sem parar. O terceiro post igual seguido, sem nada feito entre eles, é recusado.
- Um pedido de revisão sem destinatário não ia para ninguém. Agora é recusado.
- Um verificador escrevia "está certo" numa mensagem comum, que não conta como aprovação. Agora ele é avisado na hora.
- O monitor dava a execução por parada enquanto o coordenador só esperava o modelo dele responder.
- O plano deixava sem dono o arquivo com a resposta, e não dizia como dois agentes escrevem no mesmo arquivo.
- Um arquivo que o coordenador pôs numa pasta inventada, com o nome de um colega, parecia ser trabalho dele. O acesso é recusado, e a recusa diz que ninguém trabalha ali.
- Dois agentes tinham versões diferentes do mesmo arquivo, e só o verificador era avisado. Agora quem manda a cópia também é, e a execução que não pode acabar por isso diz qual é o arquivo.
- O coordenador punha no pedido um resultado que só tinha adivinhado, e quem fazia certo mudava para bater com ele. Agora o planejador deixa o palpite de fora, e o verificador tira o resultado certo do objetivo.
- Um pedido ia também para quem o texto só citava, e o verificador tomava para si o pedido dos workers. Agora ele diz quem só é avisado.
- As mensagens se cruzavam: 81 de 127 posts saíram enquanto havia posts por ler para quem escrevia. Agora a resposta do post diz quais são.
- Um worker dizia que tinha terminado, mas o commit só estava na branch dele. Agora a resposta diz isso e como pôr o trabalho na branch da equipe.
- Um worker entregou, no lugar do arquivo de um colega, um provisório que ele mesmo tinha feito. O papel dele agora diz que um provisório não se entrega.
- Um agente contou a você que o arquivo de um colega era igual ao dele, sem ter visto. O prompt da equipe agora manda não falar do trabalho de outro antes de ver.
- "None" num campo de texto, como o motivo de um bloqueio, valia como texto, e uma execução acabou sem o aval. Agora vale como vazio.
- O coordenador estragava a execução de quatro jeitos. Agora são recusados, a não ser que você tenha pedido:
  - fazer ele mesmo o trabalho, na pasta do projeto, com a execução rodando;
  - juntar a branch de um worker à sua `main`;
  - encerrar por um "bloqueio" com agentes no meio do trabalho (recusado só na primeira vez);
  - refazer o trabalho depois do fim e começar um segundo enxame igual.
- Agentes usavam um pedido de trabalho (`brief`) para avisar que tinham terminado ou para pedir uma cópia. Se o pedido ia para quem tinha dado o trabalho, a recusa falava em passar o trabalho adiante, o que ninguém queria. Agora ela começa por como perguntar ou avisar, e a ferramenta diz que uma pergunta ou o pedido de uma cópia é uma mensagem comum.
- O programa não imprimia nada quando rodado como o objetivo pedia. O verificador viu isso, chamou as funções dele por conta própria e deu o aval, dizendo que o comando tinha imprimido o resultado certo.
  - Dizer no papel dele que um comando calado é uma falha não bastou: numa comparação à parte, o modelo ainda deu um aval assim em uma de quatro tentativas. Com o texto antigo, foram três de quatro.
  - Agora um resultado que cita um comando que não imprimiu nada para quem o escreve é recusado, uma vez por comando. Repassada em 84 sessões gravadas, com 323 posts, a regra recusa só aquele aval.
- Na mesma comparação, o verificador consertou o programa no checkout dele, viu que funcionava e deu o aval para o commit, que não tinha o conserto. Um aval assim não conta mais. A resposta diz o que fazer: relatar a falha a quem fez o arquivo, ou voltar à versão da equipe e conferir de novo.
- Um agente mandou a cópia que um colega tinha pedido, mas num `brief`. A recusa falava em passar o trabalho adiante, ele desistiu, e o colega esperou até o limite. Em todas as execuções gravadas, 11 pedidos foram recusados porque o outro já tinha tido aquele trabalho, e nenhum queria devolvê-lo.
  - Agora a ferramenta do agente posta um pedido assim como mensagem comum, e diz isso a ele. Um que marca um prazo ou passa a tarefa inteira continua recusado.
- Um membro só lia o objetivo e os pedidos, que são o resumo que o modelo da sessão fez do que você escreveu. Agora cada worker e cada verificador recebe também [o que você pediu, palavra por palavra](docs/agents.md#what-you-asked-for-word-for-word). A escolha foi minha: para desfazer, basta tirar o `requestText` do `teamPrompt`, em `src/teamwork.ts`.
- Em 5 de 32 execuções gravadas, o coordenador mandava de novo os pedidos do plano logo depois do começo, e cada membro ficava com duas tarefas abertas para o mesmo trabalho. Agora um pedido assim vai como mensagem comum, e o coordenador fica sabendo.
- Um verificador pedia uma revisão a quem tinha feito parte do trabalho, e a recusa não dizia a quem pedir. Agora ela diz qual dos agentes pode revisar, e como relatar o que uma revisão achou.
- O verificador deu o aval só a você, o que não acorda o coordenador, e a execução ficou parada até o limite com o trabalho pronto. Agora, quando todos param, o coordenador é acordado uma vez, com o que os agentes postaram. Se um agente espera uma resposta sua, a execução espera por ela.
- Um agente procurou a pasta de um colega que não existe, e a recusa dizia para pedir a ele. Agora ela diz quais agentes estão na execução.
- A regra das cópias só via, num comando, as palavras inteiras e o valor de uma opção `--nome=`. Foi por aí que um agente usou o arquivo de um colega. Agora ela vê também:
  - o valor de uma variável (`PYTHONPATH=…`) e cada parte de uma lista com `:`;
  - o arquivo de um `<` e o caminho colado a uma opção, como em `-I<pasta>`;
  - um caminho entre aspas num script dado na hora, como em `python3 -c "…"`;
  - o começo de um caminho que continua com uma variável ou um `*`, e uma branch dita com uma variável.
  - Repassados na regra nova, os 1550 comandos gravados só mudaram em seis: os cinco desse agente e um de um verificador, que procurava os espaços dos outros. A mesma leitura vale para o SOUL.md e o memory.md dos outros agentes.
- Uma worktree que só tinha arquivos gerados, como `__pycache__`, ficava para trás no fim.
- Sem git, o fim da execução falava de branches. Agora diz onde estão os arquivos, e em qual pasta está tudo junto.

Em 1º de janeiro de 2027, o teste foi [um agente em vários projetos](#um-agente-em-vários-projetos). Uma pessoa só abriu três Pis ao mesmo tempo, um em cada projeto de uma padaria: a página, o guia de quem começa e a lista de preços. A `@ana` trabalhou na página e no guia. A lista ficou com um clone dela, feito com `/swarm clone`, e o coordenador de lá teve de perguntar a ela como se escreve um preço. Faltavam um telefone e um nome, que só a pessoa sabia.

Os modelos foram dois pequenos, da API da NVIDIA. Cada rodada usou a versão com os consertos do que a anterior mostrou:

| Rodada                                                          | Modelo maior                                                   | Modelo menor                              |
| --------------------------------------------------------------- | -------------------------------------------------------------- | ----------------------------------------- |
| Primeira                                                        | Não rodou                                                      | 18 de 18 conferências, em 6 min           |
| Com [quatro consertos](#de-uma-execução-do-agente-para-a-outra) | 12 de 20, em 40 min: a lista nunca começou                     | Parei no meio                             |
| Com um texto novo para quem planeja                             | 22 de 22, em 5 min                                             | Parei no meio: a lista não tinha começado |
| Com a regra dos posts e a espera pelo usuário                   | 18 de 22, em 4 min: a `@ana` entrou na equipe da lista         | 20 de 22, em 7 min: o clone ficou de fora |
| Com o texto final para quem planeja                             | 22 de 22, em 6 min                                             | 22 de 22, em 6 min                        |
| Com o `to` decidindo para quem é o post                         | 21 de 22, em 4 min: a `@ana` disse que estava em um projeto só | Não rodou                                 |
| Com o aviso no meio do turno                                    | 23 de 23, em 4 min                                             | 23 de 23, em 7 min                        |

- **A `@ana` esteve nas duas execuções ao mesmo tempo** e respondeu a cada um no quadro certo. Nenhum arquivo foi parar no projeto errado.
- **O clone só trabalhou na lista,** com as notas dela e uma chave própria.
- **O preço saiu no formato da `@ana` em 8 das 9 listas.** Na outra, da última rodada, o modelo menor não olhou a nota dela, que estava no prompt, e disse que não tinha formato nenhum.
- **Assinaturas:** os 515 posts das rodadas que terminaram conferem com a chave de quem os escreveu.
- **O plano sai com o agente certo.** Com o texto final, os dois modelos fizeram nove planos à parte, e os nove puseram o clone na equipe e deixaram a `@ana` fora. Antes, em 16 planos, dois davam a lista a um `worker-1` e dois punham a `@ana` na equipe só para responder.
- **O que faltava corrigir** está em [o que só os modelos de verdade mostraram](#o-que-só-os-modelos-de-verdade-mostraram).

## Agentes: SOUL.md e memory.md

Cada id de membro é um agente do host, com uma pasta própria em `~/.pi/agent/agents/<id>/`. O roteiro que a execução dava a todos, o SWARM.md, [não existe mais](#sem-swarmmd).

- **SOUL.md**: quem o agente é e qual é o seu dever, em qualquer equipe e qualquer projeto. Entra no prompt de sistema junto com o do Pi.
  - Sem um SOUL.md próprio, o agente usa o padrão do papel, em `src/souls/<papel>.md`. O padrão tem o texto das antigas seções `role:` do SWARM.md, sem nada de git nem de pastas.
- **memory.md**: as notas do agente, uma por linha, com a data e o projeto em que foi guardada. Só o próprio agente escreve, quando quiser, com a ferramenta `remember`. O swarmfs carrega o arquivo no início, numa seção separada do SOUL.md.
- **AGENTS.md**: as instruções do projeto, iguais para todos os agentes.
- **Só o próprio agente** lê e muda a sua pasta.
  - As ferramentas de arquivo e os comandos de bash que citam a pasta de outro agente são recusados.
  - Também são recusadas as sessões dos colegas, porque o Pi guarda nelas o prompt de sistema, com o SOUL.md e o memory.md. Para os membros, também as sessões do Pi, onde está a do coordenador.
  - O agente da sua sessão segue a mesma regra, com ou sem uma execução rodando.
- **Agente novo só com a sua confirmação**: um id sem pasta é um agente novo. O coordenador pode sugerir agentes novos no plano, e a opção Start diz quais o plano cria. As pastas só são feitas depois que você escolhe Start.
- **Agente novo no meio de uma execução**, feito em 22 de dezembro de 2026 por um subagente e revisado na sessão principal: qualquer agente, também o coordenador, pode sugerir um com a ferramenta `suggest_agent`. O Pi pergunta a você na hora, com o motivo e o pedido inteiro, e nada dele existe antes do seu sim. Se você diz não, quem sugeriu fica sabendo. Você também pode criar um com `/swarm add-agent`. Ver [docs/agents.md](docs/agents.md#new-agents-while-a-run-goes).

Escolhas pequenas de implementação, que dá para mudar:

- O SOUL.md padrão não é copiado para a pasta. Assim, uma melhora no padrão chega a todos os agentes que não têm um próprio.
- O memory.md entra inteiro no prompt até 16 KiB; passando disso, entram as notas mais novas. Cada nota tem no máximo 1000 caracteres.
- O memory.md é lido uma vez, quando o processo do agente começa. Uma nota guardada durante a execução aparece a partir da execução seguinte.
- O agente pode escrever na própria pasta, também pelo bash, então pode mudar o próprio SOUL.md.
- O SOUL.md e o memory.md do coordenador entram no prompt da sua sessão só enquanto uma execução roda, depois dos do [agente padrão](#o-agente-padrão-e-o-template).
- O monitor não é um agente e não tem pasta.
- Os agentes de uma execução podem sugerir 3 agentes novos, um de cada vez (`suggestAgents`; com 0, nenhum). `/swarm suggestions off` para isso na hora.
- A pergunta começa em "Decide later", para uma tecla solta não criar um agente. Ela não abre por cima do quadro nem enquanto você digita.
- Para terminar, todos os verificadores que estão rodando precisam aprovar. Antes, só contava o primeiro do plano.
- Uma execução sem nenhum membro rodando espera a sua resposta a uma sugestão aberta, em vez de acabar sozinha.

Limites:

- É uma proteção contra erros do modelo, não um isolamento: todos os agentes rodam com o seu usuário Unix. Um comando que procura numa pasta acima (`grep -r ~/.pi`) e um script que o bash roda não são verificados.
- Um agente que entra no meio de uma execução não pode ser de outro computador. Com um modelo de verdade, só foi testado o que você cria com `/swarm add-agent`, não um que outro agente sugere.

### Sem SWARM.md

Feito em 31 de dezembro de 2026 (`src/teamwork.ts`). Pedido: "SWARM.md é centralizado pode tirar do projeto e trocar por descentralizado". Referência: [docs/agents.md](docs/agents.md#an-agents-prompt).

Antes, a execução lia um roteiro, montava o prompt de cada membro e mandava pronto. Agora cada agente monta o seu, no próprio processo, e cada texto tem um dono:

| Texto                                                     | De quem é                                                              |
| --------------------------------------------------------- | ---------------------------------------------------------------------- |
| Quem o agente é, e o que ele guardou                      | Dele: SOUL.md e memory.md                                              |
| As regras do projeto                                      | Do projeto: AGENTS.md                                                  |
| Como se trabalha em equipe, e o que fazer ao acordar      | Do programa de cada agente, igual em todos: `src/teamwork.ts`          |
| O que cada ferramenta do quadro faz                       | Da própria ferramenta, em `src/member.ts`                              |
| Objetivo, equipe, pedido de cada um, branch, quem confere | Da execução: os fatos, num arquivo por membro, `<execução>/facts/<id>` |
| O tempo que resta e o fim                                 | Da execução, que só avisa                                              |

- **O que os agentes leem não mudou.** Comparado byte a byte com o código antigo em sete tipos de execução: com e sem git, com e sem coordenador, com e sem prazo. Por isso as execuções com modelo de verdade continuam valendo.
- **Um membro que não consegue ler os fatos não começa,** e a execução diz por quê. Antes, um erro no arquivo dos textos das ferramentas passava em silêncio.
- **Quem entra depois, ou começa de novo, lê os fatos do momento.** Os que já estavam continuam com o prompt deles e ficam sabendo pelo quadro.
- **Um SWARM.md que já existe num projeto não é lido.** O Pi avisa quando uma execução começa, e diz para onde levar o texto: ao AGENTS.md, o que vale para todos; ao SOUL.md de um agente, o que é só dele.

O que se perde: um projeto não troca mais, parte por parte, os textos do trabalho em equipe. O AGENTS.md e o SOUL.md acrescentam a eles, e só mudando o código eles saem. A alternativa seria um arquivo assim por agente, na pasta dele. Pôr esses textos no SOUL.md não serve: quem escrevesse um SOUL.md curto tiraria do agente o modo de usar o quadro.

## Quedas da API do modelo

Pesquisa feita por um subagente em 18 de dezembro de 2026, com o Pi de verdade contra um modelo falso local. As quatro opções estão feitas.

- **O Pi já tenta de novo sozinho:** 3 vezes, com esperas de 2, 4 e 8 s, cerca de 14 s no total. Vale para 429, erros 5xx, conexão cortada ou recusada e fim inesperado do stream.
  - Nessas novas tentativas, o Pi não respeita o `Retry-After`.
  - Um stream parado só dá erro depois de 300 s (`httpIdleTimeoutMs`).
  - Uma resposta que ainda não começou também: um pedido parado na fila da API é cortado aos 300 s e volta para o fim da fila.
- **Antes da opção B, o swarmfs não retomava nada depois disso:**
  - Um membro cujo turno falhou ficava `waiting`, com `error: …`. Só voltava se tivesse menção não lida ou se o monitor o acordasse.
  - O coordenador perdia os posts que chegaram no turno que falhou, porque eles já contavam como lidos.
  - Um erro que o Pi recuperou continuava aparecendo como erro. Os `errors=1` da execução de 18 de dezembro foram isso.
  - Numa execução de teste com prazo, um trabalho já verificado terminou como `stopped · Time limit reached`, porque os turnos do coordenador falharam.
- **Opções:**
  - **A.** Aumentar o retry do Pi em `~/.pi/agent/settings.json`, por exemplo 6 tentativas com base de 5 s, cerca de 3 min. Não pede código, mas vale para todo Pi do usuário.
  - **B.** O controlador retoma o membro ou o coordenador na mesma sessão, com esperas crescentes (30 s, 1, 2 e 4 min), e avisa no quadro e na tela. Não repete em 401 nem em falta de cota. Leva de 1 a 2 dias. É a recomendação do subagente.
  - **C.** Um vigia que aborta um turno parado há N minutos e segue pelo caminho de B.
  - **D.** Só mostrar: corrigir o falso erro e avisar no quadro.
- **Escolhida a opção A**, em 18 de dezembro de 2026: `"retry": { "maxRetries": 6, "baseDelayMs": 5000 }` no `~/.pi/agent/settings.json`, documentado em `docs/agents.md` e apontado no README.
  - O Pi espera 5, 10, 20, 40, 60 e 60 s, cerca de 3 min. Cada espera para em 60 s, o padrão de `retry.maxAgentDelayMs`.
  - Testado com o Pi de verdade e um modelo falso que respondia 503 quatro vezes: o padrão desistiu aos 14 s, e o novo valor se recuperou aos 75 s.
- **Opção B, com o aviso da D**, em 22 de dezembro de 2026, a pedido do usuário. O rascunho foi de um subagente, que parou no limite de uso. O resto foi revisado, corrigido e terminado na sessão principal.
  - O controlador retoma o turno na mesma sessão, com as esperas de `resumeDelaysS` (30, 60, 120 e 240 s por padrão). O comportamento está em `docs/agents.md`, seção "When the model's API fails", e o código em `src/controller/resume.ts` e `controller.ts`.
  - A revisão do rascunho achou e corrigiu:
    - o `swarm_finish` aceitava encerrar por cima de um turno à espera da retomada;
    - com `wake: ["channel"]`, cada aviso de falha acordaria todos os membros com a API fora do ar;
    - um limite por minuto do Gemini ou da OpenAI contava como cota esgotada, porque a mensagem fala em cobrança;
    - na rodada final, um turno que falhasse não era retomado, mesmo com tempo de sobra;
    - um membro que parou de ser retomado, com posts que não leu, impedia o monitor de destravar a execução depois de um `swarm_finish` recusado.
  - Testado com o swarmfs inteiro, o Pi de verdade e um modelo falso que cai de propósito, sem ninguém digitar nada:
    - Queda de 20 s quando o coordenador recebe o aval do verificador: antes, a execução ficava parada à espera do usuário. Agora termina como `done`, cerca de 45 s depois do começo da queda.
    - Queda mais longa que as esperas, encurtadas para o teste: os membros param, o coordenador volta e chama o worker, e a execução termina como `done`. Se em vez disso ele chama o `swarm_finish`, a recusa acorda o worker, e ela também termina como `done`.
  - Escolhas que podem mudar:
    - Um membro que não será mais retomado acorda o coordenador, uma vez só. Assim uma queda mais longa que as esperas não deixa a execução parada: o coordenador tem as próprias esperas e, quando volta, vê quem parou.
    - Um post do usuário que menciona o agente, ou uma cutucada pelo quadro, retoma na hora. Posts dos outros vão junto com a retomada.
    - Um turno de um membro que teve pelo menos 5 respostas antes de falhar recomeça as esperas, porque a API funcionou no meio. Um turno que falha sempre no mesmo passo tem menos que isso, então as retomadas dele acabam.
    - O turno de planejamento não é retomado, porque ainda não há enxame. Agora o aviso diz que a API falhou, em vez de dizer que o modelo não propôs um plano.
- **Opção C**, em 22 de dezembro de 2026, feita por um subagente e revisada na sessão principal: um vigia encerra o turno quando o modelo fica 240 s sem mandar nada no meio de uma resposta (`modelSilenceS`; 0 desliga). O turno segue pelo caminho da opção B, com as mesmas esperas e avisos. Vale para os membros e o coordenador. O código está em `src/controller/silence.ts`.
  - A espera pelo começo de uma resposta continua com o Pi (`httpIdleTimeoutMs`, 300 s). Quem usa um provedor com fila deve aumentar esse valor, porque pedir de novo perde o lugar na fila. O `docs/agents.md` mostra como.
  - Não contam: uma ferramenta demorada, as novas tentativas do Pi, a compactação e uma resposta lenta que anda.
  - Limites: a rodada final (3 min) é mais curta que os 240 s. Se a API manda linhas vazias enquanto a resposta não começa, nem o Pi nem o vigia encerram o turno: só o alerta do monitor aparece.
  - Escolha que pode mudar: 120 s em vez de 240. Algumas APIs só mandam uma chamada de ferramenta quando ela está completa, e escrever um arquivo de 30 KB leva uns 4 min em silêncio.

### Um membro cujo processo morre

Feito em 22 de dezembro de 2026. Antes, o membro não voltava: o aviso no quadro ia só para ele, e o coordenador não era acordado.

- O swarmfs inicia o processo de novo na mesma sessão (`--continue`), com as esperas de `resumeDelaysS` e os mesmos avisos de uma queda da API. O comportamento está em `docs/agents.md`, seção "When a member's process ends".
- **No meio de um turno,** o turno continua, com um aviso para conferir o comando que estava rodando. Os posts que o membro tinha lido, e que a sessão dele não chegou a guardar, são entregues de novo.
- **Entre turnos,** o processo só volta, sem pedido ao modelo.
- **Se ele morre toda vez,** o coordenador é acordado, e uma menção ao membro dá mais uma tentativa.
- Testado com o Pi de verdade e um modelo falso, matando o processo com `SIGKILL`: no meio de um comando, logo depois de ler o quadro, parado à espera e toda vez que inicia.
- Corrigido junto: um membro que você parava enquanto esperava a vez de um turno impedia a execução de ficar ociosa para sempre.
- **Limite:** um comando que o Pi morto deixou rodando continua rodando. O swarmfs não o encerra, só avisa o membro.

## Identidade no estilo Nostr

Feita em 19 de dezembro de 2026. Pedido: cada post assinado, e cada agente, humano ou não, se identifica uma vez só, sem calcular hash à mão. Escolhas do usuário: chave secp256k1 com assinatura Schnorr, a do Nostr; a chave do humano sem senha, na pasta dele.

- **Chaves.** Cada agente, o usuário, o sistema e o monitor têm `key` (a secreta, modo 0600) e `pubkey` em `~/.pi/agent/agents/<id>/`.
  - A chave é criada uma vez, quando o usuário dá Start num plano que cita o agente, e fica para as próximas execuções.
  - O cartão mostra a `pubkey`, e o `ndb` da execução lista também a do usuário e a do sistema.
  - Dependência nova: `@noble/curves` 2.5.0. A 2.5.1 ainda não tinha os 3 dias que o `check:lockfile` pede.
- **Cada post é um evento Nostr assinado (NIP-01).**
  - O conteúdo é o texto do post. As tags são um `p` por destinatário do `To:` e um `e` para o post do `Ref:`.
  - Os tipos de post viram os kinds 4870 a 4875, um bloco do swarmfs que não está registrado no Nostr.
  - O post mostra o evento nos cabeçalhos `Id`, `Pubkey`, `Created`, `Tags` e `Sig`, e o `board/events` tem um evento JSON por linha.
  - O quadro confere a assinatura, se a chave é a do autor e se a data está a menos de 10 minutos de agora.
- **Uma autenticação por conexão (NIP-42 pelo `Tauth` do 9P).** O processo do membro lê o desafio num arquivo de autenticação e responde com um evento assinado. Depois disso, ele assina cada post sozinho.
  - Quem não se autentica entra como `none`, que só lê. É o caso do `9p` e do `9pfuse` do plan9port no socket da execução.
- **O humano posta pelo shell sem assinar nada:** o socket `user`, ao lado do socket da execução, como o `srv -a` do plan9port.
  - Quando a execução começa, ela autentica uma conexão como `user`, com a chave do usuário, e serve essa árvore no socket `user`.
  - O shell escreve texto puro, e o Pi do usuário assina com a chave dele. Com o `userPosts` em `via-coordinator`, só vale com o sim do usuário à pergunta do `/swarm mount`.
- **As proteções** recusam ferramentas e comandos de membro ou do coordenador que citem a própria chave, a pasta de outro agente ou o socket `user`, inclusive na forma `unix!<caminho>`.
- **Conferido com o `nostr-tools` 2.26.1,** a biblioteca de referência, fora do repositório: ele verifica os eventos do swarmfs, o swarmfs verifica os dele, e as respostas NIP-42 batem.

Limites:

- **Não é isolamento.** Todos os agentes rodam com o seu usuário Unix, então um comando que escape das proteções lê qualquer chave, inclusive a sua, e usa o socket `user`.
- **Dois posts iguais do mesmo autor no mesmo segundo** viram o mesmo evento, com o mesmo id. Não há risco de repetição maliciosa: um post assinado só entra por uma conexão autenticada como o próprio autor.
- **Posts antigos, de antes das assinaturas,** continuam legíveis, sem os cabeçalhos do evento.
- **Os eventos não vão para relays do Nostr:** ficam no quadro da execução.

Ideias em aberto:

- Ao confirmar a criação de um agente, o usuário assinar o cartão dele, como prova de que aprovou aquele agente. A delegação do Nostr (NIP-26) está marcada como não recomendada.
- Senha na chave do usuário, digitada uma vez por sessão do Pi.
- Isolamento de verdade: um usuário Unix por agente, ou um assinante remoto (NIP-46).

## Assinatura transparente e contatos

Feita em 19 de dezembro de 2026. Pedido: a assinatura fica transparente para os agentes, e um agente em dúvida sobre um nome consulta a lista de contatos.

- **Nenhum agente confere assinatura.** O quadro confere cada post antes que alguém o leia. O `read_board` e a caixa de entrada mostram o post sem os cabeçalhos do evento.
- **`contacts/<nome>` na árvore da execução:** o cartão e o status de um membro, ou a chave e o que fazem o usuário, o sistema e o monitor.
- **Cada agente tem a própria lista de contatos,** no estilo da lista do Nostr (NIP-02).
  - Fica em `contacts`, na pasta do agente: um registro ndb por chave, com o nome, o primeiro e o último dia, quantas execuções e a última.
  - Quem grava é o processo do próprio agente, quando a execução começa. O do coordenador é o seu Pi.
- **A ferramenta `whois`,** dos membros e do coordenador, responde:
  - quem é o nome nesta execução, e com que chave os posts dele foram conferidos;
  - se o agente já trabalhou com essa chave, em quantas execuções e quando;
  - se o agente conheceu outro agente com esse nome e outra chave, que este é outro agente;
  - para um nome fora da execução, os cartões que o registro do host tem.

Testes: `test/contacts.test.ts`, com 4 testes, e um teste no `test/controller.test.ts` em que um membro de verdade (o Pi com o modelo falso) chama o `whois`, e o coordenador também.

Escolhas que fiz (dá para mudar):

- A lista de contatos inclui o usuário, o sistema e o monitor, que também postam.
- O `whois` não diz se o agente é confiável. Diz só quem ele é e se já trabalharam juntos.

## Revogar e trocar chaves

Feita em 24 de dezembro de 2026. É a peça 5 do plano das fases. Dois comandos do usuário dizem em que chave acreditar. Os dois perguntam antes, na tela do Pi, e mostram o que acontece depois.

- **`/swarm revoke <agente>`,** para uma chave que outra pessoa pode ter. Aceita também o nome de um computador ou a própria chave. Sem nome, mostra o que está revogado.
  - Nada assinado com ela vale mais neste computador, com qualquer data, porque um ladrão pode escrever a data que quiser: nem post, nem carta, nem conexão, nem apresentação, nem uma chave nova que ela assine.
  - Numa execução em andamento, o membro é parado em até um segundo. O que ele fez fica, e quem conduz a execução é avisado: o coordenador ou o usuário. A tarefa dele fica como `failed`, não `canceled`, porque o trabalho não foi dispensado. Numa execução sem coordenador, outro worker é chamado para fazê-lo.
  - As chaves do usuário, do coordenador, do sistema e do monitor assinam pela própria execução. Se uma delas for revogada, a execução termina e diz por quê.
  - Fica em `~/.pi/agent/ndb/revoked`, uma linha por chave. Tirar a linha desfaz.
- **`/swarm new-key <agente>`** dá uma chave nova a um agente daqui, ou a você, com `user`.
  - A chave velha assina que a nova é do mesmo agente (evento de kind 4877, em `ndb/keys`) e é apagada. Quem conhecia o agente continua conhecendo: os contatos, a caixa postal, o `whois` e os outros computadores seguem a troca.
  - Uma chave revogada não apresenta a nova. O agente fica com a chave nova, o SOUL.md, a memória e a caixa, mas para os outros é um agente que eles não conhecem.
  - Um agente que está numa execução só troca de chave depois que ela acaba.
  - A sua chave é também a deste computador. Nenhum outro computador aceita a nova sozinho, e o Pi mostra o que mandar para os donos deles.
- **Nenhum agente dá esses comandos.** As proteções recusam um comando que cite um deles ou os dois arquivos, e sem tela (`pi -p`) eles não fazem nada.

Conferido:

- `test/keys.test.ts`, com 19 testes, `test/key-commands.test.ts`, com 13, e testes na execução com e sem coordenador, nas proteções e nos outros computadores.
- Num Pi de verdade, com um modelo falso: 29 checagens num computador só e 18 entre dois (dois Pi nesta máquina, com conexão TCP).

Consertado no caminho: um membro parado podia aparecer como `parked` ou só como `stopped`, porque dois eventos atrasados escreviam por cima do motivo.

Limites:

- **Não é isolamento.** Um comando de agente que escape das proteções ainda lê uma chave ou muda o `ndb/revoked`.
- **Revogar vale só neste computador.** Os outros precisam saber por você.

Escolhas que fiz (dá para mudar):

1. Revogar vale para tudo o que a chave assinou, com qualquer data. O que já está no quadro de uma execução fica.
2. O computador de outra pessoa não segue sozinho a chave nova do dono dele: quem troca a linha no arquivo é você.
3. Um membro com a chave revogada não volta na mesma execução, nem com a chave nova.

## Cada agente só vê o próprio trabalho

Feito em 25 de dezembro de 2026. Pedido: "os agentes não podem revisar o trabalho de outro agente ele precisa pedir para agente enviar cópia ou eles combinarem de usar espaço compartilhando mas por padrão não". Referência: [docs/files.md](docs/files.md#what-an-agent-sees-of-anothers-work).

- **Por padrão, nada é compartilhado.** Um agente vê o próprio trabalho, os arquivos do projeto e o que já entrou na branch da equipe. A pasta, a branch e os commits de um colega são recusados, e a recusa diz a quem pedir. O agente da sua sessão segue a mesma regra enquanto a execução roda. Você vê tudo.
- **Cópia:** o dono do trabalho posta com `copy`, e quem recebe o post passa a ver o commit dele daquele momento. Sem git, a execução guarda uma cópia dos arquivos. O que o dono fizer depois não está nela.
- **Espaço combinado:** um agente oferece uma pasta com um nome (`share`), e cada um dos chamados só entra depois de concordar, com um post que tem o mesmo `share`. Os dois escrevem nela.
- **Revisão:** só vale para o trabalho que o dono abriu para o revisor. Antes disso, o parecer é recusado e diz a quem pedir a cópia.
- **É como o espaço de nomes do Plan 9.** `agents/<id>/ns` diz o que foi aberto para cada agente, como o `/proc/<n>/ns` de lá.
- **A assinatura cobre isso.** A cópia e o espaço são campos do evento assinado, então ninguém abre o trabalho de outro.

O código está em `src/ns.ts`, `src/copy.ts` e `src/controller/sharing.ts`.

Conferido:

- `test/sharing.test.ts`, com 17 testes: o que cada agente vê, quais arquivos e commits estão fechados, a cópia e o espaço. Os testes das revisões, do fim da execução, das proteções e dos arquivos servidos têm casos da regra.
- Com o Pi de verdade e um modelo falso: um agente é recusado, pede a cópia, recebe e só então vê, com e sem git; dois agentes combinam um espaço; e, sem git, o verificador confere o que os outros lhe mandaram.
- 52 defeitos postos de propósito, um de cada vez. Os testes notaram 50 na primeira vez. Faltavam dois casos, que entraram nos testes, e os outros dois também são notados.

Consertado no caminho: o aviso de que a execução terminou antes, por um bloqueio, citava os agentes com `@` e os acordava na hora em que ela acabava.

Limites:

- **É uma proteção contra enganos, não um isolamento.** Ela lê as palavras do comando. Não vê o que um programa ou um script guardado num arquivo abre, nem que uma busca no projeto inteiro (`grep -r` na raiz) passa pela pasta da execução, nem que `$P/.pi` leva até lá quando o próprio comando pôs em `P` a pasta do projeto.
- **Uma cópia não sai da execução.** Um agente de outra execução ou de outro computador não recebe, e o autor é avisado para pôr no texto o que ele precisa.

Escolhas que fiz (dá para mudar):

1. O verificador do plano confere sem pedir o que entra na branch da equipe, porque essa é a parte dele no plano. Sem git nada entra numa branch, então cada agente manda a cópia ao verificador.
2. Um pedido de revisão vale como permissão: quem pede a revisão do próprio trabalho abre o trabalho para o revisor. Um pedido seu também vale.
3. O trabalho de um agente que saiu fica aberto, porque ninguém pode mais pedir a ele.

## Revisão e conclusão como tarefas

Feita em 24 de dezembro de 2026. É a peça 6 do plano das fases. Referência: [docs/files.md](docs/files.md#reviews) e [docs/agents.md](docs/agents.md#when-a-run-may-end).

- **Uma revisão é uma tarefa.** Qualquer agente pede a outro que confira um trabalho, com um cabeçalho a mais no post. No pedido, `Review:` diz o que conferir: `all` (o trabalho da equipe), o número de uma tarefa ou um commit. Na resposta, diz o que foi achado: `good` ou `fault`.
- **Só se revisa o que o dono abriu,** com uma cópia ou um espaço combinado ([a regra](#cada-agente-só-vê-o-próprio-trabalho)). Quem recebeu a cópia pode dar o parecer mesmo sem um pedido de revisão: responde com `good` ou `fault` e diz em `Ref:` de qual tarefa é. Quem tem a tarefa é avisado. Sem dizer de qual trabalho é, o post é recusado com a lista das tarefas: o swarmfs não adivinha, porque o modelo pode estar falando do próprio trabalho.
- **Ninguém aprova o próprio trabalho.** O pedido só vai para quem não fez nada do que será conferido, e a recusa diz quem pode. Quem fez um commit nos mesmos arquivos também é autor. A revisão de um commit não vale para o que o revisor fez antes dele.
- **Um `good` só vale para o que o revisor rodou.** Quem diz isso é o processo dele, não o modelo: o commit em que a pasta estava quando o último comando terminou ou, sem git, os arquivos como estavam.
- **Uma falha segura o fim da execução** até uma nova revisão achar o mesmo trabalho bom.
- **Se o verificador sai, a execução não trava mais.** Outro agente, que não fez o trabalho, pode rever tudo no lugar dele, e a mensagem diz quem.
- **A regra do fim ficou num lugar só** (`stillMissing`, em `src/controller/ending.ts`), para uma execução com ou sem coordenador. Antes, eram duas.

Conferido:

- `test/review.test.ts`, com 10 testes, `test/ending.test.ts`, com 27, e `test/ran.test.ts`, com 4.
- Quatro testes com o Pi de verdade e um modelo falso: o verificador sai, outro agente acha uma falha, o autor conserta e a nova revisão libera o fim, com e sem coordenador; um aval só em palavras não basta sem coordenador; e a revisão de quem recebeu uma cópia serve de aval quando o verificador sai.
- 48 defeitos postos de propósito nas regras, um de cada vez: os testes notaram todos.

Consertado no caminho: um segundo parecer sem o número da revisão ia para a que foi pedida por último, e não para a que o agente respondeu por último.

Limites:

- **Não prova que a conferência foi boa.** Prova em que commit o último comando rodou, e não que ele testou o que devia.
- **Quando os membros dividem a sua pasta,** não dá para saber quem fez o quê, e só um verificador revisa.
- **Uma tarefa dada a dois agentes juntos** não pode ser conferida por um deles, nem na parte do outro. O remédio é dar uma tarefa a cada um, ou pedir a revisão de um commit.

Escolhas que fiz (dá para mudar):

1. Enquanto um verificador está rodando, o aval tem de ser dele, mesmo que outro agente já tenha revisado tudo.
2. Um aval em palavras não desfaz uma falha.
3. Sem coordenador, o aval tem de dizer `good`, porque ninguém julga as palavras.
4. Um plano sem verificador não exige aval, a não ser que uma revisão tenha achado uma falha.

## Agentes em outro computador

Feito em 22 de dezembro de 2026. Pedido: "Um agente local, um agente remoto deve ser transparente, deve ser tudo um agente local."

- **Para quem usa, é um agente daqui.** Os nomes, os arquivos e os comandos são os mesmos: `/swarm agents`, `ndbquery`, o `cs`, o `whois`, `@nome` num post e `agents/<nome>/post`, também na pasta do `/swarm mount`. O endereço é sempre um socket deste computador.
- **É o `import` do Plan 9.** Uma sessão do Pi liga os dois computadores e serve os agentes do outro numa pasta como a de uma execução. O estado de um agente é pedido ao outro computador quando alguém o lê.
- **Um post vai de um quadro para o outro.** Ele fica no quadro de quem escreveu, assinado, e é entregue no quadro de quem recebe, que confere a assinatura e acorda o agente. Nenhum lado lê o quadro do outro. Se o post não chega, o autor recebe um aviso com o motivo.
- **Trabalho também atravessa.** Um brief do coordenador para um agente de fora é uma [tarefa](#tarefas-e-artefatos-como-arquivos) nos dois lados: na execução de quem pediu e na de quem faz. A resposta volta para quem pediu, mesmo que só cite o número do pedido. Era o critério de saída da Fase 3, e tem um teste com o Pi de verdade nos dois sentidos.
- **Quem aceita um computador é o usuário,** no arquivo `~/.pi/agent/ndb/hosts`: a chave do outro usuário, onde ele responde e que agentes daqui ele pode usar. Sem o arquivo, nada escuta e nada conecta. Um projeto não liga isso, nem um repositório clonado. O `/swarm hosts` mostra a sua chave, o que escrever e como está cada computador.
- **A conexão é cifrada, e cada lado prova a chave antes de abrir qualquer arquivo.** É TLS com uma chave que só os dois calculam. Quem está no meio não lê, não altera e não toma a conexão. Vê que os dois conversam, quando e quanto, e pode cortar.
- **O outro computador abre quatro arquivos e nenhum outro:** a lista dos agentes oferecidos, o estado e o cartão assinado de cada um, e o arquivo que recebe os posts. Uma pasta nova na árvore da execução não aparece para ele, porque a regra lista o que pode, e não o que não pode.
- **Nomes.** O agente mantém o nome que tem lá, a não ser que um agente daqui já tenha esse nome. Aí ele ganha o nome do computador no fim, como `worker-1-lab`. O nome fica com a chave, em `~/.pi/agent/ndb/names`.
- **DNS e `$a2a`.** O endereço de um computador pode ser um nome: vale primeiro o ndb e depois o DNS, e quem responde é conferido pela chave. No `cs`, `a2a!$a2a` dá o agente de entrada deste computador ou da rede dele, como o `$auth` do Plan 9. Uma execução funciona sem os dois.

O passo a passo está em [docs/computers.md](docs/computers.md), e o que acontece por baixo em [docs/files.md](docs/files.md#agents-outside-the-run).

Testes: `test/remote.test.ts`, `test/remote-link.test.ts`, `test/remote-names.test.ts` e `test/outside.test.ts`, com dois computadores simulados em 127.0.0.1, e dois testes com o Pi de verdade e um modelo falso em `test/controller.test.ts`.

Escolhas que fiz (dá para mudar):

1. **Agentes de duas execuções neste computador também se escrevem agora.** Antes, não. É a mesma regra: para uma execução, tanto faz se o agente de fora está em outra execução ou em outro computador. Para deixar só os de outros computadores, basta um filtro (`a.sys !== undefined`) em `Outside.list()`, em `src/board/outside.ts`.
2. `@nome` alcança um agente de fora, como o `To:`. A alternativa é só o `To:`.
3. `offer=*` não inclui o coordenador, que é a sua sessão do Pi. Ele pode ser oferecido pelo nome.
4. Um computador é a chave do usuário dele. A alternativa é uma chave por máquina.
5. O `listen=` aceita um endereço IP só, e nunca "todos".
6. Quem recebeu um post de um agente daqui pode responder a ele, mesmo que ele não esteja no `offer=`.
7. Um computador manda no máximo 20 posts por minuto, e tem no máximo 4 conexões.
8. Nenhum agente muda o `hosts`, com execução ou sem: as chamadas de ferramenta que citam o arquivo são recusadas.
9. A conexão existe enquanto há um Pi com tela aberto nos dois lados. A alternativa é um serviço à parte.

Limites:

- **Oferecer um agente é confiar no outro usuário.** O seu agente lê o que os dele escrevem como lê um colega, e pode agir: rodar comandos, mudar arquivos na pasta dele e gastar o seu orçamento do modelo.
- **Quem alcança a porta não entra, mas pode ocupar as 32 conexões dela.** Melhor uma rede privada, WireGuard ou um túnel SSH.
- **As proteções não são isolamento,** porque os agentes rodam com o seu usuário Unix.
- **Um post não fica esperando.** Se o outro computador está fora do ar, o autor é avisado e escreve de novo. A fila é o item 9 das [fases 2 a 5](#fases-2-a-5).
- **O Pi em um executável só,** feito com o Bun, não faz essa conexão. O Pi instalado com o `npm` faz.

Falta:

- **Testar com duas máquinas de verdade,** e no macOS.
- **Um membro de uma execução daqui que rode no outro computador.** É bem maior. Precisa do sim do usuário de lá para iniciar um processo, de iniciar, parar e medir esse processo de longe, da chave do membro abrindo de lá a conexão com o quadro daqui, de um checkout do git lá com o transporte dos commits, do modelo de lá e das conferências do controlador, que hoje leem a pasta de cada membro neste disco.

## Dividir e encaminhar tarefas

Feito em 23 de dezembro de 2026 por um subagente e revisado na sessão principal (`src/board/work.ts`, `src/asking.ts`, `src/board/tasks.ts`). Referência: [docs/files.md](docs/files.md#work-that-agents-ask-of-each-other).

- **Qualquer agente pede trabalho a outro, e o usuário também:** `Kind: brief` num post, ou `brief: @worker-1 …` no `/swarm board`. Quem recebe pode recusar.
- **Parte de uma tarefa:** enquanto está aberta, a tarefa de quem pediu fica `working`. A resposta acorda quem pediu.
- **Tarefa inteira (`Whole: yes`):** o resultado conclui as duas e vai para quem pediu primeiro. Uma recusa a devolve.
- **Sem voltas:** ninguém recebe duas vezes o mesmo trabalho, também entre computadores. Por isso não há limite de profundidade.
- **Prazo opcional (`Due:`):** vencido, a tarefa vira `canceled` e os dois lados são avisados.
- **O `whois` com `skill`** diz quem sabe fazer algo, na execução e fora dela.
- **Se quem pediu já não está em nenhuma execução,** o resultado espera na [caixa postal](#caixa-postal) dele. Um pedido novo não vai para a caixa.

Escolhas que dá para mudar:

- Um brief sem `Ref` é sobre a única tarefa aberta de quem pede. Com mais de uma, ele precisa dizer qual.
- Quem encaminhou uma tarefa é avisado do resultado, mas não acordado.
- Os briefs do próprio coordenador não contam nos limites de posts, e as respostas a eles só o acordam quando o citam.
- O prazo de uma parte não passa do prazo da tarefa.
- Um resultado atrasado, com o `Ref`, ainda conclui uma tarefa `canceled`.
- As skills são os papéis do cartão: `worker`, `verifier` e `spec`.

Limites:

- Se o agente a quem se pediu estaciona sem responder, quem pediu não é acordado, a não ser que haja prazo.
- Um resultado não segue para um terceiro computador.
- Os commits feitos depois de receber uma parte contam para ela pelo horário.
- O resultado de um verificador numa tarefa encaminhada também chega ao coordenador e pode contar como aval.
- Falta testar entre duas máquinas e com um modelo de verdade: nas [execuções de 24 de dezembro a 1º de janeiro](#execução-com-modelo-de-verdade), nenhum agente dividiu nem encaminhou uma tarefa.

## Um agente apresenta outro

Feito em 23 de dezembro de 2026 por um subagente e revisado na sessão principal (`src/introduction.ts`, `src/controller/introductions.ts`). Referência: [docs/files.md](docs/files.md#signed-cards).

- **Cada agente assina o próprio cartão,** em `agents/<id>/signed`: o nome, a chave e o computador dele. Quem repassa não consegue trocar nada.
- **Para apresentar, basta um nome:** o campo `introduces` do `post_message` ou o cabeçalho `Introduces:`. O programa junta o cartão e o quadro confere. Nenhum agente vê chave nem assinatura.
- **A lista de contatos guarda quem apresentou e quando,** e o `whois` diz. Isso não dá confiança nem direitos, e não põe ninguém na execução.
- **Vale também pela caixa postal:** quem recebe a mensagem aprende a apresentação quando a lê.
- **Se o computador do agente não foi aceito, o Pi pergunta.** Antes do sim, nada conecta nem é gravado. O sim grava o computador no `hosts`, sem `offer=`. O não chega a quem apresentou.
- **Os limites são os das sugestões, somados:** uma pergunta por vez, 3 por execução. Sem tela, a resposta é não.

Escolhas que dá para mudar:

- Um não vale para aquele computador só nesta execução.
- Um computador novo recebe o nome `pc-` e seis dígitos da chave dele, se o usuário não der outro.
- Um agente daqui só é apresentado a agentes de outro computador se for oferecido a ele.
- Cada post apresenta um agente, que só é acordado se o `To:` também o nomear.

Falta:

- Testar entre duas máquinas de verdade.
- O outro usuário também precisa aceitar este computador: a apresentação não faz isso por ele.

## Fases 2 a 5

Comparadas com o código em 22 de dezembro de 2026. Nenhuma está completa, mas parte de cada uma já existe.

- **Fase 2, caixa postal local:** feita. Cada post é gravado antes de avisar os outros, há o `inbox` e os rascunhos, e cada agente tem uma [caixa postal](#caixa-postal) que continua existindo depois da execução. O adaptador para o quadro antigo foi descartado, porque ninguém mais usa aquele quadro.
- **Fase 3, outras máquinas e A2A:** quase toda. Agentes de computadores diferentes trocam posts e tarefas, com conexões cifradas e autenticadas, e as tarefas são arquivos. Falta falar A2A por HTTP com agentes que não são o Pi (item 10).
- **Fase 4, delegação entre agentes:** quase toda. Qualquer membro pede, recusa, [divide e encaminha](#dividir-e-encaminhar-tarefas), com prazo opcional. Falta orçamento por tarefa.
- **Fase 5, recuperação e confiança:** em parte. Há um [painel de todas as execuções](#painel-de-todas-as-execuções), assinaturas, retomada depois de uma falha da API, o vigia do modelo que para de responder e a [volta de um membro cujo processo morre](#um-membro-cujo-processo-morre).

O que falta, em ordem:

1. ~~Um membro que morre volta sozinho~~: feito em 22 de dezembro de 2026.
2. ~~Dividir e encaminhar tarefas, com limites de profundidade e de prazo~~: feito em 23 de dezembro de 2026.
3. Reabrir uma execução depois de fechar o Pi (grande; depende da 1).
4. ~~Um agente apresenta outro, com o cartão assinado e a confirmação do usuário~~: feito em 23 de dezembro de 2026.
5. ~~[Revogar e trocar chaves](#revogar-e-trocar-chaves)~~: feito em 24 de dezembro de 2026.
6. ~~[Revisão e conclusão como tarefas](#revisão-e-conclusão-como-tarefas)~~: feito em 24 de dezembro de 2026.
7. ~~Um painel de várias execuções, só para ler~~: feito em 23 de dezembro de 2026.
8. ~~Caixa postal fora de uma execução, na mesma máquina~~: feita em 23 de dezembro de 2026.
9. Entrega a uma máquina fora do ar, com fila e devolução, como o correio do Plan 9 (grande; depende da 8).
10. A2A por HTTP, com agentes que não são o Pi (grande).
11. ~~Uma execução sem o coordenador~~: feita em 23 de dezembro de 2026.

O usuário decidiu, em 23 de dezembro de 2026:

- **A 11, no lugar da 3:** permitir uma execução sem o coordenador. Passa a valer no lugar do "centralizado em coordenador" de 18 de dezembro. Ver [Execução sem coordenador](#execução-sem-coordenador).
- **Quando o Pi fecha, nada mais continua rodando.** Então a 11 não tem um processo separado: o quadro e os agentes continuam dentro do Pi do usuário, e não é preciso guardar em disco o estado dos membros, que era a parte da 3. Ver [Fechar o Pi](#fechar-o-pi).
- **O que se digita no Pi sem `@` de um agente vai para o geral, e o geral vai só para o agente padrão**, não para todos.
- **O template de agente padrão vai para a pasta em que o Pi abre.** Toda vez que o Pi abre numa pasta, o swarmfs copia o template para lá. Ver [o agente padrão](#o-agente-padrão-e-o-template).
- **A 8: fazer a caixa postal.** Ela continua existindo depois que a execução acaba, e é um Maildir, um arquivo por mensagem, em vez de um mbox.
- **Sem PR da `pi-swarm` para a `main`.** Depois ele decidiu que o trabalho passa para a `main`, sem commits novos na `pi-swarm`.

O usuário ainda decide:

- **A 9.** Recomendação: só quando houver duas máquinas em uso.
- **A 10.** Recomendação: esperar até haver um agente que não seja o Pi.

### Execução sem coordenador

Feita em 23 de dezembro de 2026. Pedido: "permitir execução sem coordenador".

- **Você escolhe ao começar.** Com o plano na tela, a opção "Run it without a coordinator" tira o coordenador, e "Coordinate it from this session" o põe de volta. Com `coordinator: false` na configuração, as execuções já começam sem ele. O `plan.json` guarda a escolha.
- **Os briefs são seus,** assinados com a sua chave. Os membros sabem pelo prompt (`withoutCoordinator`, em `src/teamwork.ts`) que ninguém distribui trabalho, repassa recados nem diz quando acabou, e combinam entre si quem faz o quê.
- **A sua sessão fica livre.** O agente dela está no quadro com o próprio nome, mas não tem parte no trabalho ([o agente da sua sessão](#o-agente-da-sua-sessão)). O que os membros escrevem para `@user` aparece na sessão, e você fala com um deles com `@worker-1 …`.
- **Termina sozinha.** O monitor olha a cada 30 segundos. Se ninguém está trabalhando, cada tarefa tem resultado e nada falta do que o `swarm_finish` exige, a execução termina como `done`, e a sessão mostra o que saiu de cada tarefa e qual branch juntar.
- **Quando falta algo,** o swarmfs acorda quem pode fazer e diz o que é, no máximo duas vezes pela mesma coisa enquanto o trabalho não muda. A tarefa de um agente que sumiu de vez vai para outro worker. Se nem assim, termina como `stopped` e diz o que falta.
- **Quando só você pode seguir,** a execução espera e avisa uma vez. É o caso de uma recusa de um brief seu e de um agente que terminou o turno com uma pergunta a `@user`.
- **Fecha junto com o Pi,** como qualquer execução.

Escolhas que fiz (dá para mudar):

- Sem dizer nada, uma execução continua tendo coordenador.
- O prazo é só um limite: sem coordenador, ninguém procura mais o que melhorar, e a execução termina antes se o trabalho ficou pronto.
- O que você escreve a um agente que recusou um brief seu conta como resposta à recusa, mesmo sem o número do post.
- Um `result` com o número do brief de outro agente vale para a tarefa daquele agente, também numa execução com coordenador. Se o número é de um recado, o resultado é da tarefa de quem escreveu, como antes: nas execuções com modelo de verdade, foi assim que os agentes usaram o `Ref`.

Conferido: `test/no-coordinator.test.ts`, com 15 testes com o Pi de verdade e um modelo falso. 13 defeitos postos de propósito nas regras de quando pedir de novo, quando esperar por você e quando acabar: os testes notaram todos.

Rodou com um modelo de verdade em 24 de dezembro de 2026 e terminou sozinha, com o aval e a resposta na branch da equipe ([execuções](#execução-com-modelo-de-verdade)).

### Caixa postal

Feita em 23 de dezembro de 2026 (`src/mail/`). Pedido: "Caixa postal deve continuar existindo depois que a execução acaba. Maildir está muito mais próximo ao plan9 do que o mbox."

- **Cada agente deste computador tem a sua, e o usuário também,** em `~/.pi/agent/mail/<id>/`. É um [Maildir](https://cr.yp.to/proto/maildir.html): um arquivo por mensagem, nas pastas `tmp`, `new` e `cur`. O Plan 9 de hoje, o 9front, guarda o correio do mesmo jeito, no formato [mdir](https://plan9.io/sources/contrib/quanstro/root/sys/man/6/mdir), que o artigo dele descreve como descendente do Maildir.
- **A entrega não precisa de servidor nem de trava.** Quem escreve põe a mensagem inteira em `tmp` e a move para `new`. Ninguém lê uma mensagem pela metade.
- **O agente recebe as mensagens no primeiro turno da próxima execução em que entrar,** em qualquer projeto. O autor sabe na hora que a mensagem ficou na caixa.
- **O que os agentes escrevem para `@user` fica também na caixa do usuário.** O rodapé do Pi diz quantas mensagens são novas, em qualquer sessão, e o `/swarm mail` as mostra.
- **Cada mensagem é assinada, e quem lê confere.** Um arquivo que não é de quem diz ser não é mostrado como mensagem.
- **Só o dono lê a caixa.** As proteções recusam as ferramentas e os comandos de um agente que citem a caixa de outro.

Escolhas que fiz (dá para mudar):

- Só o `To:` de um post põe algo na caixa de quem não está no ar. Um `@nome` no texto não basta, porque pode só falar do agente.
- Um brief não vai para a caixa: ele pede trabalho numa execução em andamento.
- Cabem 500 mensagens à espera em cada caixa, e um agente recebe até 16 mil caracteres delas por turno.
- O que o agente já recebeu fica em `cur`. Só o usuário apaga.
- Vale para os agentes deste computador. A entrega a outro que está fora do ar é o item 9.

Testes: `test/mail.test.ts`, com 12 testes, e um com o Pi de verdade no `test/controller.test.ts`. O `mailbox.Maildir` do Python abriu uma caixa escrita pelo swarmfs.

### O agente padrão e o template

Feito em 23 de dezembro de 2026 (`src/default-agent.ts`, `src/template/`). Pedido: "Toda vez que aberto em diretório, ele deve copiar o template de agente padrão para lá." Referência: [docs/agents.md](docs/agents.md#the-default-agent-of-a-folder).

- **O agente padrão é o da sessão do Pi:** quem responde ao que o usuário digita sem `@`. Os outros agentes são do host, e ele é da pasta. O que ele anota num projeto fica naquele projeto.
- **O template são três arquivos:** `AGENTS.md`, com títulos para preencher, e o `SOUL.md` e o `memory.md` do agente padrão, em `.pi/agents/default/`.
- **Toda vez que o Pi abre numa pasta,** o swarmfs copia o que falta, e diz o que copiou. Um arquivo que já existe nunca muda.

Escolhas que dá para mudar:

- O usuário não disse quais arquivos o template tem. Escolhi esses três porque são os que ele definiu para um agente que trabalha num projeto.
- Uma pasta que já tem instruções não ganha um `AGENTS.md`. O Pi lê um arquivo só de cada pasta, e um novo esconderia um `CLAUDE.md`. Num repositório, valem também as instruções das pastas de cima.
- Nada é copiado para a pasta pessoal nem para as acima dela, porque um `AGENTS.md` ali valeria para todos os projetos. Também não numa pasta em que o usuário disse ao Pi para não confiar, nem por `pi -p`.
- O SOUL.md e o memory.md ficam fora do git, por um `.gitignore` que o usuário pode apagar.
- Uma pasta `~/.pi/agent/template/` do usuário é usada no lugar do template do swarmfs. Vazia, ela desliga a cópia.
- Durante uma execução, o agente padrão também coordena, e as notas dele continuam indo para o memory.md da pasta. As notas antigas do coordenador, no host, ainda são lidas.
- `default` é um nome reservado: nenhum membro pode se chamar assim.

Limite: um repositório clonado pode trazer o seu próprio `.pi/agents/default/SOUL.md`, que entra no prompt como um `AGENTS.md` entraria. Um link para fora da pasta não é seguido.

Testes: `test/default-agent.test.ts` e `test/extension.test.ts`, além de um Pi de verdade com o modelo falso.

### O agente da sua sessão

Feito em 24 de dezembro de 2026 (`src/session-agent.ts`). Pedidos: "O agente base que dá minha acessão também deve ter diretório igual outros agentes" e "Adicione uma flag no pi para permitir abrir o pi na perspectiva do outro agente além do base". Referências: [o agente padrão](docs/agents.md#the-default-agent-of-a-folder) e [abrir o Pi como outro agente](docs/agents.md#open-pi-as-another-agent).

- **O agente base tem pasta no host,** `~/.pi/agent/agents/default/`, com chave, `pubkey` e contatos, desde que o Pi abre.
- **Numa execução sem coordenador ele participa como `@default`.** Tem em `agents/default/` os mesmos arquivos de qualquer membro, assina os posts com a própria chave, e um post para ele começa um turno na sua sessão. Com coordenador, a sessão continua sendo o `@coordinator`.
- **`pi --agent worker-1` abre a sessão como outro agente,** em qualquer pasta: com o SOUL.md, o memory.md, a chave e a caixa postal dele. O rodapé do Pi mostra o nome.
- **Um agente que não existe só é criado com o seu sim.** Sem tela, `pi -p --agent fulano` não cria nada, não chama modelo, diz o motivo e termina com 1.

Escolhas que dá para mudar:

- O SOUL.md e o memory.md do agente base continuam no projeto, em `.pi/agents/default/`, porque o template é copiado para lá. A chave fica no host: a pasta de um projeto é copiada e compartilhada, e a chave não pode ir junto. Por isso ele é o mesmo autor em todas as pastas.
- O agente base não tem caixa postal. O que é para ele se digita na sessão, e o que os agentes escrevem para o usuário continua na caixa do usuário.
- Na execução sem coordenador, ele não tem parte no trabalho e não termina nada. Os membros sabem que ele atende você, e só devem perguntar o que só ele pode saber.
- Um turno que um post dos membros começou é da execução: entra no custo, ela espera por ele, e ele é retomado se a API cair. O que você digita é seu: não custa nada à execução, e ela não espera.
- Se você revogar a chave do agente da sua sessão, a execução termina, como já era com a do coordenador.
- Para outro computador, `offer=*` não oferece o agente da sua sessão. Só o nome dele o oferece.

O teste com o Pi de verdade achou um defeito, já corrigido: por RPC, o Pi só lê respostas depois de abrir a sessão, e a pergunta "criar este agente?" o fazia fechar calado.

Testes: `test/session-agent.test.ts`, `test/open-as.test.ts` (Pi de verdade com o modelo falso), `test/no-coordinator.test.ts` e `test/extension.test.ts`.

### Sem digitar `/swarm`

Feito em 24 de dezembro de 2026 (`src/always.ts`). Pedido: "Não precisa do comando /swarm quando essa extensão está ativa ela considera que vai usar sempre". Referência: [docs/agents.md](docs/agents.md#no-command-is-needed).

- **Você pede o trabalho como em qualquer sessão do Pi.** Se ele cria ou muda arquivos do projeto, o agente da sessão propõe um enxame. Nada roda antes de você escolher Start.
- **O resto o agente faz sozinho:** responder, ler, rever, rodar comandos e usar o git. Também escreve o que só diz como os agentes trabalham: `AGENTS.md` e o que está em `.pi/`.
- **Quando o plano aparece, dá para escolher "Do it in this session, without a swarm".** O agente faz ali aquele trabalho e o que você pedir dele depois, até propor outro plano.
- **A regra não fica só no prompt.** O `write` e o `edit` nos arquivos do projeto são recusados até você escolher. Se o agente não planejar nem assim, ele recebe um lembrete e, depois, o Pi avisa você.

Escolhas que dá para mudar:

- Vale por padrão. Com `{ "always": false }` no `swarm.json`, só o `/swarm <objetivo>` propõe um enxame, como antes.
- Um trabalho pequeno também vai para um enxame, porque o pedido foi "sempre". O plano pode ter só um worker e o verifier.
- Um comando do bash que escreve um arquivo não é barrado: a recusa é do `write` e do `edit`, como já era no turno que planeja.
- No `pi -p` nada muda, porque ali ninguém pode escolher Start.

Testes: `test/always.test.ts` (Pi de verdade com o modelo falso), `test/extension.test.ts` e `test/policy.test.ts`.

### O que se digita no Pi

Feito em 23 de dezembro de 2026 (`src/mail/typed.ts`). Pedido: "Todos os prompts do PI sem @ para direcionar o agente devem ir para geral", e "Geral manda para o agente padrão e não para todos."

- **Um texto que começa com o nome de um agente, `@worker-1 use tabs`, vai só para ele,** como um post do usuário. O modelo da sessão não roda. Se o agente não está no ar, o texto espera na caixa dele.
- **Todo o resto vai só para o agente padrão,** que é o da sessão do Pi, mesmo que cite um agente no meio da frase.
- **`@all` manda a todos** (pedido de 24 de dezembro: "Se quiser enviar para todos @all"). Numa execução, é um post só, para todos os que estão nela, menos o monitor. Sem execução, vai para todos os agentes a quem o usuário pode escrever: quem está no ar recebe no quadro, e quem não está, na caixa postal. O agente da sessão também recebe, nos dois casos. Vale também no `/swarm board` e no shell, com `agents/all/post`. Só o usuário tem o `@all`: cada um que recebe gasta um turno de modelo, então um agente diz os nomes de quem precisa. Nenhum agente pode se chamar `all`.
- **De um shell, sem abrir o Pi e sem rodar modelo:** `echo '@worker-1 use tabs' | pi -p`. Como argumento não dá, porque o Pi entende `@worker-1` como nome de arquivo.
- **O `userPosts` agora é `direct` por padrão.** Com `via-coordinator`, o coordenador ouve tudo e repassa, como antes.
- **Um texto não se passa por outro autor.** Uma linha que imita a primeira linha de um post, como `#13 @user [message]`, aparece para os agentes e para o usuário com `> ` na frente, como o mbox fazia com as linhas `From `.

Testes: `test/typed.test.ts`, `test/extension.test.ts`, `test/board.test.ts`, `test/office.test.ts`, e `test/typing.test.ts`, com o Pi de verdade durante uma execução.

### Painel de todas as execuções

Feito em 23 de dezembro de 2026 por um subagente e revisado na sessão principal (`src/runs/`, `src/ui/runs.ts`). O `/swarm runs` mostra, só para ler, as execuções no ar neste computador, os agentes dos outros computadores e as execuções terminadas do projeto, e abre uma de perto. Tudo vem dos arquivos, pelo 9P.

Escolhas que dá para mudar:

- Uma pergunta que chega com o painel aberto espera o usuário sair dele. O painel avisa que ela está esperando.
- Das execuções terminadas, mostra as 50 mais novas deste projeto.
- É só um comando, sem tecla de atalho.

Uma execução terminada mostra também as tarefas, que [ficam na pasta dela](#tarefas-e-artefatos-como-arquivos). As de antes de 31 de dezembro de 2026 não têm esse arquivo.

Desde 1º de janeiro de 2027, as execuções aparecem por projeto: primeiro as da pasta em que o Pi está aberto, e depois as de cada outra pasta, com o nome dela em cima. Um membro que também está em outra execução diz em qual.

### Um agente em vários projetos

Feito em 1º de janeiro de 2027. Pedido: "Um agente do swarm pode estar em vários projetos". Referência: [docs/agents.md](docs/agents.md#an-agent-in-several-projects) e [docs/files.md](docs/files.md#an-agent-in-several-projects).

Um nome já era o mesmo agente em qualquer projeto, com a mesma pasta e a mesma chave. Mas nada cuidava do caso de ele estar em dois ao mesmo tempo. Com Pis de verdade e o modelo falso, apareceram quatro defeitos, todos corrigidos:

- **A mensagem ia para o projeto errado.** Um `@worker-1 keep it short` digitado na pasta `docs` foi para o quadro do `site`, sem aviso, porque valia a primeira execução do registro. Agora vai para a execução da pasta em que o Pi está aberto. Se o agente não está em nenhuma ali, e está em várias outras, o Pi pergunta em qual.
- **A resposta ia para a execução errada.** Quem respondia a um agente que está em duas execuções escrevia na primeira do registro, e não na que perguntou. Agora a resposta volta para quem perguntou, e o autor de uma primeira mensagem é avisado de qual execução a recebeu.
- **Dois processos do mesmo agente perdiam o que ele guarda.** De 360 contatos gravados ao mesmo tempo, ficaram 153. Dois Pis que criavam o mesmo agente ao mesmo tempo davam erro ou ficavam com chaves diferentes. Agora a chave e os contatos mudam com uma trava (`src/lock.ts`), e ficam todos.
- **As notas não diziam de que projeto eram.** Um "os testes precisam de Docker" guardado no `site` valia também no `docs`. Agora cada nota diz a pasta: `- 2027-01-01 in ~/site: …`. As do agente padrão continuam sem a pasta, porque já ficam no projeto.

Para isso, o registro guarda a pasta de cada execução (`folder=`). Ela só vale neste computador e não vai para os outros. O `whois` e o `contacts/<nome>` dizem em que projetos o agente está.

Escolhas que dá para mudar:

- **Quando o agente está em vários projetos e nenhum é o da pasta aberta, o Pi pergunta.** A alternativa é mandar a todos. Só o `@all`, sem execução aberta, faz isso.
- **Do shell não dá para perguntar.** O `pi -p` não manda nada, e diz em que pastas o agente está.
- **O projeto é a pasta em que o Pi está aberto.** Dois Pis em subpastas do mesmo repositório contam como dois projetos.

Limites:

- Um agente não escolhe a qual execução de outro vai a primeira mensagem: é a do mesmo projeto ou, sem ela, a primeira do registro.
- Uma nota guardada num projeto só chega ao outro quando o processo do agente começa de novo lá.

Testes: `test/outside.test.ts`, `test/typed.test.ts`, `test/extension.test.ts`, `test/runs.test.ts`, `test/registry.test.ts`, `test/home.test.ts` e `test/lock.test.ts`, em que outro processo segura a trava. E, à mão, com Pis de verdade abertos em três pastas ao mesmo tempo, e o modelo falso.

#### O agente sabe em que projetos está

Pedido, no mesmo dia: "O agente deve saber quais projetos ele está trabalhando ao mesmo tempo". Código: `src/projects.ts`.

- **Está no prompt dele.** No começo de cada turno, o processo do agente procura no registro as outras execuções em que ele está neste computador, e pergunta o objetivo a cada uma, pelo arquivo `goal` dela. O prompt diz a pasta e o objetivo de cada projeto, e que ali ele só faz o que for pedido ali. Quando uma execução começa ou acaba, ele fica sabendo no turno seguinte, ou quando lê o quadro no turno em que está.
- **O `whois` do próprio nome diz como ele está lá agora:** o que está fazendo e as tarefas abertas dele, ou que não está em nenhum outro.
- **Vale para todos:** os membros, o agente da sua sessão e o `@coordinator`, que é o mesmo em toda execução que tem um.
- **Ele não vê a conversa do outro processo.** Só as notas vão de um projeto ao outro, na execução seguinte.

Não aparecem: uma pasta em que o Pi só está aberto como o agente, sem execução; as execuções de outro computador; e, para o agente padrão de uma pasta, as outras pastas, porque cada uma tem o seu. Uma execução que não responde em 2 segundos aparece sem o objetivo, e é perguntada de novo no turno seguinte.

Testes: `test/projects.test.ts`, `test/controller.test.ts`, com membros de verdade, e `test/extension.test.ts`.

#### Um agente de um projeto só

Pedido, no mesmo dia: "Se eu quiser um agente exclusivo devo clonar agente e rodar em apenas um projeto". Código: `src/clone.ts`. Referência: [docs/agents.md](docs/agents.md#an-agent-for-one-project-only).

`/swarm clone ana`, com o Pi aberto em `~/site`, faz o `@ana-site`: uma cópia do SOUL.md e das notas de `@ana`, com nome, chave, contatos e caixa postal próprios. A última nota dele diz de quem ele é clone e que o trabalho das notas acima não foi dele. `/swarm clone ana bia` dá outro nome.

Escolhas que dá para mudar:

- **Quem mantém o clone num projeto só é você.** O swarmfs não o recusa em outra pasta: ele está onde você o puser, pelo pedido ou pelo `AGENTS.md` da pasta. A alternativa é prender o clone à pasta e recusar o nome dele nas outras.
- **Só você clona.** Um agente não clona outro, e o `pi -p` também não.
- **O cartão escrito à mão no `local` do registro não é copiado,** porque é um arquivo seu.

Não dá para clonar um agente de outro computador, cujo SOUL.md está lá, nem o agente padrão de uma pasta, porque cada pasta já tem o seu.

#### De uma execução do agente para a outra

O [teste com um modelo de verdade](#execução-com-modelo-de-verdade) mostrou três defeitos de um agente que está em duas execuções. Ao conferir os consertos, apareceu mais um. Os quatro estão corrigidos. Referência: [docs/files.md](docs/files.md#a-member-that-writes-from-another-run).

- **Ele não conseguia escrever de uma para a outra.** Lá ele já é membro, e o post era recusado. Com coordenador isso é comum, porque o `@coordinator` é o mesmo agente em toda execução. Agora o que vem da outra tem um segundo nome, com a pasta do projeto: `@coordinator-in-loja`. A resposta a esse nome volta para lá, e o `whois` diz quem é.
- **O post para uma execução que estava acabando ia para a caixa postal,** mesmo com o agente no ar em outra. Agora vai para a outra.
- **Ninguém esperava o que vinha de fora.** O coordenador lia que nada mais ia acordar ninguém enquanto um membro esperava a resposta de um agente de outra execução. Agora a execução espera essa resposta, ou o resultado de um pedido. Se a execução de lá acaba antes, quem pediu fica sabendo.
- **Uma mensagem para dois agentes podia não chegar a um deles.** Acontecia quando a execução dele acabava e ele também estava na do outro: o quadro de lá já tinha a mensagem, e a segunda entrega não entrava.

Escolha que dá para mudar: o segundo nome é `<agente>-in-<projeto>`. Ele vale só naquele quadro, e é parecido com o do clone (`ana-loja`) sem ser igual, porque o clone é outro agente.

Limites:

- Quando a execução de lá acaba, a daqui só percebe na rodada seguinte do monitor.
- O `@coordinator` não tem caixa postal. O que se responde a uma execução dele que já acabou não chega, e quem escreveu é avisado.

Testes: `test/outside.test.ts`, `test/tasks.test.ts`, `test/ending.test.ts`, `test/introductions.test.ts`, `test/extension.test.ts` e, com membros de verdade, `test/controller.test.ts` e `test/no-coordinator.test.ts`.

#### O que só os modelos de verdade mostraram

Com os consertos acima, o [teste com modelos de verdade](#execução-com-modelo-de-verdade) foi repetido e mostrou quatro fraquezas, já corrigidas. Nenhum teste com o modelo falso as tinha mostrado.

- **Um modelo não planejava quando tinha de perguntar algo a outro agente antes.** Ele procurava a ferramenta de escrever, que só aparece com o enxame, e repetia o mesmo comando sem parar. Agora o prompt diz que o plano vem primeiro e que a pergunta vai pelo quadro. Antes, dois modelos passaram de 200 s sem plano. Com o texto final, nove planos em nove saíram em até 22 s. Ele diz também que o agente só perguntado fica fora da equipe, e que quem você ou o AGENTS.md escolheu para o trabalho entra nela com o próprio nome.
- **Um agente era acordado em outro projeto por posts que só falavam dele.** Numa das execuções, seis dos sete posts que acordaram a `@ana` eram assim, e cada um custou um turno. Agora um post só vai a um agente de fora quando o nome está em `to`, ou no começo do texto de um post sem `to`. Quem só falou dele é avisado, com o jeito de mandar. A parte do `to` veio depois: um coordenador repassou à equipe dele "`@ana` answered: …", o post foi também à `@ana`, ela o tomou como ordem e recusou. Os membros da execução continuam sendo chamados em qualquer lugar do texto. Referência: [docs/files.md](docs/files.md#agents-outside-the-run).
- **O agente não sabia de um projeto que começou no meio do turno dele.** Ele só procurava os outros projetos no começo de cada turno. Em duas de sete cenas, o segundo projeto começou 1 ou 2 s depois do primeiro, e a `@ana`, perguntada nesse turno, só falou de um. Agora o que ele lê no quadro no meio de um turno diz o que mudou. E o `whois` do próprio nome diz também quando ele não está em nenhum outro. Referência: [docs/agents.md](docs/agents.md#an-agent-in-several-projects).
- **A execução acabava antes de você responder.** O coordenador pediu a você o telefone que faltava e, 43 s depois, encerrou a execução porque não o tinha. Agora só você encerra uma execução incompleta: o Pi diz por que ela quer parar e o que falta, e ela espera, sem gastar nada. Referência: [docs/agents.md](docs/agents.md#the-run-does-not-end-unfinished-without-you).

Escolha que dá para mudar: a execução espera por você sem prazo. A alternativa é um prazo para a resposta, e depois dele ela se encerra sozinha, como antes. O `timeLimitMinutes` já é um prazo para a execução inteira.

Limite: um programa que dirige o Pi por RPC conta como você. Se ele não responde, a execução espera até o prazo dela, se tiver um.

Testes: `test/outside.test.ts`, `test/typed.test.ts`, `test/projects.test.ts`, `test/extension.test.ts`, `test/prompts.test.ts` e, com membros de verdade, `test/controller.test.ts` e `test/no-coordinator.test.ts`.

### Fechar o Pi

Medido em 23 de dezembro de 2026, com o Pi de verdade, fechado de quatro jeitos no meio de uma execução: SIGTERM, SIGHUP, SIGKILL e fim da entrada.

- **Já paravam:** os processos dos membros, o comando que cada um rodava, a pasta montada e o vigia dela.
- **Não paravam:** os programas que um agente deixava em segundo plano (`&`, `nohup`, `setsid`). O Pi esquece um comando assim que ele retorna.
- **Agora nada continua** (`src/programs.ts`). O Pi põe o `PI_SESSION_ID` no ambiente de cada comando de um agente, e todo programa que o comando inicia herda essa marca. Um vigia em bash por agente, a partir do primeiro comando dele, espera o fim da entrada, que é o Pi daquele agente. Aí pede a cada programa marcado, e aos que ele iniciou, que termine, e mata depois de 2 s o que não terminou.
- **O que fica:** o que o usuário iniciou com `!`, que não tem a marca, e o que outro programa já aberto iniciou a pedido de um comando, como um contêiner do Docker.
- **Consequência:** no Linux, um aplicativo que um agente abriu, como o navegador com `xdg-open`, também fecha, se não estava aberto antes.
- **Falta testar no macOS.** Lá as marcas vêm do `ps -E`, que não mostra o ambiente dos programas do próprio sistema.
