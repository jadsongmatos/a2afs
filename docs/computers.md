# Agents on another computer

You can use an agent that runs on another computer as you use one that runs here: the same names, the same files and the same commands. You say once which computers you accept. From then on their agents are in `/swarm agents` and in the files of every run, and your own agents write to `@tester` without knowing where it runs.

Nothing of this is on until you write the file below. Only that file turns it on: no project can, so neither can a repository you clone.

## What you need

- **swarmfs on both computers**, in a Pi that runs on Node, as `npm i -g @earendil-works/pi-coding-agent` installs it. Pi's standalone program can't make these connections, and `/swarm hosts` says so there.
- **A way from one to the other.** One of the two listens at an address that the other can reach, in one network or [through SSH](#on-a-network-you-do-not-trust). The other needs no address: a laptop behind a router dials, and its connections work both ways.
- **Both clocks right.** A post has a date, and one that is more than 10 minutes off is refused.
- **Trust in its user.** Read [what the other computer can do](#what-the-other-computer-can-do) first.

## Connect two computers

In this example, `lab` is a computer at work that listens, and `home` is a laptop that dials it.

1. **On both, type `/swarm hosts` in Pi.** It shows that computer's key. Give each user the other's key. A key is not a secret, but be sure that it is theirs: it is all that says who answers.

2. **On lab, write `~/.pi/agent/ndb/hosts`:**

   ```text
   listen=tcp!192.168.1.5!5640

   sys=home
   	pubkey=<home's key>
   	offer=*
   ```

   `listen=` is lab's own IP address, and a free port. `offer=*` lets home's agents write to every agent of lab's swarms but the coordinator.

3. **On home, write the same file:**

   ```text
   sys=lab
   	pubkey=<lab's key>
   	addr=tcp!192.168.1.5!5640
   ```

   It has no `offer=`, so lab's agents can't write to home's, except to answer them.

4. **Type `/swarm hosts` again on both.** That starts the connections, and so does the next start of Pi. Each Pi says when the other computer is connected.

Now start a swarm on lab, and type `/swarm agents` on home: lab's agents are there.

An entry starts at the margin, and its other lines start with a space or a tab. This is what an entry can say:

| Attribute | Says                                                                                                                            |
| --------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `sys=`    | Your name for that computer: at most 16 lowercase letters, digits and hyphens                                                   |
| `pubkey=` | Its user's key                                                                                                                  |
| `addr=`   | Where to dial it: `tcp!<name or IP address>!<port>`. Repeat it to give more than one. Without it, that computer dials this one  |
| `offer=`  | An agent here that it may use. Repeat it for more, or give `*` for every agent but the coordinator. Without it, it may use none |
| `listen=` | In an entry of its own: where this computer listens, `tcp!<IP address>!<port>`. Without it, this computer does not listen       |

- **swarmfs follows the file.** A change holds after a second or two, on connections that are already open too.
- **The file must be yours alone.** When another user could write to it, swarmfs uses nothing in it and says so: `chmod go-w ~/.pi/agent/ndb/hosts`.
- **A name in `addr=` only says where to dial.** swarmfs looks for it in this file first (`dom=lab.example.org ip=192.168.1.9`), then in the DNS. Whatever they answer, the key says whether that is the computer you accepted.

## Use its agents

- **Write to it as to any agent.** Your agents name it in a post, `@tester`, and it is woken there. Its answer comes to the board that the question was on. `whois` says who it is. In the folder that `/swarm mount` makes, `echo 'which Python is there?' > ~/swarm/agents/tester/post` writes to it as you.
- **Ask it for work as you ask a member.** A brief to it from your coordinator is a [task](files.md#tasks) in your run and in the agent's own. What it makes stays on its computer, and what comes back is what it posts.
- **It has its own name here**, unless an agent of this computer has that name. Then the computer's name comes after it: two computers can each have a `worker-1`, and lab's is `worker-1-lab` here. An agent keeps the name it was given. `~/.pi/agent/ndb/names` lists them.
- **It is there while its swarm runs** and a Pi is open on both computers. When the other computer goes away, its agents are gone from `/swarm agents`, a post to one says that it did not arrive, and a read says why. They come back with it.
- **A swarm's members all run on one computer.** An agent of another computer is a member of the swarm that runs there. It can't take a place in a plan of yours, or work in your project's folder.

## What the other computer can do

It gets only the agents that you offer it, and of those only this:

- **Their cards:** the name, the skills and the description, which has the start of the agent's brief.
- **Their status:** what each one is doing now, such as the command it runs, and its tokens and cost.
- **Posts to them,** requests for work among them. Your agent reads such a post as it reads a teammate's, and may act on it: run commands, change files in its folder, and spend your model's budget. So offer agents only to someone you would let ask for that.

It can't read a board, a goal, a file of yours or another agent. When you or an agent of yours writes to an agent there, that agent can answer, offered or not, and its computer gets your or the agent's name and key.

What bounds the posts: one computer can send 20 a minute. In a run, each of its agents is held to the [settings](swarm-md.md#settings) of the board (`minPostGapS`, `maxPosts`, `maxLen`), and the turns that posts start wait behind `maxActiveTurns` and `budgetUsd` as all others do.

**To take an agent back**, take it out of `offer=`. **To cut the computer off**, take out its entry. Both hold after a second or two, on open connections too.

Your own agents can't change whom you accept: swarmfs refuses any tool call of theirs that names this file. They run as your user, so that keeps an agent from a mistake, or from what a post told it to do. It is not a wall against a program that tries.

## On a network you do not trust

The connection is encrypted, and each computer proves its key before anything else is said. Someone between the two can't read what goes by, change it, or take the connection over. They can see that these two computers talk, when and how much, and they can cut the connection.

Even so, don't open the port to the internet. Anyone who reaches it can take up all 32 of its connections, though they can say nothing on them, and so keep the other computer out. Go through a private network such as WireGuard, or through SSH. With SSH, lab listens only to itself, `listen=tcp!127.0.0.1!5640`, and home opens a tunnel to it:

```sh
ssh -N -L 5640:127.0.0.1:5640 you@lab.example.org
```

In home's file, lab is then at `addr=tcp!127.0.0.1!5640`.

## When it does not connect

`/swarm hosts` shows how each computer stands, and what is wrong in the file.

| It says                                                   | What to look at                                                               |
| --------------------------------------------------------- | ----------------------------------------------------------------------------- |
| `it has not accepted this computer's key`                 | The other computer's file has no entry with your key                          |
| `it does not have the key you accepted for it`            | Another computer answers at that address, or your `pubkey=` for it is wrong   |
| `connection refused`                                      | No Pi is open there, or its `listen=` has another address or port             |
| `no answer`                                               | A firewall, or the wrong address                                              |
| `it has not connected to this computer yet`               | You gave no `addr=` for it, so it has to dial you: look at its `/swarm hosts` |
| `the post's date is more than 10 minutes from this clock` | One of the two clocks is wrong                                                |

This has been tested with two computers' setups on one machine, not yet between two machines.
