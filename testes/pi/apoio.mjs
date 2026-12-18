// apoio.mjs — o que os testes usam: subir e derrubar as pontas do
// a2afs com ./rodar e ./parar, rodar o pi com um cenário e guardar o
// trace de cada execução do pi.

import { execFileSync, spawn } from "node:child_process";
import { closeSync, existsSync, openSync, readFileSync } from "node:fs";
import { access, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import * as cenarios from "./cenarios.mjs";

export const aqui = fileURLToPath(new URL(".", import.meta.url));
export const raiz = fileURLToPath(new URL("../..", import.meta.url));
export const PLAN9 = process.env.PLAN9 || "/usr/local/plan9";
export const addr = "tcp!127.0.0.1!5640";
export const mnt = cenarios.mnt;
export const cmnt = cenarios.cmnt;
export const gmnt = cenarios.gmnt;
export const logs = "/tmp/a2afs.run";

const existe = (arquivo) => access(arquivo).then(() => true, () => false);

// roda um script rc do protótipo (rodar, parar) e espera ele sair; a
// saída vai para um arquivo porque o 9pfuse herda os descritores e um
// pipe nunca fecharia
async function rc(script) {
	const dir = await mkdtemp(join(tmpdir(), "a2afs-rc-"));
	const arquivo = join(dir, "saida");
	const fd = openSync(arquivo, "w");
	try {
		const filho = spawn(join(PLAN9, "bin/rc"), [join(raiz, script)], {
			cwd: raiz,
			env: { ...process.env, PLAN9 },
			stdio: ["ignore", fd, fd],
		});
		const codigo = await new Promise((ok, falha) => {
			filho.on("error", falha);
			filho.on("exit", (c, sinal) => ok(c ?? sinal));
		});
		return { codigo, saida: readFileSync(arquivo, "utf8") };
	} finally {
		closeSync(fd);
		await rm(dir, { recursive: true, force: true });
	}
}

// o que precisa estar pronto antes do primeiro teste
export async function requisitos() {
	const falta = [];
	const precisa = [
		[join(PLAN9, "bin/rc"), "o plan9port em $PLAN9 (padrão /usr/local/plan9)"],
		[join(raiz, "bin/a2afs"), "os binários do a2afs: cd src && mk install"],
		[join(aqui, "node_modules/.bin/pi"), "o Pi: npm install em testes/pi"],
	];
	for (const [arquivo, o_que] of precisa)
		if (!(await existe(arquivo)))
			falta.push(`${arquivo}: falta ${o_que}`);
	// os testes sobem e derrubam o protótipo; um que já esteja rodando é de outra pessoa
	if (await existe(join(logs, "pids")))
		falta.push(`${logs}/pids: o a2afs já está rodando; rode ./parar antes`);
	if (falta.length > 0)
		throw new Error(`faltam requisitos:\n${falta.join("\n")}`);
}

// o node:test roda o afterEach mesmo quando o before falha; o derrubar
// só para o protótipo que o subir subiu
let nosso = false;

export async function subir() {
	if (await existe(join(logs, "pids")))
		throw new Error(`${logs}/pids: o a2afs já está rodando; rode ./parar antes`);
	nosso = true;
	const r = await rc("rodar");
	if (r.codigo !== 0)
		throw new Error(`./rodar saiu com ${r.codigo}:\n${r.saida}`);
	for (const m of [mnt, cmnt, gmnt])
		if (!(await stat(join(m, "tasks"))).isDirectory())
			throw new Error(`${m}/tasks não é um diretório`);
}

export async function derrubar() {
	if (!nosso)
		return;
	nosso = false;
	const r = await rc("parar");
	if (r.codigo !== 0)
		throw new Error(`./parar saiu com ${r.codigo}:\n${r.saida}`);
}

// o afterEach dos testes: o resultado do teste vai para os traces que
// ele gravou, e o protótipo cai mesmo que isso falhe
export async function depois(t) {
	try {
		await anotar(t);
	} finally {
		await derrubar();
	}
}

// Os traces, para virar dados de SFT: cada execução do pi fica em
// traces/<início>-<origem>/. <cenário>.jsonl é a sessão do Pi, no formato
// dele (docs/session-format.md do Pi): o prompt de sistema, as
// ferramentas, o modelo, o uso e a conversa inteira. <cenário>.json traz
// só o que a sessão não tem: o teste e o resultado, as versões e como o
// pi saiu. A2A_TRACES muda a pasta; vazio, não grava.
const traces = process.env.A2A_TRACES ?? join(aqui, "traces");

// variáveis de chaves de API, tokens e senhas
const pareceSegredo = (nome) => /(^|_)(api_?key|access_key|token|secret|password|passwd|senha|credentials?)(_|$)/i.test(nome);

// o valor de um segredo nunca vai para um trace, nem se o modelo rodar
// env: vira «NOME»
const segredos = Object.entries(process.env)
	.filter(([nome, valor]) => pareceSegredo(nome) && valor?.length >= 8)
	.flatMap(([nome, valor]) => [valor, JSON.stringify(valor).slice(1, -1)].map((v) => [v, `«${nome}»`]));

function ocultar(texto) {
	let n = 0;
	for (const [valor, nome] of segredos) {
		const partes = texto.split(valor);
		n += partes.length - 1;
		texto = partes.join(nome);
	}
	return [texto, n];
}

// As respostas que o provedor não deu, como um 502 ou uma conexão que
// caiu, não vão para o trace. Na sessão, cada uma é uma mensagem do
// assistente com stopReason "error", e o Pi, quando repete a chamada,
// grava um context_edit que a tira do contexto. As duas entradas saem,
// e o que vinha depois delas passa a descender da entrada anterior: o
// modelo vê a mesma conversa, sem a falha. Devolve a sessão e as
// mensagens de erro, que vão para o .json.
export function semFalhas(sessao) {
	const linhas = sessao.split("\n");
	const entradas = linhas.map((l) => {
		try {
			return l === "" ? null : JSON.parse(l);
		} catch {
			return null;
		}
	});
	const pai = new Map();	// a entrada que sai e a entrada de que ela descende
	const falhas = [];
	for (const e of entradas)
		if (e?.type === "message" && e.message?.role === "assistant" && e.message.stopReason === "error") {
			pai.set(e.id, e.parentId);
			falhas.push(String(e.message.errorMessage ?? ""));
		}
	for (const e of entradas)
		if (e?.type === "context_edit" && pai.has(e.targetId))
			pai.set(e.id, e.parentId);
	if (pai.size === 0)
		return [sessao, falhas];
	const fica = (id) => {
		while (pai.has(id))
			id = pai.get(id);
		return id;
	};
	const saida = [];
	for (const [i, e] of entradas.entries()) {
		if (e !== null && pai.has(e.id))
			continue;
		if (e !== null && pai.has(e.parentId)) {
			e.parentId = fica(e.parentId);
			saida.push(JSON.stringify(e));
		} else
			saida.push(linhas[i]);
	}
	return [saida.join("\n"), falhas];
}

// o que pesa contra um trace no dataset de SFT, contado na sessão já
// sem as falhas do provedor: as chamadas de ferramenta que deram erro,
// cada uma com a ferramenta e a última linha do que ela devolveu;
// quantos caracteres da conversa não são texto (de controle, fora o
// \t, o \n e o \r, ou U+FFFD, o que sobra de bytes que não eram
// UTF-8), como os de um PNG lido com cat; e quantas imagens a conversa
// leva, como a de um PNG lido com o read
const naoTexto = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\ufffd]/g;
export function defeitos(sessao) {
	const erros = [];
	let binario = 0;
	let imagens = 0;
	for (const linha of sessao.split("\n")) {
		let e;
		try {
			e = JSON.parse(linha);
		} catch {
			continue;
		}
		if (e?.type !== "message")
			continue;
		const m = e.message;
		const blocos = typeof m.content === "string" ? [{ type: "text", text: m.content }] : (m.content ?? []);
		const textos = [];
		for (const b of blocos) {
			if (b.type === "image")
				imagens++;
			for (const v of [b.text, b.thinking, ...Object.values(b.arguments ?? {})])
				if (typeof v === "string")
					textos.push(v);
		}
		for (const x of textos)
			binario += x.match(naoTexto)?.length ?? 0;
		if (m.role === "toolResult" && m.isError === true) {
			const ultima = textos.join("").trim().split("\n").at(-1) ?? "";
			erros.push(`${m.toolName}: ${ultima}`.slice(0, 300));
		}
	}
	return { erros_de_ferramenta: erros, binario, imagens };
}

