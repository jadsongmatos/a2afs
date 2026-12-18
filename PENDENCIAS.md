# Pendências

Onde cada trabalho parou e o que falta. Estado em 18 de dezembro de 2026.

As pendências da branch `pi-swarm` estão no `PENDENCIAS.md` daquela branch.

## Parado

- **Descoberta dos agentes por uma pasta comum.** O pedido era cada agente se anunciar como `agent.<nome>` na pasta padrão do plan9port, com o coordenador procurando lá também, e testar isso no Pi. Parou antes de qualquer mudança no código: a resposta que fazia a mudança foi interrompida por um classificador de segurança.
- **Resposta direta, sem tarefa.** O A2A permite que o agente responda só com uma mensagem, sem criar tarefa (§3.1.1 da especificação). A ideia era um arquivo de pergunta e resposta por descritor, como o `/net/cs`. Parou no desenho, antes de qualquer mudança no código: a resposta que fazia o desenho foi interrompida por um classificador de segurança.

## Esperando outras pessoas

- **[PR #817](https://github.com/9fans/plan9port/pull/817) do plan9port**, o wstat no lib9p: aberto, sem revisão. Uma tarefa agendada confere a cada 4 horas.
- **[PR #818](https://github.com/9fans/plan9port/pull/818) do plan9port**, o Tflush no 9pfuse: aberto, sem comentários. Nenhuma tarefa agendada o acompanha.

## Por fazer

- **Dataset de SFT:**
  - só 5 pedidos foram rodados com modelo de verdade; faltam muitos pedidos variados, cada um rodado várias vezes;
  - o filtro dos traces só tira as falhas do provedor; faltam filtros para erros de ferramenta e para bytes binários na conversa;
  - os traces com modelo de verdade vieram da API de teste da NVIDIA, que limita o uso a teste e avaliação internos (veja Licenças, na seção Traces do README); um dataset para produção precisa de traces gerados com uma assinatura paga ou com os pesos abertos do GLM 5.3 Flash.
