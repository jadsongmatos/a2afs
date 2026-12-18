// cenarios.mjs — o que o "modelo" faz em cada teste.
//
// Cada cenário tem o pedido do usuário e um roteiro: um gerador que faz
// o papel do modelo. Cada yield é uma chamada de ferramenta do Pi (read,
// write, ls ou bash) e devolve o que a ferramenta deu ao modelo, no
// formato { texto, imagens, erro }. O roteiro decide o passo seguinte
// com isso, como um modelo faria: o número da tarefa sai do clone, o
// estado sai do wait. O return é a última fala.
//
// Os roteiros só usam o que um cliente tem: os agentes montados em
// /n/agents (o pesquisador e o coordenador, que encaminha ao
// pesquisador), o 9p(1) em $A2AFS_ADDR e as ferramentas a2a/* em
// $A2A/cliente. Não há HTTP, JSON-RPC nem SDK do A2A.

import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";

export const mnt = "/n/agents/pesquisador";
export const cmnt = "/n/agents/coordenador";
export const gmnt = "/n/agents/graficos";

// m é o agente: o pesquisador, se não for dito outro
const tarefa = (n, arquivo, m = mnt) => `${m}/tasks/${n}/${arquivo}`;

// as ferramentas do Pi, chamadas como o modelo as chamaria
const chama = (ferramenta, args) => fauxAssistantMessage([fauxToolCall(ferramenta, args)], { stopReason: "toolUse" });
const read = (path) => chama("read", { path });
const write = (path, content) => chama("write", { path, content });
const ls = (path) => chama("ls", { path });
const bash = (command, timeout) => chama("bash", timeout === undefined ? { command } : { command, timeout });
const diz = (texto) => fauxAssistantMessage(texto);

// os nomes de uma listagem do ls, sem a barra dos diretórios
const nomes = (r) => r.texto.split("\n").filter(Boolean).map((s) => s.replace(/\/$/, ""));

// ler tasks/clone aloca uma tarefa e devolve o número dela
function* clone(m = mnt) {
	return (yield bash(`cat ${m}/tasks/clone`)).texto.trim();
}

// uma mensagem de uma parte só: o draft cria a parte text/plain
function* enviar(n, texto, m = mnt) {
	yield write(tarefa(n, "draft", m), texto);
	yield write(tarefa(n, "ctl", m), "send");
}

// o wait bloqueia até a tarefa parar: terminal, input-required ou auth-required
function* esperar(n, m = mnt) {
	return (yield read(tarefa(n, "wait", m))).texto.trim();
}

const extensao = { "text/markdown": "md", "text/csv": "csv", "image/png": "png" };

export const descoberta = {
	pedido: "Que agente está montado em /n/agents/pesquisador e o que ele sabe fazer?",
	*roteiro() {
		yield ls(mnt);
		const card = yield read(`${mnt}/card`);
		const [skill] = nomes(yield ls(`${mnt}/skills`));
		yield ls(`${mnt}/skills/${skill}`);
		const descricao = yield read(`${mnt}/skills/${skill}/description`);
		const exemplo = yield read(`${mnt}/skills/${skill}/examples`);
		const nome = card.texto.match(/^name=(\S+)/m)?.[1];
		return diz(`É o ${nome}. A skill ${skill}: ${descricao.texto.trim()}. Exemplo: ${exemplo.texto.trim()}`);
	},
};

export const analise = {
	pedido: "Peça ao pesquisador uma análise de /usr/local/plan9/src/cmd/cat.c, responda ao que ele perguntar e leia os artefatos.",
	*roteiro() {
		const n = yield* clone();
		yield* enviar(n, "Analise /usr/local/plan9/src/cmd/cat.c");
		let estado = yield* esperar(n);
		if (estado === "input-required") {
			yield read(tarefa(n, "statusmsg"));
			yield* enviar(n, "sim, inclua a listagem");
			estado = yield* esperar(n);
		}
		const artefatos = nomes(yield ls(tarefa(n, "artifacts")));
		for (const k of artefatos) {
			const tipo = (yield read(tarefa(n, `artifacts/${k}/type`))).texto.trim();
			// o nome com ponto que não existe é truncado no ponto: body.png é o body
			yield read(tarefa(n, `artifacts/${k}/body.${extensao[tipo]}`));
		}
		yield read(tarefa(n, "events"));
		return diz(`A tarefa ${n} terminou ${estado}, com ${artefatos.length} artefatos.`);
	},
};

