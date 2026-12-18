# Pendências do swarmfs

Estado em 18 de dezembro de 2026. O swarmfs começou como fork do `huggingface/pi-swarm`, no commit `6e8b41d`, e substituiu o a2afs na `main`. O código do a2afs continua no histórico da `main`. As fases são as da proposta de arquitetura descentralizada, que não está no repositório.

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
- **`Task` e `Artifact`** (`src/a2a.ts`): por enquanto, só os tipos, os estados da tarefa e a conversão para JSON. O enxame ainda não serve tarefas como arquivos.

### Manutenção

- **Node 24:** `npm ci` e `npm run check` passaram no Node 24.24.0. Foi antes de restringir as trocas ao pi-coding-agent, o que não muda as versões instaladas: o lockfile é o mesmo.
- **`npm audit`:** sem vulnerabilidades. As 3 que havia, todas em dependências de desenvolvimento, vinham do minimatch 11.0.9 e do semver 7.8.5, que o `@earendil-works/pi-coding-agent` 1.9.1 fixa. O `overrides` do `package.json` troca os dois só dentro dele, pelo minimatch 11.0.13 e pelo semver 7.8.6. Nenhum outro pacote usa os dois.
- **Quando tirar as trocas:**
  - minimatch: a `main` do pi já fixa o 11.0.13. A troca sai quando uma versão do pi trouxer isso e o swarmfs passar a usá-la.
  - semver: a `main` do pi ainda fixa o 7.8.5, em `packages/coding-agent` e em `apps/p4`. A troca fica até o pi atualizar.
- **Por que não um fork do pi-coding-agent:** ele fica dentro do monorepo `earendil-works/pi`, e o npm não instala um pacote de dentro de um monorepo direto do git. O fork teria de ser publicado no npm com outro nome e atualizado a cada versão do pi. Além disso, o swarmfs declara o pi-coding-agent como `peerDependency`: quem usa o swarmfs roda o pi que tem instalado, então o fork só mudaria o ambiente de desenvolvimento.
- **Verificar depois se o pi já resolveu:** não foi aberta issue nem PR no pi. Para ver se a versão mais nova do pi-coding-agent já traz o minimatch 11.0.13 ou mais novo e o semver 7.8.6 ou mais novo:

  ```sh
  npm view @earendil-works/pi-coding-agent@latest version dependencies.minimatch dependencies.semver
  ```

  Em 18 de dezembro de 2026, a mais nova era a 1.10.0, ainda com minimatch 11.0.9 e semver 7.8.5. Quando uma versão trouxer as duas correções e tiver pelo menos 3 dias de publicada, por causa do `check:lockfile`, atualizar o pi-coding-agent do swarmfs para ela e tirar o `overrides`. Vale olhar também se o `huggingface/pi-swarm` já fez essa atualização.

## Fase 1

A Fase 1 pede identidade persistente, `AgentCard` local, agenda e descoberta no mesmo host. O que foi feito aplicou a filosofia do Plan 9 à extensão. Só a identidade persistente ficou incompleta.

| Item                     | Estado                                                                                                                                                                          |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Identidade persistente   | Em parte. Um cartão escrito à mão em `~/.pi/agent/ndb/local` vale para o membro de mesmo id em todas as execuções. Não há chave nem assinatura (o campo `signatures` do cartão) |
| `AgentCard` local        | Feito: cada membro tem o seu em `agents/<id>/card`                                                                                                                              |
| Agenda                   | Feita: `~/.pi/agent/ndb`, em `src/registry.ts`. No código, o nome é "registry"                                                                                                  |
| Descoberta no mesmo host | Feita, de três formas: `/swarm agents`, `ndbquery` e o arquivo `cs` de cada execução                                                                                            |

A referência, em inglês, está em [docs/files.md](docs/files.md). Ela descreve a árvore, os formatos e a agenda.

### O que veio do Plan 9

- **Tudo é arquivo.** Cada execução serve o quadro, os cartões e o estado dos membros como uma árvore de arquivos, por 9P2000.
  - O 9P foi escrito em TypeScript, sem dependências, em `src/ninep/`.
  - O socket de linhas JSON saiu. Os membros usam os mesmos arquivos que um shell lê com o `9p` do plan9port.
- **Texto.** Cartões e status são entradas do ndb (`src/ndb.ts`), e os posts são mensagens com cabeçalhos como os de e-mail.
- **Arquivos de pedido, como o `/net/cs`.** No `board/post`, no `ctl` de cada membro e no `cs`, escreve-se o pedido e lê-se a resposta no mesmo arquivo aberto. Quando o pedido falha, a escrita falha com o erro.
- **O nome de attach escolhe a árvore de um agente,** como o `tenant` do A2A: `9p -A worker-1` vê só o `card`, o `status` e o `ctl` dele.
- **Nomes resolvidos pelo ndb e por um cs.**
  - A agenda tem a mesma forma do banco de rede do Plan 9: a raiz `agents` lista `presence` (quem está no ar) e `local` (os cartões guardados).
  - O `cs` traduz `a2a!<agente>` em `<endereço> <tenant>`, como o `cs` do Plan 9 traduz `net!host!serviço`.
- **Endereços como dial strings:** `unix!/caminho` e `tcp!host!porta`.

### Testes

- 313 testes passam. Continua pulado só o mesmo de antes, que se desativa quando roda como root. Lint e tipos passam sem erros.
- Alguns testes comparam o resultado com o do plan9port (`9p` e `ndbquery`). Eles só rodam onde o plan9port está instalado, então a CI os pula.

### Ainda falta

- **Tarefas e artefatos como arquivos** (`tasks/<id>/…`): os tipos existem, mas a árvore ainda não tem essas pastas.
- **Descoberta entre hosts.**
  - O servidor aceita `tcp!host!porta`, mas nenhuma execução escuta em TCP.
  - Não há autenticação: o que protege a árvore é a permissão do socket Unix.
  - Os passos 4 e 5 da proposta `DESCOBERTA.md` valem para isso: `$a2a` e DNS. A proposta está na branch `claude/sharp-ptolemy-a266do`.
- **Postar como você pelos arquivos.** Hoje só um membro posta pelos arquivos: o `9p` e o `9pfuse` se apresentam com o seu login, que não é de nenhum membro.
  - A mudança proposta faz a execução aceitar o login de quem roda o Pi como `user`, o mesmo autor dos posts do `/swarm board`. Como no `/swarm board`, valeria só com `userPosts` em `direct`. Ela ainda não foi feita: falta decidir se entra.
  - O risco: os membros também rodam com o seu usuário do sistema, então o shell de um membro poderia postar como você com os mesmos comandos.
  - [docs/shell.md](docs/shell.md) mostra como seria, com comandos testados num servidor de demonstração.
- **O `9pfuse` foi testado:** ler pelo ponto de montagem funciona.
  - Um `cat` que espera o próximo post no `board/log` não para com Ctrl-C: ele só sai quando o próximo post chega ou a execução termina. Para acompanhar o quadro, use `9p read board/log`.
  - Pelo ponto de montagem, o motivo de um erro se perde: toda escrita recusada falha com `Numerical result out of range`.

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
- A próxima execução usa uma tarefa do SmallMath, do projeto smolswarm, corrigida pelo avaliador da própria tarefa.

## Fases 2 a 5

Não iniciadas.
