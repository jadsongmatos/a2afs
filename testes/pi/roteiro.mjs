// roteiro.mjs — extensão do Pi que troca o modelo por um roteiro.
//
// Registra o provedor "roteiro", com um modelo só, "a2a", em cima do
// provedor faux do pi-ai. Quem responde no lugar do modelo é o roteiro
// do cenário escolhido em $A2A_CENARIO (veja cenarios.mjs): um gerador
// em que cada yield é uma chamada de ferramenta e o valor de volta é o
// que a ferramenta devolveu. O resto é o Pi de verdade: o laço do
// agente, as ferramentas read, write, ls e bash, e a saída em JSON.
//
// usage: A2A_CENARIO=nome pi -e ./roteiro.mjs --provider roteiro --model a2a ...

import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import * as cenarios from "./cenarios.mjs";

// o último resultado de ferramenta da conversa, do jeito que o roteiro o recebe
function resultado(contexto) {
	const m = contexto.messages.findLast((m) => m.role === "toolResult");
	if (m === undefined)
		return undefined;
	const partes = Array.isArray(m.content) ? m.content : [];
	return {
		texto: partes.filter((c) => c.type === "text").map((c) => c.text).join(""),
		imagens: partes.filter((c) => c.type === "image").map((c) => ({ tipo: c.mimeType, bytes: Buffer.from(c.data, "base64") })),
		erro: m.isError === true,
	};
}

export default function (pi) {
	const nome = process.env.A2A_CENARIO ?? "";
	const cenario = Object.hasOwn(cenarios, nome) ? cenarios[nome] : undefined;
	if (typeof cenario?.roteiro !== "function")
		throw new Error(`roteiro: cenário desconhecido: ${nome}`);
	const faux = fauxProvider({
		provider: "roteiro",
		models: [{ id: "a2a", name: "roteiro do a2afs", input: ["text", "image"] }],
	});
	const gerador = cenario.roteiro();
	let primeiro = true;
	// cada chamada ao modelo avança o roteiro um passo
	const passo = (contexto) => {
		const r = primeiro ? gerador.next() : gerador.next(resultado(contexto));
		primeiro = false;
		if (r.done)
			return r.value ?? fauxAssistantMessage("fim do roteiro");
		faux.appendResponses([passo]);
		return r.value;
	};
	faux.setResponses([passo]);
	pi.registerProvider(faux.provider);
}