export const anexo = {
	pedido: "Mande o echo.c do plan9port como anexo, com o nome meu-echo.c, e peça a análise sem a listagem completa.",
	*roteiro() {
		const n = yield* clone();
		// duas partes: o texto e os bytes do arquivo, como estão
		yield bash([
			`cd ${mnt}/tasks/${n}`,
			"echo 'part text/plain' >ctl",
			"echo 'Analise o anexo, por favor.' >draft",
			"echo 'part text/x-csrc meu-echo.c' >ctl",
			"cat /usr/local/plan9/src/cmd/echo.c >draft",
			"echo send >ctl",
		].join(" && "));
		yield* esperar(n);
		yield read(tarefa(n, "statusmsg"));
		yield bash(`cd ${tarefa(n, "history/1")} && cat 2/type 2/filename && cmp 2/body /usr/local/plan9/src/cmd/echo.c && echo mesmos bytes`);
		yield* enviar(n, "não");
		const estado = yield* esperar(n);
		yield read(tarefa(n, "artifacts/1/body.md"));
		return diz(`A tarefa ${n} terminou ${estado}.`);
	},
};

export const cancelamento = {
	pedido: "Peça a análise do acme/exec.c com a listagem completa e cancele assim que o relatório começar a chegar.",
	*roteiro() {
		const n = yield* clone();
		yield* enviar(n, "Analise /usr/local/plan9/src/cmd/acme/exec.c");
		yield* esperar(n);
		yield* enviar(n, "sim");
		// o relatório chega em pedaços, um por segundo: espera o primeiro
		yield bash(`until test -s ${tarefa(n, "artifacts/1/body")}; do sleep 0.1; done; cat ${tarefa(n, "artifacts/1/name")}`, 30);
		yield write(tarefa(n, "ctl"), "cancel");
		const estado = yield* esperar(n);
		// cancelar de novo é erro: pelo FUSE só chega um errno, pelo 9P chega a mensagem
		yield write(tarefa(n, "ctl"), "cancel");
		yield bash(`echo cancel | 9p -a "$A2AFS_ADDR" write tasks/${n}/ctl`);
		// o agente ainda tenta mandar o pedaço seguinte, o a2afs recusa e ele para
		yield bash(`sleep 2; cat ${tarefa(n, "events")}`);
		return diz(`A tarefa ${n} terminou ${estado}.`);
	},
};

export const continuacao = {
	pedido: "Pergunte ao pesquisador qual o sentido da vida. Se ele recusar, continue a conversa no mesmo contexto pedindo a análise do echo.c.",
	*roteiro() {
		const a = yield* clone();
		yield* enviar(a, "Qual o sentido da vida?");
		const recusa = yield* esperar(a);
		const k = nomes(yield ls(tarefa(a, "history"))).at(-1);
		yield read(tarefa(a, `history/${k}/1/body`));
		// no A2A, uma tarefa terminal não recebe mais mensagens
		yield* enviar(a, "Então analise /usr/local/plan9/src/cmd/echo.c");
		// então outra tarefa, no mesmo contexto e com ref para a recusada
		const contexto = (yield read(tarefa(a, "context"))).texto.trim();
		const id = (yield read(tarefa(a, "id"))).texto.trim();
		const b = yield* clone();
		yield write(tarefa(b, "ctl"), `context ${contexto}\nref ${id}\n`);
		yield* enviar(b, "Então analise /usr/local/plan9/src/cmd/echo.c");
		const estado = yield* esperar(b);
		yield bash(`cat ${tarefa(b, "context")} ${tarefa(b, "history/1/ref")}`);
		return diz(`A tarefa ${a} terminou ${recusa}; a ${b} continua no mesmo contexto e está ${estado}.`);
	},
};

