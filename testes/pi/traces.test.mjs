// traces.test.mjs — os traces não levam as respostas que o provedor não
// deu. Uma sessão do Pi com uma falha de conexão repetida, depois de
// passar pelo semFalhas, não tem mais a falha nem o context_edit dela, e
// o Pi monta com ela o mesmo contexto para o modelo. O .json de cada
// trace conta o que pesa contra ele no dataset: os erros de ferramenta,
// os caracteres que não são texto e as imagens. Não sobe o protótipo
// nem roda o pi.
//
// usage: node --test traces.test.mjs	(também roda no npm test)

import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { isDeepStrictEqual } from "node:util";
import { buildSessionContext, parseSessionEntries } from "@earendil-works/pi-coding-agent";
import { aqui, defeitos, semFalhas } from "./apoio.mjs";

// uma sessão no formato do Pi (docs/session-format.md), uma entrada por linha
const sessao = (...entradas) => `${entradas.map((e) => JSON.stringify(e)).join("\n")}\n`;
const quando = "2026-12-15T00:00:00.000Z";
const cabecalho = { type: "session", version: 3, id: "sessao", timestamp: quando, cwd: "/tmp" };
const msg = (id, parentId, message) => ({ type: "message", id, parentId, timestamp: quando, message });
const uso = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const assistente = (conteudo, stopReason, extra = {}) =>
	({ role: "assistant", content: conteudo, api: "openai-completions", provider: "nvidia", model: "m", usage: uso, stopReason, timestamp: 1, ...extra });
const usuario = msg("u1", null, { role: "user", content: [{ type: "text", text: "Analise /x/a.c" }], timestamp: 1 });
const chamada = msg("a1", "u1", assistente([{ type: "toolCall", id: "c1", name: "bash", arguments: { command: "cat /x/a.c" } }], "toolUse"));
const resultado = msg("r1", "a1", { role: "toolResult", toolCallId: "c1", toolName: "bash", content: [{ type: "text", text: "int x;" }], isError: false, timestamp: 1 });
const falha = (id, parentId, erro) => msg(id, parentId, assistente([], "error", { errorMessage: erro }));
const edicao = (id, parentId, targetId) => ({ type: "context_edit", id, parentId, timestamp: quando, targetId, replacement: null });
const resposta = (parentId) => msg("a2", parentId, assistente([{ type: "text", text: "Pronto." }], "stop"));

const conexao = "Connection error.: other side closed (UND_ERR_SOCKET)";
const gateway = '502 {"title":"Bad Gateway","status":502}';

// as mensagens que o Pi mandaria ao modelo a partir desta sessão
function contexto(texto) {
	const entradas = parseSessionEntries(texto).filter((e) => e.type !== "session");
	return buildSessionContext(entradas).messages;
}

const linhas = (texto) => texto.trimEnd().split("\n").map((l) => JSON.parse(l));

test("uma falha de conexão repetida sai do trace, com o context_edit dela", () => {
	const bruta = sessao(cabecalho, usuario, chamada, resultado, falha("f1", "r1", conexao), edicao("e1", "f1", "f1"), resposta("e1"));
	const [limpa, falhas] = semFalhas(bruta);
	assert.deepEqual(falhas, [conexao]);
	const es = linhas(limpa);
	assert.deepEqual(es.map((e) => e.id ?? e.type), ["sessao", "u1", "a1", "r1", "a2"]);
	// a resposta repetida passa a descender do resultado da ferramenta
	assert.equal(es.at(-1).parentId, "r1");
	// as outras linhas ficam como estavam
	assert.equal(limpa.split("\n").slice(0, 4).join("\n"), bruta.split("\n").slice(0, 4).join("\n"));
	assert.ok(limpa.endsWith("\n"));
	// o modelo vê a mesma conversa
	assert.deepEqual(contexto(limpa), contexto(bruta));
	assert.equal(contexto(limpa).length, 4);
});

test("duas falhas seguidas saem, e a resposta desce da entrada anterior às duas", () => {
	const bruta = sessao(cabecalho, usuario, chamada, resultado,
		falha("f1", "r1", gateway), edicao("e1", "f1", "f1"),
		falha("f2", "e1", conexao), edicao("e2", "f2", "f2"),
		resposta("e2"));
	const [limpa, falhas] = semFalhas(bruta);
	assert.deepEqual(falhas, [gateway, conexao]);
	const es = linhas(limpa);
	assert.deepEqual(es.map((e) => e.id ?? e.type), ["sessao", "u1", "a1", "r1", "a2"]);
	assert.equal(es.at(-1).parentId, "r1");
	assert.deepEqual(contexto(limpa), contexto(bruta));
});

test("uma sessão sem falha do provedor fica igual, byte a byte", () => {
	const bruta = sessao(cabecalho, usuario, chamada, resultado, resposta("r1"));
	assert.deepEqual(semFalhas(bruta), [bruta, []]);
});

test("os traces guardados não têm falhas do provedor", async () => {
	const pasta = join(aqui, "traces");
	const arquivos = (await readdir(pasta, { recursive: true })).filter((f) => f.endsWith(".jsonl"));
	assert.ok(arquivos.length > 0);
	const comFalha = [];
	for (const f of arquivos) {
		const texto = await readFile(join(pasta, f), "utf8");
		const [limpa, falhas] = semFalhas(texto);
		if (falhas.length > 0 || limpa !== texto)
			comFalha.push(`${f}: ${falhas.join("; ")}`);
	}
	assert.deepEqual(comFalha, []);
});

test("os defeitos contam os erros de ferramenta, os caracteres que não são texto e as imagens", () => {
	const ferramenta = (id, parentId, toolName, content, isError) =>
		msg(id, parentId, { role: "toolResult", toolCallId: `c${id}`, toolName, content, isError, timestamp: 1 });
	// um PNG lido com cat: o \x89 que não é UTF-8 vira U+FFFD, e o \r e o
	// \n contam como texto
	const png = "\ufffdPNG\r\n\x1a\n\x00\x00\x00\rIHDR";
	const bruta = sessao(cabecalho,
		msg("u1", null, { role: "user", content: "Analise /x/a.c", timestamp: 1 }),
		chamada,
		ferramenta("r1", "a1", "bash", [{ type: "text", text: "cat: /x/b.c: No such file\nCommand exited with code 1" }], true),
		ferramenta("r2", "r1", "bash", [{ type: "text", text: png }], false),
		ferramenta("r3", "r2", "read", [{ type: "text", text: "Read image file [image/png]" }, { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" }], false),
		resposta("r3"));
	assert.deepEqual(defeitos(bruta), { erros_de_ferramenta: ["bash: Command exited with code 1"], binario: 5, imagens: 1 });
	assert.deepEqual(defeitos(sessao(cabecalho, usuario, chamada, resultado, resposta("r1"))), { erros_de_ferramenta: [], binario: 0, imagens: 0 });
});

test("o .json de cada trace guardado traz os defeitos da sessão", async () => {
	const pasta = join(aqui, "traces");
	const arquivos = (await readdir(pasta, { recursive: true })).filter((f) => f.endsWith(".jsonl"));
	assert.ok(arquivos.length > 0);
	const errados = [];
	for (const f of arquivos) {
		const meta = JSON.parse(await readFile(join(pasta, f.replace(/\.jsonl$/, ".json")), "utf8"));
		const tem = { erros_de_ferramenta: meta.erros_de_ferramenta, binario: meta.binario, imagens: meta.imagens };
		if (!isDeepStrictEqual(tem, defeitos(await readFile(join(pasta, f), "utf8"))))
			errados.push(f);
	}
	assert.deepEqual(errados, []);
});
