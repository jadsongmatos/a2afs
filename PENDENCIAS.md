# Pendências da branch pi-swarm

Estado em 18 de dezembro de 2026. A branch parte do `huggingface/pi-swarm` no commit `6e8b41d`. As fases são as da proposta de arquitetura descentralizada, que não está no repositório.

## Fase 0

| Item                                                                  | Estado                                                                                     |
| --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| Linha de base com `npm run check`                                     | Feita                                                                                      |
| Testes de integração do fluxo atual do `/swarm`                       | Descartados: o projeto é novo e não precisa manter compatibilidade                         |
| Documento de compatibilidade obrigatória                              | Descartado, pelo mesmo motivo                                                              |
| Contratos `AgentId`, `AgentCard`, `AgentMessage`, `Task` e `Artifact` | Não escritos: a resposta que os definia foi interrompida por um classificador de segurança |

### Linha de base

- `npm run check` passou no Node 22.23.5:
  - lint (Biome): 59 arquivos, sem erros nem avisos, com uma sugestão (`useTemplate` em `test/prompts.test.ts:346`);
  - typecheck (`tsc --noEmit`): sem erros;
  - testes (Vitest): 265 passaram e 1 foi pulado, em 16 arquivos.
- O teste pulado, `test/folders.test.ts:73`, se desativa quando roda como root.
- `npm run check:lockfile` passou: as 195 versões travadas têm pelo menos 3 dias.

### Ainda em aberto

- **Node 24:** o CI também roda nele, mas só o Node 22 foi testado.
- **`npm audit`:** 3 vulnerabilidades (1 baixa e 2 moderadas), todas em dependências de desenvolvimento: minimatch, semver e um pacote que depende deles. A correção sugerida, `npm audit fix --force`, troca versões com mudanças incompatíveis e não foi aplicada.

## Fases 1 a 5

Não iniciadas. A Fase 1 (identidade persistente, `AgentCard` local, agenda e descoberta no mesmo host) trata do mesmo assunto dos contratos da Fase 0, em que as respostas foram interrompidas.