// o caminho no meio de uma frase, com a pontuação que um modelo põe em
// volta dele: o ponto final, as crases do Markdown, os parênteses
export const pontuacao = {
	pedido: "Peça ao pesquisador a análise do cat.c, do echo.c e do acme/exec.c, citando cada caminho no meio de uma frase, e diga o que ele respondeu a cada pedido.",
	*roteiro() {
		const pedidos = [
			"Analise /usr/local/plan9/src/cmd/cat.c.",
			"Analise o arquivo `/usr/local/plan9/src/cmd/echo.c`, por favor.",
			"Pode analisar (/usr/local/plan9/src/cmd/acme/exec.c)?",
		];
		const respostas = [];
		for (const texto of pedidos) {
			const n = yield* clone();
			yield* enviar(n, texto);
			const estado = yield* esperar(n);
			const pergunta = (yield read(tarefa(n, "statusmsg"))).texto.trim();
			respostas.push(`${n} ${estado}: ${pergunta}`);
		}
		return diz(respostas.join("\n"));
	},
};

export const marshal = {
	pedido: "Use as ferramentas a2a/* do cliente: mande a análise do cat.c pelo a2a/marshal, leia a conversa com o a2a/show, responda que não e copie o gráfico pela linha cp.",
	*roteiro() {
		const marshal = '"$A2A"/cliente/a2a/marshal';
		const show = '"$A2A"/cliente/a2a/show';
		const d = (yield bash(`printf 'To: pesquisador\\n\\nAnalise /usr/local/plan9/src/cmd/cat.c\\n' | ${marshal}`)).texto.trim();
		const n = d.split("/").at(-1);
		yield bash(`cat ${d}/wait`);
		yield bash(`${show} ${d}`);
		yield bash(`printf 'To: pesquisador\\nTask: %s\\n\\nnão\\n' ${n} | ${marshal}`);
		const estado = (yield bash(`cat ${d}/wait`)).texto.trim();
		const conversa = (yield bash(`${show} ${d}`)).texto;
		// a linha cp do gráfico, como a do anexo no Mail: é só executar
		const cp = conversa.split("\n").map((s) => s.trim()).find((s) => s.startsWith("cp ") && s.includes("/body.png "));
		const [, origem, destino] = cp.split(" ");
		yield bash(`${cp} && cmp ${origem} ${destino} && echo copiado`);
		return diz(`A tarefa ${n} terminou ${estado}; o gráfico está em ${destino}.`);
	},
};

export const prazo = {
	pedido: "Mande a análise do cat.c e acompanhe o events da tarefa por dois segundos, primeiro pelo 9p e depois pelo mount. Se a tarefa continuar viva, responda que sim e acompanhe o events pelo mount até o fim.",
	*roteiro() {
		const n = yield* clone();
		yield* enviar(n, "Analise /usr/local/plan9/src/cmd/cat.c");
		// input-required: daqui em diante o events bloqueia no fim do log
		yield* esperar(n);
		// pelo 9p(1): o timeout mata o 9p, que manda Tflush e sai
		yield bash(`timeout 2 9p -a "$A2AFS_ADDR" read tasks/${n}/events; echo "saída $?"`);
		// pelo mount: o prazo é o do próprio bash do Pi
		yield bash(`cat ${tarefa(n, "events")}`, 2);
		// se o 9pfuse soltou o cat com um Tflush, a tarefa segue esperando a
		// resposta; se não, o teste a cancelou para soltá-lo
		const estado = yield* esperar(n);
		if (estado !== "input-required")
			return diz(`A tarefa ${n} terminou ${estado}.`);
		// o streaming segue pelo mount: o cat lê o log e bloqueia no fim dele até o EOF no estado terminal
		yield* enviar(n, "sim");
		yield bash(`cat ${tarefa(n, "events")}`, 30);
		return diz(`Acompanhei a tarefa ${n} até o fim.`);
	},
};

// O coordenador é um agente como outro qualquer, mas quem trabalha é o
// pesquisador: ele encaminha a tarefa e devolve o que vem de lá. Os
// roteiros só falam com o coordenador; o que aconteceu no pesquisador,
// quem confere é o teste.

