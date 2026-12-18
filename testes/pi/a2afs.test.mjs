// a2afs.test.mjs — testes de ponta a ponta do a2afs no Pi.
//
// Cada teste sobe as pontas com ./rodar, roda o pi de verdade
// (pi --mode json) com o modelo trocado por um roteiro (roteiro.mjs e
// cenarios.mjs) e só as ferramentas read, write, ls e bash, e confere o
// que as ferramentas devolveram ao modelo e o estado que ficou no a2afs.
// No fim, ./parar. Nenhum teste chama um modelo de verdade nem sai da
// máquina.
//
// usage: npm test	(antes: cd src && mk install; cd testes/pi && npm install)

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, before, beforeEach, test } from "node:test";
import { promisify } from "node:util";
import { PLAN9, cmnt, depois, gmnt, logs, mnt, requisitos, rodarPi, subir } from "./apoio.mjs";
import { tabelas } from "./cenarios.mjs";

before(requisitos);
beforeEach(subir);
afterEach(depois);

const limite = { timeout: 120_000 };

// os passos de uma ferramenta: o path termina com o sufixo, ou o comando casa com a expressão
function passos(r, ferramenta, alvo) {
	return r.passos.filter((p) => {
		const s = p.args.path ?? p.args.command ?? "";
		return p.ferramenta === ferramenta && (alvo instanceof RegExp ? alvo.test(s) : s.endsWith(alvo));
	});
}

function passo(r, ferramenta, alvo) {
	const ps = passos(r, ferramenta, alvo);
	assert.equal(ps.length, 1, `esperava um ${ferramenta} em ${alvo}, achei ${ps.length}`);
	return ps[0];
}

const textos = (ps) => ps.map((p) => p.texto);

// as ferramentas que falharam, como "ferramenta alvo"
const falhas = (r) => r.passos.filter((p) => p.erro).map((p) => `${p.ferramenta} ${p.args.path ?? p.args.command}`);

// os números das tarefas que o roteiro leu do clone
const clones = (r) => textos(passos(r, "bash", /\/tasks\/clone$/)).map((s) => s.trim());

// o pi rodou o roteiro até a última fala, sem erro do modelo
function terminou(r) {
	assert.equal(r.estourou, false, `o pi passou do prazo\n${r.stderr}`);
	assert.equal(r.codigo, 0, `o pi saiu com ${r.codigo}\n${r.stderr}`);
	assert.deepEqual(r.erros, []);
}

test("descoberta: o AgentCard e as skills são arquivos", limite, async () => {
	const r = await rodarPi("descoberta");
	terminou(r);
	assert.deepEqual(falhas(r), []);
	assert.equal(passo(r, "ls", mnt).texto, "card\nevents\nskills/\ntasks/");
	const card = passo(r, "read", "/card").texto;
	assert.match(card, /^name=pesquisador$/m);
	assert.match(card, /^\tstreaming=yes$/m);
	assert.equal(passo(r, "ls", "/skills").texto, "analise_codigo/");
	assert.deepEqual(passo(r, "ls", "/skills/analise_codigo").texto.split("\n").sort(), ["description", "examples", "inputmodes", "name", "outputmodes", "tags"]);
	assert.equal(passo(r, "read", "/examples").texto, "Analise /usr/local/plan9/src/cmd/cat.c\n");
	assert.equal(r.fala, "É o pesquisador. A skill analise_codigo: Lê um arquivo C e produz um relatório em Markdown e uma listagem CSV das funções; um arquivo por tarefa. Exemplo: Analise /usr/local/plan9/src/cmd/cat.c");
});

