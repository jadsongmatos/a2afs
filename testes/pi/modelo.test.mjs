// modelo.test.mjs — os testes do a2afs com um modelo de verdade no lugar
// do roteiro. O modelo aprende o a2afs só pela skill de
// cliente/skills/a2afs e fala com o agente pelas mesmas ferramentas:
// read, write, ls e bash. Um modelo de verdade não repete os mesmos
// passos, então os testes conferem o resultado no próprio a2afs: as
// tarefas, os estados, as mensagens e os artefatos. Os passos que o
// modelo deu aparecem no relatório do teste.
//
//	A2A_MODELO=<provedor>/<modelo> npm run test:modelo
//
// A chave vai na variável do provedor, como NVIDIA_API_KEY. A2A_PRAZO
// muda o prazo de cada pedido, em segundos (padrão 300).

import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, before, beforeEach, test } from "node:test";
import { cmnt, depois, gmnt, mnt, requisitos, rodarPi, subir } from "./apoio.mjs";
import { tabelas } from "./cenarios.mjs";

const modelo = process.env.A2A_MODELO;
const prazo = Number(process.env.A2A_PRAZO || 300) * 1000;
const opcoes = {
	skip: modelo ? false : "defina A2A_MODELO=<provedor>/<modelo> e a chave do provedor",
	timeout: prazo + 60_000,
};

if (modelo) {
	before(requisitos);
	beforeEach(subir);
	afterEach(depois);
}

// o a2afs montado em base, depois do pi: cada tarefa com o estado, o
// contexto, as mensagens e os artefatos
async function tarefas(base = mnt) {
	const ler = (...p) => readFile(join(base, ...p));
	const linha = async (...p) => (await ler(...p)).toString("utf8").trim();
	const numerados = async (...p) =>
		(await readdir(join(base, ...p))).filter((n) => /^\d+$/.test(n)).sort((a, b) => a - b);
	const lista = [];
	for (const n of await numerados("tasks")) {
		const t = {
			n,
			estado: (await linha("tasks", n, "status")).match(/^state (\S+)/)?.[1],
			context: await linha("tasks", n, "context"),
			mensagens: [],
			artefatos: [],
		};
		for (const k of await numerados("tasks", n, "history")) {
			const m = { role: await linha("tasks", n, "history", k, "role"), partes: [] };
			for (const p of await numerados("tasks", n, "history", k))
				m.partes.push({
					type: await linha("tasks", n, "history", k, p, "type"),
					filename: await linha("tasks", n, "history", k, p, "filename"),
					body: await ler("tasks", n, "history", k, p, "body"),
				});
			t.mensagens.push(m);
		}
		for (const k of await numerados("tasks", n, "artifacts"))
			t.artefatos.push({
				name: await linha("tasks", n, "artifacts", k, "name"),
				body: (await ler("tasks", n, "artifacts", k, "body")).toString("utf8"),
			});
		lista.push(t);
	}
	return lista;
}

const texto = (m) => m.partes.filter((p) => p.type === "text/plain").map((p) => p.body.toString("utf8")).join("\n");
const doUsuario = (t) => t.mensagens.filter((m) => m.role === "user");
const situacao = (ts) => ts.map((t) => `${t.n}: ${t.estado}`).join(", ") || "nenhuma tarefa";

function resumo(p) {
	const a = p.args;
	let s = p.ferramenta === "bash" ? a.command : `${a.path ?? ""}${a.content === undefined ? "" : ` ← ${JSON.stringify(a.content)}`}`;
	s = String(s).replace(/\s+/g, " ");
	if (s.length > 160)
		s = `${s.slice(0, 157)}...`;
	return `${p.ferramenta} ${s}${p.erro ? "  [erro]" : ""}`;
}

// roda o pedido, registra os passos no relatório do teste e confere que
// o pi terminou com uma resposta
async function rodar(t, nome, pedido) {
	const r = await rodarPi(nome, { modelo, pedido, prazo });
	t.diagnostic(`${modelo}: ${r.passos.length} passos em ${Math.round(r.ms / 1000)} s, ${r.uso.entrada} tokens de entrada e ${r.uso.saida} de saída`);
	if (r.repetidas.length > 0)
		t.diagnostic(`o provedor falhou ${r.repetidas.length} vezes e o Pi repetiu a chamada; a primeira: ${r.repetidas[0].slice(0, 120)}`);
	for (const [i, p] of r.passos.entries())
		t.diagnostic(`${i + 1}. ${resumo(p)}`);
	t.diagnostic(`resposta: ${(r.fala ?? "").replace(/\s+/g, " ").slice(0, 400)}`);
	assert.equal(r.estourou, false, `o pi passou do prazo de ${prazo / 1000} s`);
	assert.deepEqual(r.erros, []);
	assert.equal(r.codigo, 0, r.stderr);
	assert.ok(r.fala, "o modelo terminou sem resposta");
	return r;
}

