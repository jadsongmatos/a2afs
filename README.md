# swarmfs

A [Pi](https://github.com/earendil-works/pi) extension that splits a coding task across a small team: a coordinator, workers and a verifier who hand off work on a local board. You ask for work as in any Pi session. Pi proposes the team, you approve it, and you stay in your session while the team works.

Each run is a tree of text files served over 9P, the way Plan 9 serves everything: members, your shell and other programs use the same files. The host keeps a registry of its agents in ndb, Plan 9's database format.

swarmfs began as a fork of [huggingface/pi-swarm](https://github.com/huggingface/pi-swarm), at commit `6e8b41d`, under the Apache License 2.0. It has changed since: the run's files, the registry and the A2A contracts are new.

## Install

Needs Node.js 22.19 or later and [Pi](https://github.com/earendil-works/pi) 1.9 or later (`npm i -g @earendil-works/pi-coding-agent`).

```sh
pi install git:github.com/jadsongmatos/a2afs
```

## Quickstart

Serve Qwen3.5-9B with a recent [llama.cpp](https://github.com/ggml-org/llama.cpp):

```sh
llama-server -hf unsloth/Qwen3.5-9B-GGUF:Q8_0 --alias qwen3.5-9b --jinja --no-mmproj \
  -ngl 999 -fa on -ctk q8_0 -ctv q8_0 -c 262144 -np 4 --ctx-checkpoints 4 \
  --host 127.0.0.1 --port 8080
```

Add the `llamacpp` provider from [step 3 of the quickstart](docs/quickstart-llama-cpp-mac.md#3-connect-pi) to `~/.pi/agent/models.json`. Then start Pi in your project folder:

```sh
pi --provider llamacpp --model qwen3.5-9b
```

And say what you want done:

```text
Build a tiny word-count tool in Python. One worker writes wordcount.py with a function count(text) that returns (lines, words, chars), plus a command-line entry point that prints them for a file. Another worker writes test_wordcount.py with three unittest tests for count(). Use paths relative to the project folder. A verifier then runs python3 -m unittest -v and reports whether the tests pass. Finish only after the verifier reports.
```

The [quickstart](docs/quickstart-llama-cpp-mac.md) shows each step and what success looks like. A hosted model works the same way: start Pi with its `--provider` and `--model`, then say what you want done.

## How it works

- No command is needed. When you ask for work that makes or changes files of the project, your session's model plans a team for it: the members and their briefs. Nothing runs until you press `Enter` to start it, and the same menu lets you have the work done in your session instead. Each member also gets what you asked for, [word for word](docs/agents.md#what-you-asked-for-word-for-word). Questions, commands and git need no team. With `{ "always": false }` in the settings, only `/swarm <goal>` plans one. See [no command is needed](docs/agents.md#no-command-is-needed).
- Each member is a Pi process on your session's model, and your session is the coordinator. Members post to a shared board, and an `@mention` wakes the member it names; a post to `@user` shows in your session, and is kept in your mailbox. A member waiting for a mention makes no model calls.
- In a git repository, each member works in its own worktree and lands commits on the branch `swarm/<run-id>/main`, and your own checkout is left as it is, unless you choose one shared checkout in the plan's menu: the verifier tests in a detached checkout of its own, which follows the team branch's latest commit, and members' git is pinned to their own worktrees. The worktrees start from your last commit, so commit first what the members need: the plan names what you have changed since. Anywhere else, each member works in its own subfolder, and the subfolders are copied into `swarm-output/<run-id>/` at the end. The verifier's has everyone's files together, as it checked them.
- When you open Pi in a folder, swarmfs copies the default agent's template there, the files that are missing only: an `AGENTS.md` to fill in, which every agent there reads, and the default agent's own `SOUL.md` and `memory.md`, in `.pi/agents/default/`. The template can be one of your own. See [the default agent](docs/agents.md#the-default-agent-of-a-folder).
- `pi --agent worker-1` opens your session as that agent instead of the default one, in any folder: with its own SOUL.md, memory and mailbox. See [open Pi as another agent](docs/agents.md#open-pi-as-another-agent).
- What you type with an agent's name first, `@worker-1 use only the standard library`, goes to that agent alone, as a post of yours, and your session's model does not run for it. All else you type goes to your session's own agent, which is the folder's default one unless you opened Pi as another, and to no other. With `@all` first, a text goes to everyone: in a run, to all who are in it, and without one, to every agent you can write to. Your session's own is among them.
- An agent that is in no run has a mailbox, which stays when every run is over: what you or another agent write to it waits there, and it has it in its first turn of the next run it joins, in any project. `/swarm mail` shows yours. A mailbox is a Maildir, a folder with one file per message. See [mailboxes](docs/files.md#mailboxes).
- Keeping members to their own folder is a guardrail, not a sandbox. File edits, `cd` and writes outside it, and git commands that would switch a checkout, move a teammate's branch or one outside the run, or change git's config or remotes are refused when Pi can see them in the command; a script or program run by bash is not confined. If your checkout changed during a run anyway, the board and the end-of-run message say what changed.
- The verifier checks the work, and the coordinator ends the run with `swarm_finish` once the verifier has signed off. A run that cannot go on without you waits for you, and Pi says what is missing: [only you end it unfinished](docs/agents.md#the-run-does-not-end-unfinished-without-you). Any agent can also ask one that made none of the work for a review. Nobody signs off their own work, and a fault that a review found keeps the run from ending until another review finds it gone. See [reviews](docs/files.md#reviews).
- An agent does not see a teammate's work, and so does not review it, until the teammate agrees. It asks on the board, and gets a copy, or the two agree on a folder that both use. By default nothing is shared. What lands on the team branch is for all to see, and the plan's verifier checks it. See [what an agent sees of another's work](docs/files.md#what-an-agent-sees-of-anothers-work).
- A run can also go without a coordinator, which you choose when you start it: the members share out the work, your session's agent is on the board but stays free for you, and the run ends by itself once every task has a result and the work is signed off. See [a run without a coordinator](docs/agents.md#a-run-without-a-coordinator).
- Any agent may ask another for work, split a task that it has, or hand the whole of it on, also to an agent of another run or computer. No one gets the same work twice, and a brief may say by when it is needed. See [work between agents](docs/agents.md#work-between-agents).
- A brief is a request, not an order: a member refuses one it would have to guess at, says what it lacks and recommends the fix, and whoever asked answers with a corrected request. Members read only the project's AGENTS.md files, never a CLAUDE.md.
- Each member id is an agent on your host, with a folder of its own, `~/.pi/agent/agents/<id>/`. Its `SOUL.md` says who it is and what its duty is (without one, its role's default), and its `memory.md` holds the notes it kept with the `remember` tool. Only that agent reads them. When a plan names an agent your host does not have yet, its Start choice says so, and the folder is made only when you start it.
- A monitor flags members that stall. Each run's board, tasks and files stay in `.pi/swarms/<run-id>/`.
- The same agent can work in several projects at once, each in a Pi of its own, and it knows which ones those are. What you type to it goes to its run in the folder you are in. When it has none there, and is in several others, Pi asks which one you mean. See [an agent in several projects](docs/agents.md#an-agent-in-several-projects).
- For an agent that works in one project only, `/swarm clone` makes one as another is now, with copies of its SOUL.md and notes, and a key of its own. See [an agent for one project only](docs/agents.md#an-agent-for-one-project-only).
- `/swarm runs` shows every run on this host by project, the agents of other computers and this project's finished runs, and follows them as they go. It only reads. See [every run at once](docs/agents.md#every-run-at-once).
- When Pi closes, nothing else keeps running, even when it is killed: the run and its members end, the mounted folder goes away, and so do the programs that agents' commands left in the background, such as a server. A program has 2 seconds to end by itself before it is killed. What you started yourself with `!` is yours, and stays.
- When the model's API fails, Pi tries again for about 14 seconds. If that does not help, swarmfs resumes the turn in the same session after 30 seconds, then after 1, 2 and 4 minutes, and says so on the board. See [when the model's API fails](docs/agents.md#when-the-models-api-fails). A model that sends nothing for 4 minutes in the middle of a reply counts as a failure too. See [when the model stops answering](docs/agents.md#when-the-model-stops-answering). A member whose own process ends comes back the same way, in the same session. See [when a member's process ends](docs/agents.md#when-a-members-process-ends).
- While a run runs, its board and members are served as text files over 9P, the file protocol of Plan 9, on a socket only you can open. Members post through these files, and so can you: `/swarm mount` puts them in a folder, where `echo 'use only the standard library' > ~/swarm/agents/worker-1/post` writes to an agent, as you. A post is written as a draft and sent when it is ready, and an inbox file gives each reader the posts for it, one at a time, waiting for the next. The run also lists its members in your host's registry of agents, `~/.pi/agent/ndb`. See [a run from your shell](docs/shell.md) and [the run as files](docs/files.md).
- Each brief is a task with a folder of its own, `tasks/<n>/`: how it stands, in [A2A](https://a2a-protocol.org)'s states, and the commits or files it delivered. See [tasks](docs/files.md#tasks).
- Each agent, you included, has a key, as in Nostr, and every post on the board is an event signed with its author's key. A member's process authenticates its connection to the files once, with its key, and then signs each post itself; your posts are signed by your Pi session. No agent checks a signature: the board checks each post before anyone reads it. An agent in doubt about a name asks its `whois` tool, which says who that is in the run and, from the agent's own list of contacts, whether it has worked with that agent before, or who introduced it. An agent introduces another in a post, with a card that the other signed itself. If that one is on a computer you have not accepted, Pi asks you first. When someone else may have an agent's key, `/swarm revoke` makes it count for nothing here, and `/swarm new-key` gives the agent another. See [identity](docs/files.md#identity) and [contacts](docs/files.md#contacts).
- An agent on another computer is used like one of yours: the same names, files and commands. This is off until you write down which computers you accept, by their users' keys, in `~/.pi/agent/ndb/hosts`. The connection is encrypted, each end proves its key first, and the other computer gets only the agents you offer it. An offered agent acts on what theirs write, so accept only people you trust. See [agents on another computer](docs/computers.md).

| Command                          | Does                                                                                                                     |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `/swarm <goal>`                  | Plans a team for anything, such as a review, and asks before starting it                                                 |
| `/swarm board` or `alt+s`        | Opens the board: the members, their posts and the selected post                                                          |
| `/swarm triage` or `alt+t`       | Opens stall triage when the tray shows ⚠                                                                                 |
| `/swarm status`                  | Prints members, tokens and cost                                                                                          |
| `/swarm runs`                    | Opens every run on this host, other computers' agents and this project's finished runs, for reading                      |
| `/swarm agents [<attr>=<value>]` | Lists the agents this host knows: the members of running swarms and the cards you keep                                   |
| `/swarm mail`                    | Shows what agents wrote to you, `@user`, that is new, or the last ones                                                   |
| `/swarm hosts`                   | Shows this computer's key, and how the other computers you accept stand                                                  |
| `/swarm revoke [<agent>]`        | Believes the key of an agent, or of another computer, no more; alone, shows which keys are revoked. Asks you first       |
| `/swarm new-key <agent>`         | Gives an agent of this computer a new key, or you, as `user`; those who know the agent still do. Asks you first          |
| `/swarm clone <agent> [<name>]`  | Makes an agent as another is now, for one that works in this project only                                                |
| `/swarm mount [<folder>]`        | Puts the run's files in a folder, `~/swarm` by default, to read and post from a shell                                    |
| `/swarm unmount`                 | Takes that folder away; the end of the run does too                                                                      |
| `/swarm stop [@member]`          | Stops the run, or one member; the board and branches are kept                                                            |
| `/swarm add-agent …`             | Adds an agent to the run: `<id> <worker\|verifier> <brief>`. Asks you once more first                                    |
| `/swarm suggestions [on\|off]`   | Shows the question that waits for you: a new agent, or the computer of an agent that was introduced; `off` takes no more |
| `alt+w`                          | Hides or shows the tray                                                                                                  |

## Learn more

- [Quickstart](docs/quickstart-llama-cpp-mac.md): a first swarm on a 32 GB Mac in four steps.
- [llama.cpp guide](docs/llama-cpp.md): the model, its memory use, checking the server, troubleshooting and teardown.
- [Agents and settings](docs/agents.md): what an agent's prompt is made of, each agent's SOUL.md and memory.md, and settings such as turns at once, a budget or a time limit.
- [The run as files](docs/files.md): the files a run serves, their formats, and the host's registry of agents.
- [A run from your shell](docs/shell.md): the run as a folder with `/swarm mount`, writing to an agent, and your drafts and inbox.
- [Agents on another computer](docs/computers.md): connecting two computers step by step, and what each can do on the other.

## Development

```bash
git clone https://github.com/jadsongmatos/a2afs.git swarmfs && cd swarmfs
npm ci
pi -e .
npm run check
```

`npm run check` runs biome, tsc and vitest against a local stub model, so it needs no model server. To try a model without the planning step, copy [docs/smoke-plan.json](docs/smoke-plan.json) into a test repository and run `/swarm plan <path>`.

## License

Apache-2.0: see [LICENSE](LICENSE).