export const encaminhamento = {
	pedido: "Mande o echo.c do plan9port ao coordenador, como anexo com o nome meu-echo.c, responda que sim ao que ele perguntar e leia os artefatos.",
	*roteiro() {
		yield ls("/n/agents");
		yield read(`${cmnt}/card`);
		const n = yield* clone(cmnt);
		yield bash([
			`cd ${cmnt}/tasks/${n}`,
			"echo 'part text/plain' >ctl",
			"echo 'Analise o anexo, por favor.' >draft",
			"echo 'part text/x-csrc meu-echo.c' >ctl",
			"cat /usr/local/plan9/src/cmd/echo.c >draft",
			"echo send >ctl",
		].join(" && "));
		yield* esperar(n, cmnt);
		yield read(tarefa(n, "statusmsg", cmnt));
		yield* enviar(n, "sim", cmnt);
		const estado = yield* esperar(n, cmnt);
		const artefatos = nomes(yield ls(tarefa(n, "artifacts", cmnt)));
		for (const k of artefatos) {
			const tipo = (yield read(tarefa(n, `artifacts/${k}/type`, cmnt))).texto.trim();
			yield read(tarefa(n, `artifacts/${k}/body.${extensao[tipo]}`, cmnt));
		}
		yield read(tarefa(n, "events", cmnt));
		return diz(`A tarefa ${n} do coordenador terminou ${estado}, com ${artefatos.length} artefatos.`);
	},
};

export const cancelamento_encaminhado = {
	pedido: "Peça ao coordenador a análise do acme/exec.c com a listagem completa e cancele assim que o relatório começar a chegar.",
	*roteiro() {
		const n = yield* clone(cmnt);
		yield* enviar(n, "Analise /usr/local/plan9/src/cmd/acme/exec.c", cmnt);
		yield* esperar(n, cmnt);
		yield* enviar(n, "sim", cmnt);
		// o primeiro pedaço do relatório, repassado pelo coordenador
		yield bash(`until test -s ${tarefa(n, "artifacts/1/body", cmnt)}; do sleep 0.1; done; cat ${tarefa(n, "artifacts/1/name", cmnt)}`, 30);
		yield write(tarefa(n, "ctl", cmnt), "cancel");
		const estado = yield* esperar(n, cmnt);
		return diz(`A tarefa ${n} do coordenador terminou ${estado}.`);
	},
};

export const continuacao_encaminhada = {
	pedido: "Pergunte ao coordenador qual o sentido da vida. Se ele recusar, continue a conversa no mesmo contexto pedindo a análise do echo.c.",
	*roteiro() {
		const a = yield* clone(cmnt);
		yield* enviar(a, "Qual o sentido da vida?", cmnt);
		const recusa = yield* esperar(a, cmnt);
		const k = nomes(yield ls(tarefa(a, "history", cmnt))).at(-1);
		yield read(tarefa(a, `history/${k}/1/body`, cmnt));
		const contexto = (yield read(tarefa(a, "context", cmnt))).texto.trim();
		const id = (yield read(tarefa(a, "id", cmnt))).texto.trim();
		const b = yield* clone(cmnt);
		yield write(tarefa(b, "ctl", cmnt), `context ${contexto}\nref ${id}\n`);
		yield* enviar(b, "Então analise /usr/local/plan9/src/cmd/echo.c", cmnt);
		const estado = yield* esperar(b, cmnt);
		return diz(`A tarefa ${a} do coordenador terminou ${recusa}; a ${b} continua no mesmo contexto e está ${estado}.`);
	},
};

// A divisão: o coordenador lê os inputmodes das skills de cada agente
// e manda cada anexo a quem aceita o tipo dele, com o texto. As tabelas
// vão inline, para o teste comparar os bytes que chegaram lá.
export const tabelas = {
	uma: "nome,linhas\ncat.c,42\nwc.c,30\necho.c,12\n",
	duas: "nome,linhas,funcoes\ncat.c,42,2\nwc.c,30,5\necho.c,12,1\n",
	nenhuma: "nome,tipo\ncat.c,c\nwc.c,c\n",
};

// uma mensagem com o texto e os anexos, cada um numa parte do draft,
// como o a2a/marshal faz; cada anexo é [tipo, nome, comando que dá os bytes]
function* mandar(n, texto, anexos, m = cmnt) {
	const passos = [`cd ${tarefa(n, "", m)}`, "echo 'part text/plain' >ctl", `echo '${texto}' >draft`];
	for (const [tipo, nome, bytes] of anexos)
		passos.push(`echo 'part ${tipo} ${nome}' >ctl`, `${bytes} >draft`);
	passos.push("echo send >ctl");
	yield bash(passos.join(" && "));
}