test("tarefa: clone, pergunta (input-required), resposta e três artefatos; o PNG chega como imagem", limite, async () => {
	const r = await rodarPi("analise");
	terminou(r);
	assert.deepEqual(falhas(r), []);
	const [n] = clones(r);
	const t = `${mnt}/tasks/${n}`;
	assert.deepEqual(textos(passos(r, "read", "/wait")), ["input-required\n", "completed\n"]);
	assert.match(passo(r, "read", "/statusmsg").texto, /^Encontrei \d+ funções em cat\.c \(\d+ linhas\)\. Incluo a listagem completa no relatório\? \(sim\/não\)\n$/);
	assert.equal(passo(r, "ls", "/artifacts").texto, "1/\n2/\n3/");
	assert.deepEqual(textos(passos(r, "read", "/type")), ["text/markdown\n", "text/csv\n", "image/png\n"]);
	const relatorio = passo(r, "read", "/body.md").texto;
	assert.match(relatorio, /^# Análise de cat\.c\n/);
	// a resposta foi sim: o relatório traz a listagem completa
	assert.match(relatorio, /^## Todas as funções$/m);
	assert.match(passo(r, "read", "/body.csv").texto, /^nome,linha,linhas\n(\w+,\d+,\d+\n)+$/);
	// o PNG chega ao modelo como imagem, com os bytes do artefato
	const png = passo(r, "read", "/body.png");
	assert.deepEqual(png.imagens.map((i) => i.tipo), ["image/png"]);
	assert.deepEqual(png.imagens[0].bytes, await readFile(`${t}/artifacts/3/body`));
	// o events de uma tarefa terminal é o log inteiro, até o EOF; o relatório veio em três pedaços
	const events = passo(r, "read", "/events").texto;
	assert.equal(events.match(/^artifact 1 append /gm).length, 3);
	assert.match(events, /\nstate completed\n$/);
	assert.match(await readFile(`${t}/status`, "utf8"), /^state completed$/m);
	assert.equal(r.fala, `A tarefa ${n} terminou completed, com 3 artefatos.`);
});

test("anexo: os bytes do arquivo vão numa parte text/x-csrc, sem Base64", limite, async () => {
	const r = await rodarPi("anexo");
	terminou(r);
	assert.deepEqual(falhas(r), []);
	const [n] = clones(r);
	assert.deepEqual(textos(passos(r, "read", "/wait")), ["input-required\n", "completed\n"]);
	// o agente achou o .c pelo filename da parte
	assert.match(passo(r, "read", "/statusmsg").texto, /^Encontrei \d+ funç(ão|ões) em meu-echo\.c /);
	assert.equal(passo(r, "bash", /mesmos bytes$/).texto, "text/x-csrc\nmeu-echo.c\nmesmos bytes\n");
	// a resposta foi não: o relatório fica sem a listagem completa
	const relatorio = passo(r, "read", "/body.md").texto;
	assert.match(relatorio, /^# Análise de meu-echo\.c\n/);
	assert.doesNotMatch(relatorio, /Todas as funções/);
	assert.equal(r.fala, `A tarefa ${n} terminou completed.`);
});

test("streaming: cancelar no meio do relatório; o agente para no pedaço seguinte", limite, async () => {
	const r = await rodarPi("cancelamento");
	terminou(r);
	const [n] = clones(r);
	const t = `${mnt}/tasks/${n}`;
	assert.equal(passo(r, "bash", /artifacts\/1\/name$/).texto, "relatorio\n");
	assert.deepEqual(textos(passos(r, "read", "/wait")), ["input-required\n", "canceled\n"]);
	// só o segundo cancel falha: pelo FUSE vira um errno, pelo 9P chega a mensagem do a2afs
	assert.deepEqual(falhas(r), [`write ${t}/ctl`, `bash echo cancel | 9p -a "$A2AFS_ADDR" write tasks/${n}/ctl`]);
	const cancels = passos(r, "write", "/ctl").filter((p) => p.args.content === "cancel");
	assert.deepEqual(cancels.map((p) => p.erro), [false, true]);
	assert.match(cancels[1].texto, /^ERANGE\b/);
	assert.match(passo(r, "bash", /write tasks\/\d+\/ctl$/).texto, /^9p: write error: task not cancelable\n/);
	// o log para no primeiro pedaço do relatório
	const events = passo(r, "bash", /\/events$/).texto;
	assert.match(events, /\nartifact 1 new relatorio text\/markdown\nartifact 1 append 0 \d+\nstate canceled\n$/);
	assert.doesNotMatch(events, /^artifact 2 /m);
	// e o agente parou porque o a2afs recusou o pedaço seguinte
	assert.match(await readFile(`${logs}/agente.log`, "utf8"), /task canceled/);
	assert.equal(r.fala, `A tarefa ${n} terminou canceled.`);
});

test("continuação: tarefa terminal não recebe mensagem; outra no mesmo contexto, com ref", limite, async () => {
	const r = await rodarPi("continuacao");
	terminou(r);
	const [a, b] = clones(r);
	assert.deepEqual(textos(passos(r, "read", "/wait")), ["rejected\n", "input-required\n"]);
	assert.equal(passo(r, "read", "/history/2/1/body").texto, "Não encontrei nenhum arquivo .c: anexe um ou cite o caminho completo.\n");
	// só o send na tarefa recusada falha
	assert.deepEqual(falhas(r), [`write ${mnt}/tasks/${a}/ctl`]);
	const contexto = passo(r, "read", `/tasks/${a}/context`).texto;
	const id = passo(r, "read", `/tasks/${a}/id`).texto;
	assert.match(contexto, /^[0-9a-f-]{36}\n$/);
	assert.equal(passo(r, "bash", /history\/1\/ref$/).texto, contexto + id);
	assert.equal(r.fala, `A tarefa ${a} terminou rejected; a ${b} continua no mesmo contexto e está input-required.`);
});

test("pontuação: o caminho citado com ponto final, entre crases ou entre parênteses", limite, async () => {
	const r = await rodarPi("pontuacao");
	terminou(r);
	assert.deepEqual(falhas(r), []);
	// o agente achou os três arquivos e perguntou, em vez de recusar
	assert.deepEqual(textos(passos(r, "read", "/wait")), ["input-required\n", "input-required\n", "input-required\n"]);
	const perguntas = textos(passos(r, "read", "/statusmsg"));
	assert.equal(perguntas.length, 3);
	["cat", "echo", "exec"].forEach((nome, i) => assert.match(perguntas[i], new RegExp(`^Encontrei \\d+ funç(ão|ões) em ${nome}\\.c \\(`)));
	assert.equal(r.fala.split("\n").filter((s) => / input-required: Encontrei /.test(s)).length, 3);
});

test("a2a/marshal e a2a/show pelo bash do Pi, como o upas/marshal e o Mail", limite, async () => {
	const r = await rodarPi("marshal");
	terminou(r);
	assert.deepEqual(falhas(r), []);
	const enviados = textos(passos(r, "bash", /a2a\/marshal$/));
	assert.equal(enviados.length, 2);
	assert.match(enviados[0], /^\/n\/agents\/pesquisador\/tasks\/\d+\n$/);
	// a resposta vai na mesma tarefa
	assert.equal(enviados[1], enviados[0]);
	const d = enviados[0].trim();
	assert.deepEqual(textos(passos(r, "bash", /\/wait$/)), ["input-required\n", "completed\n"]);
	const [pergunta, conversa] = textos(passos(r, "bash", /a2a\/show /));
	assert.match(pergunta, /^State: input-required\t/m);
	assert.match(pergunta, /^2\/ agent\nEncontrei \d+ funções em cat\.c /m);
	assert.ok(pergunta.includes(`(o agente espera uma resposta: a2a/marshal com Task: ${d.split("/").at(-1)})`));
	assert.match(conversa, /^State: completed\t/m);
	assert.match(conversa, /^3\/ user\nnão$/m);
	for (const linha of ["===> 1/ relatorio (text/markdown) [artifact]", "===> 2/ funcoes (text/csv) [artifact]", "===> 3/ tamanhos (image/png) [artifact]"])
		assert.ok(conversa.includes(`\n${linha}\n\tcp ${d}/artifacts/`), linha);
	// a linha cp do gráfico, executada
	assert.equal(passo(r, "bash", /echo copiado$/).texto, "copiado\n");
});

test("prazo: uma leitura presa em events sai no prazo pelo 9p; pelo mount, só se o 9pfuse transformar FUSE_INTERRUPT em Tflush", limite, async (t) => {
	// o bash do Pi desiste do cat do mount em 2 s. O 9pfuse do plan9port
	// ignora FUSE_INTERRUPT e o cat fica preso: aos 5 s o teste cancela a
	// tarefa para soltá-lo. Um 9pfuse que mande Tflush (veja o README) solta
	// o cat no prazo, e o roteiro acompanha a tarefa pelo mount até o fim.
	let n;
	let idCat;
	let fimCat;
	let cancel;
	const r = await rodarPi("prazo", {
		aoEvento(e) {
			if (e.type === "tool_execution_end" && e.toolCallId === idCat)
				fimCat = Date.now();
			const m = e.type === "tool_execution_start" && /^cat .*\/tasks\/(\d+)\/events$/.exec(e.args?.command ?? "");
			if (!m || idCat !== undefined)
				return;
			n = m[1];
			idCat = e.toolCallId;
			// resolve com true se o cat ainda estava preso aos 5 s; aí cancela a tarefa para soltá-lo
			cancel = new Promise((ok) => setTimeout(ok, 5000)).then(async () => {
				if (fimCat !== undefined)
					return false;
				await writeFile(`${mnt}/tasks/${n}/ctl`, "cancel");
				return true;
			});
			cancel.catch(() => {});
		},
	});
	terminou(r);
	assert.ok(cancel !== undefined, "o roteiro não chegou ao cat do events");
	const preso = await cancel;
	// pelo 9p: o timeout mata o 9p aos 2 s, ele manda Tflush e devolve o log até ali
	const nove = passo(r, "bash", /timeout 2 9p /);
	assert.equal(nove.erro, false);
	assert.match(nove.texto, /\nstate input-required\nsaída 124\n$/);
	assert.ok(nove.ms >= 1900 && nove.ms < 4000, `o 9p read levou ${nove.ms} ms`);
	// pelo mount: o bash do Pi desiste aos 2 s, e esse cat é a única falha
	const [mount, ...seguintes] = passos(r, "bash", /^cat .*\/events$/);
	assert.equal(mount.erro, true);
	assert.match(mount.texto, /Command timed out after 2 seconds$/);
	assert.deepEqual(falhas(r), [`bash cat ${mnt}/tasks/${n}/events`]);
	const status = await readFile(`${mnt}/tasks/${n}/status`, "utf8");
	if (preso) {
		t.diagnostic("este 9pfuse ignora FUSE_INTERRUPT: o cat do mount só saiu com o cancel");
		assert.ok(mount.ms >= 4900, `o cat do mount devia sair só com o cancel, aos 5 s; saiu aos ${mount.ms} ms`);
		assert.deepEqual(textos(passos(r, "read", "/wait")), ["input-required\n", "canceled\n"]);
		assert.deepEqual(seguintes, []);
		assert.match(status, /^state canceled$/m);
		assert.equal(r.fala, `A tarefa ${n} terminou canceled.`);
		return;
	}
	t.diagnostic("este 9pfuse transforma FUSE_INTERRUPT em Tflush: o cat do mount saiu no prazo");
	assert.ok(mount.ms >= 1900 && mount.ms < 4000, `o cat do mount devia sair no prazo de 2 s; saiu aos ${mount.ms} ms`);
	// a interrupção soltou só a leitura: a tarefa seguiu esperando a resposta
	assert.deepEqual(textos(passos(r, "read", "/wait")), ["input-required\n", "input-required\n"]);
	// e o events pelo mount foi do começo do log até o EOF no estado terminal
	assert.equal(seguintes.length, 1);
	assert.equal(seguintes[0].texto.match(/^artifact 1 append /gm).length, 3);
	assert.match(seguintes[0].texto, /^state input-required$/m);
	assert.match(seguintes[0].texto, /\nstate completed\n$/);
	assert.match(status, /^state completed$/m);
	assert.equal(r.fala, `Acompanhei a tarefa ${n} até o fim.`);
});

// O coordenador encaminha ao pesquisador. O protótipo acaba de subir,
// então a tarefa de lá é a primeira do pesquisador (e a segunda, na
// continuação); o roteiro só fala com o coordenador, e quem olha lá é o
// teste.
const la = (k) => `${mnt}/tasks/${k}`;
const ler = (arquivo) => readFile(arquivo, "utf8");

// um arquivo da visão do agente, pelo serviço a2afs.agent que o rodar
// posta no namespace do pesquisador
async function doAgente(caminho) {
	const env = { ...process.env, PLAN9, NAMESPACE: "/tmp/ns.agente" };
	return (await promisify(execFile)(join(PLAN9, "bin/9p"), ["read", `a2afs.agent/${caminho}`], { env })).stdout;
}

// espera o arquivo casar com a expressão, por até 5 s
async function ate(arquivo, expressao) {
	for (let i = 0; i < 50 && !expressao.test(await readFile(arquivo, "utf8")); i++)
		await new Promise((ok) => setTimeout(ok, 100));
	assert.match(await readFile(arquivo, "utf8"), expressao);
}

test("encaminhamento: o coordenador repassa o anexo ao pesquisador e devolve a pergunta e os artefatos, pedaço por pedaço", limite, async () => {
	const r = await rodarPi("encaminhamento");
	terminou(r);
	assert.deepEqual(falhas(r), []);
	assert.equal(passo(r, "ls", "/n/agents").texto, "coordenador/\ngraficos/\npesquisador/");
	assert.match(passo(r, "read", `${cmnt}/card`).texto, /^name=coordenador$/m);
	const [n] = clones(r);
	const aqui = `${cmnt}/tasks/${n}`;
	assert.deepEqual(textos(passos(r, "read", "/wait")), ["input-required\n", "completed\n"]);
	// a pergunta é a do pesquisador, com o mesmo texto: a fala 2 de lá (o
	// statusmsg de lá ficou vazio quando a resposta chegou)
	const pergunta = passo(r, "read", "/statusmsg").texto;
	assert.match(pergunta, /^Encontrei \d+ funç(ão|ões) em meu-echo\.c /);
	assert.equal(pergunta, await readFile(`${la(1)}/history/2/1/body`, "utf8"));
	// as partes chegaram lá como saíram daqui: o texto, o anexo com o tipo,
	// o nome e os mesmos bytes, e depois a resposta
	assert.equal(await readFile(`${la(1)}/history/1/1/body`, "utf8"), "Analise o anexo, por favor.\n");
	assert.equal(await readFile(`${la(1)}/history/1/2/type`, "utf8"), "text/x-csrc\n");
	assert.equal(await readFile(`${la(1)}/history/1/2/filename`, "utf8"), "meu-echo.c\n");
	assert.deepEqual(await readFile(`${la(1)}/history/1/2/body`), await readFile("/usr/local/plan9/src/cmd/echo.c"));
	assert.equal(await readFile(`${la(1)}/history/3/1/body`, "utf8"), "sim");
	// os artefatos daqui são os de lá: o mesmo nome, o mesmo tipo e os mesmos bytes
	assert.equal(passo(r, "ls", "/artifacts").texto, "1/\n2/\n3/");
	for (const k of [1, 2, 3])
		for (const f of ["name", "type", "body"])
			assert.deepEqual(await readFile(`${aqui}/artifacts/${k}/${f}`), await readFile(`${la(1)}/artifacts/${k}/${f}`), `artifacts/${k}/${f}`);
	const png = passo(r, "read", "/body.png");
	assert.deepEqual(png.imagens.map((i) => i.tipo), ["image/png"]);
	assert.deepEqual(png.imagens[0].bytes, await readFile(`${la(1)}/artifacts/3/body`));
	// o events daqui repete o de lá, linha por linha: os três pedaços do
	// relatório chegaram como saíram de lá
	const events = passo(r, "read", "/events").texto;
	assert.equal(events, await readFile(`${la(1)}/events`, "utf8"));
	assert.equal(events.match(/^artifact 1 append /gm).length, 3);
	assert.equal(r.fala, `A tarefa ${n} do coordenador terminou completed, com 3 artefatos.`);
});

test("encaminhamento: um cancel no coordenador cancela a tarefa de lá, e o pesquisador para no pedaço seguinte", limite, async () => {
	const r = await rodarPi("cancelamento_encaminhado");
	terminou(r);
	assert.deepEqual(falhas(r), []);
	const [n] = clones(r);
	assert.equal(passo(r, "bash", /artifacts\/1\/name$/).texto, "relatorio\n");
	assert.deepEqual(textos(passos(r, "read", "/wait")), ["input-required\n", "canceled\n"]);
	// o coordenador repassa o cancel, e o pesquisador para quando o a2afs recusa o pedaço seguinte
	await ate(`${la(1)}/status`, /^state canceled$/m);
	await ate(`${logs}/agente.log`, /task canceled/);
	assert.match(await readFile(`${logs}/coordenador.log`, "utf8"), /cancelada aqui, cancelo a 1 de lá/);
	const events = await readFile(`${la(1)}/events`, "utf8");
	assert.ok(events.match(/^artifact 1 append /gm).length < 3, events);
	assert.doesNotMatch(events, /^artifact 2 /m);
	assert.match(events, /\nstate canceled\n$/);
	// o que chegou aqui é o começo do relatório de lá
	const daqui = await readFile(`${cmnt}/tasks/${n}/artifacts/1/body`);
	const dela = await readFile(`${la(1)}/artifacts/1/body`);
	assert.ok(daqui.length > 0 && dela.subarray(0, daqui.length).equals(daqui), `${daqui.length} bytes aqui, ${dela.length} lá`);
	assert.equal(r.fala, `A tarefa ${n} do coordenador terminou canceled.`);
});

test("encaminhamento: a recusa de lá vira a daqui, e a continuação vai para o mesmo contexto lá, com o ref traduzido", limite, async () => {
	const r = await rodarPi("continuacao_encaminhada");
	terminou(r);
	assert.deepEqual(falhas(r), []);
	const [a, b] = clones(r);
	const [ta, tb] = [a, b].map((k) => `${cmnt}/tasks/${k}`);
	assert.deepEqual(textos(passos(r, "read", "/wait")), ["rejected\n", "input-required\n"]);
	// a fala da recusa é a do pesquisador
	const recusa = passo(r, "read", "/history/2/1/body").texto;
	assert.equal(recusa, "Não encontrei nenhum arquivo .c: anexe um ou cite o caminho completo.\n");
	assert.equal(recusa, await readFile(`${la(1)}/history/2/1/body`, "utf8"));
	assert.match(await readFile(`${la(1)}/status`, "utf8"), /^state rejected$/m);
	assert.match(await readFile(`${la(2)}/status`, "utf8"), /^state input-required$/m);
	// cada a2afs tem os seus ids: o coordenador traduz o context e o ref para os de lá
	assert.equal(await ler(`${tb}/context`), await ler(`${ta}/context`));
	assert.equal(await ler(`${la(2)}/context`), await ler(`${la(1)}/context`));
	assert.notEqual(await ler(`${la(1)}/context`), await ler(`${ta}/context`));
	assert.equal(await ler(`${tb}/history/1/ref`), await ler(`${ta}/id`));
	assert.equal(await ler(`${la(2)}/history/1/ref`), await ler(`${la(1)}/id`));
	// o pedido com acento chega inteiro ao agente: o in de lá é o texto, byte a
	// byte (o a2afs lia além do fim do corpo, porque a precisão do %.*s conta runas)
	assert.equal(await doAgente("tasks/2/in"), "Então analise /usr/local/plan9/src/cmd/echo.c");
	assert.equal(r.fala, `A tarefa ${a} do coordenador terminou rejected; a ${b} continua no mesmo contexto e está input-required.`);
});

// A divisão: o coordenador manda o .c ao pesquisador e o CSV ao graficos.
// Como no encaminhamento, o protótipo acaba de subir, então a tarefa de
// cada agente lá é a 1: g(k) é a do graficos, como la(k) é a do pesquisador.
const g = (k) => `${gmnt}/tasks/${k}`;
const numeros = (nomes) => nomes.filter((s) => /^\d+$/.test(s)).sort((a, b) => a - b);

// as partes da mensagem k de uma tarefa: tipo, nome do arquivo e texto
async function partes(tarefa, k) {
	const d = `${tarefa}/history/${k}`;
	return Promise.all(numeros(await readdir(d)).map(async (p) => [
		(await ler(`${d}/${p}/type`)).trim(), (await ler(`${d}/${p}/filename`)).trim(), await ler(`${d}/${p}/body`),
	]));
}

// a primeira parte de cada mensagem de uma tarefa, em ordem
async function falas(tarefa) {
	return Promise.all(numeros(await readdir(`${tarefa}/history`)).map((k) => ler(`${tarefa}/history/${k}/1/body`)));
}

const pedido = "Analise o código e desenhe o gráfico.\n";
const prontoP = "Pronto: o relatório, as funções em CSV e o gráfico de tamanhos estão em artifacts/.\n";

test("divisão: o .c vai ao pesquisador e o CSV ao graficos, ao mesmo tempo; o gráfico chega com a pergunta do pesquisador aberta", limite, async () => {
	const r = await rodarPi("divisao");
	terminou(r);
	assert.deepEqual(falhas(r), []);
	assert.equal(passo(r, "read", "/inputmodes").texto, "text/plain text/x-csrc text/csv\n");
	const [n] = clones(r);
	const aqui = `${cmnt}/tasks/${n}`;
	assert.deepEqual(textos(passos(r, "read", "/wait")), ["input-required\n", "completed\n"]);
	// cada agente recebeu o texto e só o anexo dele, com os mesmos bytes
	const fonte = await ler("/usr/local/plan9/src/cmd/echo.c");
	assert.deepEqual(await partes(la(1), 1), [["text/plain", "", pedido], ["text/x-csrc", "meu-echo.c", fonte]]);
	assert.deepEqual(await partes(g(1), 1), [["text/plain", "", pedido], ["text/csv", "tamanhos.csv", tabelas.uma]]);
	// a pergunta é a do pesquisador, com o nome dele na frente
	assert.equal(passo(r, "read", "/statusmsg").texto, `pesquisador: ${await ler(`${la(1)}/history/2/1/body`)}`);
	// o gráfico terminou com a pergunta do pesquisador ainda aberta, e ela
	// voltou a ser a última fala, depois da fala do graficos
	const ultima = passo(r, "bash", /cat status history/).texto;
	assert.match(ultima, /^state input-required$/m);
	assert.ok(ultima.endsWith(`\npesquisador: ${await ler(`${la(1)}/history/2/1/body`)}`), ultima);
	assert.equal(await ler(`${g(1)}/history/2/1/body`), "Pronto: o gráfico de linhas da tabela tamanhos.csv, com 3 barras, está em artifacts/.\n");
	// os artefatos daqui são os de lá, o do graficos primeiro: o nome com o
	// do agente na frente, o mesmo tipo, o mesmo id e os mesmos bytes
	assert.equal(passo(r, "ls", "/artifacts").texto, "1/\n2/\n3/\n4/");
	const origem = [["graficos", g(1), 1], ["pesquisador", la(1), 1], ["pesquisador", la(1), 2], ["pesquisador", la(1), 3]];
	for (const [i, [agente, tarefa, j]] of origem.entries()) {
		const [daqui, dela] = [`${aqui}/artifacts/${i + 1}`, `${tarefa}/artifacts/${j}`];
		assert.equal(await ler(`${daqui}/name`), `${agente}-${await ler(`${dela}/name`)}`);
		for (const f of ["type", "id", "body"])
			assert.deepEqual(await readFile(`${daqui}/${f}`), await readFile(`${dela}/${f}`), `artifacts/${i + 1}/${f}`);
	}
	// no events daqui, o gráfico inteiro chegou antes da resposta ao pesquisador
	const events = passo(r, "read", "/events").texto;
	const linhas = events.split("\n");
	assert.ok(linhas.indexOf("artifact 1 last") < linhas.findLastIndex((l) => /^message \d+ user$/.test(l)), events);
	assert.equal(events.match(/^artifact 1 append /gm).length, 3);
	assert.match(events, /\nstate completed\n$/);
	assert.equal(r.fala, `A tarefa ${n} do coordenador terminou completed, com 4 artefatos.`);
});

test("divisão: com duas perguntas abertas, a resposta vai ao agente cujo nome a começa; sem o nome, o coordenador pergunta de novo", limite, async () => {
	const r = await rodarPi("duas_perguntas");
	terminou(r);
	assert.deepEqual(falhas(r), []);
	const [n] = clones(r);
	assert.deepEqual(textos(passos(r, "read", "/wait")), ["input-required\n", "input-required\n", "input-required\n", "completed\n"]);
	const perguntaP = await ler(`${la(1)}/history/2/1/body`);
	const perguntaG = "A tabela medidas.csv tem 2 colunas numéricas: linhas, funcoes. Qual eu desenho?\n";
	const abertas = `pesquisador: ${perguntaP}graficos: ${perguntaG}`;
	// as duas perguntas, uma por linha, na ordem dos agentes; a resposta sem
	// o nome não vai a ninguém e volta a mesma lista, com uma dica antes
	assert.equal(passo(r, "bash", /cat \S+\/statusmsg$/).texto, abertas);
	const [semDono, depois] = textos(passos(r, "read", "/statusmsg"));
	assert.equal(semDono, `Há 2 perguntas abertas: comece a resposta pelo nome do agente.\n${abertas}`);
	// com a resposta ao graficos, só a do pesquisador fica aberta
	assert.equal(depois, `pesquisador: ${perguntaP}`);
	// o graficos recebeu "funcoes", sem o nome dele, e o pesquisador só o "sim"
	assert.deepEqual(await falas(g(1)), [pedido, perguntaG, "funcoes\n", "Pronto: o gráfico de funcoes da tabela medidas.csv, com 3 barras, está em artifacts/.\n"]);
	assert.deepEqual(await falas(la(1)), [pedido, perguntaP, "sim", prontoP]);
	assert.equal(r.fala, `A tarefa ${n} do coordenador terminou completed, com 4 artefatos.`);
});

test("divisão: um tipo que nenhum agente aceita recusa a tarefa aqui; se um agente recusa a parte dele, a tarefa termina failed", limite, async () => {
	const r = await rodarPi("divisao_recusas");
	terminou(r);
	assert.deepEqual(falhas(r), []);
	const [a, b] = clones(r);
	assert.deepEqual(textos(passos(r, "read", "/wait")), ["rejected\n", "input-required\n", "failed\n"]);
	assert.equal(passo(r, "read", "/history/2/1/body").texto, "Nenhum agente aceita application/pdf: não encaminhei a tarefa.\n");
	// o PDF não abriu tarefa em nenhum agente: a única de cada um é a da tarefa b
	for (const m of [mnt, gmnt])
		assert.deepEqual(numeros(await readdir(`${m}/tasks`)), ["1"]);
	assert.match(await ler(`${g(1)}/status`), /^state rejected$/m);
	assert.match(await ler(`${la(1)}/status`), /^state completed$/m);
	// as falas de lá chegam com o nome do agente: a recusa e o resultado
	const conversa = passo(r, "bash", /for k in/).texto;
	assert.match(conversa, /^graficos: A tabela tipos\.csv não tem nenhuma coluna numérica para desenhar\.$/m);
	assert.ok(conversa.includes(`pesquisador: ${prontoP}`), conversa);
	assert.equal(r.fala, `A tarefa ${a} do coordenador terminou rejected; a ${b}, failed.`);
});

test("divisão: um cancel na tarefa dividida cancela as duas de lá, e o graficos para no pedaço seguinte", limite, async () => {
	const r = await rodarPi("cancelamento_dividido");
	terminou(r);
	assert.deepEqual(falhas(r), []);
	const [n] = clones(r);
	assert.equal(passo(r, "bash", /artifacts\/1\/name$/).texto, "graficos-grafico\n");
	assert.deepEqual(textos(passos(r, "read", "/wait")), ["canceled\n"]);
	for (const tarefa of [la(1), g(1)])
		await ate(`${tarefa}/status`, /^state canceled$/m);
	const log = await ler(`${logs}/coordenador.log`);
	assert.match(log, /cancelada aqui, cancelo a 1 de lá \(pesquisador\)/);
	assert.match(log, /cancelada aqui, cancelo a 1 de lá \(graficos\)/);
	const events = await ler(`${g(1)}/events`);
	assert.ok(events.match(/^artifact 1 append /gm).length < 3, events);
	assert.match(events, /\nstate canceled\n$/);
	// o que chegou aqui é o começo do gráfico de lá
	const daqui = await readFile(`${cmnt}/tasks/${n}/artifacts/1/body`);
	const dela = await readFile(`${g(1)}/artifacts/1/body`);
	assert.ok(daqui.length > 0 && dela.subarray(0, daqui.length).equals(daqui), `${daqui.length} bytes aqui, ${dela.length} lá`);
	assert.equal(r.fala, `A tarefa ${n} do coordenador terminou canceled.`);
});

test("recusa: o agente trabalha com um arquivo por tarefa; com dois, ou com um caminho que não existe, recusa e diz por quê, também pelo coordenador", limite, async () => {
	const r = await rodarPi("recusas");
	terminou(r);
	assert.deepEqual(falhas(r), []);
	assert.deepEqual(textos(passos(r, "read", "/wait")), Array(5).fill("rejected\n"));
	const dois = "Recebi 2 arquivos .c (cat.c, meu-echo.c), e analiso um por tarefa: mande cada um numa tarefa.";
	assert.deepEqual(textos(passos(r, "read", "/history/2/1/body")).map((s) => s.trim()), [
		dois,
		"O pedido cita 2 arquivos .c (/usr/local/plan9/src/cmd/cat.c, /usr/local/plan9/src/cmd/echo.c), e analiso um por tarefa: mande cada um numa tarefa.",
		"Não encontrei /usr/local/plan9/src/cmd/naoexiste.c aqui: anexe o arquivo à mensagem.",
		"Recebi 2 tabelas CSV (a.csv, b.csv), e desenho uma por tarefa: mande cada uma numa tarefa.",
		dois,
	]);
	// pelo coordenador, os dois .c foram juntos à quarta tarefa do
	// pesquisador, e a recusa de lá chegou sem o nome dele; o graficos
	// só recebeu a tarefa que lhe foi mandada direto
	assert.match(await ler(`${la(4)}/status`), /^state rejected$/m);
	assert.deepEqual(numeros(await readdir(`${gmnt}/tasks`)), ["1"]);
	assert.equal(r.fala.split("\n").length, 5);
});

test("pergunta de novo: a resposta que não é sim nem não, ou que cita duas colunas, volta como pergunta, e o agente não escolhe por quem pediu", limite, async () => {
	const r = await rodarPi("respostas_vagas");
	terminou(r);
	assert.deepEqual(falhas(r), []);
	assert.deepEqual(textos(passos(r, "read", "/wait")), [
		"input-required\n", "input-required\n", "completed\n",
		"input-required\n", "input-required\n", "completed\n",
	]);
	assert.deepEqual(textos(passos(r, "read", "/statusmsg")).map((s) => s.trim()).slice(1), [
		"Não entendi a resposta. Incluo a listagem completa no relatório? Responda sim ou não.",
		"A tabela medidas.csv tem 2 colunas numéricas: linhas, funcoes. Qual eu desenho?",
		"A resposta cita mais de uma coluna. Responda com uma só destas: linhas, funcoes.",
	]);
	// "não" valeu como não: o relatório não tem a listagem completa
	assert.doesNotMatch(await ler(`${la(1)}/artifacts/1/body`), /## Todas as funções/);
	assert.match(await ler(`${g(1)}/history/6/1/body`), /^Pronto: o gráfico de funcoes da tabela medidas\.csv, com 3 barras, está em artifacts\/\.$/m);
	assert.match(r.fala, /^pesquisador 1 completed; graficos 1 completed$/m);
});