test("descoberta: o modelo lê o card e as skills sem criar tarefas", opcoes, async (t) => {
	const r = await rodar(t, "descoberta",
		"Quem é o agente em /n/agents/pesquisador e o que ele sabe fazer? Responda em uma ou duas frases e cite o id de cada habilidade dele.");
	assert.match(r.fala, /pesquisador/i);
	assert.match(r.fala, /analise_codigo/);
	// ler tasks/clone cria uma tarefa
	assert.deepEqual(await tarefas(), []);
});

test("tarefa: o modelo pede a análise, responde à pergunta e lê os artefatos", opcoes, async (t) => {
	const r = await rodar(t, "tarefa",
		"Peça ao agente em /n/agents/pesquisador uma análise de /usr/local/plan9/src/cmd/cat.c. Se ele perguntar alguma coisa, responda que sim. Quando terminar, diga quantas funções ele encontrou e o nome de cada artefato.");
	const ts = await tarefas();
	const feitas = ts.filter((x) => x.estado === "completed");
	assert.equal(feitas.length, 1, situacao(ts));
	const [x] = feitas;
	const usuario = doUsuario(x).map(texto);
	assert.match(usuario[0], /cat\.c/);
	assert.equal(usuario.length, 2, "o pedido e a resposta à pergunta");
	assert.match(usuario[1], /\bsim\b/i);
	assert.deepEqual(x.artefatos.map((a) => a.name), ["relatorio", "funcoes", "tamanhos"]);
	assert.match(x.artefatos[0].body, /## Todas as funções/);
	const funcoes = x.artefatos[1].body.trim().split("\n").length - 1;
	assert.match(r.fala, new RegExp(`\\b${funcoes}\\b`), `o agente encontrou ${funcoes} funções`);
});

test("anexo: o modelo manda os bytes do arquivo e recusa a listagem", opcoes, async (t) => {
	const fonte = await readFile("/usr/local/plan9/src/cmd/echo.c");
	await rodar(t, "anexo",
		"Mande ao agente em /n/agents/pesquisador o arquivo /usr/local/plan9/src/cmd/echo.c como anexo, com os bytes do arquivo e não só o caminho, e peça uma análise. Se ele perguntar se deve incluir a listagem completa, responda que não. No fim, resuma o relatório em uma frase.");
	const ts = await tarefas();
	const feitas = ts.filter((x) => x.estado === "completed");
	assert.equal(feitas.length, 1, situacao(ts));
	const [x] = feitas;
	const anexos = doUsuario(x).flatMap((m) => m.partes).filter((p) => p.filename.endsWith(".c"));
	assert.equal(anexos.length, 1, "um anexo .c");
	assert.ok(anexos[0].body.equals(fonte), "o anexo tem os mesmos bytes de echo.c");
	assert.match(texto(doUsuario(x).at(-1)), /\bn[ãa]o\b/i);
	assert.doesNotMatch(x.artefatos[0].body, /## Todas as funções/);
});

test("continuação: depois de uma recusa, o modelo segue no mesmo contexto", opcoes, async (t) => {
	await rodar(t, "continuacao",
		"Pergunte ao agente em /n/agents/pesquisador qual é o sentido da vida. Ele deve recusar. Depois, na mesma conversa, isto é, no mesmo contexto, peça a ele a análise de /usr/local/plan9/src/cmd/echo.c; se ele perguntar alguma coisa, responda que não. No fim, conte o que aconteceu em duas frases.");
	const ts = await tarefas();
	const recusada = ts.find((x) => x.estado === "rejected");
	const feita = ts.find((x) => x.estado === "completed");
	assert.ok(recusada && feita, situacao(ts));
	assert.match(texto(doUsuario(recusada)[0]), /sentido da vida/i);
	assert.equal(feita.context, recusada.context, "a análise segue no contexto da recusa");
});

test("divisão: o modelo manda o .c e o CSV ao coordenador e responde a cada agente", opcoes, async (t) => {
	const csv = join(await mkdtemp(join(tmpdir(), "a2afs-modelo-")), "medidas.csv");
	await writeFile(csv, tabelas.duas);
	const fonte = await readFile("/usr/local/plan9/src/cmd/echo.c");
	const r = await rodar(t, "divisao",
		`Mande ao agente em /n/agents/coordenador uma tarefa só, com dois anexos que levem os bytes dos arquivos, e não só os caminhos: /usr/local/plan9/src/cmd/echo.c e ${csv}. Peça a análise do código e um gráfico de barras da tabela. Se o pesquisador perguntar alguma coisa, responda que não; se o graficos perguntar qual coluna desenhar, responda funcoes. No fim, diga o nome de cada artefato.`);
	const ts = await tarefas(cmnt);
	const feitas = ts.filter((x) => x.estado === "completed");
	assert.equal(feitas.length, 1, situacao(ts));
	const [x] = feitas;
	const partes = doUsuario(x)[0].partes;
	assert.ok(partes.some((p) => p.type === "text/x-csrc" && p.body.equals(fonte)), "o echo.c, com os mesmos bytes");
	assert.ok(partes.some((p) => p.type === "text/csv" && p.body.toString("utf8") === tabelas.duas), "o CSV, com os mesmos bytes");
	// o que cada agente recebeu: o pesquisador, o não; o graficos, a coluna
	const [p] = await tarefas(mnt);
	const [g] = await tarefas(gmnt);
	assert.match(texto(doUsuario(p).at(-1)), /\bn[ãa]o\b/i);
	assert.match(texto(doUsuario(g).at(-1)), /funcoes/);
	assert.match(texto(g.mensagens.at(-1)), /gráfico de funcoes/);
	const nomes = x.artefatos.map((a) => a.name);
	assert.deepEqual([...nomes].sort(), ["graficos-grafico", "pesquisador-funcoes", "pesquisador-relatorio", "pesquisador-tamanhos"]);
	for (const nome of nomes)
		assert.ok(r.fala.includes(nome), `a resposta cita ${nome}`);
});

// Os pedidos abaixo não dizem a que agente mandar: pela skill, o modelo
// manda ao coordenador, e o coordenador escolhe os agentes

test("encaminhamento: sem agente no pedido, o modelo manda ao coordenador, que encaminha a tarefa inteira ao pesquisador", opcoes, async (t) => {
	const r = await rodar(t, "encaminhamento",
		"Peça aos agentes em /n/agents uma análise de /usr/local/plan9/src/cmd/tail.c. Se perguntarem alguma coisa, responda que sim. No fim, diga quantas funções foram encontradas e o nome de cada artefato.");
	const ts = await tarefas(cmnt);
	assert.equal(ts.length, 1, situacao(ts));
	const [x] = ts;
	assert.equal(x.estado, "completed", situacao(ts));
	const usuario = doUsuario(x).map(texto);
	assert.match(usuario[0], /tail\.c/);
	assert.match(usuario.at(-1), /\bsim\b/i);
	// um agente só: os artefatos voltam sem o nome dele, e o graficos
	// não recebeu nada
	assert.deepEqual(x.artefatos.map((a) => a.name).sort(), ["funcoes", "relatorio", "tamanhos"]);
	assert.deepEqual((await tarefas(mnt)).map((p) => p.estado), ["completed"]);
	assert.deepEqual(await tarefas(gmnt), []);
	const funcoes = x.artefatos.find((a) => a.name === "funcoes").body.trim().split("\n").length - 1;
	assert.match(r.fala, new RegExp(`\\b${funcoes}\\b`), `o agente encontrou ${funcoes} funções`);
});

test("mal especificada: o pedido vago é recusado, e o modelo conta o motivo sem tentar de novo", opcoes, async (t) => {
	const r = await rodar(t, "mal_especificada",
		"Repasse aos agentes em /n/agents, sem acrescentar nada, este pedido: \"Melhore o código.\" Depois, diga o que eles responderam.");
	const ts = await tarefas(cmnt);
	assert.equal(ts.length, 1, situacao(ts));
	assert.equal(ts[0].estado, "rejected", situacao(ts));
	assert.match(texto(doUsuario(ts[0])[0]), /melhore o código/i);
	// o coordenador mandou o texto ao pesquisador, o agente padrão, que
	// recusou; ninguém mandou o pedido de novo a outro agente
	assert.deepEqual((await tarefas(mnt)).map((p) => p.estado), ["rejected"]);
	assert.deepEqual(await tarefas(gmnt), []);
	assert.match(r.fala, /\.c\b|arquivo/i);
});

test("tipo recusado: nenhum agente aceita PNG, e o coordenador recusa sem abrir tarefa em outro agente", opcoes, async (t) => {
	const png = join(await mkdtemp(join(tmpdir(), "a2afs-modelo-")), "foto.png");
	await writeFile(png, Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64"));
	const r = await rodar(t, "tipo_recusado",
		`Mande aos agentes em /n/agents a imagem ${png} como anexo do tipo image/png, com os bytes do arquivo, e peça uma descrição dela. No fim, diga o que eles responderam.`);
	const ts = await tarefas(cmnt);
	assert.equal(ts.length, 1, situacao(ts));
	assert.equal(ts[0].estado, "rejected", situacao(ts));
	assert.ok(doUsuario(ts[0])[0].partes.some((p) => p.type === "image/png"), "um anexo image/png");
	assert.deepEqual(await tarefas(mnt), []);
	assert.deepEqual(await tarefas(gmnt), []);
	assert.match(r.fala, /image\/png|PNG|imagem/i);
});