const echo = ["text/x-csrc", "meu-echo.c", "cat /usr/local/plan9/src/cmd/echo.c"];
const tabela = (nome, qual) => ["text/csv", nome, `printf '%s' '${tabelas[qual]}'`];

export const divisao = {
	pedido: "Mande ao coordenador o echo.c do plan9port, como meu-echo.c, e a tabela tamanhos.csv; espere o gráfico, responda que sim ao pesquisador e leia os artefatos.",
	*roteiro() {
		yield read(`${cmnt}/skills/dividir_tarefa/inputmodes`);
		const n = yield* clone(cmnt);
		yield* mandar(n, "Analise o código e desenhe o gráfico.", [echo, tabela("tamanhos.csv", "uma")]);
		yield* esperar(n, cmnt);
		yield read(tarefa(n, "statusmsg", cmnt));
		// o gráfico chega sem esperar a resposta ao pesquisador, e depois
		// da fala do graficos a pergunta aberta volta a ser a última fala
		yield bash(`cd ${tarefa(n, "", cmnt)} && until grep -qs '^graficos: Pronto' history/*/1/body && k=$(ls history | sort -n | tail -1) && grep -qs '^pesquisador: ' history/$k/1/body; do sleep 0.2; done; cat status history/$k/1/body`, 30);
		yield* enviar(n, "sim", cmnt);
		const estado = yield* esperar(n, cmnt);
		const artefatos = nomes(yield ls(tarefa(n, "artifacts", cmnt)));
		for (const k of artefatos) {
			const tipo = (yield read(tarefa(n, `artifacts/${k}/type`, cmnt))).texto.trim();
			yield read(tarefa(n, `artifacts/${k}/body.${extensao[tipo]}`, cmnt));
		}
		yield read(tarefa(n, "events", cmnt));
		return diz(`A tarefa ${n} do coordenador terminou ${estado}, com ${artefatos.length} artefatos.`);
	},
};

export const duas_perguntas = {
	pedido: "Mande ao coordenador o echo.c e a tabela medidas.csv, que tem duas colunas numéricas, e responda a cada agente: ao graficos, que desenhe as funções; ao pesquisador, que sim.",
	*roteiro() {
		const n = yield* clone(cmnt);
		yield* mandar(n, "Analise o código e desenhe o gráfico.", [echo, tabela("medidas.csv", "duas")]);
		yield* esperar(n, cmnt);
		// os dois agentes perguntam, cada um no seu tempo
		yield bash(`until [ "$(grep -c . ${tarefa(n, "statusmsg", cmnt)})" -ge 2 ]; do sleep 0.2; done; cat ${tarefa(n, "statusmsg", cmnt)}`, 30);
		// sem o nome do agente, a resposta não tem dono
		yield* enviar(n, "funcoes", cmnt);
		yield* esperar(n, cmnt);
		yield read(tarefa(n, "statusmsg", cmnt));
		yield* enviar(n, "graficos: funcoes", cmnt);
		yield* esperar(n, cmnt);
		yield read(tarefa(n, "statusmsg", cmnt));
		yield* enviar(n, "sim", cmnt);
		const estado = yield* esperar(n, cmnt);
		const artefatos = nomes(yield ls(tarefa(n, "artifacts", cmnt)));
		return diz(`A tarefa ${n} do coordenador terminou ${estado}, com ${artefatos.length} artefatos.`);
	},
};

export const divisao_recusas = {
	pedido: "Mande ao coordenador um PDF; depois, o echo.c com a tabela tipos.csv, que não tem colunas numéricas, e responda que sim ao pesquisador.",
	*roteiro() {
		const a = yield* clone(cmnt);
		yield* mandar(a, "Leia o documento.", [["application/pdf", "doc.pdf", "printf '%%PDF-1.4\\n'"]]);
		const ea = yield* esperar(a, cmnt);
		yield read(tarefa(a, "history/2/1/body", cmnt));
		const b = yield* clone(cmnt);
		yield* mandar(b, "Analise o código e desenhe o gráfico.", [echo, tabela("tipos.csv", "nenhuma")]);
		yield* esperar(b, cmnt);
		yield* enviar(b, "sim", cmnt);
		const eb = yield* esperar(b, cmnt);
		yield bash(`cd ${tarefa(b, "history", cmnt)} && for k in $(ls | sort -n); do cat $k/1/body; echo; done`);
		return diz(`A tarefa ${a} do coordenador terminou ${ea}; a ${b}, ${eb}.`);
	},
};

