# Descoberta de agentes: o que o DNS do Plan 9 ensina

Hoje o a2afs acha os agentes por endereços fixos e por varredura: o `rodar` repete três endereços TCP, e o coordenador, a cada tarefa, lê o `card` e os `inputmodes` de todos os serviços do namespace dele. A pendência "Descoberta dos agentes por uma pasta comum" (veja `PENDENCIAS.md`) parou antes do código.

Este documento mostra como o Plan 9 resolve nomes de máquinas e de serviços (`ndb`, `ndb/cs`, `ndb/dns` e `dial`) e propõe como levar isso ao a2afs. Os mecanismos que a proposta usa foram testados no plan9port; a seção [O que foi verificado](#o-que-foi-verificado) diz como.

## Como o Plan 9 resolve nomes

São três peças, cada uma um banco de texto ou um servidor de arquivos, e o `dial` por cima:

| peça      | onde                                          | o quê                                                             |
| --------- | --------------------------------------------- | ----------------------------------------------------------------- |
| `ndb`     | `/lib/ndb/local` e os arquivos do `database=` | o banco: tuplas `atributo=valor` em texto                         |
| `ndb/dns` | `/net/dns`                                    | resolvedor com cache e servidor das zonas descritas no `ndb`      |
| `ndb/cs`  | `/net/cs`                                     | o _connection server_: traduz `rede!máquina!serviço` em endereços |
| `dial(2)` | libc                                          | pergunta ao `cs` e disca as respostas                             |

O `dial` não sabe nada de nomes, o `cs` não fala o protocolo do DNS e o `dns` não disca. Cada peça pode ser trocada sem mexer nas outras.

### Pergunta e resposta num arquivo, por descritor

O `dial("net!cs.bell-labs.com!smtp", ...)` abre `/net/cs`, escreve `net!cs.bell-labs.com!smtp`, volta ao offset 0 e lê uma resposta por `read`. O exemplo é do comentário do `csdial`:

```
/net/tcp/clone 135.104.9.78!25
/net/tcp/clone 2620:0:dc0:1805::29!25
```

O `/net/dns` funciona igual: escreve-se `plan9.bell-labs.com ip` e lê-se um registro por `read`. Um nome que não existe volta como erro da própria escrita (`name does not exist`). As respostas ficam presas ao fid, então dois programas que perguntam ao mesmo tempo não se misturam. O mesmo arquivo aceita ordens: `refresh` faz o `dns` recarregar o banco e o `cs` reler as redes e as interfaces, `debug` liga o log, e o `cs` aceita `add <redes>`. Qualquer programa pergunta, até um script em rc, sem biblioteca de cliente.

### Várias respostas; quem disca escolhe

O `cs` devolve todos os endereços que acha, sem repetição, e os ordena: primeiro a linha do banco que casou, depois os endereços que estão na mesma sub-rede de uma interface da máquina. Com a rede `net`, ele tenta cada rede configurada, uma de cada vez, só quando o leitor pede mais respostas.

O `dial` da 4ª edição atual disca todas as respostas em paralelo e fica com a primeira que conecta. Traduzir e conectar são passos separados: o `cs` pode dar o endereço de uma máquina desligada, e é o `dial` que descobre.

### Metanomes: "o X daqui"

Um `$` seguido de um atributo, no lugar da máquina, pede ao `cs` o valor desse atributo para o sistema em que ele roda: `tcp!$auth!rexauth` disca o servidor de autenticação _desta_ rede. O valor vem do `ndbipinfo`, que procura na entrada da máquina e depois sobe pelas sub-redes e redes que a contêm, bit a bit, até achar. O exemplo do `ndb(6)`:

```
ipnet=murray-hill ip=135.104.0.0 ipmask=255.255.0.0
	dns=135.104.10.1
	ntp=ntp.cs.bell-labs.com
ipnet=plan9 ip=135.104.9.0 ipmask=255.255.255.0
	ntp=oncore.cs.bell-labs.com
	smtp=smtp1.cs.bell-labs.com
ip=135.104.9.6 sys=anna dom=anna.cs.bell-labs.com
	smtp=smtp2.cs.bell-labs.com
```

O `smtp` da anna é o da entrada dela, o `ntp` vem da sub-rede `plan9` e o `dns`, da rede `murray-hill`. Assim uma rede inteira diz qual é o seu servidor de arquivos, de autenticação ou de DNS, e uma máquina só declara o que tiver de diferente.

O `cs` também responde a consultas genéricas:

- `!attr=val attr2=val2` devolve a primeira tupla que tem todos os pares; o primeiro par é a chave, e nos outros `*` casa qualquer valor;
- `!ipinfo attr=val attr1 @attr2` devolve os atributos herdados, e o `@` pede que o nome vire endereço IP. Sem `attr=val`, a pergunta é sobre a própria máquina.

O `csgetvalue` e o `csipinfo` do libndb são clientes dessas consultas.

### O banco: texto, vários arquivos, o dinâmico na frente

O `database=` do `/lib/ndb/local` lista os arquivos do banco, na ordem da busca. O `cs` e o `dns` põem na frente de todos o `/net/ndb`, onde o `ipconfig` escreve o que o DHCP disse (endereço, máscara, gateway, servidor de DNS). O que se configura à mão e o que se descobre na rede ficam no mesmo formato e são consultados do mesmo jeito, e o dinâmico vence.

Ninguém reinicia nada quando o banco muda. A cada busca, o libndb confere a versão de cada arquivo que consulta e o reabre se ela mudou. O `dns` confere a data dos arquivos no máximo a cada 2 minutos e recarrega o cache se algum mudou; o `refresh` força. O `ndb/mkhash` cria índices para os atributos mais procurados.

### O mesmo banco serve o DNS de fora

Uma entrada `dom=... soa=` faz o `dns` responder pela zona, com os registros tirados das outras entradas: `ip=`, `ns=`, `mx=`, `cname=` e, na 4ª edição atual, `srv=` com `pri=`, `weight=` e `port=`. Com um `soa=` também no espaço reverso, os registros reversos saem sozinhos dos `ip=`, e o direto e o reverso não têm como discordar. Uma descrição só serve à máquina, à rede local e à internet.

### Cada namespace tem o seu

O `cs` e o `dns` são arquivos em `/net`. O `/net.alt` pode ter outro par, e um `import gateway /net` dá a um processo o `cs` e o `dns` de outra máquina. A resolução de nomes é do namespace, não da máquina.

## No plan9port

- **Não há `ndb/cs` nem `/net/cs`.** O `dial` do lib9 (`src/lib9/_p9dialparse.c`) traduz a máquina com o `gethostbyname` do Unix e o serviço com uma tabela fixa (`9fs`, `exportfs`, `venti`, `dns`...) ou com o `/etc/services`. Não há metanomes. O `ndb(7)` do plan9port traz comentados os parágrafos sobre o `cs`.
- **O `ndb` está inteiro:** o libndb (`ndbopen`, `ndbsearch`, `ndbipinfo`, `ndbcat`), o `ndbquery`, o `ndbipquery` e o `ndbmkhash`.
- **O `ndb/dns` existe** e posta o serviço `dns` no `$NAMESPACE`, com o mesmo arquivo de pergunta e resposta. Do `ndb` ele não serve `srv` nem `txt`.
- **O `$NAMESPACE` faz o papel do `/srv`.** O `srv endereço nome` posta a conexão ali, e `9p read nome/card` acha o serviço pelo nome do arquivo. É o que o coordenador usa hoje.

## Como o a2afs acha os agentes hoje

- **Endereços fixos e repetidos.** Os três endereços (`tcp!127.0.0.1!5640`, `5641` e `5642`) estão fixos no `rodar`, com `-a`, `-g` e `-c` para trocar, e o do pesquisador também no `demo` e nos testes. Os nomes dos agentes estão fixos no `parar`.
- **O modelo só recebe um endereço.** Os testes no Pi passam ao modelo `A2AFS_ADDR=tcp!127.0.0.1!5640`, o do pesquisador. A skill manda os pedidos ao coordenador, mas, para ler o `events` com prazo, manda usar `9p -a "$A2AFS_ADDR" read tasks/<n>/events`. Numa tarefa do coordenador, isso lê a tarefa de mesmo número no pesquisador, se ela existir, e não a do coordenador. Nada diz ao modelo o endereço 9P dos outros agentes, a não ser o próprio `rodar`.
- **Varredura a cada tarefa.** A função `agentes` do coordenador disca cada serviço do `$NAMESPACE` dele e fica com os que têm `card`, e a `dividir` lê, a cada tarefa, os `inputmodes` de todas as skills de todos os agentes. No vocabulário do Plan 9, ele descobre as máquinas discando uma por uma, em vez de perguntar a um banco.
- **O card não serve de banco.** Os cards já são `ndb`, mas `inputmodes="text/csv text/plain"` é um valor só, e a tupla da skill não diz de que agente é. `ndbquery inputmodes text/csv` não acha nada: só o texto inteiro casa.
- **O card do coordenador é fixo** e não acompanha os agentes que entram ou saem (veja Limitações, no README).

## O que trazer para o a2afs

| Plan 9                                | a2afs                                                                                |
| ------------------------------------- | ------------------------------------------------------------------------------------ |
| `/lib/ndb/local` com `database=`      | `agente/agentes.ndb`, a raiz, e `agente/enderecos.ndb`: onde cada agente atende      |
| `/net/ndb`, o que o DHCP disse        | `/tmp/a2afs.run/presenca.ndb`: o que os agentes de pé publicaram, na frente do banco |
| `sys=helix ip=…` e `tcp=9fs port=564` | `agent=graficos addr=tcp!127.0.0.1!5642`                                             |
| atributo repetido (`dns=a dns=b`)     | um par por tipo: `inputmode=text/csv inputmode=text/plain`                           |
| `ipnet=… auth=…` e `$auth`            | `ipnet=… a2a=coordenador` e `$a2a`: o agente de entrada de cada lugar                |
| `/net/cs`                             | um `cs` de agentes: `a2a!graficos`, `a2a!$a2a`, `!inputmode=text/csv`                |
| o `dial` tenta todas as respostas     | o coordenador tenta o agente seguinte que aceita o tipo, se o primeiro não atende    |
| `/srv`                                | o `$NAMESPACE`, como já é                                                            |
| `ndb/dns` com `dom=… soa=` e `srv=`   | publicar os agentes de uma máquina para as outras                                    |

Em passos, cada um pequeno e com teste próprio:

### 1. Nomes no lugar de endereços

A raiz do banco, `agente/agentes.ndb`, só lista os arquivos, com a presença do passo 2 na frente:

```
database=
	file=/tmp/a2afs.run/presenca.ndb
	file=enderecos.ndb
```

E o `agente/enderecos.ndb` diz onde cada agente atende:

```
agent=pesquisador addr=tcp!127.0.0.1!5640
agent=coordenador addr=tcp!127.0.0.1!5641
agent=graficos addr=tcp!127.0.0.1!5642
```

As entradas ficam fora da raiz por causa da ordem. O `ndbopen` só reconhece a raiz no `database=` quando ela está escrita com o mesmo caminho com que foi aberta. Com `file=agentes.ndb` na lista e o banco aberto como `agente/agentes.ndb`, a raiz seria lida primeiro, antes da presença, e duas vezes (testado).

O `rodar` e o `parar` tiram do banco os nomes e os endereços que hoje repetem (`ndbquery -f agente/agentes.ndb agent graficos addr`). O modelo recebe o caminho do banco no lugar do `A2AFS_ADDR`, e a skill troca `"$A2AFS_ADDR"` por `$(ndbquery -f "$A2AFS_NDB" agent <nome> addr)`: o endereço passa a ser o do agente da tarefa.

O endereço fica fora do card. O card descreve o agente, e o banco diz onde ele está, como o `ndb` separa a máquina (`sys=`, `ip=`) da porta do serviço (`tcp=9fs port=564`). Assim um agente pode atender em mais de um endereço.

Teste: a suíte atual passa igual, e um agente com outro endereço no banco sobe e atende nele.

### 2. A presença: o `/net/ndb` dos agentes

Quando um agente sobe, alguém lê o `card` e os `skills/*/inputmodes` do a2afs dele e escreve uma entrada no `presenca.ndb`: o agente e o endereço na primeira linha, uma linha por skill e um par `inputmode=` por tipo. Foi o que o experimento gerou com dois a2afs de verdade:

```
agent=pesquisador addr=tcp!127.0.0.1!5640
	skill=analise_codigo inputmode=text/x-csrc inputmode=text/plain
agent=graficos addr=tcp!127.0.0.1!5642
	skill=desenhar_barras inputmode=text/csv inputmode=text/plain
```

O agente continua sendo a fonte: a entrada sai do card dele, e nem os cards nem o a2afs mudam. O `rodar` cria o `presenca.ndb` vazio antes de subir os agentes, porque um arquivo do `database=` que não existe quando o banco é aberto fica de fora, naquele processo, para sempre (testado). Quem escreve:

- primeiro, o `rodar`, depois de subir cada agente, como o `ipconfig` no boot;
- depois, a pendência da pasta comum: cada a2afs posta a visão do cliente como `agent.<nome>` no `$NAMESPACE` padrão, e quem mantém a presença lê cada `agent.*` novo uma vez e tira a entrada quando o serviço some. O prefixo evita discar serviços que não são agentes, como `plumb`, `acme` ou `dns`. A pasta diz quem está de pé, e o banco guarda o que cada um aceita, como o `dns` guarda em cache o que já perguntou.

### 3. O coordenador pergunta ao banco

As funções `agentes` e `aceita` do coordenador viram uma consulta por tipo, sem discar ninguém:

```rc
# os agentes que aceitam o tipo $1, na ordem do banco
fn aceitam {
	ndbquery -f $db inputmode $1 | awk '$1 ~ /^agent=/ { sub(/^agent=/, "", $1); print $1 }'
}
```

Com a presença do passo 2:

```
text/csv: graficos
text/plain: pesquisador graficos
text/x-csrc: pesquisador
application/pdf:
```

O coordenador só disca um agente quando vai mandar a tarefa, e uma falha ali é tratada como no `dial`: se o agente não atende, a parte vai ao seguinte que aceita o tipo, ou a tarefa é recusada dizendo qual agente não atendeu. A conexão pode continuar no namespace dele, postada pelo `srv` na primeira vez em que ele precisa do agente, como um cache de conexões.

O card do coordenador também pode sair do banco: os `inputmodes` da skill `dividir_tarefa` seriam a união dos tipos dos agentes de pé, gerados como o `dns` gera os reversos a partir dos `ip=`. Assim ele acompanha os agentes que entram e saem.

Testes: um agente que entra na presença recebe partes sem que o coordenador reinicie; um agente que está no banco e não atende faz a parte ir ao seguinte, ou a tarefa ser recusada com o nome dele.

### 4. Um `cs` de agentes

Um servidor pequeno, com lib9p e libndb, postado como `a2acs` e exportado por TCP, com um arquivo `cs` de pergunta e resposta por fid, como o `/net/cs`:

| escrita               | leituras                                                                 |
| --------------------- | ------------------------------------------------------------------------ |
| `a2a!graficos`        | `tcp!127.0.0.1!5642`                                                     |
| `a2a!$a2a`            | o endereço do agente de entrada de quem pergunta                         |
| `!inputmode=text/csv` | uma entrada por leitura: `agent=graficos addr=… skill=desenhar_barras …` |
| `refresh`             | nada; o banco é relido                                                   |
| `add agent=… addr=…`  | nada; a entrada vai para a presença, como o `add` do `cs`                |

O `!` do `cs` do Plan 9 devolve só a primeira tupla; este devolveria todas.

Ele junta num lugar só o que os passos anteriores espalham em scripts, atende programas de outras máquinas e concentra a política: a ordem por localidade, as réplicas e a validade da presença. É também o arquivo de pergunta e resposta da outra pendência, a resposta direta sem tarefa.

Os clientes dele são programas, como o `dial` é o cliente do `/net/cs`. O `9p rdwr` escreve e lê no mesmo fid, mas o bash, pelo 9pfuse, não volta ao offset 0. O modelo continua mandando tudo ao coordenador, como diz a skill.

Este passo não foi escrito nem testado.

### 5. Mais de uma máquina

- **O agente de entrada de cada lugar.** O `$a2a` é a regra da skill ("mande ao coordenador") dita pelo banco: uma entrada `ipnet=` dá o agente de entrada de uma rede, e uma máquina pode declarar o seu. Com o `ndbipquery`, `sys=cliente` herda `a2a=coordenador` da rede, e `sys=pi` fica com `a2a=pesquisador`, que está na entrada dele. No Plan 9 cada máquina roda o seu `cs`, e "daqui" é a máquina de quem pergunta. Um `cs` de agentes compartilhado precisa saber quem pergunta, como o `dnstcp` tira o endereço de quem chamou do diretório da conexão.
- **DNS.** O mesmo banco pode virar uma zona. No Plan 9 atual, `dom=_a2afs._tcp.exemplo.org srv=agentes.exemplo.org port=5640`, numa zona servida pelo `dns`, vira um registro SRV; o plan9port não serve `srv=`. Os rascunhos do IETF sobre descoberta de agentes por DNS fazem o mesmo com SVCB. O [DNS-AID](https://datatracker.ietf.org/doc/html/draft-mozleywilliams-dawn-dnsaid) publica cada agente no nome dele, com `proto=a2a` e `well-known=agent-card.json`, e um registro em `_index._agents.<domínio>` aponta para o catálogo dos agentes do domínio. O `dns` do Plan 9 não conhece SVCB. No a2afs, o equivalente do `/.well-known/agent-card.json` é o `card` na raiz da árvore do agente.
- **O A2A deixa isso em aberto.** A especificação lista três jeitos de achar um agente (o URI bem conhecido, registros curados e configuração direta), e a documentação diz que ela não prescreve uma API para os registros. O banco e o `cs` seriam o registro do a2afs, feito de arquivos.

### Por onde começar

Os passos 1 a 3 resolvem os endereços fixos, o endereço errado que o modelo recebe, a varredura a cada tarefa, o card fixo do coordenador (Limitações, no README) e a pasta comum (`PENDENCIAS.md`). Eles só usam o `ndb` e o `ndbquery`, que o plan9port já tem, e não mudam o `a2afs.c` nem os cards. O passo 4 vale quando houver mais clientes do banco do que o coordenador e os scripts, ou agentes em outra máquina. O passo 5 vale quando os agentes saírem da máquina.

## O que foi verificado

Num contêiner Linux, com o plan9port compilado do commit `e883f78` (`WSYSTYPE=nowsys`, sem X11) e o a2afs do commit `822e6c9`:

|     | o quê                                                                       | resultado                                                                                                                                                                                                                                                        |
| --- | --------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | um `database=` que junta os três cards de `agente/`, com caminhos relativos | `ndbquery -f agentes.ndb name pesquisador` devolve o card                                                                                                                                                                                                        |
| 2   | procurar pelo tipo no card de hoje                                          | `ndbquery inputmodes text/csv` não acha nada; só o valor inteiro, `text/csv text/plain`, casa                                                                                                                                                                    |
| 3   | procurar pelo tipo com um par `inputmode=` por tipo                         | `text/csv` acha o graficos, e `text/plain` acha os dois, na ordem do banco                                                                                                                                                                                       |
| 4   | um processo longo com o banco aberto, como o `cs`                           | acha, na busca seguinte, a entrada que outro processo acrescentou, sem que o programa reabra o banco                                                                                                                                                             |
| 5   | herança pelo `ipnet=` com o `ndbipquery`                                    | `sys=cliente` herda `a2a=coordenador`, `sys=pi` fica com o seu, e um `ip=` sem entrada herda o da rede                                                                                                                                                           |
| 6   | o `dial` do plan9port com nomes                                             | `9p -a 'tcp!localhost!a2afs'` dá `unknown service tcp!*!a2afs`, e `9p -a 'tcp!$a2a!5640'` dá `unknown host $a2a`                                                                                                                                                 |
| 7   | dois a2afs de pé (5640 e 5642), e o do coordenador não                      | o registrador escreveu as duas entradas do passo 2, e o endereço do coordenador recusou a conexão e ficou de fora; o `ndbquery` respondeu ao passo 3 sem discar ninguém; `9p -a` no endereço tirado do banco leu o `card`                                        |
| 8   | `a2a!$a2a` composto com `ndbipquery` e `ndbquery`                           | `tcp!127.0.0.1!5641` para o cliente e `tcp!127.0.0.1!5640` para o pi                                                                                                                                                                                             |
| 9   | o `ndb/dns` do plan9port                                                    | não subiu, porque o leitor de interfaces do plan9port não viu o `eth0` do contêiner e o `dns` recusa o loopback. Com o `myipaddr` trocado, postou o serviço `dns`, mas não respondeu ao Tversion. Não investiguei mais; o protocolo descrito acima vem do código |

Quatro detalhes do libndb e do plan9port para quem escrever os scripts:

- uma raiz que se lista no próprio `database=` só fica no lugar dela na ordem quando é aberta pelo mesmo caminho escrito na lista; por outro caminho, ela é lida primeiro e duas vezes. Uma raiz só com o `database=` não tem o problema;
- um arquivo do `database=` que não existe quando o banco é aberto não entra depois, mesmo que seja criado: o processo precisa reabrir o banco;
- o `ndbquery` com o atributo de retorno devolve só o valor da primeira entrada que casa; o `ndb/query` do Plan 9 tem `-a` para todas, e o do plan9port não. Para ter todas, pergunte sem o atributo e filtre o texto;
- uma busca sem resultado não imprime nada e sai com sucesso: o script confere a saída, não o status.

Os scripts dos experimentos ficaram fora do repositório. O registrador do passo 2, em rc, recebe os endereços:

```rc
for(a in $*){
	nome=`{9p -a $a read card | sed -n 's/^name=//p'}
	if(~ $#nome 1){
		echo 'agent='$nome' addr='$a
		for(k in `{9p -a $a ls skills}){
			echo -n '	skill='$k
			for(t in `{9p -a $a read skills/$k/inputmodes})
				echo -n ' inputmode='$t
			echo
		}
	}
}
```

## Riscos

- **O banco pode estar velho; a varredura não.** Um agente que caiu continua no banco até alguém tirá-lo. Por isso a falha ao discar tem de ser tratada como no `dial`, e a presença precisa de validade: renovada pelo agente ou conferida por quem a mantém, como o `dns` envelhece o cache.
- **Quem escreve na presença pode se passar por um agente.** No Plan 9, quem escreve no `/net/ndb` é o `ipconfig`, e o `cs` de cada máquina é local a ela. Aqui, o `presenca.ndb` e o `add` do `cs` ficam no namespace de quem roda o protótipo (o `rodar` já cria os namespaces com `mkdir -m 700`), e o que for exportado por TCP fica só para leitura. O a2afs continua sem autenticação no Tattach (veja Limitações, no README).
- **Duas fontes para os tipos.** Uma entrada escrita à mão pode discordar do card; gerada a partir dele, como no passo 2, não discorda.
- **Nomes e valores.** Os nomes dos agentes e os tipos são palavras sem espaço, e o `!` dos endereços passa pelo `ndb` sem aspas (testado). Um valor com espaço precisa de aspas, como nos cards de hoje.

## Fontes

- Plan 9, 4ª edição, release de 2025-10-28, em [plan9foundation/plan9](https://github.com/plan9foundation/plan9): `sys/src/cmd/ndb/cs.c` (`rwrite`, `rread`, `lookup`, `iplookup`, `genquery`, `ipinfoquery`, `ndbinit`), `dns.c`, `dblookup.c` (`opendatabase`, `db2cache`, `srvrr`), `dnstcp.c`; `sys/src/libc/9sys/dial.c` (`csdial`); `sys/src/libndb/ndbhash.c` (`hfopen`); `sys/man/6/ndb` e `sys/man/8/ndb`.
- plan9port, commit `e883f78`, em [9fans/plan9port](https://github.com/9fans/plan9port): `src/lib9/_p9dialparse.c`, `src/cmd/ndb/dns.c`, `dblookup.c`, `ndbquery.c` e `ndbipquery.c`, `src/libndb/ndbopen.c` e `csgetval.c`; `man/man7/ndb.7` e `man/man1/ndb.1`.
- A2A: [Agent Discovery](https://a2a-protocol.org/latest/topics/agent-discovery/) e a seção 8 da [especificação](https://a2a-protocol.org/latest/specification/).
- IETF: [draft-mozleywilliams-dawn-dnsaid](https://datatracker.ietf.org/doc/html/draft-mozleywilliams-dawn-dnsaid), que substitui o [draft-mozleywilliams-dnsop-dnsaid-02](https://datatracker.ietf.org/doc/html/draft-mozleywilliams-dnsop-dnsaid-02), e [draft-seethiraju-dawn-dan](https://datatracker.ietf.org/doc/html/draft-seethiraju-dawn-dan). São rascunhos individuais, sem valor de norma.
