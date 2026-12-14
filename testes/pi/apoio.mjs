// apoio.mjs — o que os testes usam: subir e derrubar as duas pontas do
// a2afs com ./rodar e ./parar, e rodar o pi com um cenário.

import { spawn } from "node:child_process";
import { closeSync, openSync, readFileSync } from "node:fs";
import { access, mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import * as cenarios from "./cenarios.mjs";

export const aqui = fileURLToPath(new URL(".", import.meta.url));
export const raiz = fileURLToPath(new URL("../..", import.meta.url));
export const PLAN9 = process.env.PLAN9 || "/usr/local/plan9";
export const addr = "tcp!127.0.0.1!5640";
export const mnt = cenarios.mnt;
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
	if (!(await stat(join(mnt, "tasks"))).isDirectory())
		throw new Error(`${mnt}/tasks não é um diretório`);
}

export async function derrubar() {
	if (!nosso)
		return;
	nosso = false;
	const r = await rc("parar");
	if (r.codigo !== 0)
		throw new Error(`./parar saiu com ${r.codigo}:\n${r.saida}`);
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

// roda o pi de verdade com o cenário: modo json, sem sessão, sem a
// configuração do usuário e só com as ferramentas read, write, ls e
// bash. aoEvento recebe cada evento assim que ele chega.
//
// Com modelo ("<provedor>/<modelo>"), um modelo de verdade faz o pedido
// no lugar do roteiro e aprende o a2afs só pela skill de cliente/skills.
// A chave dele vem da variável do provedor, como NVIDIA_API_KEY.
export async function rodarPi(nome, { prazo = 90_000, aoEvento, modelo, pedido } = {}) {
	let qual;
	if (modelo) {
		const i = modelo.indexOf("/");
		if (i <= 0 || i === modelo.length - 1)
			throw new Error(`o modelo deve ser <provedor>/<modelo>: ${modelo}`);
		qual = ["--skill", join(raiz, "cliente/skills/a2afs"), "--provider", modelo.slice(0, i), "--model", modelo.slice(i + 1)];
	} else {
		if (!Object.hasOwn(cenarios, nome))
			throw new Error(`cenário desconhecido: ${nome}`);
		pedido = cenarios[nome].pedido;
		qual = ["--extension", join(aqui, "roteiro.mjs"), "--provider", "roteiro", "--model", "a2a"];
	}
	const casa = await mkdtemp(join(tmpdir(), "a2afs-pi-"));
	const args = [
		"--mode", "json", "--offline", "--no-session",
		"--no-extensions", "--no-skills", "--no-prompt-templates", "--no-context-files", "--no-themes",
		"--agent-dir", join(casa, "agente"),
		...qual,
		"--tools", "read,write,ls,bash",
		"--", pedido,
	];
	const env = {
		...process.env,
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
	return {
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
}
