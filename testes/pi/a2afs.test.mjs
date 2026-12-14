// a2afs.test.mjs — testes de ponta a ponta do a2afs no Pi.
//
// Cada teste sobe as duas pontas com ./rodar, roda o pi de verdade
// (pi --mode json) com o modelo trocado por um roteiro (roteiro.mjs e
// cenarios.mjs) e só as ferramentas read, write, ls e bash, e confere o
// que as ferramentas devolveram ao modelo e o estado que ficou no a2afs.
// No fim, ./parar. Nenhum teste chama um modelo de verdade nem sai da
// máquina.
//
// usage: npm test	(antes: cd src && mk install; cd testes/pi && npm install)

import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { afterEach, before, beforeEach, test } from "node:test";
import { depois, logs, mnt, requisitos, rodarPi, subir } from "./apoio.mjs";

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
	assert.deepEqual(passo(r, "ls", "/skills/analise_codigo").texto.split("\n").sort(), ["description", "examples", "name", "tags"]);
	assert.equal(passo(r, "read", "/examples").texto, "Analise /usr/local/plan9/src/cmd/cat.c\n");
	assert.equal(r.fala, "É o pesquisador. A skill analise_codigo: Lê um arquivo C e produz um relatório em Markdown e uma listagem CSV das funções. Exemplo: Analise /usr/local/plan9/src/cmd/cat.c");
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
