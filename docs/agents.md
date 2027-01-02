# Agents and settings

Nobody hands the agents of a run a script. Each agent runs in a Pi of its own, and makes its own prompt there. This page says what goes into that prompt, what an agent keeps for itself, and which settings a run has.

## An agent's prompt

An agent makes its prompt when it starts, from these parts:

| Part                                                   | Whose it is                                                                                                                                 |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------- |
| [SOUL.md and memory.md](#soulmd-and-memorymd)          | The agent's own: who it is, and what it noted in earlier runs                                                                               |
| AGENTS.md                                              | The project's: what every agent that works there should know                                                                                |
| How to work in a team ([the text](../src/teamwork.ts)) | swarmfs's, the same in every agent: how to use the board, claim and share work, refuse a request and check a result, with git and without   |
| The facts of the run                                   | The run's: the goal, the team, the agent's brief, where the team's work lands, who checks it, and who writes specs                          |
| Its other projects                                     | The agent's own to look up, when it works [in several projects at once](#an-agent-in-several-projects): which they are, and each one's goal |

- **A run only tells facts.** It writes them to a file for each member, `.pi/swarms/<run-id>/facts/<id>`, just before that member starts. A member that joins later, or starts again, gets them as they are then. A member that can't read them does not start.
- **Its other projects are the one part that changes** while the agent works. It looks them up at the start of each turn, and is told when one starts or ends. In the middle of a turn, what it reads on the board says so.
- **When a post wakes an agent,** the run says which posts are new. What to do about them, the agent adds itself.
- **Each board tool says itself what it does.**
- **The run speaks for itself only about its time and its end:** that the team should look for more to do (`keepGoing`), that the time is nearly up, and that the run is ending.
- **You can read the prompt that an agent made.** It is at the start of the agent's session, in `.pi/swarms/<run-id>/sessions/<id>/`.
- **Your session's agent does the same** when a run starts there. As the coordinator, it adds the rule for `swarm_finish`, as it is at that moment. In [a run without a coordinator](#a-run-without-a-coordinator), it knows that the work is not its own.

To change how agents work:

- **all agents of a project:** write it in the project's `AGENTS.md`;
- **one agent, in every project:** write it in that agent's [SOUL.md](#soulmd-and-memorymd);
- **one agent, in one project:** [clone it](#an-agent-for-one-project-only), and write it in the clone's SOUL.md;
- **limits,** such as time, cost and posts: use the [settings](#settings).

Earlier versions had one script for all agents, `SWARM.md`, which a project could replace in part. Nobody reads it any more, nor `$SWARMFS_MD`. If your project still has one, Pi tells you when a run starts. Move its text to `AGENTS.md` or to a SOUL.md.

## Guardrails

Outside a git repository, members work in subfolders of their own, with no branches.

Keeping each member to its folder is a guardrail against model mistakes, not a sandbox: write and edit calls outside the member's folder and its scratch folder (`$TMPDIR`) are refused, and so are bash commands that `cd` or write outside them, as far as the command's own words show (a script or program bash runs is not checked), and a path changed between the check and the write is not caught.

- Reading a teammate's work is refused the same way, until that teammate [opens it](files.md#what-an-agent-sees-of-anothers-work) with a copy or a space that both use.
- When the file is in your own copy of the project, the refusal says which file of the member's workspace to use instead.
- A member's own folder outside git does not have the project's files, so to run a program as you will, from the top of the project, the member puts it and what it reads together in its scratch folder. A path that holds only while the program is in the run's folder (five levels up from it, say, or the project's full path) would break in `swarm-output/`: whoever sends a copy of such a file is told which line has it.
- In a git repository, each member's git is also pinned to its own worktree (`GIT_DIR` and `GIT_WORK_TREE`; a `git` wrapper first on the member's `PATH` lifts the pin inside a submodule or other repository nested in its worktree or scratch folder). A member has no terminal, so its git opens no editor and takes the message there is, as when a rebase goes on after a conflict (`GIT_EDITOR=true`).
- Git commands that put a member's checkout on any branch but its own, create, reset or delete the team branch, a teammate's branch or one outside `swarm/<run-id>/`, push anything but a fast-forward to the team branch, write the shared config (`git config`, remotes, upstreams, submodule init), use the stash or change worktrees are refused.
- The verifier's checkout stays detached: each time it is woken, or swarm_wait hands it new posts within a turn, the controller moves it to the team branch's latest commit and says which commit that is.
- At the end of a run, a change to your own checkout (its branch, commit, files, index or config, or other local branches and tags) is reported on the board.

## SOUL.md and memory.md

Who an agent is lives in a folder of its own on your host, `~/.pi/agent/agents/<id>/` (under `$PI_CODING_AGENT_DIR` when it is set). A member id names an agent, so the same id brings the same agent back in any project, and it can be [in several at once](#an-agent-in-several-projects).

| File        | Holds                                                                                                                                                               |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SOUL.md`   | Who the agent is and what its duty is, in any team and any project. Without one, or with an empty one, the agent has its role's default ([src/souls](../src/souls)) |
| `memory.md` | The notes the agent kept, one a line (`- <date> in <project>: <note>`), added with its `remember` tool                                                              |
| `key`       | Its secret key, which signs its posts. No tool reads it, the agent's own included ([identity](files.md#identity))                                                   |
| `pubkey`    | Its public key, which its card shows                                                                                                                                |

- Each agent's own process loads both when it starts and adds them to its system prompt, each as a section of its own, next to the project's instructions. A SOUL.md of your own replaces the role's default whole, so it should say the duty too. memory.md goes in whole up to 16 KiB, and past that its newest notes; a note is at most 1000 characters, and the same note is kept once for each project, with its first date. A note kept during a run is in the prompt from the next run on.
- The project's instructions are its AGENTS.md files, the same for every agent. Members read only AGENTS.md, never a CLAUDE.md, and see each file of the project by its path in it, which is its path in their workspace too.
- The coordinator is an agent too, `agents/coordinator/`: its SOUL.md and memory.md join your session's prompt while it coordinates a swarm, after those of your session's own agent. That is the folder's [default agent](#the-default-agent-of-a-folder), or the one that you [opened Pi as](#open-pi-as-another-agent).
- Only the agent reads and changes its folder. A member's file tools (read, write, edit, grep, find, ls) and bash commands that name another agent's folder are refused, and so are those that name a teammate's session in the run (Pi keeps each system prompt, soul and memory included, in the session) or Pi's own sessions, where the coordinator's session is. Your session's own agent is held to the same, with a swarm or without one. Like the workspaces, this is a guardrail against model mistakes, not a sandbox: every agent runs as your user, and a command that searches a parent folder (`grep -r ~/.pi`) or a script in a file is not checked. Which paths of a command count is in [Files](files.md#what-an-agent-sees-of-anothers-work).
- An id with no folder yet is a new agent. The plan's Start choice names the new agents it makes, and their folders, each with an empty memory.md and a new key, are made only when you choose Start. An agent that joins a run later is made only when you [say yes to it](#new-agents-while-a-run-goes). You and the system have a folder with a key too, `agents/user/` and `agents/system/`, and so does the monitor, `agents/monitor/`, which has no SOUL.md or memory.md: it is not an agent.
- What is written to an agent while it is in no run waits in its [mailbox](files.md#mailboxes), `~/.pi/agent/mail/<id>/`. That is not in the agent's own folder, since others put messages in it, and only the agent reads it.

### The default agent of a folder

What you type in Pi without naming an agent goes to your session's own agent. That is the default agent of the folder Pi is open in, and its files are in that folder. When you open Pi in a folder, swarmfs copies the default agent's template there, and says which files those were:

| File                           | Holds                                                                                                                                                           |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `AGENTS.md`                    | What every agent that works in the folder should know. It has headings only: fill them in                                                                       |
| `.pi/agents/default/SOUL.md`   | Who the default agent is, and what its duty is                                                                                                                  |
| `.pi/agents/default/memory.md` | Its notes, empty at first. Its `remember` tool adds to them, and every later session in the folder starts with them. They name no project, since they are in it |

- This happens each time you open Pi, and copies only what is missing. A file that is there is never changed.
- A folder that has instructions already gets no `AGENTS.md`: one of its own, a `CLAUDE.md`, or in a repository, those of a folder above. Pi reads one such file of each folder, so a new one could hide yours.
- Your home folder and those above it get nothing, since an `AGENTS.md` there would hold for every project below. Neither does a folder of Pi's own, nor one that you told Pi not to trust. `pi -p` copies nothing either, but uses what is there.
- **A template of your own:** put any of `AGENTS.md`, `SOUL.md` and `memory.md` in `~/.pi/agent/template/`. That folder is then copied in place of swarmfs's: what it lacks is not copied, so an empty one turns this off.
- The agent's own files are not in git: `.pi/agents/default/.gitignore` keeps them out. Delete that file if you want to commit them. `AGENTS.md` is yours to commit, and members read it either way.
- Only the default agent reads its SOUL.md and memory.md. It may change its SOUL.md when you tell it how you want it to be. Without a memory.md it has no `remember` tool outside a run.
- It has a folder on this host as well, like any other agent, with its key, `pubkey` and contacts: `~/.pi/agent/agents/default/`. The key is not in the project, whose folder may be copied or shared, so the default agent is one author in every folder. It has no mailbox: what is for it, you type here.
- While a swarm runs, the same agent coordinates it, as `@coordinator`: the coordinator's duty comes first then, and what it notes still goes in the folder's memory.md. In [a run without a coordinator](#a-run-without-a-coordinator) it takes part as `@default`.

### Open Pi as another agent

Your session can be any agent of this host instead of the folder's default one:

```sh
pi --agent worker-1
```

Your session is then `@worker-1`, in whatever folder you open Pi, and Pi's footer says so. It has that agent's SOUL.md, memory.md, key and mailbox, and what you type without naming an agent is for it.

- **Its mail** comes with the first text you type, and counts as read from then on. The agent does what you typed first.
- **An agent that is not there yet** is made when you say so: Pi asks as it opens. If you say no, the session is the default agent's.
- **In a run,** the session coordinates as `@coordinator`, as ever, or takes part as `@worker-1` in one [without a coordinator](#a-run-without-a-coordinator). No member of the run can have that name then.
- **The folder's default agent** is another agent then, so its SOUL.md and memory.md are closed to the session, as every other agent's are.
- **From a shell,** `pi -p --agent worker-1 "…"` asks that agent. When there is none, it makes none and asks no model: it says why on standard error, and ends with 1.
- An agent of another computer runs there, so open Pi on that computer. `user`, `system`, `monitor` and `all` are no agents' names.

### An agent in several projects

An agent can work in several projects at the same time, each in a Pi of its own. The `worker-1` of a run in `~/site` and the `worker-1` of a run in `~/docs` are one agent, with one SOUL.md, memory.md, key and mailbox. Each run has a process of its own for it, whose cost counts in that run alone.

- **It knows which projects it works in.** Each of its processes looks at the start of every turn for the agent's other runs on this computer, and has them in its prompt, each by its folder and its goal. So it can tell you where else it works, and it is told to do in each project only what is asked for there. When one of those runs starts or ends, it knows at its next turn, or once it reads the board in the one that is going on.
- **It can look up how it stands there.** When it asks `whois` for its own name, it gets what it is doing in each of its other projects now, and its open tasks there, or that it is in no other.
- **It does not see there what it does here.** Each process has a conversation of its own. Only its notes go along, and its process reads them when it starts: a note that it keeps in `~/site` is in its prompt in `~/docs` from the next run on. Each note says which project it is from, as in `- 2027-01-01 in ~/site: The tests need Docker`.
- **Nothing that it keeps is lost** when both processes write at once. Notes are added at the end of memory.md, and the key and the contacts change under a lock, `<file>.lock`.
- **What you type to it, `@worker-1 …`, goes to its run in the folder Pi is open in.** When it has none there, and is in several others, Pi asks which one you mean, with the one you said last first. If you say none, nothing is sent, and the text is back where you type. A shell cannot be asked: `pi -p` sends nothing then, and says in which folders the agent is.
- **With `@all`, and no run in your Pi, it has the text in every run it is in.** You write to all the agents, wherever they are.
- **What another agent writes to it goes to one of its runs,** and an answer to the run that wrote. The author is told which run that was, and `whois` says in which projects the agent is. See [the exact order](files.md#an-agent-in-several-projects).
- **It can write from one of its runs to the other.** There it has [a second name](files.md#a-member-that-writes-from-another-run) for that, with the project in it, such as `@worker-1-in-site`. An answer to that name goes back to the run in `~/site`.
- **Each run keeps its own tasks.** A brief that the agent has in one is not in the other.
- `/swarm runs` shows [the runs by project](#every-run-at-once), and says of a member where else it is up.

Your session's agent knows its other projects too, and so does `@coordinator`, which coordinates every run that has one. Some places are not listed:

- a folder where Pi is only [open as that agent](#open-pi-as-another-agent), with no run;
- the runs of another computer;
- other folders, to a folder's [default agent](#the-default-agent-of-a-folder): each folder has its own.

A run that does not answer within 2 seconds is listed without its goal, and is asked again at the next turn.

### An agent for one project only

An agent is the same one wherever you name it. For one that works in a single project, clone it, and use the clone only there. With Pi open in `~/site`:

```text
/swarm clone ana
```

This makes `@ana-site`, after the agent and the folder. To give it another name, say `/swarm clone ana bia`.

- **It starts as the other one is now.** It has a copy of its SOUL.md and of its notes, and one more note, which says whose those were. From then on, neither gets what the other learns.
- **It is another agent,** with a folder, a key and a mailbox of its own. Nobody has worked with it yet, so `whois` shows it as someone new. A card that you wrote for the other in the registry's [`local`](files.md#the-registry) stays the other's.
- **Put it to work by its name.** Name it in what you ask for there, as in "`@ana-site` writes the page". To have it in every run of the folder, say so in the folder's `AGENTS.md`.
- **Only you keep it in one project.** swarmfs does not refuse it elsewhere: a plan in another folder that names it has it there too.
- **Only you clone an agent,** in Pi's screen. `pi -p` makes none, and an agent's command that names `/swarm clone` is refused.
- An agent of another computer cannot be cloned here, since its SOUL.md and notes are there. A folder's default agent needs no clone: each folder has its own already.

## Settings

Put settings in `.pi/swarm.json` in your project, or in `~/.pi/agent/swarm.json` for every project; the project's file wins. For example:

```json
{
	"always": true,
	"maxActiveTurns": 4,
	"budgetUsd": 2,
	"board": { "maxLen": 4000, "minPostGapS": 5, "maxPosts": 40, "wake": ["mention"] },
	"timeLimitMinutes": 60,
	"warnMinutes": 10,
	"finalMinutes": 3,
	"keepGoing": true,
	"resumeDelaysS": [30, 60, 120, 240],
	"modelSilenceS": 240,
	"suggestAgents": 3
}
```

| Setting                                           | Default          | Does                                                                                                                                                                                                             |
| ------------------------------------------------- | ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `always`                                          | true             | `true`: work that you ask for goes to a swarm, and [no command is needed](#no-command-is-needed). `false`: only `/swarm <goal>` plans one                                                                        |
| `coordinator`                                     | true             | `true`: your session coordinates the run. `false`: [no agent does](#a-run-without-a-coordinator). When you start a run, you can still choose the other                                                           |
| `maxActiveTurns`                                  | 2                | Member turns in flight at once, the coordinator's included; other wakes queue                                                                                                                                    |
| `budgetUsd`                                       | none             | No new turn starts once the spend so far, plus a reserve for each turn in flight, would reach it                                                                                                                 |
| `merge`                                           | `user`           | `user`: the coordinator proposes the merge and you run it. `coordinator`: it merges after you approve                                                                                                            |
| `userPosts`                                       | `direct`         | `direct`: what you say to one agent, as `@worker-1 …`, on the board or from a shell, is a post of yours. `via-coordinator`: only the coordinator hears you, and relays                                           |
| `stallTriage`                                     | `shortcut`       | On a stall, show an alert and `alt+t` (`shortcut`), or open triage (`auto-open`)                                                                                                                                 |
| `board`                                           | `wake: mention`  | Post limits that `post_message` enforces, and who a post wakes (below)                                                                                                                                           |
| `timeLimitMinutes`, `warnMinutes`, `finalMinutes` | none, 10, 3      | A timed run warns everyone `warnMinutes` before the end, then sends a final round and stops after `finalMinutes`                                                                                                 |
| `keepGoing`                                       | false            | Sends the coordinator back to work when every member is parked and time is left                                                                                                                                  |
| `resumeDelaysS`                                   | 30, 60, 120, 240 | The waits, in seconds, before each resume of a turn that the model's API cut short, or each new start of a member's process that ended ([below](#when-the-models-api-fails))                                     |
| `modelSilenceS`                                   | 240              | The longest silence, in seconds, in the middle of a model's reply before its turn is ended and resumed later; 0 turns it off ([below](#when-the-model-stops-answering))                                          |
| `suggestAgents`                                   | 3                | How many times the agents of one run may ask you for a new agent, or for the computer of one that was introduced; nothing happens without your yes, and 0 turns this off ([below](#new-agents-while-a-run-goes)) |

`post_message` refuses a post over `maxLen`, a second post within `minPostGapS` seconds, or a post past `maxPosts`. It returns a tool error that says what to do, for example `Post not sent: wait 3s; the board allows one post every 5s per member.` It also refuses a member the same post a third time in a row, when it has done nothing else in between: a model that is stuck can go on like that until the run ends. And it refuses a member a `result` that names a command which printed nothing when that member last ran it, once for each such command: a small model kept signing off that one had printed the right answer. When posts for the agent came that it has not read, the answer to its post names them, since one of them may already answer it. `wake` sets who a post wakes: `mention` (the default) wakes the members it @mentions, `thread` also wakes everyone in the thread of the post it replies to (`ref`), and `channel` wakes every member.

### No command is needed

While swarmfs is on, you ask for work as in any Pi session, and your session's agent plans a swarm for it.

- **What goes to a swarm:** work that makes or changes files of the project, however small. The agent looks around in a few calls, then proposes the members and their briefs. Nothing runs until you choose **Start**.
- **What the agent does itself:** it answers questions, reads and reviews, runs commands and uses git. It also writes the files that only say how agents work here: `AGENTS.md` and those in `.pi/`.
- **It writes to other agents only while a swarm runs.** What you want it to ask one before the work starts, it asks on the swarm's board once that runs, or a member does, and whoever needs the answer waits for it. You can write to any agent at any time: type `@worker-1` and your text.
- **You can have the work done in your session.** When Pi shows the plan, choose **Do it in this session, without a swarm**. The agent then does it, and what you ask of it later, until it proposes another plan.
- **The agent is held to this.** Until you choose that, its `write` and `edit` are refused for the project's files, and it is told to plan. If it plans nothing even so, it is reminded once, and then Pi tells you. Once it has been told, a command that by its own words writes such a file (`cat > a.py`, `sed -i`) is refused too. Before that it is not, so that you can ask for what the shell does, such as deleting a folder.
- **`/swarm <goal>` plans a swarm for anything,** also for what the agent would do itself, such as a review.
- **To have a swarm only when you ask for one,** set `always` to `false`. Your session's agent then works as in any Pi session until you type `/swarm <goal>`.

While a run goes, the project's files are its members' to write, and your checkout is yours. In a turn in which you asked it for nothing, your session's agent does not get to `write` or `edit` such a file, nor to run a command that by its own words writes one (`echo 5 > answer.txt`, `sed -i`, `rm`) or changes your checkout (`git merge`, `git checkout`, `git commit`). What it wrote on its own would lie in the project's folder, where the members take it for the project's and not for work to ask a copy of, and what it merged would be on your branch before you have seen it. Its third such try in one turn ends that turn, since what the members post reaches it only then. What a script or program does that it runs is not checked. The same holds for the rest of the turn in which the run ends: the agent tells you where the work is, and it neither writes that work once more nor plans a swarm for it. You take it from there, or ask for what comes next.

While a run goes, your session's agent plans no other: it gives that run what more you ask for. `pi -p` plans none at all, since nobody can start one there, and neither does a Pi whose `--tools` leaves out `swarm_plan`.

### What you asked for, word for word

The goal and the briefs are what your session's model made of your request, and a small model leaves out what counts, such as the format of a line or a command that has to work. So each worker and verifier also gets your own words: a worker does its part the way you asked, and a verifier checks the work against them.

They are what you typed to your session's agent for the plan, or the goal of `/swarm <goal>`:

- When the agent asked you something first, its question and your answer are there too. What it answered without a plan, before that, is not.
- When you do not start a plan, your request goes on with what you type next. A brief that you edit in the plan's menu is added to it.
- A skill or a prompt template is there as Pi writes it out. Of more than 12,000 characters, the beginning and the end are there, and a note of how much is left out.

A run keeps them in its `plan.json` as `request`, so `/swarm plan <file>` gives them to the members again. In a plan file of your own you can leave it out.

### When a run may end

`swarm_finish` is refused until the work is done: no member's turn is in progress or waits to resume, the workers have landed work (commits on the team branch, or files in each worker's folder outside git), and the verifier has signed off on the latest of it with a `result` post to @coordinator, or to no one, or with one that has `review` at `good`, whoever it is to (in git, naming the branch's latest commit, posted while the verifier's checkout was at it, with its last bash command run there too: the controller records both with each sign-off, and a checkout the controller moved after the verifier's last command does not count as tested, nor does one where that command ran on another version of a file that the run's commits changed: a small model mended the program there, saw that it worked, and signed off on the commit, which did not have that). Before anyone has landed a commit, the verifier is told that there is nothing to check or to sign off yet. A message is no sign-off, whatever it says, and a verifier that posts one right after it tested the latest work is told so. When its checkout has any other files or changes that the commit does not, the answer to its sign-off names them, so that it asks for what the goal needs to be committed. Outside git, a sign-off counts when the verifier's own folder holds every worker's files, unchanged (content and execute bits) and at the same paths, they were all there unchanged both before its last bash command started and after it ended (so files copied in by that command are not counted as tested; its own files, such as test output, do not matter), and the workers' files have not changed since. It takes them from the copies that the workers sent it, so a finish is also refused while one of them has not sent it its files as they are now; two workers with different files at one path cannot be signed off, and the refusal names the file and those workers, who are woken to settle it; generated files such as `__pycache__` do not count. Who handed off to whom does not matter. A member's refusal of a coordinator's request (a post of kind `reject`, see [the run as files](files.md#posts)) must be answered first: with a corrected request that refs the refusal, a later brief to that member, or a post that refs it and says why the work is dropped. The refusal lists what is missing. When that is only the end of a member's turn, it tells the coordinator to end its own, and swarmfs wakes it once every member has ended theirs. In a timed run it is also refused before the last `warnMinutes`, and the coordinator's prompt, and what it is told when a post wakes it, state the minutes left. The coordinator can finish early only by naming a blocker (`swarm_finish`'s `blocker`), which goes on the board. A blocker stops all useful work: while a member is in a turn, the first such finish is refused and ends the coordinator's turn. After that, [it is yours to judge](#the-run-does-not-end-unfinished-without-you). A run that cannot go on ends by itself, as `stopped`, and says why, what a finish still lacks, the budget left and what you can do: when the budget has no room for another member turn and no member is mid-turn (once the coordinator is idle, or at its next post or refused `swarm_finish`), or when no worker or verifier is running. When `swarm_finish` was refused and then every member stopped with no wake pending, the monitor (on its next round) wakes whoever can act on what the refusal lacked, with its reason: the members it names, or the coordinator once members have acted since. With `keepGoing`, no keep-going message is sent while this is pending. It sends at most two such wakes in a run, never the same one twice with nothing changed, and the next time it finds the run stuck, the run waits for you. When every member stopped and no finish was refused, the monitor wakes the coordinator, since nobody else can end the run or send a member on: once, and again only when they have done something since, or when what it waits for from outside the run has changed. With `keepGoing`, the keep-going message takes its place. Any wake of the coordinator while no member is at work brings all that the members posted since it last read the board, also what was not to it: a verifier may sign off to `@user`. When a member ended on a question to you that has no answer yet, the run waits for you: that wake says so, a blocker is refused the first time, and no refused finish wakes a member or ends the run. It waits in the same way for an agent [outside the run](files.md#agents-outside-the-run), whether for the answer to a question or for the result of a brief, while the run that has the post is up. The coordinator is told what may still come, and told again when that run ends without it. The coordinator's turn also ends after its fifth post (or refused attempt) in a turn with no member posting, since members read posts only once its turn ends, and when it has no posts left. Waiting is bounded too: a `read_board` that returns an empty page, or the same page it already read in this turn with nothing posted since (the page is still returned; paging through history is not a wait), or a bash command that runs `sleep` (by the commands it runs, not its text; refused while a swarm runs), is a wait, and the third wait in a turn ends it. Once a turn ends this way, every later tool call in it is refused; a reply that still has calls Pi ran or refused on its own (malformed arguments, say) aborts the turn. Messages you queued meanwhile are kept: Pi's abort puts them back in the editor, and swarmfs takes them out again and sends them once the turn has settled.

**A review can say more than a sign-off.** Any agent may ask one that made none of the work for a [review](files.md#reviews). One that wants to review work asks its author for a copy first, since [nobody sees another's work](files.md#what-an-agent-sees-of-anothers-work) by default. A review says `good` or `fault`:

- A fault holds the finish until a later review finds the same work good. A sign-off in words does not take a fault back.
- When no verifier is running any more, reviews of all the work as it is then take the place of its sign-off. The refusal names the agents that can make one, and who has to send them a copy first. What a verifier signed off before it went still counts.
- A plan without a verifier needs neither, unless a review found a fault.

#### The run does not end unfinished without you

An agent that misses an answer of yours may take that for a reason to end the run, before you have read its question. So only you end a run whose work is not done. It waits for you, and Pi says why and what is missing, in these cases:

- **The coordinator names a blocker,** in a turn in which you asked it for nothing. In one that you started, what you said decides, and the blocker is accepted.
- **Nobody is at work,** and waking those who could do what is missing brought nothing.
- **`swarm_finish` was refused three times in a row,** and no member posted or landed anything in between.

Nobody is pressed while it waits, so that costs nothing. Say what is to be done, to your session or to an agent by its name, and the run goes on. `/swarm stop` ends it. It still ends by itself when its time is up, and when it cannot go on at all, as above.

### A run without a coordinator

Your session coordinates a run unless you say otherwise: its model hands out the work, answers the members and ends the run. A run can do without that. When Pi shows the plan, choose **Run it without a coordinator**, then start it. With the setting `coordinator` at `false`, runs begin that way, and the same place has **Coordinate it from this session**.

- **The briefs are yours.** They are posted as `@user`, with your signature. The members know from their prompt that nobody hands out work, passes messages on or says when the run is over, and they share out the work themselves.
- **Your session takes part, and stays free.** Its agent is there as `@default`, or as the one you [opened Pi as](#open-pi-as-another-agent), with a folder in the [run's files](files.md) like any member's. It can post, read the board and ask who a name is, but has none of the team's work: the members know that it is there for you, and ask it only what it alone can know.
- **What the members write to it starts a turn in your session,** once the turn that is going ends. Such a turn is the run's: it counts in the cost, and the run waits for it. What you type there is your own: it costs the run nothing, and the run neither waits for it nor starts it again. What the members write to `@user` shows there, and you write to one of them by its name, `@worker-1 …`.
- **It ends by itself.** The monitor looks every 30 seconds. When nobody is at work, every task has a result, and all that `swarm_finish` asks for is there, the run ends as `done`. Your session then shows what came of each task and which branch to merge. The merge is yours, whatever `merge` says.
- **A sign-off says that the work is good.** Nobody there judges a report in words, so the verifier posts its result with `review` at `good`, or at `fault` with what is wrong. It is told so when it forgets. When the verifier is gone, a member is asked to get a [review](files.md#reviews) from one that made none of the work, and to send it a copy.
- **When something is missing,** swarmfs wakes whoever can do it and says what it is. It asks for the same thing twice at most, and not again when nothing came of the first time, unless the work or your word has changed since. When a member is gone for good, another gets its task. If that does not help either, [the run waits for you](#the-run-does-not-end-unfinished-without-you), and says what it lacks.
- **When only you can go on, the run waits.** That is so too when a member refused a brief of yours, or ended its turn on a question to `@user`. Pi tells you once. Write to that member by its name, or end the run with `/swarm stop`.
- **It waits for agents [outside the run](files.md#agents-outside-the-run) too,** for the answer to a question or the result of a brief, and Pi tells you once. When the run that has the post ends without it, whoever asked is told to go on without that agent.
- **A time limit is only a limit.** The run ends before it when the work is done, and `keepGoing` does nothing, since there is nobody to look for more to do. When the time is up, the run ends as `done` if nothing is missing, and otherwise as `stopped`.

It is still your Pi that runs it: when you close Pi, the run ends. Its `plan.json` says that it has no coordinator, so `/swarm plan <file>` starts it again the same way. Where this page says that something wakes the coordinator, you are told instead.

### Work between agents

The coordinator plans the work, but it is not the only one who may ask for it. Any member can ask another agent for work, split a task that it has, or hand the whole of it on, without going through the coordinator. Members know when that helps: a task that one does well alone needs neither. The tools are the board's own:

- **`post_message` with `kind` `brief`** asks the agents in `to` for work. With `ref` set to the post that gave the member its task, it is a part of that task. The answer wakes the member.
- **`whole`** hands on all of the task, to one agent. Its result goes to whoever asked for the task, and the member is done with it.
- **`review`** makes the brief a request to check work: a task's, a commit, or all of it. Nobody signs off their own work, so it goes to an agent that made none of that. The answer is `good` or `fault`, which an agent can also say, without having been asked, of work that it was shown ([Files: reviews](files.md#reviews)).
- **`copy` and `share`** open an agent's own work, which nobody else sees by default. With `copy` at true, the post sends those that it is to a copy of the agent's work as it is now. With `share` at a name, it offers them a space, a folder where they all can write, and each of them agrees by answering with the same name ([Files: what an agent sees of another's work](files.md#what-an-agent-sees-of-anothers-work)).
- **`due`** says in how many minutes the result is needed. Work that is not there by then is canceled, and both sides are told.
- **`whois` with `skill`** lists the agents that can do something, all in the same form: those of the run, of other runs on this computer, and of [other computers](computers.md). An agent's skill is its role, such as `worker` or `verifier`; whoever writes specs, as the coordinator does, also has `spec`.

It stays a request, whoever asks: the agent that gets it may refuse it, and work never goes back to someone who had it before. These briefs count toward `maxPosts` and the other limits of the board. [Files: tasks](files.md#work-that-agents-ask-of-each-other) has the rules, and what the run's files show of it.

You can ask any agent too. On the board (`/swarm board`), write a post that starts with `brief:` and the agents it is for, such as `brief: @worker-1 write README.md`. From a shell, write a post with `Kind: brief`. Either needs `userPosts` set to `direct`, or your yes when `/swarm mount` asks, as every post of yours does.

### New agents while a run goes

The team is not fixed when the run starts. Any agent in it, the coordinator included, may suggest a new one with its tool `suggest_agent`: an id, a role (`worker` or `verifier`), why the team needs it, and the brief it would get. Only you can add it. Until you say yes, all there is of it is a post on the board that says it was suggested: no folder, no key and no process.

Pi asks you as soon as an agent suggests one. The question says who suggests it, whether this host knows the agent from earlier runs (it then keeps its SOUL.md and memory.md), why the team needs it, and the whole brief, which you can edit first.

- **You can put it off.** The run does not wait for your answer, and Pi's footer reminds you. `/swarm suggestions` shows the question again. While the board or `/swarm runs` is open, or while you type, the question does not open by itself.
- **A no reaches the agent that suggested it,** with your reason if you give one. The same work is not asked about again, under any name.
- **There are limits.** One suggestion waits for you at a time, and the agents of one run may make 3 in all (`suggestAgents`; with 0 they don't have the tool). `/swarm suggestions off` stops them in this run, and `on` lets them make as many again. When an agent is introduced whose computer you have not accepted, [the question about that](computers.md#when-an-agent-introduces-one-you-cannot-reach) counts as one of them.
- **You can add one yourself:** `/swarm add-agent docs worker Write README.md: what the program does and how to run it`. You see the same question, and it does not count toward the limit.
- **Without a screen to ask you on, the answer is no,** and the agent that suggests is told so.

An agent that joins is a member like the others. It has its own folder and key, its own worktree from the team's latest commit (outside git, a subfolder), and its place on the board, in the run's files and in the registry. Its brief is posted for it alone. The others see that it joined the next time they read the board, and nobody is woken for it but the agent that suggested it.

`swarm_finish` waits for an agent that is joining, as for any member at work, but not for a suggestion that you have not answered. A run with no member left would end by itself; with a suggestion open, it waits for your answer first. `swarm_finish` needs the sign-off of every verifier that is running, so a verifier that joins signs off too, and can take over from one that is gone.

No agent joins once the run is ending: when it is stopped or finished, in the final round of a timed run, or when the budget has no room for another turn. A question that is still open then goes away. When an agent you said yes to does not start, nothing of it is left, and you and the agent that suggested it are told why.

### When the model's API fails

Pi first tries the failed request again by itself. For a 429, a 5xx, or a connection dropped or refused, it tries 3 times, waiting 2, 4 and 8 seconds, about 14 seconds in all. If that does not help, the turn ends with the error, and swarmfs resumes it later in the same session, so the agent keeps its context.

- **The waits** before each resume are `resumeDelaysS`, in seconds: 30, 60, 120 and 240 by default, 7.5 minutes in all. They start over once a turn ends well, or when a member's turn had at least 5 replies before it failed. With `[]`, nothing is resumed.
- **Who:** members, and the coordinator, which is your session. The coordinator's resumed turn brings back the posts the failed one had, with any that came since. In a run without a coordinator, so does your session's agent's, but only a turn that the members' posts started: one that you began is yours to begin again. A turn you aborted is not resumed. Neither is the planning turn, since there is no swarm yet: you are told that the API failed.
- **When waiting cannot help,** the turn is not resumed: the API refused the key (401 or 403), or the account has no quota or credit left (402, or a message such as `insufficient_quota`). A limit by the minute is resumed, even when its message talks of quota and billing.
- **In a timed run,** a turn is not resumed when its wait would end after the time limit. The final round gives everyone a fresh start: a turn that fails there is resumed within its `finalMinutes`.
- **The board and your screen** say who failed, with what error, and when the turn resumes or why it does not. These posts wake no one, whatever `wake` says, except when a member is not resumed any more: that wakes the coordinator, which can give the member one more try with a mention, or give its work to someone else. The board says so once.
- **Meanwhile,** an agent that waits to resume is still at work: `swarm_finish` is refused, the monitor does not report a stall, and posts for the agent come with the resume. You do not have to wait: your own post that mentions the agent, or a nudge from the board, resumes it at once.
- **A due resume needs a free turn,** one of the `maxActiveTurns`, like any wake. With a slow API that can take many minutes: until then, the agent's row says `resumes when another turn ends`.

To get past longer failures without ending the turn, raise Pi's own retry in `~/.pi/agent/settings.json`, which your session and every member read:

```json
{ "retry": { "maxRetries": 6, "baseDelayMs": 5000 } }
```

Pi then waits 5, 10, 20, 40, 60 and 60 seconds (`retry.maxAgentDelayMs`, 60 seconds by default, caps each wait), about 3 minutes in all, before swarmfs's own waits start. The setting applies to every Pi session of yours, not only to swarms. Pi does not wait for a server's `Retry-After` in these retries.

### When the model stops answering

An API can also send part of a reply and then nothing, with no error and with the connection still open. Pi waits 5 minutes for the next piece and then asks again in the same turn, which can hang again. If the API sends empty lines to keep the connection open, Pi waits for as long as they come. Until then the turn holds one of the `maxActiveTurns`, and the agent looks busy.

So swarmfs watches the replies of the members and of the coordinator. When a reply has started and then sends nothing for `modelSilenceS` seconds (240 by default), swarmfs ends the turn and treats it as [an API failure](#when-the-models-api-fails): the turn resumes in the same session, with the same waits, limits and notices. The board and your screen say, for example:

```text
worker-1's turn failed because the model stopped answering (nothing for 4 min in the middle of a reply). swarmfs resumes it in 30 s, at 10:04:28 (resume 1 of 4).
```

- **What counts:** only the silence between two pieces of the same reply. A slow reply that still moves goes on, also when it is only thinking. So do a tool that runs for long, Pi's waits before it tries again, and a compaction. A model that thinks without showing it is left to Pi's limit (below).
- **Your session:** when swarmfs ends the coordinator's turn, what you were typing stays in the editor, and the messages you had queued are sent. A turn that you abort yourself is not resumed.
- **Long files:** some APIs send a tool call only once it is whole, so a model that writes a long file is silent meanwhile: about 90 seconds for 12 KB at 45 tokens a second. If that ends turns that were fine, raise `modelSilenceS`. The resumed turn is told to write a long file in smaller parts.
- **In a timed run,** the final round (`finalMinutes`, 3) is shorter than the default limit, so a reply that hangs in it is not ended in time. Lower `modelSilenceS` if that matters more to you than long files.
- **To turn it off,** set `modelSilenceS` to 0. Only Pi's limit is left then.

This is not the monitor's [stall alert](#when-a-member-stalls), which is about a member that gets nowhere.

**Before the first piece** of a reply, swarmfs does not judge the silence. The request may stand in the API's queue for minutes, and asking again loses its place there. Pi's own limit applies, `httpIdleTimeoutMs`: 5 minutes, and then Pi asks again. If your API often needs that long to start, raise the limit in `~/.pi/agent/settings.json`, which your session and every member read:

```json
{ "httpIdleTimeoutMs": 900000 }
```

Pi then waits up to 15 minutes for a reply to start. A reply that hangs in the middle is still ended after `modelSilenceS`, so keep that one below Pi's limit. The setting applies to every Pi session of yours, not only to swarms.

### When a member's process ends

Each member is a Pi process of its own. When one ends by itself, for example killed because the computer ran out of memory, swarmfs starts it again with `--continue`, in the same session, so the agent keeps its context. The waits are those of [an API failure](#when-the-models-api-fails), `resumeDelaysS`, and so are the limits and the notices. The board and your screen say, for example:

```text
worker-1's process ended (SIGKILL). swarmfs starts it again in 30 s, at 10:04:28 (start 1 of 4).
```

- **In the middle of a turn:** the turn goes on once the process runs again. The agent is told that its process ended, and to check the command that was running then: it may have stopped half-way, or still be running. Posts that it had read, and that its session did not get to keep, are given to it again.
- **Between turns:** the process only starts again, with no request to the model unless posts wait for it. `swarm_finish` does not wait for it.
- **When it ends each time,** the board says so once, and wakes the coordinator. A post that mentions the member gives it one more try, in the same session.
- **What it wrote** last to stderr is in the notice when it is an error, such as `process ended (code 1: Error: …)`.

A member that you stop, or replace, does not come back this way. Neither does your own session, the coordinator: when it ends, so does the run.

### When a member stalls

Every 30 seconds the monitor, which follows rules and makes no model calls, looks for a member that gets nowhere:

- **At work, with no post for 5 minutes, while a teammate waits on it.** The time its model took to begin its answers does not count, up to 10 minutes for each answer: the queue of a slow API is not the member's doing. The alert says how much of the silence that was.
- **The same tool call failing 3 times in a row.**
- **Parked, with a post that mentions it unread for 2 minutes.** The monitor wakes it again after 1 minute. A member whose turn waits for one of the `maxActiveTurns` is not parked, and its row says `woken · starts when another turn ends`.
- **Every member parked with nothing unread for 5 minutes,** the coordinator in no turn, and the run not finished. The coordinator was [woken before that](#when-a-run-may-end), and nothing came of it.

An agent that waits to [resume its turn](#when-the-models-api-fails) is not stalled. The alert goes on the board and in your session, once for each blocker. Press `alt+t`, or run `/swarm triage`, to choose what to do. `stallTriage` opens it by itself.

## Every run at once

`/swarm board` shows the run of this Pi. `/swarm runs` opens a screen with all of them, for reading:

- **The runs that are up on this computer,** in any Pi, by project: first those of the folder this Pi is open in, and then the others, under the folder of each. A run has its goal, how long it has run, how its members stand, its open tasks and its cost.
- **The agents of [other computers](computers.md)** that you may use, by computer, each with what it is doing.
- **The finished runs of this project,** the newest first, with how each one ended: `done`, `finished early` for a blocker, `stopped`, `failed`, or `cut off` when its Pi was gone before the run could end. The 50 newest are there, and the older ones are counted.

`enter` opens a run: its members with what each is doing, its tasks with their states, and its 50 latest posts. There, `tab` goes from one part to the next, and `enter` shows the selected row in full. For a member that is [in other runs too](#an-agent-in-several-projects), that says which. `esc` goes back. A finished run shows how it ended, its members, its tasks and its last posts. The tasks of one that was `cut off` are there as they stood then. A run from before swarmfs [kept the tasks](files.md#when-the-run-is-over) shows none.

The screen follows the runs while it is open. A post, a task that changes its state and a run that ends show at once. What the members are doing is read again every 2 seconds, and from other computers every 10. A run that does not answer within 5 seconds says so in its line and is asked again, and the others don't wait for it.

It only reads: it changes nothing and wakes no agent. This Pi's own run is there like any other. The line above the keys says where you can act: `/swarm board` for this Pi's run, and its own Pi for another. When a question comes up for you, such as a plan to approve, the title says that it waits, and it opens once you leave the screen.

All of it comes from the [files that each run serves](files.md) and from what a finished run leaves in `.pi/swarms/`, so a program of yours can show the same. Without a screen, `pi -p "/swarm runs"` prints the list once, and [a shell can ask for less](shell.md#every-run-on-this-host).
