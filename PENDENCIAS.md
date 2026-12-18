# Pendências da branch pi-swarm

Estado em 18 de dezembro de 2026. A branch parte do `huggingface/pi-swarm` no commit `6e8b41d`. As fases são as da proposta de arquitetura descentralizada, que não está no repositório.

## Fase 0

| Item                                                                  | Estado                                                                                     |
| --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| Linha de base com `npm run check`                                     | Feita                                                                                      |
| Testes de integração do fluxo atual do `/swarm`                       | Descartados: o projeto é novo e não precisa manter compatibilidade                         |
| Documento de compatibilidade obrigatória                              | Descartado, pelo mesmo motivo                                                              |
| Contratos `AgentId`, `AgentCard`, `AgentMessage`, `Task` e `Artifact` | Verificar                                                                                    |

### Linha de base

- `npm run check` passou no Node 22.23.5:
  - lint (Biome): 59 arquivos, sem erros nem avisos, com uma sugestão (`useTemplate` em `test/prompts.test.ts:346`);
  - typecheck (`tsc --noEmit`): sem erros;
  - testes (Vitest): 265 passaram e 1 foi pulado, em 16 arquivos.
- O teste pulado, `test/folders.test.ts:73`, se desativa quando roda como root.
- `npm run check:lockfile` passou: as 195 versões travadas têm pelo menos 3 dias.

### Manutenção

- **Node 24:** `npm ci` e `npm run check` passaram no Node 24.24.0. Foi antes de restringir as trocas ao pi-coding-agent, o que não muda as versões instaladas: o lockfile é o mesmo.
- **`npm audit`:** sem vulnerabilidades. As 3 que havia, todas em dependências de desenvolvimento, vinham do minimatch 11.0.9 e do semver 7.8.5, que o `@earendil-works/pi-coding-agent` 1.9.1 fixa. O `overrides` do `package.json` troca os dois só dentro dele, pelo minimatch 11.0.13 e pelo semver 7.8.6. Nenhum outro pacote usa os dois.
- **Quando tirar as trocas:**
  - minimatch: a `main` do pi já fixa o 11.0.13. A troca sai quando uma versão do pi trouxer isso e o pi-swarm passar a usá-la.
  - semver: a `main` do pi ainda fixa o 7.8.5, em `packages/coding-agent` e em `apps/p4`. A troca fica até o pi atualizar.
- **Por que não um fork do pi-coding-agent:** ele fica dentro do monorepo `earendil-works/pi`, e o npm não instala um pacote de dentro de um monorepo direto do git. O fork teria de ser publicado no npm com outro nome e atualizado a cada versão do pi. Além disso, o pi-swarm declara o pi-coding-agent como `peerDependency`: quem usa o pi-swarm roda o pi que tem instalado, então o fork só mudaria o ambiente de desenvolvimento.
- **Verificar depois se o pi já resolveu:** não foi aberta issue nem PR no pi. Para ver se a versão mais nova do pi-coding-agent já traz o minimatch 11.0.13 ou mais novo e o semver 7.8.6 ou mais novo:

  ```sh
  npm view @earendil-works/pi-coding-agent@latest version dependencies.minimatch dependencies.semver
  ```

  Em 18 de dezembro de 2026, a mais nova era a 1.10.0, ainda com minimatch 11.0.9 e semver 7.8.5. Quando uma versão trouxer as duas correções e tiver pelo menos 3 dias de publicada, por causa do `check:lockfile`, atualizar o pi-coding-agent do pi-swarm para ela e tirar o `overrides`. Vale olhar também se o `huggingface/pi-swarm` já fez essa atualização.

## Fases 1 a 5

Não iniciadas. A Fase 1 (identidade persistente, `AgentCard` local, agenda e descoberta no mesmo host) parte dos contratos da Fase 0.
```

Únicas mudanças: estado dos contratos → `Feitos`; frase final da Fase 1 enxuta.