// a versão do Pi e o commit do a2afs: cada trace diz de onde veio
let _versoes;
function versoes() {
	if (_versoes)
		return _versoes;
	const pi = JSON.parse(readFileSync(join(aqui, "node_modules/@earendil-works/pi-coding-agent/package.json"), "utf8")).version;
	const a2afs = { commit: null, alterado: null };
	try {
		const git = (...args) => execFileSync("git", ["-C", raiz, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
		a2afs.commit = git("rev-parse", "HEAD").trim();
		a2afs.alterado = git("status", "--porcelain", "--untracked-files=no") !== "";
	} catch {
		// fora de um repositório git
	}
	_versoes = { pi, a2afs };
	return _versoes;
}

let pasta;		// a pasta desta execução dos testes, criada no primeiro trace
let pendentes = [];	// os .json do teste corrente, que o depois anota

// 20261214T193000Z: ordena bem e serve de nome de arquivo
const carimbo = (d) => d.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");

async function gravar(nome, origem, meta, sessao) {
	if (!traces)
		return;
	if (pasta === undefined) {
		pasta = join(traces, `${carimbo(new Date())}-${origem.replace(/[^A-Za-z0-9._-]+/g, "-")}`);
		await mkdir(pasta, { recursive: true });
	}
	let base = nome;
	for (let i = 2; existsSync(join(pasta, `${base}.json`)); i++)
		base = `${nome}-${i}`;
	const [jsonl, n] = ocultar(sessao ?? "");
	meta.segredos_ocultos = n + ocultar(JSON.stringify(meta))[1];
	if (sessao !== null)
		await writeFile(join(pasta, `${base}.jsonl`), jsonl);
	await writeFile(join(pasta, `${base}.json`), `${ocultar(JSON.stringify(meta, null, "\t"))[0]}\n`);
	pendentes.push(join(pasta, `${base}.json`));
}

async function anotar(t) {
	const lista = pendentes;
	pendentes = [];
	for (const arquivo of lista) {
		const meta = JSON.parse(await readFile(arquivo, "utf8"));
		meta.teste = t.name;
		meta.resultado = t.passed ? "passou" : "falhou";
		meta.falha = t.passed ? null : ocultar(String(t.error?.message ?? t.error))[0].slice(0, 4000);
		await writeFile(arquivo, `${JSON.stringify(meta, null, "\t")}\n`);
	}
}

// o $PATH do pi: o do sistema primeiro, para o cat, o ls e o timeout
// serem os do Linux, e o plan9port no fim, para o 9p
function caminho() {
	const p9 = join(PLAN9, "bin");
	const sistema = (process.env.PATH || "/usr/local/bin:/usr/bin:/bin").split(":").filter((d) => d !== "" && d !== p9);
	return [...sistema, p9].join(":");
}

// os eventos do pi viram passos: cada ferramenta chamada, com os
// argumentos e o que ela devolveu ao modelo
function passos(eventos) {
	const args = new Map();
	const lista = [];
	for (const e of eventos) {
		if (e.type === "tool_execution_start")
			args.set(e.toolCallId, e.args);
		if (e.type !== "tool_execution_end")
			continue;
		const partes = e.result?.content ?? [];
		lista.push({
			ferramenta: e.toolName,
			args: args.get(e.toolCallId) ?? {},
			texto: partes.filter((c) => c.type === "text").map((c) => c.text).join(""),
			imagens: partes.filter((c) => c.type === "image").map((c) => ({ tipo: c.mimeType, bytes: Buffer.from(c.data, "base64") })),
			erro: e.isError === true,
			ms: e.durationMs,
		});
	}
	return lista;
}

// roda o pi de verdade com o cenário: modo json, sem a configuração do
// usuário e só com as ferramentas read, write, ls e bash. A sessão fica
// numa pasta temporária e vira o trace. aoEvento recebe cada evento
// assim que ele chega.
//
// Com modelo ("<provedor>/<modelo>"), um modelo de verdade faz o pedido
// no lugar do roteiro e aprende o a2afs só pela skill de cliente/skills.
// A chave dele vem da variável do provedor, como NVIDIA_API_KEY.
export async function rodarPi(nome, { prazo = 90_000, aoEvento, modelo, pedido } = {}) {
	let qual;
	let chave;
	if (modelo) {
		const i = modelo.indexOf("/");
		if (i <= 0 || i === modelo.length - 1)
			throw new Error(`o modelo deve ser <provedor>/<modelo>: ${modelo}`);
		const provedor = modelo.slice(0, i);
		qual = ["--skill", join(raiz, "cliente/skills/a2afs"), "--provider", provedor, "--model", modelo.slice(i + 1)];
		chave = process.env.A2A_CHAVE || `${provedor.toUpperCase().replace(/-/g, "_")}_API_KEY`;
	} else {
		if (!Object.hasOwn(cenarios, nome))
			throw new Error(`cenário desconhecido: ${nome}`);
		pedido = cenarios[nome].pedido;
		qual = ["--extension", join(aqui, "roteiro.mjs"), "--provider", "roteiro", "--model", "a2a"];
	}
	const casa = await mkdtemp(join(tmpdir(), "a2afs-pi-"));
	// a sessão do Pi vira o trace
	const sessoes = join(casa, "sessao");
	const args = [
		"--mode", "json", "--offline", "--session-dir", sessoes,
		"--no-extensions", "--no-skills", "--no-prompt-templates", "--no-context-files", "--no-themes",
		"--agent-dir", join(casa, "agente"),
		...qual,
		"--tools", "read,write,ls,bash",
		"--", pedido,
	];
	// o pi, e com ele o bash do modelo, não leva segredo nenhum além da
	// chave do provedor: <PROVEDOR>_API_KEY, ou a variável em A2A_CHAVE
	const env = {
		...Object.fromEntries(Object.entries(process.env).filter(([nome]) => !pareceSegredo(nome) || nome === chave)),
		PATH: caminho(),
		PLAN9,
		HOME: casa,
		A2A: raiz,
		A2AFS_ADDR: addr,
		A2A_CENARIO: nome,
	};
	const inicio = Date.now();
	const filho = spawn(join(aqui, "node_modules/.bin/pi"), args, { cwd: casa, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
	const eventos = [];
	const erros = [];
	let stderr = "";
	// JSONL: um registro por LF; o readline do Node também quebraria em U+2028
	let resto = Buffer.alloc(0);
	filho.stdout.on("data", (dados) => {
		resto = Buffer.concat([resto, dados]);
		for (let i = resto.indexOf(10); i >= 0; i = resto.indexOf(10)) {
			const linha = resto.subarray(0, i).toString("utf8").replace(/\r$/, "");
			resto = resto.subarray(i + 1);
			if (linha === "")
				continue;
			try {
				const e = JSON.parse(linha);
				eventos.push(e);
				aoEvento?.(e);
			} catch (err) {
				erros.push(`evento ${eventos.length}: ${err.message}`);
			}
		}
	});
	filho.stderr.on("data", (dados) => {
		stderr += dados;
	});
	let estourou = false;
	const relogio = setTimeout(() => {
		estourou = true;
		try {
			process.kill(-filho.pid, "SIGKILL");
		} catch {
			// já tinha saído
		}
	}, prazo);
	const [codigo, sinal] = await new Promise((ok, falha) => {
		filho.on("error", falha);
		filho.on("close", (c, s) => ok([c, s]));
	});
	clearTimeout(relogio);
	const arquivos = (await readdir(sessoes, { recursive: true }).catch(() => [])).filter((f) => f.endsWith(".jsonl"));
	if (arquivos.length > 1)
		erros.push(`sessões: ${arquivos.join(" ")}`);
	const bruta = arquivos.length === 1 ? await readFile(join(sessoes, arquivos[0]), "utf8") : null;
	const [sessao, falhasDoProvedor] = bruta === null ? [null, []] : semFalhas(bruta);
	await rm(casa, { recursive: true, force: true });
	const assistente = eventos.filter((e) => e.type === "message_end" && e.message?.role === "assistant").map((e) => e.message);
	// quando o provedor falha (um 503 de fila cheia, por exemplo), o Pi
	// tenta de novo; só é erro a falha que ficou na última resposta
	const repetidas = assistente.filter((m) => m.stopReason === "error").map((m) => m.errorMessage);
	if (assistente.at(-1)?.stopReason === "error")
		erros.push(`modelo: ${repetidas.pop()}`);
	const falas = assistente.map((m) => m.content.filter((c) => c.type === "text").map((c) => c.text).join("")).filter(Boolean);
	const uso = { entrada: 0, saida: 0 };
	for (const m of assistente) {
		uso.entrada += (m.usage?.input ?? 0) + (m.usage?.cacheRead ?? 0) + (m.usage?.cacheWrite ?? 0);
		uso.saida += m.usage?.output ?? 0;
	}
	const r = {
		codigo,
		sinal,
		estourou,
		ms: Date.now() - inicio,
		stderr,
		erros,
		eventos,
		passos: passos(eventos),
		fala: falas.at(-1),
		uso,
		repetidas,
	};
	await gravar(nome, modelo ?? "roteiro", {
		formato: 1,
		teste: null,
		resultado: null,
		falha: null,
		...versoes(),
		codigo,
		sinal,
		estourou,
		erros,
		falhas_do_provedor: falhasDoProvedor,
		...defeitos(sessao ?? ""),
		stderr,
		segredos_ocultos: 0,
	}, sessao);
	return r;
}