export const cancelamento_dividido = {
	pedido: "Mande ao coordenador o echo.c e a tabela tamanhos.csv e cancele a tarefa assim que o gráfico começar a chegar.",
	*roteiro() {
		const n = yield* clone(cmnt);
		yield* mandar(n, "Analise o código e desenhe o gráfico.", [echo, tabela("tamanhos.csv", "uma")]);
		// o primeiro pedaço do gráfico, repassado pelo coordenador
		yield bash(`until test -s ${tarefa(n, "artifacts/1/body", cmnt)}; do sleep 0.1; done; cat ${tarefa(n, "artifacts/1/name", cmnt)}`, 30);
		yield write(tarefa(n, "ctl", cmnt), "cancel");
		const estado = yield* esperar(n, cmnt);
		return diz(`A tarefa ${n} do coordenador terminou ${estado}.`);
	},
};

// pedidos mal especificados: o agente trabalha com um arquivo por
// tarefa e, em vez de escolher um, recusa e diz por quê
const cat = ["text/x-csrc", "cat.c", "cat /usr/local/plan9/src/cmd/cat.c"];

export const recusas = {
	pedido: "Mande ao pesquisador o cat.c e o echo.c numa tarefa só; depois, cite os dois caminhos numa frase só; depois, cite um caminho que não existe. Mande ao graficos duas tabelas numa tarefa só, e ao coordenador os dois .c numa tarefa só. Diga o que cada um respondeu.",
	*roteiro() {
		const pedidos = [
			[mnt, "Analise os dois arquivos.", [cat, echo]],
			[mnt, "Analise /usr/local/plan9/src/cmd/cat.c e /usr/local/plan9/src/cmd/echo.c.", []],
			[mnt, "Analise /usr/local/plan9/src/cmd/naoexiste.c.", []],
			[gmnt, "Desenhe o gráfico.", [tabela("a.csv", "uma"), tabela("b.csv", "uma")]],
			[cmnt, "Analise os dois arquivos.", [cat, echo]],
		];
		const respostas = [];
		for (const [m, texto, anexos] of pedidos) {
			const n = yield* clone(m);
			yield* mandar(n, texto, anexos, m);
			const estado = yield* esperar(n, m);
			const motivo = (yield read(tarefa(n, "history/2/1/body", m))).texto.trim();
			respostas.push(`${m.split("/").pop()} ${n} ${estado}: ${motivo}`);
		}
		return diz(respostas.join("\n"));
	},
};

// respostas que não respondem à pergunta: o agente pergunta de novo
export const respostas_vagas = {
	pedido: "Peça ao pesquisador a análise do cat.c e responda talvez; depois, não. Mande ao graficos a tabela medidas.csv e responda linhas e funcoes; depois, só funcoes. Diga o que cada um perguntou.",
	*roteiro() {
		const perguntas = [];
		function* conversa(m, n, respostas) {
			for (const resposta of respostas) {
				yield* esperar(n, m);
				perguntas.push((yield read(tarefa(n, "statusmsg", m))).texto.trim());
				yield* enviar(n, resposta, m);
			}
			return yield* esperar(n, m);
		}
		const a = yield* clone();
		yield* enviar(a, "Analise /usr/local/plan9/src/cmd/cat.c.");
		const ea = yield* conversa(mnt, a, ["talvez", "não"]);
		const b = yield* clone(gmnt);
		yield* mandar(b, "Desenhe o gráfico.", [tabela("medidas.csv", "duas")], gmnt);
		const eb = yield* conversa(gmnt, b, ["linhas e funcoes", "funcoes"]);
		return diz([...perguntas, `pesquisador ${a} ${ea}; graficos ${b} ${eb}`].join("\n"));
	},
};
